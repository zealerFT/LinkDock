const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { Store } = require('../src/store');

const home = os.homedir();
const defaultKubeconfig = path.join(home, '.kube', 'config');
const xterminalIndex = path.join(home, 'Library', 'Application Support', 'xterminal', 'IndexedDB');

function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (_) { return ''; }
}

function stableId(prefix, value) {
  return `${prefix}-${crypto.createHash('sha256').update(value).digest('hex').slice(0, 20)}`;
}

function zshEntries() {
  const files = ['.zshrc', '.zprofile', '.bash_profile'].map((name) => path.join(home, name));
  const result = new Map();
  for (const file of files) {
    const text = readText(file);
    const functionBody = text.match(/_ssh\s*\(\)\s*\{([\s\S]*?)\n\}/)?.[1] || '';
    const source = functionBody || text;
    for (const match of source.matchAll(/\b([A-Za-z0-9._-]+)@([A-Za-z0-9.-]+)(?::(\d+))?\b/g)) {
      const username = match[1];
      const host = match[2];
      const port = Number(match[3] || 22);
      if (!host || host === 'example.com' || !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const key = `${username}@${host}:${port}`;
      result.set(key, { username, host, port, source: 'zsh' });
    }
  }
  return [...result.values()];
}

function binaryFiles(root) {
  const files = [];
  if (!fs.existsSync(root)) return files;
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(?:log|ldb)$/i.test(entry.name)) files.push(file);
    }
  };
  walk(root);
  return files;
}

function fieldPattern(key) {
  const bytes = Buffer.from(key);
  return Buffer.concat([Buffer.from([0x22, bytes.length]), bytes]);
}

function readVarint(data, offset) {
  let value = 0;
  let shift = 0;
  let cursor = offset;
  while (cursor < data.length && shift < 64) {
    const byte = data[cursor++];
    value |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) return { value, end: cursor };
    shift += 7;
  }
  return { value: 0, end: offset };
}

function readField(data, offset) {
  if (offset >= data.length) return { value: '', end: offset };
  // A few Xterminal records keep an empty legacy value marker before the
  // current encoded value (for example: `name\x00c...`). Skip that marker so
  // group names can be read from both old and current records.
  let cursor = offset;
  if (data[cursor] === 0x00 && [0x49, 0x63].includes(data[cursor + 1])) cursor += 1;
  const marker = data[cursor];
  if (marker === 0x5f) return { value: '', end: cursor + 1 }; // undefined/null marker
  if (marker === 0x63) { // xterminal's encrypted/string value marker
    const length = data[cursor + 1] || 0;
    const raw = data.subarray(cursor + 2, cursor + 2 + length);
    return { value: raw.toString('utf16le').replace(/\u0000+$/g, ''), end: cursor + 2 + length };
  }
  if (marker === 0x22) { // plain string value marker
    const length = data[cursor + 1] || 0;
    const raw = data.subarray(cursor + 2, cursor + 2 + length);
    return { value: raw.toString('utf8'), end: cursor + 2 + length };
  }
  if (marker === 0x49) { // integer marker; xterminal uses zig-zag varints
    const parsed = readVarint(data, cursor + 1);
    return { value: ((parsed.value >>> 1) ^ -(parsed.value & 1)), end: parsed.end };
  }
  const length = marker;
  const raw = data.subarray(cursor + 1, cursor + 1 + length);
  return { value: raw.toString('utf8'), end: cursor + 1 + length };
}

function fieldValues(data, key) {
  const result = [];
  const pattern = fieldPattern(key);
  let cursor = 0;
  while (cursor < data.length) {
    const index = data.indexOf(pattern, cursor);
    if (index < 0) break;
    const parsed = readField(data, index + pattern.length);
    result.push({ index, value: parsed.value, end: parsed.end });
    cursor = Math.max(parsed.end, index + pattern.length + 1);
  }
  return result;
}

function xterminalGroups() {
  const groups = new Map();
  for (const file of binaryFiles(xterminalIndex)) {
    let data;
    try { data = fs.readFileSync(file); } catch (_) { continue; }
    const typeFields = fieldValues(data, 'type');
    for (let index = 0; index < typeFields.length; index += 1) {
      const typeField = typeFields[index];
      if (typeField.value !== 'SERVER') continue;
      const nextType = typeFields[index + 1]?.index ?? data.length;
      const inRecord = (field) => field.index >= typeField.index && field.index < nextType;
      const id = fieldValues(data, '_id').find(inRecord)?.value;
      const name = fieldValues(data, 'name').find(inRecord)?.value;
      const parentId = fieldValues(data, 'parentId').find(inRecord)?.value || '';
      // Xterminal stores child host records in the same LevelDB value as a
      // group record, so the region may also contain host fields. The
      // type/name/id tuple is the reliable group marker.
      if (!id || !name) continue;
      groups.set(String(id), { id: String(id), name: String(name), parentId: String(parentId || '') });
    }
  }
  return groups;
}

function xterminalEntries() {
  const hosts = [];
  const groups = xterminalGroups();
  for (const file of binaryFiles(xterminalIndex)) {
    let data;
    try { data = fs.readFileSync(file); } catch (_) { continue; }
    const hostFields = fieldValues(data, 'host');
    const usernameFields = fieldValues(data, 'username');
    const portFields = fieldValues(data, 'port');
    const passwordFields = fieldValues(data, 'password');
    for (let hostIndex = 0; hostIndex < hostFields.length; hostIndex += 1) {
      const hostField = hostFields[hostIndex];
      const host = String(hostField.value || '').trim();
      if (!host || (!net.isIP(host) && !/^[A-Za-z0-9.-]+$/.test(host))) continue;
      const nextHostIndex = hostFields[hostIndex + 1]?.index ?? hostField.index + 1400;
      const inRecord = (field) => field.index >= hostField.index && field.index < nextHostIndex;
      const username = usernameFields.find(inRecord)?.value || '';
      const port = portFields.find((field) => inRecord(field) && field.index - hostField.index < 180)?.value;
      // The string "password" also appears as the authType value. The actual
      // password field is later in the record, so use the last matching field
      // rather than the first false match.
      const password = [...passwordFields].filter(inRecord).at(-1)?.value || '';
      const groupId = [...fieldValues(data, 'groupId')]
        .filter((field) => field.index <= hostField.index && field.index >= hostField.index - 300)
        .at(-1)?.value || '';
      const title = [...fieldValues(data, 'title')]
        .filter((field) => field.index < hostField.index && field.index >= hostField.index - 300)
        .at(-1)?.value || '';
      const numericPort = Number(port);
      if (numericPort && (numericPort < 1 || numericPort > 65535)) continue;
      hosts.push({
        host,
        username: /^[A-Za-z0-9._@-]{0,64}$/.test(username) ? username : '',
        port: Number.isInteger(numericPort) && numericPort > 0 ? numericPort : 22,
        password: typeof password === 'string' ? password : '',
        title: String(title || '').trim(),
        groupId: String(groupId || '').trim(),
        group: groups.get(String(groupId || '').trim())?.name || '',
        source: 'xterminal',
      });
    }
  }
  const unique = new Map();
  for (const item of hosts) unique.set(`${item.username}@${item.host}:${item.port}`, item);
  return [...unique.values()];
}

function kubeEntries() {
  const configPath = process.env.KUBECONFIG || defaultKubeconfig;
  if (!fs.existsSync(defaultKubeconfig) && !process.env.KUBECONFIG) return { entries: [], reason: '未找到 ~/.kube/config' };
  try {
    const env = { ...process.env };
    const args = ['config', 'view', '--output=json'];
    if (process.env.KUBECONFIG) env.KUBECONFIG = process.env.KUBECONFIG;
    else args.push('--kubeconfig', defaultKubeconfig);
    const parsed = JSON.parse(execFileSync('kubectl', args, { env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
    const current = String(parsed['current-context'] || '');
    const entries = (parsed.contexts || []).map((item) => {
      const name = String(item.name || '').trim();
      const context = item.context || {};
      return {
        id: stableId('import-k8s', name),
        name: `K8s · ${name}`,
        group: 'Kubernetes · 本机',
        kind: 'k8s',
        mode: 'kubectl',
        context: name,
        namespace: context.namespace || 'default',
        kubeconfig: configPath,
        command: '/bin/sh',
        favorite: name === current,
        importedFrom: ['kubeconfig'],
      };
    }).filter((item) => item.context);
    return { entries, reason: '' };
  } catch (error) {
    return { entries: [], reason: `kubectl 读取失败：${error.message}` };
  }
}

function mergeShellEntries(zsh, xterminal) {
  const merged = new Map();
  for (const item of [...zsh, ...xterminal]) {
    const key = `${item.username}@${item.host}:${item.port}`;
    const current = merged.get(key) || { ...item, sources: new Set() };
    current.sources.add(item.source);
    if (!current.username && item.username) current.username = item.username;
    if (item.password) current.password = item.password;
    if (item.source === 'xterminal') {
      current.group = item.group || current.group || '';
      current.title = item.title || current.title || '';
    }
    merged.set(key, current);
  }
  return [...merged.values()].map((item) => {
    const sources = [...item.sources].sort();
    const sourceLabel = sources.join(' + ');
    const name = item.title || (item.username ? `${item.username}@${item.host}` : item.host);
    const group = item.group || `自动导入 · ${sourceLabel}`;
    return {
      id: stableId('import-ssh', `${item.username}@${item.host}:${item.port}`),
      name,
      group,
      kind: 'shell',
      mode: 'ssh',
      host: item.host,
      port: item.port,
      username: item.username,
      authType: 'password',
      transferProtocol: 'sftp',
      favorite: false,
      customCommands: [],
      importedFrom: sources,
      needsReview: !item.username || (!item.password && !sources.includes('zsh')),
      importedPassword: item.password || '',
    };
  });
}

function run() {
  const password = process.env.LINKDOCK_IMPORT_PASSWORD;
  if (!password) throw new Error('请通过 LINKDOCK_IMPORT_PASSWORD 提供统一密码');
  const zsh = zshEntries();
  const xterminal = xterminalEntries();
  const shell = mergeShellEntries(zsh, xterminal);
  const kube = kubeEntries();
  const store = new Store();
  // Reconciliation for an earlier import that could not recover a username:
  // once Xterminal provides the real username, remove the stale generated
  // record with the same host and port instead of showing the machine twice.
  const importedProfiles = store.listProfiles();
  for (const existing of importedProfiles) {
    if (!existing.id?.startsWith('import-ssh-')) continue;
    if (!Array.isArray(existing.importedFrom) || !existing.importedFrom.some((source) => ['xterminal', 'zsh'].includes(source))) continue;
    const replacement = shell.find((item) => item.host === existing.host && Number(item.port || 22) === Number(existing.port || 22));
    if (replacement && replacement.id !== existing.id) {
      store.deleteProfile(existing.id);
    }
  }
  for (const profile of shell) {
    const importedPassword = profile.importedPassword || (profile.importedFrom.includes('zsh') ? password : '');
    const input = { ...profile };
    delete input.importedPassword;
    if (importedPassword) input.password = importedPassword;
    store.saveProfile(input);
  }
  for (const profile of kube.entries) store.saveProfile(profile);
  console.log(JSON.stringify({
    importedShell: shell.length,
    importedZsh: zsh.length,
    importedXterminal: xterminal.length,
    importedKubernetes: kube.entries.length,
    kubeReason: kube.reason || undefined,
    xterminalNote: xterminal.length ? '从 IndexedDB 结构化日志迁移主机/用户/端口和可解析凭据，并在 LinkDock 中重新加密' : '未发现可解析的 Xterminal 主机记录',
  }, null, 2));
}

if (require.main === module) {
  try { run(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

module.exports = { zshEntries, xterminalEntries, kubeEntries, mergeShellEntries };

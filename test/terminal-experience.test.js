const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { AuditLog } = require('../src/audit');
const { Store } = require('../src/store');
const { InputTracker, levelTokens } = require('../public/terminal-tools');
const { InputJournal } = require('../src/terminal-buffer');
const { mint, create: appearance } = require('../public/appearance');
const { themeFor } = require('../public/terminal');

function temporary(t) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-experience-')); t.after(() => fs.rmSync(dir, { force: true, recursive: true })); return dir; }

test('recent commands persist, deduplicate, prioritize the current profile and omit secrets or uncertain input', t => {
  const dataDir = temporary(t), audit = new AuditLog({ dataDir });
  const record = (detail, id = 'A', type = 'command') => audit.record({ profile: { id, name: id, password: 'fixture-secret' }, type, status: 'submitted', detail });
  record('kubectl get pods'); record('kubectl get nodes', 'B'); record('kubectl get pods', 'B');
  record('kubectl --token abc'); record('echo fixture-secret'); record('[交互输入：含补全、历史或光标操作，未记录命令文本]');
  record('echo multi\nline'); record('ssh connection', 'A', 'connection');
  const reloaded = new AuditLog({ dataDir });
  assert.deepEqual(reloaded.recentCommands({ profileId: 'A', query: 'kubectl' }).map(x => x.command), ['kubectl get pods', 'kubectl get nodes']);
  assert.deepEqual(reloaded.recentCommands({ query: 'echo' }), []);
  reloaded.clearCommands();
  assert.deepEqual(new AuditLog({ dataDir }).recentCommands(), []);
  assert.equal(reloaded.list().total, 1);
});

test('input suggestions clear on last deletion and cannot append after unknown shell editing', () => {
  const tracker = new InputTracker();
  assert.equal(tracker.write('中文a\x7f'), '中文');
  assert.equal(tracker.write('\x7f\x7f'), '');
  tracker.write('kub'); assert.equal(tracker.write('\t'), null);
  assert.equal(tracker.write('ectl'), null);
  assert.equal(tracker.write('\r'), '');
  assert.equal(tracker.write('hello\x1b[D'), null);
  assert.equal(tracker.write('\x03'), '');
  assert.equal(tracker.write('echo sample\x15'), '');
  const records = [], journal = new InputJournal((type, detail) => records.push(detail));
  const paste = '\x1b[200~echo pasted\x1b[201~';
  assert.equal(tracker.write(paste), 'echo pasted'); journal.write(paste); journal.write('\r');
  assert.deepEqual(records, ['echo pasted']);
});

test('custom palette, opacity and terminal preferences validate atomically and survive restart', t => {
  const dir = temporary(t), store = new Store({ dataDir: dir });
  const settings = { theme: 'light', colorPreset: 'custom', customColors: { ...mint, accent: '#227744' }, terminalTheme: 'tokyo', windowOpacity: 74, recentCommandsEnabled: false, logHighlights: true };
  store.saveUiPreferences(settings);
  const reloaded = new Store({ dataDir: dir }).getSettings().ui;
  for (const [key, value] of Object.entries(settings)) assert.deepEqual(reloaded[key], value);
  for (const bad of [{ windowOpacity: 10 }, { windowOpacity: NaN }, { terminalTheme: 'missing' }, { customColors: { ...mint, background: 'url(x)' } }, { recentCommandsEnabled: 'true' }]) assert.throws(() => store.saveUiPreferences(bad));
  assert.deepEqual(store.getSettings().ui, reloaded);
  const properties = new Map(), root = { dataset: {}, style: { setProperty: (k, v) => properties.set(k, v), removeProperty: k => properties.delete(k) } };
  const media = new EventTarget(); media.matches = true;
  const themes = appearance({ root, media, save() {} }); themes.configure(settings, false);
  assert.equal(root.dataset.theme, 'light'); assert.equal(properties.get('--bg'), mint.background);
  assert.equal(themeFor('light', { ...settings, colors: mint }).background, '#1a1b26');
  assert.equal(themeFor('light', { terminalTheme: 'auto', colors: mint }).background, mint.terminalBackground);
  themes.configure({ colorPreset: 'default', theme: 'system' }, false);
  assert.equal(root.dataset.theme, 'dark'); assert.equal(properties.size, 0);
});

test('level highlighting identifies words without rewriting ANSI content or partial words', () => {
  const text = '中文 ERROR example WARN INFO DEBUG SUCCESS errors warningly';
  const tokens = levelTokens(text);
  assert.deepEqual(tokens.map(t => text.slice(t.index, t.index + t.length)), ['ERROR', 'WARN', 'INFO', 'DEBUG', 'SUCCESS']);
  assert.equal(tokens[0].color, 'red');
});

test('recent command API is owner-only, gates authentication/full-screen/unknown input, and clears only commands', async t => {
  const dir = temporary(t); process.env.LINKDOCK_DATA_DIR = dir;
  const { startServer, sessions, metrics, store, audit } = require('../src/server');
  const server = startServer({ port: 0 }); await once(server, 'listening');
  t.after(async () => { sessions.stopAll(); metrics.stopAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const api = async (route, method = 'POST', body, owner = true) => { const res = await fetch(url + route, { method, headers: { ...(owner ? server.ownerHeaders : {}), 'content-type': 'application/json' }, body: body && JSON.stringify(body) }); return { code: res.status, data: await res.json() }; };
  const profile = store.saveProfile({ name: 'Recent fixture', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir });
  const sessionId = sessions.start(profile), session = sessions.get(sessionId);
  sessions.write(sessionId, 'echo recent-safe\r');
  const query = { sessionId, query: 'echo' };
  assert.deepEqual((await api('/api/commands/recent', 'POST', query)).data.items.map(x => x.command), ['echo recent-safe']);
  assert.notEqual((await api('/api/commands/recent', 'POST', query, false)).code, 200);
  session.awaitingSecret = true; assert.deepEqual((await api('/api/commands/recent', 'POST', query)).data.items, []); session.awaitingSecret = false;
  session.journal.edited = true; assert.deepEqual((await api('/api/commands/recent', 'POST', query)).data.items, []); session.journal.reset();
  await new Promise(resolve => session.terminal.write('\x1b[?1049h', resolve));
  assert.deepEqual((await api('/api/commands/recent', 'POST', query)).data.items, []);
  await new Promise(resolve => session.terminal.write('\x1b[?1049l', resolve));
  store.saveUiPreferences({ recentCommandsEnabled: false }); assert.deepEqual((await api('/api/commands/recent', 'POST', query)).data.items, []);
  assert.equal((await api('/api/commands/recent', 'DELETE')).code, 200); assert.equal(audit.list({ type: 'command' }).total, 0); assert.ok(audit.list({ type: 'connection' }).total > 0);
});

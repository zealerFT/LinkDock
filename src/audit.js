const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function redact(value, profile = {}) {
  let text = String(value ?? '');
  for (const key of ['password', 'privateKeyPassphrase', 'apiKey', 'token']) {
    if (profile[key]) {
      text = text.split(String(profile[key])).join('[已隐藏]');
      text = text.split(encodeURIComponent(String(profile[key]))).join('[已隐藏]');
    }
  }
  return text
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, '[私钥已隐藏]')
    .replace(/(https?:\/\/|ftp:\/\/)([^\s/@]+):([^\s/@]+)@/gi, '$1$2:[已隐藏]@')
    .replace(/(authorization\s*:\s*(?:bearer|basic)\s+)[^\s'";]+/gi, '$1[已隐藏]')
    .replace(/((?:[\w-]*(?:password|passwd|token|secret|api[_-]?key)[\w-]*|--password|--token)(?:\s*[:=]\s*|\s+))(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)/gi, '$1[已隐藏]')
    .replace(/((?:^|\s)(?:-p|-u|--user)\s*)(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)/g, '$1[已隐藏]')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .slice(0, 12000);
}

class AuditLog {
  constructor({ dataDir, maxEntries = 10000, maxBytes = 16 * 1024 * 1024, retentionDays = 30 }) {
    this.file = path.join(dataDir, 'audit.jsonl');
    this.maxEntries = maxEntries;
    this.maxBytes = maxBytes;
    this.retentionDays = retentionDays;
    this.entries = [];
    this.bytes = 0;
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    try {
      for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
        try { const entry = JSON.parse(line); if (entry.id && entry.at && entry.type) this.entries.push(entry); } catch (_) {}
      }
      this.compact();
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  compact() {
    const since = Date.now() - this.retentionDays * 86400000;
    this.entries = this.entries.filter(e => Date.parse(e.at) >= since).slice(-this.maxEntries);
    let lines = this.entries.map(entry => `${JSON.stringify(entry)}\n`);
    let size = lines.reduce((sum, line) => sum + Buffer.byteLength(line), 0);
    while (size > this.maxBytes && lines.length) { size -= Buffer.byteLength(lines.shift()); this.entries.shift(); }
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, lines.join(''), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    this.bytes = size;
  }

  record({ type, status, profile = {}, sessionId = '', detail = '', operationId = '' }) {
    const entry = {
      id: crypto.randomUUID(), at: new Date().toISOString(), type, status,
      profileId: String(profile.id || ''), profileName: redact(profile.name || '未命名连接', profile),
      target: redact(profile.kind === 'k8s'
        ? [profile.context || '默认 context', profile.namespace || 'default', profile.pod].filter(Boolean).join(' / ')
        : profile.mode === 'local' ? 'localhost' : `${profile.username || ''}@${profile.host || ''}:${profile.port || 22}`, profile),
      sessionId, operationId, detail: redact(detail, profile),
    };
    const line = `${JSON.stringify(entry)}\n`;
    fs.appendFileSync(this.file, line, { mode: 0o600 });
    this.entries.push(entry);
    this.bytes += Buffer.byteLength(line);
    if (this.entries.length > this.maxEntries || this.bytes > this.maxBytes || Date.parse(this.entries[0].at) < Date.now() - this.retentionDays * 86400000) this.compact();
    return entry;
  }

  list({ profileId = '', sessionId = '', type = '', query = '', since = '', before = '', limit = 100 } = {}) {
    const lower = String(query).toLowerCase();
    const filtered = this.entries.filter(entry => (!profileId || entry.profileId === profileId)
      && (!sessionId || entry.sessionId === sessionId) && (!type || entry.type === type) && (!since || entry.at >= since)
      && (!lower || [entry.detail, entry.profileName, entry.target, entry.sessionId].join(' ').toLowerCase().includes(lower)));
    const cursor = before ? filtered.findIndex(entry => entry.id === before) : filtered.length;
    const end = cursor < 0 ? filtered.length : cursor;
    const size = Math.max(1, Math.min(Number(limit) || 100, this.maxEntries));
    const start = Math.max(0, end - size);
    const items = filtered.slice(start, end).reverse();
    return { items, total: filtered.length, nextCursor: start > 0 ? items.at(-1).id : null, retentionDays: this.retentionDays, maxEntries: this.maxEntries };
  }

  clear(profileId = '') {
    this.entries = profileId ? this.entries.filter(entry => entry.profileId !== profileId) : [];
    this.compact();
  }

  recentCommands({ profileId = '', query = '', limit = 6 } = {}) {
    const prefix = String(query).slice(0, 8192), seen = new Set(), matching = [], other = [];
    const since = Date.now() - this.retentionDays * 86400000;
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i], command = entry.detail;
      if (entry.type !== 'command' || entry.status !== 'submitted' || Date.parse(entry.at) < since
        || typeof command !== 'string' || !command || command.length > 8192 || /[\r\n\x00-\x1f\x7f]/.test(command)
        || !command.startsWith(prefix) || (prefix && command === prefix)
        || /\[(?:已隐藏|私钥已隐藏|交互输入)/.test(command) || redact(command) !== command) continue;
      (entry.profileId === profileId ? matching : other).push(entry);
    }
    const items = [];
    for (const entry of [...matching, ...other]) {
      if (seen.has(entry.detail)) continue;
      seen.add(entry.detail);
      items.push({ command: entry.detail, profileName: entry.profileName, sameProfile: entry.profileId === profileId, at: entry.at });
      if (items.length >= Math.min(20, Math.max(1, Number(limit) || 6))) break;
    }
    return items;
  }

  clearCommands() {
    this.entries = this.entries.filter(entry => entry.type !== 'command');
    this.compact();
  }
}

module.exports = { AuditLog, redact };

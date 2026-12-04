const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-terminal-ui-'));
process.env.LINKDOCK_DATA_DIR = dir;
const { store, startServer, sessions, metrics, audit } = require('../../src/server');
const first = store.listProfiles()[0];
store.saveProfile({ name: '终端验证 A', group: '体验验证', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'fixture> ' } }, first.id);
store.saveProfile({ name: '终端验证 B', group: '体验验证', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'fixture> ' } });
store.saveUiPreferences({ aiDockMinimized: true });
const server = startServer({ port: 0 });
server.once('listening', () => console.log(server.ownerUrl()));
readline.createInterface({ input: process.stdin }).on('line', async line => {
  if (line === 'inspect') console.log(JSON.stringify({ sessions: [...sessions.sessions.values()].map(s => ({ id: s.id, profile: s.profile.name, status: s.status })), commands: audit.list({ type: 'command' }).items.map(e => e.detail), ui: store.getSettings().ui }));
  if (line === 'quit') { sessions.stopAll(); metrics.stopAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }
});

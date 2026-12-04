// Manual UI fixture, isolated from ~/.linkdock. stdin: request / inspect / quit.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-agent-ui-'));
process.env.LINKDOCK_DATA_DIR = dir;
const { startServer, store, sessions, metrics } = require('../../src/server');
store.saveProfile({ name: 'Agent UI 本机测试', group: 'Agent 测试', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'TEST> ' } });
store.saveUiPreferences({ aiDockMinimized: true, sidebarCollapsed: false });
const server = startServer({ port: 0 });
server.once('listening', () => console.log(JSON.stringify({ url: server.ownerUrl(), dir })));
readline.createInterface({ input: process.stdin }).on('line', line => {
  if (line === 'request') {
    const grant = [...server.agent.grants.values()].find(g => g.status === 'active');
    if (!grant) return console.log('No shared tab yet');
    try { console.log(server.agent.enqueue(grant, 'command', { requestKey: `ui-command-${Date.now()}`, reason: '验证本机 Agent 审批流程', command: "printf 'agent-ui-approved\\n' > approval.txt" })); }
    catch (error) { console.log(error.message); }
  }
  if (line === 'inspect') console.log(JSON.stringify({ requests: server.agent.state().requests.map(r => ({ id: r.id, status: r.status })),
    file: fs.existsSync(path.join(dir, 'approval.txt')) ? fs.readFileSync(path.join(dir, 'approval.txt'), 'utf8') : null,
    sessions: [...sessions.sessions.values()].map(s => ({ id: s.id, status: s.status, journal: { line: s.journal.line, edited: s.journal.edited, escape: s.journal.escape } })), activeGrants: [...server.agent.grants.values()].filter(g => g.status === 'active').length }));
  if (line === 'quit') { server.agent.dispose(); metrics.stopAll(); sessions.stopAll(); server.closeAllConnections(); server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); process.exit(0); }); }
});

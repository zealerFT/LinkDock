// Run with the packaged Electron executable and ELECTRON_RUN_AS_NODE=1.
// argv[2] is the packaged Contents/Resources/app directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRequire } = require('node:module');
const { once } = require('node:events');
const root = path.resolve(process.argv[2]);
const bundleRequire = createRequire(path.join(root, 'package.json'));
const { Client } = bundleRequire('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = bundleRequire('@modelcontextprotocol/sdk/client/stdio.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-packaged-agent-'));
process.env.LINKDOCK_DATA_DIR = dir;
async function until(check) {
  const end = Date.now() + 5000;
  while (!check()) { if (Date.now() > end) throw new Error('Packaged PTY timed out'); await new Promise(resolve => setTimeout(resolve, 20)); }
}
async function run() {
  const { startServer, sessions, store, metrics } = bundleRequire('./src/server');
  const server = startServer({ port: 0 }); await once(server, 'listening');
  let client;
  try {
    const profile = store.saveProfile({ kind: 'shell', mode: 'local', name: 'Packaged smoke', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'PACKAGED> ' } });
    const id = sessions.start(store.getProfile(profile.id));
    await until(() => sessions.get(id).history.map(e => e.text || '').join('').includes('PACKAGED>'));
    const grant = server.agent.issue(id, { mode: 'confirm', ttlMinutes: 15 }, server.address().port);
    const config = Object.values(grant.config.mcpServers)[0];
    assert.equal(config.command, process.execPath);
    assert.equal(config.args[0], path.join(root, 'src/agent-mcp.js'));
    // Deliberately remove all user Node installations from PATH.
    config.env.PATH = '/usr/bin:/bin';
    const transport = new StdioClientTransport({ ...config, stderr: 'pipe' });
    client = new Client({ name: 'packaged-fixture', version: '1.0.0' });
    await client.connect(transport);
    assert.equal((await client.listTools()).tools.length, 9);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.equal(Boolean(result.isError), false, result.content[0].text);
      return JSON.parse(result.content[0].text);
    };
    assert.equal((await call('get_session')).sessionId, id);
    const req = await call('request_command', { requestKey: 'packaged-once', reason: '打包验证', command: "printf 'packaged-agent-ok\\n' > result.txt" });
    assert.equal(req.status, 'pending'); assert.equal(fs.existsSync(path.join(dir, 'result.txt')), false);
    const prepared = await server.agent.prepare(req.id);
    server.agent.resolve(req.id, { decision: 'approve', promptReady: true, review: prepared.review });
    await until(() => fs.existsSync(path.join(dir, 'result.txt')));
    assert.equal(fs.readFileSync(path.join(dir, 'result.txt'), 'utf8'), 'packaged-agent-ok\n');
    assert.equal((await call('get_request', { requestId: req.id })).status, 'submitted');
    assert.equal(sessions.sessions.size, 1);
    console.log(JSON.stringify({ ok: true, runtime: process.versions.electron, arch: process.arch, tools: 9, reusedPty: true, approvalVerified: true, systemNodeRequired: false }));
  } finally {
    if (client) await client.close();
    server.agent.dispose(); metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
run().catch(error => { console.error(error.message); process.exitCode = 1; });

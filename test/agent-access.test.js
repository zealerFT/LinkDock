const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

async function until(check) {
  const end = Date.now() + 5000;
  while (!await check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for PTY');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('Agent sharing uses the existing PTY with scoped credentials, approval and real MCP transport', { timeout: 40_000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-agent-'));
  process.env.LINKDOCK_DATA_DIR = dir;
  const { startServer, sessions, metrics, store, audit } = require('../src/server');
  const server = startServer({ port: 0 }); await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    server.agent.dispose(); metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (route, method = 'GET', body, headers = server.ownerHeaders) => {
    const res = await fetch(origin + route, { method, headers: { ...headers, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { code: res.status, body: await res.json() };
  };
  const owner = async (route, method = 'GET', body) => {
    const result = await call(route, method, body); assert.ok(result.code < 300, JSON.stringify(result)); return result.body;
  };
  const tool = (grant, name, args = {}) => call('/agent/call', 'POST', { name, arguments: args }, { authorization: `Bearer ${grant.token}` });
  const okTool = async (grant, name, args) => { const result = await tool(grant, name, args); assert.equal(result.code, 200, JSON.stringify(result)); return result.body; };
  const issue = async (id, mode = 'confirm') => {
    const result = await owner('/api/agent/grants', 'POST', { sessionId: id, mode, ttlMinutes: 60, label: `Fixture ${id}` });
    return { ...result, token: Object.values(result.config.mcpServers)[0].env.LINKDOCK_AGENT_TOKEN };
  };
  const command = (grant, key, text) => okTool(grant, 'request_command', { requestKey: key, reason: 'fixture command', command: text });
  const prepare = id => owner(`/api/agent/requests/${id}/prepare`, 'POST');
  const approve = async id => {
    const { review } = await prepare(id);
    return owner(`/api/agent/requests/${id}/resolve`, 'POST', { decision: 'approve', review, promptReady: true });
  };
  const profile = store.saveProfile({ name: 'Agent fixture', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false,
    cwd: dir, password: 'fixture-private-password', env: { PS1: 'AGENT_TEST> ' } });
  const outputText = id => sessions.get(id).history.map(event => event.text || '').join('');
  const open = async () => {
    const result = await owner('/api/sessions', 'POST', { profileId: profile.id, cols: 100, rows: 30 });
    await until(() => outputText(result.sessionId).includes('AGENT_TEST>'));
    return result.sessionId;
  };
  const a = await open(), b = await open();
  fs.mkdirSync(path.join(dir, 'work'));
  await owner(`/api/sessions/${a}`, 'POST', { data: `cd work; export MCP_STATE=shared_A; printf '\\nSESSION_A_READY\\n'\r` });
  await owner(`/api/sessions/${b}`, 'POST', { data: `export MCP_STATE=private_B; printf '\\nSESSION_B_READY\\n'\r` });
  await until(() => outputText(a).includes('\r\nSESSION_A_READY\r\n') && outputText(b).includes('\r\nSESSION_B_READY\r\n'));
  const grantA = await issue(a), grantB = await issue(b, 'read');

  await t.test('owner APIs cannot be bypassed by scoped tokens, cookies, cross-origin requests or DNS rebinding', async () => {
    for (const route of ['/api/settings', '/api/profiles', '/api/agent/state', `/api/sessions/${b}`]) {
      assert.equal((await call(route, 'GET', undefined, {})).code, 401);
      assert.equal((await call(route, 'GET', undefined, { authorization: `Bearer ${grantA.token}` })).code, 401);
    }
    assert.equal((await call(`/api/sessions/${a}`, 'POST', { data: 'bypass\r' }, { authorization: `Bearer ${grantA.token}` })).code, 401);
    assert.equal((await call('/agent/call', 'POST', { name: 'get_session' }, { authorization: `Bearer ${grantA.token}`, origin: origin })).code, 403);
    assert.equal((await call('/api/settings', 'GET', undefined, { ...server.ownerHeaders, origin: 'https://evil.invalid' })).code, 403);
    const hostStatus = await new Promise(resolve => {
      const req = http.get(origin + '/api/settings', { headers: { ...server.ownerHeaders, host: 'evil.invalid' } }, res => { res.resume(); resolve(res.statusCode); }); req.on('error', () => resolve(0));
    });
    assert.equal(hostStatus, 403);
    const login = server.ownerUrl();
    const bootstrap = await fetch(login, { redirect: 'manual' });
    assert.equal(bootstrap.status, 303);
    const cookie = bootstrap.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly; SameSite=Strict/);
    assert.equal((await call('/api/settings', 'GET', undefined, { cookie: cookie.split(';')[0] })).code, 200);
    assert.equal((await fetch(login, { redirect: 'manual', headers: { cookie: cookie.split(';')[0] } })).status, 303);
    assert.equal((await fetch(login, { redirect: 'manual' })).status, 401);
  });

  await t.test('same-profile tabs, output and audit stay isolated and metrics never open another SSH connection', async () => {
    assert.equal((await okTool(grantA, 'get_session')).sessionId, a);
    const screen = await okTool(grantA, 'read_screen', { scrollback: true, lines: 200 });
    assert.match(screen.text, /SESSION_A_READY/); assert.doesNotMatch(screen.text, /SESSION_B_READY|fixture-private-password/);
    assert.notEqual((await tool(grantA, 'read_screen', { sessionId: b })).code, 200);
    const logs = await okTool(grantA, 'read_audit');
    assert.ok(logs.items.length); assert.ok(logs.items.every(e => e.sessionId === a));
    const count = metrics.jobs.size;
    assert.equal((await okTool(grantA, 'get_metrics')).available, false); assert.equal(metrics.jobs.size, count);
    assert.equal((await tool(grantB, 'request_command', { requestKey: 'forbidden', reason: 'test', command: 'pwd' })).code, 403);
    assert.doesNotMatch(JSON.stringify(await okTool(grantA, 'get_session')), /fixture-private-password|privateKey|password/);
    assert.doesNotMatch(fs.readFileSync(audit.file, 'utf8'), new RegExp(grantA.token));
  });

  await t.test('approval submits once into existing cwd/environment and blocks concurrent typing', async () => {
    const text = `printf '%s\\n' "$MCP_STATE" >> result.txt; pwd`;
    const pending = await command(grantA, 'cmd-once', text);
    assert.equal(pending.status, 'pending'); assert.equal(fs.existsSync(path.join(dir, 'work/result.txt')), false);
    assert.equal((await command(grantA, 'cmd-once', text)).id, pending.id);
    assert.equal((await tool(grantA, 'request_command', { requestKey: 'cmd-once', reason: 'fixture command', command: 'pwd' })).code, 400);
    assert.equal((await call(`/api/agent/requests/${pending.id}/resolve`, 'POST', { decision: 'approve', promptReady: true })).code, 409);
    const prepared = await prepare(pending.id);
    assert.equal((await call(`/api/sessions/${a}`, 'POST', { data: 'unexpected' })).code, 409);
    assert.equal((await call(`/api/agent/requests/${pending.id}/resolve`, 'POST', { decision: 'approve', review: prepared.review })).code, 409);
    const body = { decision: 'approve', review: prepared.review, promptReady: true };
    const first = await owner(`/api/agent/requests/${pending.id}/resolve`, 'POST', body);
    const second = await owner(`/api/agent/requests/${pending.id}/resolve`, 'POST', body);
    assert.equal(first.request.status, 'submitted'); assert.deepEqual(second.request, first.request);
    assert.equal((await command(grantA, 'cmd-once', text)).status, 'submitted');
    await until(() => fs.existsSync(path.join(dir, 'work/result.txt')));
    assert.equal(fs.readFileSync(path.join(dir, 'work/result.txt'), 'utf8'), 'shared_A\n');
    assert.equal(fs.existsSync(path.join(dir, 'result.txt')), false);
    assert.equal(sessions.get(a).agentHold, null);
    const output = await okTool(grantA, 'read_output', { after: first.request.result.outputCursor });
    assert.ok(output.nextCursor > first.request.result.outputCursor);
    assert.equal(sessions.sessions.size, 2);
  });

  await t.test('deny, expiry, output changes, partial input, authentication and full-screen mode cannot accidentally execute', async () => {
    const denied = await command(grantA, 'deny', 'touch denied.txt');
    assert.equal((await owner(`/api/agent/requests/${denied.id}/resolve`, 'POST', { decision: 'deny' })).request.status, 'denied');
    assert.equal((await approve(denied.id).catch(() => ({ denied: true }))).denied, true);
    assert.equal(fs.existsSync(path.join(dir, 'work/denied.txt')), false);
    const expired = await command(grantA, 'expire', 'pwd');
    server.agent.requests.get(expired.id).expiresAt = Date.now() - 1;
    assert.equal((await okTool(grantA, 'get_request', { requestId: expired.id })).status, 'expired');
    const changed = await command(grantA, 'change', 'pwd'), prepared = await prepare(changed.id);
    sessions.emit(sessions.get(a), { type: 'output', stream: 'stdout', text: '\r\nfixture background changed\r\n' });
    assert.equal((await call(`/api/agent/requests/${changed.id}/resolve`, 'POST', { decision: 'approve', promptReady: true, review: prepared.review })).code, 409);
    assert.equal(sessions.get(a).agentHold, null);
    await owner(`/api/agent/requests/${changed.id}/resolve`, 'POST', { decision: 'deny' });
    // An output event during the asynchronous headless flush must not give
    // the preview a later sequence than the content it actually observed.
    const snapshotGrant = server.agent.grants.get(grantA.grant.id), oldSeq = sessions.get(a).sequence;
    const snapshotPromise = server.agent.screen(snapshotGrant);
    sessions.emit(sessions.get(a), { type: 'output', stream: 'stdout', text: '\r\nlate fixture output\r\n' });
    assert.equal((await snapshotPromise).seq, oldSeq);
    await owner(`/api/sessions/${a}`, 'POST', { data: 'echo unfinished' });
    assert.equal((await tool(grantA, 'request_command', { requestKey: 'partial', reason: 'test', command: 'pwd' })).code, 409);
    await owner(`/api/sessions/${a}`, 'POST', { data: '\x15\r' });
    const current = sessions.get(a); current.authChallenge = { id: 'fixture-auth', prompt: 'OTP' };
    assert.equal((await tool(grantA, 'read_screen')).code, 409);
    assert.equal((await tool(grantA, 'request_interrupt', { requestKey: 'auth', reason: 'test' })).code, 409);
    current.authChallenge = null;
    sessions.emit(current, { type: 'output', stream: 'stdout', text: '\x1b[?1049h' });
    await new Promise(resolve => current.terminal.write('', resolve));
    assert.equal((await tool(grantA, 'request_command', { requestKey: 'tui', reason: 'test', command: 'pwd' })).code, 409);
    sessions.emit(current, { type: 'output', stream: 'stdout', text: '\x1b[?1049l' });
    await new Promise(resolve => current.terminal.write('', resolve));
    const interrupt = await okTool(grantA, 'request_interrupt', { requestKey: 'interrupt', reason: 'test' });
    assert.equal((await approve(interrupt.id)).request.status, 'submitted');
    assert.equal((await tool(grantA, 'request_command', { requestKey: 'multiline', reason: 'test', command: 'pwd\nwhoami' })).code, 400);
  });

  await t.test('official MCP Client initializes, discovers tools, reads this live terminal and handles revoked tokens', async () => {
    const mcp = Object.values(grantB.config.mcpServers)[0];
    const transport = new StdioClientTransport({ ...mcp, stderr: 'pipe' });
    const client = new Client({ name: 'linkdock-fixture-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const tools = await client.listTools(); assert.equal(tools.tools.length, 9);
      const result = await client.callTool({ name: 'get_session', arguments: {} });
      assert.equal(JSON.parse(result.content[0].text).sessionId, b);
      assert.match((await client.callTool({ name: 'read_screen', arguments: {} })).content[0].text, /SESSION_B_READY/);
      await owner(`/api/agent/grants/${grantB.grant.id}`, 'DELETE');
      assert.equal((await client.callTool({ name: 'get_session', arguments: {} })).isError, true);
    } finally { await client.close(); }
  });

  await t.test('disconnect/reconnect requires approval and never silently transfers the old token to a new PTY', async () => {
    await owner(`/api/sessions/${a}`, 'DELETE'); await until(() => sessions.get(a).status === 'closed');
    assert.equal((await okTool(grantA, 'get_session')).status, 'closed');
    const request = await okTool(grantA, 'request_reconnect', { requestKey: 'reconnect-once', reason: '恢复连接' });
    const result = await approve(request.id);
    assert.equal(result.request.status, 'submitted'); assert.equal(result.request.result.requiresFreshAccess, true);
    assert.notEqual(result.connection.sessionId, a);
    const repeated = await owner(`/api/agent/requests/${request.id}/resolve`, 'POST', { decision: 'approve' });
    assert.equal(repeated.connection.sessionId, result.connection.sessionId);
    assert.equal((await tool(grantA, 'read_screen')).code, 409);
    assert.equal((await okTool(grantA, 'get_session')).status, 'superseded');
    assert.equal((await okTool(grantA, 'get_request', { requestId: request.id })).status, 'submitted');
    await until(() => sessions.get(result.connection.sessionId).status === 'connected');
    const fresh = await issue(result.connection.sessionId);
    const pending = await command(fresh, 'revoke-pending', 'pwd');
    await owner(`/api/agent/sessions/${result.connection.sessionId}`, 'DELETE');
    assert.equal((await tool(fresh, 'get_session')).code, 401);
    assert.equal(server.agent.requests.get(pending.id).status, 'revoked');
    const expiring = await issue(b);
    server.agent.grants.get(expiring.grant.id).expiresAt = Date.now() - 1;
    assert.equal((await tool(expiring, 'get_session')).code, 401);
    assert.doesNotMatch(fs.readFileSync(audit.file, 'utf8'), new RegExp(expiring.token));
  });
});

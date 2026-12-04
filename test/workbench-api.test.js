const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');

test('HTTP integration: saved UI, live metrics, command audit, upload results, export and clearing', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-api-'));
  process.env.LINKDOCK_DATA_DIR = dataDir;
  const { startServer, sessions, metrics } = require('../src/server');
  const server = startServer({ host: '127.0.0.1', port: 0 });
  t.after(async () => {
    metrics.stopAll(); sessions.stopAll();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function api(route, method = 'GET', body) {
    const response = await fetch(origin + route, { method, headers: { ...server.ownerHeaders, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, value: await response.json() };
  }
  const ui = { aiDockMinimized: true, aiOrbPosition: { left: 700, top: 400 }, sidebarCollapsed: true };
  assert.equal((await api('/api/ui-preferences', 'PUT', ui)).status, 200);
  assert.deepEqual((await api('/api/settings')).value.ui, ui);
  const profile = (await api('/api/profiles', 'POST', { name: '集成测试', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false })).value.profile;
  const opened = (await api('/api/sessions', 'POST', { profileId: profile.id, cols: 102, rows: 31 })).value;
  assert.equal(opened.session.cols, 102);
  assert.equal(opened.session.rows, 31);
  assert.equal((await api(`/api/sessions/${opened.sessionId}/resize`, 'POST', { cols: 128, rows: 40 })).status, 200);
  assert.equal((await api(`/api/sessions/${opened.sessionId}`)).value.cols, 128);
  const metricsResult = await api(`/api/sessions/${opened.sessionId}/metrics`);
  assert.equal(metricsResult.status, 200);
  assert.ok(metricsResult.value.memoryTotal > 0);
  await api(`/api/sessions/${opened.sessionId}`, 'POST', { data: 'printf integration-ok\n' });
  const commands = (await api('/api/audit?type=command')).value;
  assert.equal(commands.items[0].detail, 'printf integration-ok');
  assert.equal(commands.items[0].status, 'submitted');
  assert.equal(commands.total, 1); // Background sampling is not logged as user input.
  await api(`/api/sessions/${opened.sessionId}`, 'POST', { data: 'exit\n' });
  await sessions.waitForClose(opened.sessionId, 2000);
  assert.equal((await api(`/api/sessions/${opened.sessionId}/metrics`)).status, 409);
  const failure = await api('/api/uploads', 'POST', { profileId: profile.id, fileName: 'sample.txt', remotePath: '/tmp', data: Buffer.from('sample').toString('base64') });
  assert.equal(failure.status, 500);
  assert.equal((await api('/api/audit?type=upload')).value.items[0].status, 'failed');

  // Detached SFTP uploads must not silently start another password login.
  // The live-session success/audit path is covered by remote-files.test.js.
  const remote = (await api('/api/profiles', 'POST', { name: '上传夹具', kind: 'shell', mode: 'ssh', username: 'fixture', host: 'fixture.invalid', password: 'fixture-secret', transferProtocol: 'sftp' })).value.profile;
  const detached = await api('/api/uploads', 'POST', { profileId: remote.id, fileName: 'build.zip', remotePath: '/tmp', data: Buffer.from('sample').toString('base64') });
  assert.equal(detached.status, 409);
  assert.match(detached.value.error, /请先连接 SSH/);
  await api('/api/audit', 'DELETE');
  assert.equal((await api('/api/audit')).value.total, 0);
  for (const route of ['/', '/styles.css', '/preferences.js', '/ai-context.js', '/ai-stream.js', '/app.js', '/terminal.js', '/vendor/xterm.js', '/vendor/xterm.css', '/vendor/addon-fit.js']) assert.equal((await fetch(origin + route)).status, 200);
});

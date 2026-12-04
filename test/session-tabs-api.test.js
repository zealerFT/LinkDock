const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');

async function until(check) {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for terminal events');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('two sessions for the same saved profile have independent PTYs and survive closing one session', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-tabs-api-'));
  process.env.LINKDOCK_DATA_DIR = dir;
  const { startServer, sessions, metrics, store } = require('../src/server');
  const server = startServer({ host: '127.0.0.1', port: 0 }), requests = [];
  t.after(async () => {
    requests.forEach(request => request.destroy());
    metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function api(route, method, body) {
    const response = await fetch(origin + route, { method, headers: { ...server.ownerHeaders, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.equal(response.ok, true); return response.json();
  }
  function feed(ids) {
    const events = [];
    const request = http.get(`${origin}/api/sessions/events?ids=${ids.join(',')}`, { headers: server.ownerHeaders }, response => {
      let buffer = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        buffer += chunk;
        let end;
        while ((end = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          const data = frame.split('\n').find(line => line.startsWith('data: '));
          if (data) events.push(JSON.parse(data.slice(6)));
        }
      });
    });
    request.on('error', () => {}); requests.push(request);
    return { events, request };
  }
  const ids = [];
  const profile = store.saveProfile({ name: 'Same host', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'TEST> ' } });
  for (let i = 0; i < 2; i++) {
    ids.push((await api('/api/sessions', 'POST', { profileId: profile.id, cols: 100, rows: 30 })).sessionId);
  }
  assert.notEqual(ids[0], ids[1]);
  const first = feed(ids);
  await until(() => first.events.filter(e => e.type === 'snapshot').length === 2);
  assert.ok(first.events.some(e => e.type === 'heartbeat' && Number.isFinite(e.at)));
  for (let i = 0; i < ids.length; i++) await api(`/api/sessions/${ids[i]}`, 'POST', { data: `TAB_VALUE=${i}; printf '\\nVALUE_%s\\n' "$TAB_VALUE"\r` });
  const output = (events, id) => events.filter(e => e.sessionId === id && e.type === 'output').map(e => e.data).join('');
  await until(() => ids.every((id, i) => output(first.events, id).includes(`\r\nVALUE_${i}\r\n`)));
  assert.equal(output(first.events, ids[0]).includes('\r\nVALUE_1\r\n'), false);
  assert.equal(output(first.events, ids[1]).includes('\r\nVALUE_0\r\n'), false);
  first.request.destroy();
  const second = feed([...ids, 'missing-session']);
  await until(() => second.events.filter(e => e.type === 'snapshot').length === 2);
  assert.ok(second.events.some(e => e.sessionId === 'missing-session' && e.status === 'closed'));
  assert.ok(second.events.find(e => e.sessionId === ids[0] && e.type === 'snapshot').screen.includes('VALUE_0'));
  await api(`/api/sessions/${ids[0]}`, 'DELETE');
  await until(() => second.events.some(e => e.sessionId === ids[0] && e.status === 'closed'));
  await api(`/api/sessions/${ids[1]}`, 'POST', { data: "printf '\\nSTILL_%s\\n' \"$TAB_VALUE\"\r" });
  await until(() => output(second.events, ids[1]).includes('\r\nSTILL_1\r\n'));
  assert.equal(sessions.info(ids[1]).status, 'connected');
  second.request.destroy();
  await until(() => ids.every(id => sessions.get(id).listeners.size === 0));
});

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');

test('settings API manages configurations and pins each chat to the selected endpoint and key', { timeout: 6000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-settings-api-'));
  process.env.LINKDOCK_DATA_DIR = dataDir;
  const { startServer } = require('../src/server');
  const app = startServer({ port: 0 });
  await once(app, 'listening');
  const requests = [];
  let release, arrive;
  const arrived = new Promise(resolve => { arrive = resolve; });
  const provider = http.createServer(async (req, res) => {
    let body = ''; for await (const part of req) body += part;
    const data = JSON.parse(body);
    requests.push({ path: req.url, key: req.headers.authorization, model: data.model });
    const reply = () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: data.model } }] })); };
    if (data.model === 'model-A') { release = reply; arrive(); } else reply();
  });
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  t.after(async () => {
    for (const server of [app, provider]) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${app.address().port}`;
  const target = `http://127.0.0.1:${provider.address().port}`;
  async function api(route, method = 'GET', body) {
    const response = await fetch(origin + route, { method, headers: { ...app.ownerHeaders, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, value: await response.json() };
  }
  const first = (await api('/api/settings')).value.activeAiProfileId;
  await api(`/api/ai/profiles/${first}`, 'PUT', { name: 'A', provider: 'custom', model: 'model-A', baseUrl: target + '/a', apiKey: 'fixture-A' });
  const second = (await api('/api/ai/profiles', 'POST', { name: 'B', provider: 'custom', model: 'model-B', baseUrl: target + '/b', apiKey: 'fixture-B' })).value.savedProfileId;
  const pending = api('/api/ai/chat', 'POST', { profileId: first, messages: [{ role: 'user', content: 'test' }], baseUrl: target + '/wrong', apiKey: 'wrong', model: 'wrong' });
  await arrived;
  await api('/api/settings', 'PUT', { activeAiProfileId: second });
  release();
  assert.equal((await pending).value.text, 'model-A');
  assert.deepEqual(requests[0], { path: '/a/chat/completions', key: 'Bearer fixture-A', model: 'model-A' });
  assert.equal((await api('/api/ai/chat', 'POST', { profileId: second, messages: [{ role: 'user', content: 'test' }] })).value.text, 'model-B');
  assert.deepEqual(requests[1], { path: '/b/chat/completions', key: 'Bearer fixture-B', model: 'model-B' });
  await api('/api/ui-preferences', 'PUT', { theme: 'light' });
  const settings = (await api('/api/settings')).value;
  assert.equal(settings.aiProfiles.length, 2);
  assert.equal(settings.ai.id, second);
  assert.equal(settings.ui.theme, 'light');
  assert.equal(JSON.stringify(settings).includes('fixture-'), false);
  for (const config of settings.aiProfiles) { assert.equal(config.apiKey, ''); assert.equal(config.hasApiKey, true); }
  const deleted = (await api(`/api/ai/profiles/${second}`, 'DELETE')).value;
  assert.equal(deleted.activeAiProfileId, first);
  assert.equal((await api('/api/ai/chat', 'POST', { profileId: second, messages: [{ role: 'user', content: 'test' }] })).status, 500);
  for (const route of ['/', '/appearance.js', '/ai-context.js']) assert.equal((await fetch(origin + route)).status, 200);
});

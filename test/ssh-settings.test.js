const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { Store } = require('../src/store');
const { SSH_DEFAULTS, resolveSshSettings } = require('../src/ssh-settings');

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-ssh-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SSH settings default for old stores, survive restart and preserve AI and appearance settings', t => {
  const dataDir = temporary(t), store = new Store({ dataDir });
  const original = fs.readFileSync(store.settingsPath, 'utf8');
  assert.deepEqual(store.getSettings().ssh, SSH_DEFAULTS);
  assert.equal(fs.readFileSync(store.settingsPath, 'utf8'), original, 'reading defaults does not rewrite old settings');
  store.saveSettings({ ai: { apiKey: 'fixture-key', model: 'keep-model' }, ui: { theme: 'light' } });
  store.saveSettings({ ssh: { serverAliveInterval: 8, serverAliveCountMax: 5 } });
  const restarted = new Store({ dataDir });
  assert.deepEqual(restarted.getSshSettings(), { ...SSH_DEFAULTS, serverAliveInterval: 8, serverAliveCountMax: 5 });
  assert.equal(restarted.getAiSettings().apiKey, 'fixture-key');
  assert.equal(restarted.getAiSettings().model, 'keep-model');
  assert.equal(restarted.getSettings().ui.theme, 'light');
  restarted.saveSettings({ ssh: { serverAliveInterval: 0 } });
  restarted.saveUiPreferences({ sidebarCollapsed: true });
  assert.deepEqual(new Store({ dataDir }).getSshSettings(), { ...SSH_DEFAULTS, serverAliveInterval: 0, serverAliveCountMax: 5 });
});

test('invalid SSH values reject the entire save without changing persisted settings', t => {
  const store = new Store({ dataDir: temporary(t) });
  store.saveSettings({ ssh: { serverAliveInterval: 30, serverAliveCountMax: 2 } });
  const original = fs.readFileSync(store.settingsPath, 'utf8');
  for (const ssh of [null, [], '15', { serverAliveInterval: -1 }, { serverAliveInterval: 3601 }, { serverAliveInterval: 1.5 }, { serverAliveInterval: '15' }, { serverAliveInterval: false }, { serverAliveCountMax: 0 }, { serverAliveCountMax: 101 }]) {
    assert.throws(() => store.saveSettings({ ssh, ui: { theme: 'light' } }));
    assert.equal(fs.readFileSync(store.settingsPath, 'utf8'), original);
  }
});

test('saved settings reach new SSH sessions and connection tests without modifying existing sessions', { timeout: 6000 }, async t => {
  const dataDir = temporary(t);
  process.env.LINKDOCK_DATA_DIR = dataDir;
  const bin = path.join(dataDir, 'bin'); fs.mkdirSync(bin);
  // Capture the actual spawn specification without contacting an external host.
  fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nfor arg do last="$arg"; done\nif [ "$last" = true ]; then exit 0; fi\nexec /bin/cat\n', { mode: 0o700 });
  const { startServer, store, sessions, metrics } = require('../src/server');
  const server = startServer({ port: 0 });
  t.after(async () => {
    metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function api(route, method = 'GET', body) {
    const response = await fetch(origin + route, { method, headers: { ...server.ownerHeaders, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.equal(response.ok, true);
    return response.json();
  }
  assert.deepEqual((await api('/api/settings')).ssh, SSH_DEFAULTS);
  await api('/api/settings', 'PUT', { ssh: { serverAliveInterval: 7, serverAliveCountMax: 4 } });
  const profile = store.saveProfile({ name: 'Settings fixture', kind: 'shell', mode: 'ssh', username: 'fixture', host: 'fixture.invalid', env: { PATH: bin } });
  store.saveProfile({ password: 'duplicate-api-fixture' }, profile.id);
  const duplicate = await api(`/api/profiles/${profile.id}/duplicate`, 'POST', { name: 'Customer copy', host: 'copy.invalid' });
  assert.notEqual(duplicate.profile.id, profile.id); assert.equal(duplicate.profile.hasPassword, true);
  assert.equal(duplicate.profile.password, undefined); assert.equal(store.getProfile(duplicate.profile.id).password, 'duplicate-api-fixture');
  assert.equal(store.getProfile(profile.id).host, 'fixture.invalid');
  const first = (await api('/api/sessions', 'POST', { profileId: profile.id })).sessionId;
  const firstProcess = sessions.get(first).child;
  function check(id, interval, count) {
    const args = sessions.get(id).spec.args;
    assert.ok(args.includes(`ServerAliveInterval=${interval}`), args.join(' '));
    assert.ok(args.includes(`ServerAliveCountMax=${count}`), args.join(' '));
  }
  check(first, 7, 4);
  await api('/api/settings', 'PUT', { ssh: { serverAliveInterval: 20, serverAliveCountMax: 2 } });
  const second = (await api('/api/sessions', 'POST', { profileId: profile.id })).sessionId;
  check(second, 20, 2); check(first, 7, 4);
  assert.equal(sessions.get(first).child, firstProcess);
  const probe = await api('/api/sessions/test', 'POST', { profileId: profile.id, profile: {} });
  assert.equal(probe.ok, true); check(probe.session.id, 20, 2);
  store.saveProfile({ sshOptions: { ServerAliveInterval: 1 } }, profile.id);
  const override = (await api('/api/sessions', 'POST', { profileId: profile.id })).sessionId;
  check(override, 1, 2);
  assert.deepEqual(new Store({ dataDir }).getSshSettings(), { ...SSH_DEFAULTS, serverAliveInterval: 20, serverAliveCountMax: 2 });
  const custom = { connectTimeout: 45, authTimeout: 300, serverAliveInterval: 60, serverAliveCountMax: 5 };
  await api(`/api/profiles/${profile.id}`, 'PUT', { sshSettings: custom });
  const third = (await api('/api/sessions', 'POST', { profileId: profile.id })).sessionId;
  check(third, 60, 5);
  assert.equal(sessions.get(third).connectTimeoutMs, 45000);
  assert.equal(sessions.get(third).authTimeoutMs, 300000);
  assert.ok(sessions.get(third).spec.args.includes('ConnectTimeout=45'));
  const customTest = await api('/api/sessions/test', 'POST', { profileId: profile.id, profile: {} });
  assert.ok(sessions.get(customTest.session.id).spec.args.includes('ConnectTimeout=45'));
  await api(`/api/profiles/${profile.id}`, 'PUT', { sshSettings: null });
  const fourth = (await api('/api/sessions', 'POST', { profileId: profile.id })).sessionId;
  check(fourth, 20, 2); check(third, 60, 5);
  assert.equal(sessions.get(fourth).connectTimeoutMs, 15000);
});

test('per-profile SSH overrides reject invalid ranges and can return to inheritance', t => {
  const store = new Store({ dataDir: temporary(t) });
  const profile = store.saveProfile({ name: 'Timeout', kind: 'shell', mode: 'ssh', host: 'fixture.invalid', username: 'fixture', sshOptions: { ConnectTimeout: 22 } });
  assert.equal(resolveSshSettings(store.getProfile(profile.id)).connectTimeout, 22);
  for (const value of [{ connectTimeout: 0 }, { connectTimeout: 601 }, { authTimeout: 9 }, { authTimeout: 3601 }]) {
    assert.throws(() => store.saveProfile({ sshSettings: value }, profile.id));
  }
  store.saveProfile({ sshSettings: null }, profile.id);
  assert.equal(resolveSshSettings(store.getProfile(profile.id), { ...SSH_DEFAULTS, connectTimeout: 30 }).connectTimeout, 30);
});

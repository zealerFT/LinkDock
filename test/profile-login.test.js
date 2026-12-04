const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { Server } = require('ssh2');
const { Store } = require('../src/store');
const { SessionManager, sshCommand } = require('../src/sessions');
const { uploadFile } = require('../src/transfers');

const remote = { name: 'Login fixture', kind: 'shell', mode: 'ssh', host: '192.0.2.20', port: 22, authType: 'password' };

test('blank SSH users are rejected before save, test, connect or upload; local and Kubernetes remain valid', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-identity-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new Store({ dataDir: dir }), manager = new SessionManager();
  t.after(() => manager.stopAll());
  for (const username of [undefined, '', '  ']) {
    const invalid = { ...remote, username };
    assert.throws(() => store.saveProfile(invalid), /SSH 登录用户/);
    assert.throws(() => manager.start(invalid), /SSH 登录用户/);
    assert.throws(() => manager.start(invalid, { test: true }), /SSH 登录用户/);
    await assert.rejects(uploadFile(invalid, Buffer.from('fixture'), 'fixture.txt'), /SSH 登录用户/);
  }
  assert.equal(manager.sessions.size, 0);
  const saved = store.saveProfile({ ...remote, username: ' root ', password: 'fixture-secret' });
  const loaded = new Store({ dataDir: dir });
  assert.equal(loaded.getProfile(saved.id).username, 'root');
  assert.ok(sshCommand(loaded.getProfile(saved.id)).args.includes('root@192.0.2.20'));
  assert.throws(() => loaded.saveProfile({ username: '' }, saved.id), /SSH 登录用户/);
  assert.equal(loaded.getProfile(saved.id).username, 'root');
  assert.equal(loaded.getProfile(saved.id).password, 'fixture-secret');
  assert.equal(loaded.saveProfile({ name: 'local', kind: 'shell', mode: 'local', username: '' }).mode, 'local');
  assert.equal(loaded.saveProfile({ name: 'kube', kind: 'k8s', mode: 'kubectl', context: 'fixture', username: '' }).context, 'fixture');
});

test('the chosen user and auth method reach OpenSSH, including SSH to localhost', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-key-config-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const keyFile = path.join(dir, 'fixture-key');
  fs.writeFileSync(keyFile, 'config-only fixture');
  for (const [authType, extra] of [['password', {}], ['key', { privateKeyPath: keyFile }], ['agent', { privateKeyPath: '/tmp/stale-key' }]]) {
    const spec = sshCommand({ ...remote, username: 'root', host: 'localhost', authType, ...extra });
    const result = spawnSync('/usr/bin/ssh', ['-G', '-F', '/dev/null', ...spec.args], { encoding: 'utf8' });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^user root$/m);
    if (authType === 'password') {
      assert.match(result.stdout, /^preferredauthentications keyboard-interactive,password$/m);
      assert.match(result.stdout, /^pubkeyauthentication (?:false|no)$/m);
    } else if (authType === 'key') {
      assert.ok(result.stdout.split('\n').includes(`identityfile ${keyFile}`));
      assert.match(result.stdout, /^identitiesonly (?:true|yes)$/m);
    } else assert.doesNotMatch(result.stdout, /stale-key/);
  }
});

test('HTTP + real OpenSSH preserve the saved user and allow correction after one rejected saved password', { timeout: 20000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-login-api-'));
  process.env.LINKDOCK_DATA_DIR = dir;
  fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const clients = new Set(), attempts = [];
  const ssh = new Server({ hostKeys: [privateKey] }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.method !== 'password') return ctx.reject(['password']);
      attempts.push({ user: ctx.username, password: ctx.password });
      if (ctx.username === 'root' && ctx.password === 'correct-fixture') ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => client.on('session', accept => {
      const channel = accept();
      channel.on('pty', accept => accept());
      channel.on('exec', (accept, reject, info) => {
        assert.equal(info.command, 'true');
        const stream = accept(); stream.exit(0); stream.end();
      });
      channel.on('shell', accept => accept().write('fixture-shell-ready\r\n'));
    }));
  });
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  const { startServer, store, sessions, metrics, audit } = require('../src/server');
  const server = startServer({ port: 0 });
  await once(server, 'listening');
  t.after(async () => {
    metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
    for (const client of clients) client.end();
    await Promise.all([new Promise(resolve => server.close(resolve)), new Promise(resolve => ssh.close(resolve))]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function api(route, body) {
    const response = await fetch(origin + route, { method: 'POST', headers: { ...server.ownerHeaders, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, value: await response.json() };
  }
  async function until(check) {
    const end = Date.now() + 6000;
    while (!check()) {
      if (Date.now() > end) throw new Error('Timed out waiting for local SSH fixture');
      await new Promise(resolve => setTimeout(resolve, 15));
    }
  }
  assert.equal((await api('/api/profiles', remote)).status, 400);
  assert.equal((await api('/api/sessions/test', { profile: remote })).status, 400);
  // Simulate a profile saved by an older version with no user.
  store.rawProfiles.push({ ...remote, id: 'legacy-no-user', secrets: {} });
  assert.equal((await api('/api/sessions', { profileId: 'legacy-no-user' })).status, 400);
  assert.equal(attempts.length, 0);
  const saved = await api('/api/profiles', { ...remote, host: '127.0.0.1', port: ssh.address().port, username: 'root', password: 'wrong-fixture',
    env: { PATH: dir }, sshOptions: { UserKnownHostsFile: path.join(dir, 'known_hosts'), GlobalKnownHostsFile: '/dev/null', IdentityAgent: 'none' } });
  assert.equal(saved.status, 201);
  assert.equal(saved.value.profile.username, 'root');
  assert.equal(saved.value.profile.password, undefined);
  const id = saved.value.profile.id;
  const probe = await api('/api/sessions/test', { profileId: id, profile: { password: 'correct-fixture' } });
  assert.equal(probe.value.ok, true);
  assert.match(probe.value.session.target, /root@127\.0\.0\.1/);
  assert.equal(store.getProfile(id).password, 'wrong-fixture', 'testing an unsaved password must not save it');
  const rejectedProbe = await api('/api/sessions/test', { profileId: id, profile: {} });
  assert.equal(rejectedProbe.value.ok, false);
  assert.match(rejectedProbe.value.session.reason, /请检查登录用户/);
  assert.equal(attempts.filter(a => a.password === 'wrong-fixture').length, 1);
  attempts.length = 0;
  const opened = await api('/api/sessions', { profileId: id });
  assert.equal(opened.status, 201);
  const session = sessions.get(opened.value.sessionId);
  await until(() => session.authChallenge);
  assert.equal(session.status, 'connecting');
  assert.equal(attempts.filter(a => a.password === 'wrong-fixture').length, 1, 'never retry the same rejected saved password automatically');
  sessions.authenticate(session.id, session.authChallenge.id, 'correct-fixture');
  await until(() => session.status === 'connected');
  assert.ok(attempts.every(a => a.user === 'root'));
  assert.doesNotMatch(JSON.stringify(audit.list()), /wrong-fixture|correct-fixture/);
});

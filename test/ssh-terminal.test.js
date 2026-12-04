const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const net = require('node:net');
const { spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { Server } = require('ssh2');
const { SessionManager, sshCommand } = require('../src/sessions');
const { AuditLog } = require('../src/audit');
const { MetricsManager } = require('../src/metrics');
const { createTerminalBuffer } = require('../src/terminal-buffer');
const { frames } = require('./fixtures/gateshell');

async function until(check, label, session) {
  const deadline = Date.now() + 5000;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error(`${label}: ${session?.history.map(e => e.text).join('')}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('real OpenSSH PTY: saved password + OTP + GateShell + arrows + resize + SSE reconnect', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-ssh-test-'));
  // Use the system client without reading or modifying any user's SSH config.
  fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const clients = new Set(), responses = [], requests = [];
  let received = '', stream;
  const server = new Server({ hostKeys: [privateKey], banner: 'Two-Step Vertification required\n' }, client => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
      ctx.prompt([{ prompt: 'Password:', echo: false }], passwords => {
        responses.push(passwords[0]);
        if (passwords[0] !== 'fixture-password') return ctx.reject();
        ctx.prompt([{ prompt: '(fixture) Please Input Mfa Code (SMS):', echo: false }], codes => {
          responses.push(codes[0]);
          if (codes[0] === '654321') ctx.accept(); else ctx.reject();
        });
      });
    });
    client.on('ready', () => client.on('session', accept => {
      const session = accept();
      session.on('pty', (accept, reject, info) => { requests.push(info); accept(); });
      session.on('window-change', (accept, reject, info) => { requests.push(info); accept?.(); });
      session.on('shell', accept => {
        stream = accept();
        stream.write(frames.join(''));
        stream.on('data', data => { received += data.toString('utf8'); });
      });
    }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const audit = new AuditLog({ dataDir: dir });
  const manager = new SessionManager({ audit });
  t.after(async () => {
    manager.stopAll();
    for (const client of clients) client.end();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const id = manager.start({ id: 'mfa-test', kind: 'shell', host: '127.0.0.1', port: server.address().port, username: 'fixture', password: 'fixture-password', env: { PATH: dir },
    sshOptions: { UserKnownHostsFile: path.join(dir, 'known_hosts'), GlobalKnownHostsFile: '/dev/null', PreferredAuthentications: 'keyboard-interactive', IdentityAgent: 'none' },
  }, { cols: 100, rows: 30 });
  const session = manager.get(id);
  await until(() => session.authChallenge, 'OTP challenge', session);
  assert.equal(session.status, 'connecting', 'auth banner is not a successful login');
  assert.equal(session.authChallenge.kind, 'challenge');
  const challengeId = session.authChallenge.id;
  assert.throws(() => manager.write(id, '654321\r'), /认证弹窗/);
  manager.authenticate(id, challengeId, '654321');
  await until(() => stream && session.status === 'connected', 'authenticated shell', session);
  assert.deepEqual(responses, ['fixture-password', '654321']);
  assert.equal(session.authChallenge, null);
  await assert.rejects(new MetricsManager(() => assert.fail('MFA must not start a second SSH login')).read(session), /已暂停自动采样/);
  assert.throws(() => manager.authenticate(id, challengeId, '654321'), /已过期/);
  await until(() => session.history.some(e => e.text.includes('name-desc')), 'GateShell screen', session);
  assert.equal(session.authChallenge, null, 'menu Password help is not an MFA request');
  await new Promise(resolve => session.terminal.write('', resolve));
  assert.equal(session.terminal.buffer.active.getLine(12).translateToString(true), '  No more instances');
  const input = '\x1b[B\x1b[A/instance\r\x03';
  manager.write(id, input);
  await until(() => received === input, 'raw SSH key forwarding', session);
  assert.equal(requests[0].term, 'xterm-256color');
  assert.equal(requests[0].cols, 100);
  assert.equal(requests[0].rows, 30);
  manager.resize(id, 140, 44);
  await until(() => requests.some(r => r.cols === 140 && r.rows === 44), 'SSH window-change', session);
  const snapshot = await new Promise(resolve => {
    const off = manager.subscribe(id, event => { if (event.type === 'snapshot') { off(); resolve(event); } });
  });
  const replica = createTerminalBuffer({ cols: snapshot.cols, rows: snapshot.rows });
  t.after(() => replica.terminal.dispose());
  await new Promise(resolve => replica.terminal.write(snapshot.screen, resolve));
  assert.equal(replica.terminal.buffer.active.getLine(12).translateToString(true), '  No more instances');
  assert.equal(replica.terminal.buffer.active.cursorX, session.terminal.buffer.active.cursorX);
  assert.equal(JSON.stringify(audit.list()).includes('654321'), false);
  assert.equal(JSON.stringify(audit.list()).includes('fixture-password'), false);
  const bridgeDir = session.askpassBridge.dir;
  stream.exit(0); stream.end();
  await manager.waitForClose(id, 2000);
  assert.equal(session.failed, false);
  assert.equal(fs.existsSync(bridgeDir), false);
});

test('OpenSSH applies default or saved keepalives while honoring explicit profile values', () => {
  for (const [sshOptions, defaults, interval, count] of [
    [{}, undefined, 15, 3],
    [{}, { serverAliveInterval: 9, serverAliveCountMax: 5 }, 9, 5],
    [{ serveraliveinterval: 2, ServerAliveCountMax: 4 }, { serverAliveInterval: 9, serverAliveCountMax: 5 }, 2, 4],
    [{}, { serverAliveInterval: 0, serverAliveCountMax: 3 }, 0, 3],
  ]) {
    const spec = sshCommand({ host: 'fixture.invalid', username: 'fixture', sshOptions }, defaults);
    const result = spawnSync('/usr/bin/ssh', ['-G', '-F', '/dev/null', ...spec.args], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`^serveraliveinterval ${interval}$`, 'm'));
    assert.match(result.stdout, new RegExp(`^serveralivecountmax ${count}$`, 'm'));
  }
});

test('real OpenSSH detects a silent network blackhole after idle heartbeats and can reconnect', { timeout: 18000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-ssh-heartbeat-'));
  fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const clients = new Set(), sockets = new Set(), closed = [], events = [];
  let blackhole = false, input = '';
  const server = new Server({ hostKeys: [privateKey] }, client => {
    clients.add(client); client.on('error', () => {}); client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => ctx.accept());
    client.on('ready', () => client.on('session', accept => {
      const channel = accept();
      channel.on('pty', accept => accept());
      channel.on('shell', accept => {
        const stream = accept();
        stream.on('error', () => {});
        stream.on('data', data => { input += data.toString(); stream.write(data); });
        stream.write('HEARTBEAT_READY\r\n');
      });
    }));
  });
  const proxy = net.createServer(socket => {
    const upstream = net.connect(server.address().port, '127.0.0.1');
    for (const peer of [socket, upstream]) {
      sockets.add(peer); peer.on('error', () => {}); peer.on('close', () => sockets.delete(peer));
    }
    socket.on('data', data => { if (!blackhole) upstream.write(data); });
    upstream.on('data', data => { if (!blackhole) socket.write(data); });
    socket.on('close', () => upstream.destroy()); upstream.on('close', () => socket.destroy());
  });
  const audit = new AuditLog({ dataDir: dir });
  const manager = new SessionManager({ audit, onClose: id => closed.push(id) });
  t.after(async () => {
    manager.stopAll();
    for (const socket of sockets) socket.destroy();
    for (const client of clients) client.end();
    await Promise.all([new Promise(resolve => proxy.close(resolve)), new Promise(resolve => server.close(resolve))]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  proxy.listen(0, '127.0.0.1'); await once(proxy, 'listening');
  const profile = { id: 'heartbeat', name: 'Heartbeat fixture', kind: 'shell', host: '127.0.0.1', port: proxy.address().port, username: 'fixture', env: { PATH: dir },
    sshOptions: { UserKnownHostsFile: path.join(dir, 'known_hosts'), GlobalKnownHostsFile: '/dev/null', IdentityAgent: 'none', ServerAliveInterval: 1, ServerAliveCountMax: 2 } };
  const id = manager.start(profile), session = manager.get(id);
  const off = manager.subscribe(id, event => events.push(event)); t.after(off);
  await until(() => session.status === 'connected', 'SSH connected', session);
  // Silence longer than the failure window must not disconnect a healthy peer.
  await new Promise(resolve => setTimeout(resolve, 3200));
  assert.equal(session.status, 'connected');
  assert.equal(input, '', 'heartbeats never enter the interactive shell');
  blackhole = true;
  await until(() => session.status === 'closed', 'SSH heartbeat timeout', session);
  assert.equal(session.failed, true);
  assert.match(session.failureReason, /心跳检测超时/);
  assert.ok(events.some(e => e.type === 'status' && e.status === 'closed' && e.failed));
  assert.ok(session.history.some(e => /连接已中断/.test(e.text)));
  assert.deepEqual(closed, [id]);
  assert.ok(audit.list().items.some(e => e.status === 'failed' && /心跳检测超时/.test(e.detail)));
  assert.throws(() => manager.write(id, 'must-not-send\r'), /已关闭/);
  blackhole = false;
  const newId = manager.start(profile), reopened = manager.get(newId);
  await until(() => reopened.status === 'connected', 'SSH reconnect', reopened);
  manager.write(newId, 'RECONNECTED\r');
  await until(() => input.includes('RECONNECTED\r'), 'input after reconnect', reopened);
  assert.notEqual(newId, id);
});

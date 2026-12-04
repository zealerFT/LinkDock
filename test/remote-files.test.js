const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { once } = require('node:events');
const { fixture } = require('./fixtures/sftp-server.cjs');
const { SessionManager } = require('../src/sessions');
const { RemoteFiles } = require('../src/remote-files');
const { AuditLog } = require('../src/audit');

async function until(check, label = 'condition') {
  const deadline = Date.now() + 7000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('real SFTP shares one MFA login; writes, percent, Unicode, overwrite, cancellation and terminal exit', { timeout: 35000 }, async t => {
  const remote = await fixture({ otp: true });
  const audit = new AuditLog({ dataDir: remote.dir });
  let files;
  const sessions = new SessionManager({ audit, onClose: id => files.closeSession(id) });
  files = new RemoteFiles({ sessions, audit });
  t.after(async () => { sessions.stopAll(); await remote.close(); });
  const id = sessions.start({ ...remote.profile, id: 'fixture' });
  await until(() => sessions.get(id).authChallenge, 'OTP');
  sessions.authenticate(id, sessions.get(id).authChallenge.id, '654321');
  await until(() => sessions.get(id).status === 'connected', 'SSH ready');
  sessions.get(id).profile.password = 'deliberately-invalid-after-login';
  const listing = await files.list(id);
  assert.equal(listing.path, fs.realpathSync(remote.remote));
  assert.equal(listing.entries[0].name, '上传 目录');
  assert.ok(listing.entries.some(e => e.name === '说明.txt' && e.size === 17));
  assert.equal(remote.state.connections, 1, 'SFTP must reuse the existing TCP/SSH login');
  assert.equal(remote.state.authenticated, 1);
  const destination = path.join(remote.remote, '上传 目录');
  const name = '镜像 "quoted" $文件.tgz';
  const data = Buffer.alloc(2 * 1024 * 1024 + 31); for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const job = await files.create({ sessionId: id, remotePath: destination, fileName: name, size: data.length });
  const progress = []; const off = files.subscribe(job.id, snapshot => progress.push(snapshot));
  async function* source() {
    for (let i = 0; i < data.length; i += 65536) {
      yield data.subarray(i, i + 65536); await new Promise(resolve => setTimeout(resolve, 8));
    }
  }
  const result = await files.upload(job.id, Readable.from(source())); off();
  assert.equal(result.status, 'completed', result.error);
  assert.equal(result.percent, 100); assert.equal(result.sent, data.length);
  assert.deepEqual(fs.readFileSync(path.join(destination, name)), data);
  assert.ok(progress.some(p => p.sent > 0 && p.sent < data.length), 'actual intermediate acknowledgements');
  for (let i = 1; i < progress.length; i++) assert.ok(progress[i].sent >= progress[i - 1].sent);
  assert.ok(progress.every(p => p.sent <= data.length));
  assert.equal(fs.readdirSync(destination).some(n => n.endsWith('.part')), false);
  const earlyCancel = await files.create({ sessionId: id, remotePath: destination, fileName: 'early-cancel', size: 1 });
  const starting = files.upload(earlyCancel.id, Readable.from([Buffer.from('x')]));
  files.cancel(earlyCancel.id);
  assert.equal((await starting).status, 'cancelled');
  assert.equal(fs.existsSync(path.join(destination, 'early-cancel')), false);
  await assert.rejects(files.create({ sessionId: id, remotePath: destination, fileName: name, size: 3 }), error => error.statusCode === 409);
  const replace = await files.create({ sessionId: id, remotePath: destination, fileName: name, size: 3, overwrite: true });
  assert.equal((await files.upload(replace.id, Readable.from([Buffer.from('new')]))).status, 'completed');
  assert.equal(fs.readFileSync(path.join(destination, name), 'utf8'), 'new');
  const empty = await files.create({ sessionId: id, remotePath: destination, fileName: 'empty', size: 0 });
  assert.equal((await files.upload(empty.id, Readable.from([]))).status, 'completed');
  assert.equal(fs.statSync(path.join(destination, 'empty')).size, 0);
  const cancel = await files.create({ sessionId: id, remotePath: destination, fileName: name, size: data.length, overwrite: true });
  const pending = files.upload(cancel.id, Readable.from(source()));
  await until(() => files.get(cancel.id).sent > 0, 'first upload acknowledgement');
  files.cancel(cancel.id);
  assert.equal((await pending).status, 'cancelled');
  assert.equal(fs.readFileSync(path.join(destination, name), 'utf8'), 'new', 'cancel preserves existing destination');
  assert.equal(fs.readdirSync(destination).some(n => n.endsWith('.part')), false);
  const incomplete = await files.create({ sessionId: id, remotePath: destination, fileName: 'incomplete', size: 6 });
  assert.equal((await files.upload(incomplete.id, Readable.from([Buffer.from('short')]))).status, 'failed');
  assert.equal(fs.existsSync(path.join(destination, 'incomplete')), false);
  await assert.rejects(files.list(id, path.join(destination, 'missing')), /路径不存在/);
  const locked = path.join(destination, 'read-only'); fs.mkdirSync(locked, { mode: 0o555 });
  try {
    const denied = await files.create({ sessionId: id, remotePath: locked, fileName: 'denied.txt', size: 1 });
    const deniedResult = await files.upload(denied.id, Readable.from([Buffer.from('x')]));
    assert.equal(deniedResult.status, 'failed'); assert.match(deniedResult.error, /权限/);
  } finally { fs.chmodSync(locked, 0o755); }
  sessions.write(id, 'check-terminal\r'); await until(() => remote.state.input.includes('check-terminal'), 'terminal input');
  assert.equal(remote.state.connections, 1);
  const records = audit.list({ sessionId: id, type: 'upload' }).items;
  assert.ok(records.some(r => r.status === 'completed' && r.operationId === job.id));
  assert.ok(records.some(r => r.status === 'cancelled'));
  assert.doesNotMatch(JSON.stringify(records), /fixture-password|654321/);
  sessions.write(id, 'exit\r');
  await until(() => sessions.get(id).status === 'closed', 'shell exit closes its shared file channel');
  await assert.rejects(files.list(id), /请先连接 SSH/);
});

test('HTTP file API and SSE bind to session IDs and reject detached uploads', { timeout: 25000 }, async t => {
  const remote = await fixture({ delay: 8 });
  process.env.LINKDOCK_DATA_DIR = remote.dir;
  const { startServer, store, sessions, metrics, remoteFiles } = require('../src/server');
  const server = startServer({ port: 0 }); await once(server, 'listening');
  t.after(async () => { metrics.stopAll(); sessions.stopAll(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await remote.close(); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  async function api(route, method = 'GET', body) {
    const response = await fetch(origin + route, { method, headers: { ...server.ownerHeaders, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  const profile = store.saveProfile(remote.profile);
  const ids = [];
  for (let i = 0; i < 2; i++) {
    const opened = await api('/api/sessions', 'POST', { profileId: profile.id }); ids.push(opened.body.sessionId);
    await until(() => sessions.get(ids[i]).status === 'connected');
  }
  assert.notEqual(sessions.get(ids[0]).sshControlPath, sessions.get(ids[1]).sshControlPath);
  assert.equal((await fetch(origin + `/api/sessions/${ids[0]}/files`)).status, 401);
  const listed = await api(`/api/sessions/${ids[0]}/files`); assert.equal(listed.status, 200);
  const created = await api('/api/transfers', 'POST', { sessionId: ids[0], remotePath: listed.body.path, fileName: 'http-upload.bin', size: 1024 * 1024 });
  assert.equal(created.status, 201);
  const job = created.body;
  const controller = new AbortController();
  const events = await fetch(`${origin}/api/transfers/${job.id}/events`, { headers: server.ownerHeaders, signal: controller.signal });
  const frames = [];
  const reading = (async () => { try { for await (const chunk of events.body) frames.push(Buffer.from(chunk).toString()); } catch (_) {} })();
  sessions.stop(ids[1]); await sessions.waitForClose(ids[1]);
  const uploaded = await fetch(`${origin}/api/transfers/${job.id}/content`, { method: 'POST', headers: server.ownerHeaders, body: Buffer.alloc(job.size, 71) });
  const result = await uploaded.json(); assert.equal(result.status, 'completed', result.error);
  await until(() => frames.join('').includes('"status":"completed"'));
  controller.abort(); await reading;
  assert.match(frames.join(''), /event: progress/);
  assert.equal(fs.statSync(path.join(remote.remote, 'http-upload.bin')).size, job.size);
  assert.equal(sessions.get(ids[0]).status, 'connected');
  assert.equal(remote.state.connections, 2);
  assert.equal((await api('/api/uploads', 'POST', { profileId: profile.id, fileName: 'old.txt', data: Buffer.from('x').toString('base64') })).status, 409);
  const pending = await api('/api/transfers', 'POST', { sessionId: ids[0], fileName: 'large.bin', size: 200 * 1024 * 1024 });
  assert.equal(pending.status, 201, 'no old 100 MB memory upload limit');
  assert.equal((await api(`/api/transfers/${pending.body.id}`, 'DELETE')).body.status, 'cancelled');
  const interrupted = await remoteFiles.create({ sessionId: ids[0], fileName: 'interrupted.bin', size: 1024 * 1024 });
  async function* slow() { for (let i = 0; i < 32; i++) { yield Buffer.alloc(32768, 5); await new Promise(resolve => setTimeout(resolve, 20)); } }
  const transfer = remoteFiles.upload(interrupted.id, Readable.from(slow()));
  await until(() => remoteFiles.get(interrupted.id).sent > 0);
  await api(`/api/sessions/${ids[0]}`, 'DELETE'); await sessions.waitForClose(ids[0]);
  assert.equal((await transfer).status, 'failed');
  assert.equal(fs.existsSync(path.join(remote.remote, 'interrupted.bin')), false);
  assert.equal((await api(`/api/sessions/${ids[0]}/files`)).status, 409);
  assert.equal(remoteFiles.channels.size, 0);
});

test('servers without SFTP fail the file operation while the terminal stays usable', { timeout: 25000 }, async t => {
  const remote = await fixture({ noSftp: true });
  let files;
  const sessions = new SessionManager({ onClose: id => files.closeSession(id) }); files = new RemoteFiles({ sessions });
  t.after(async () => { sessions.stopAll(); await remote.close(); });
  const id = sessions.start({ ...remote.profile, id: 'no-sftp' });
  await until(() => sessions.get(id).status === 'connected');
  await assert.rejects(files.list(id), /文件通道已关闭|SFTP 服务响应超时/);
  assert.equal(sessions.get(id).status, 'connected');
  sessions.write(id, 'still-usable\r'); await until(() => remote.state.input.includes('still-usable'));
  assert.equal(remote.state.connections, 1);
});

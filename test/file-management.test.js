const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('./fixtures/sftp-server.cjs');
const { SessionManager } = require('../src/sessions');
const { RemoteFiles } = require('../src/remote-files');
const { nativeFileActions, download, uploadDirectory } = require('../src/native-files');
const { AuditLog } = require('../src/audit');

async function until(check) {
  const end = Date.now() + 10000;
  while (!check()) { if (Date.now() > end) throw new Error('Timed out'); await new Promise(resolve => setTimeout(resolve, 15)); }
}
async function setup(t) {
  const remote = await fixture({ delay: 5 }); let files;
  const sessions = new SessionManager({ onClose: id => files.closeSession(id) });
  files = new RemoteFiles({ sessions, audit: new AuditLog({ dataDir: remote.dir }), getTransferSettings: () => ({ maxConcurrent: 1 }) });
  t.after(async () => { sessions.stopAll(); await remote.close(); });
  const id = sessions.start(remote.profile); await until(() => sessions.get(id).status === 'connected');
  const root = (await files.list(id)).path;
  const finish = async job => { await until(() => ['completed', 'cancelled', 'failed'].includes(files.get(job.id).status)); return files.view(files.get(job.id)); };
  return { remote, files, sessions, id, root, finish };
}

test('real SFTP context actions create, rename, chmod and recursively delete without following links', { timeout: 20000 }, async t => {
  const { remote, files, id, root } = await setup(t);
  const folder = (await files.operate(id, { action: 'mkdir', path: root, name: '目录 "quoted"' })).path;
  const file = (await files.operate(id, { action: 'touch', path: folder, name: '空 文件.txt' })).path;
  assert.equal(fs.statSync(file).size, 0);
  await files.operate(id, { action: 'chmod', path: file, mode: '600' }); assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const renamed = (await files.operate(id, { action: 'rename', path: file, name: '新文件.txt' })).path;
  assert.equal(fs.existsSync(file), false); assert.equal(fs.existsSync(renamed), true);
  await assert.rejects(files.operate(id, { action: 'touch', path: folder, name: '新文件.txt' }), /已存在/);
  await assert.rejects(files.operate(id, { action: 'mkdir', path: folder, name: '../escape' }), /名称无效/);
  await assert.rejects(files.operate(id, { action: 'chmod', path: renamed, mode: '888' }), /八进制/);
  await assert.rejects(files.operate(id, { action: 'delete', path: '/', recursive: true }), /根目录/);
  await assert.rejects(files.operate(id, { action: 'delete', path: folder }), /确认/);
  const outside = path.join(remote.dir, 'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'keep'), 'keep');
  fs.symlinkSync(outside, path.join(folder, 'link'));
  await files.operate(id, { action: 'delete', path: folder, recursive: true });
  assert.equal(fs.existsSync(folder), false); assert.equal(fs.readFileSync(path.join(outside, 'keep'), 'utf8'), 'keep');
  assert.ok(files.audit.list({ sessionId: id, type: 'file' }).items.some(item => item.status === 'completed'));
  assert.equal(remote.state.authenticated, 1);
});

test('native directory upload and downloads preserve nested files, empty folders, bytes, overwrite and cancellation', { timeout: 30000 }, async t => {
  const { remote, files, id, root, finish } = await setup(t);
  const source = path.join(remote.dir, '发布 目录'); fs.mkdirSync(source);
  fs.mkdirSync(path.join(source, 'empty')); fs.mkdirSync(path.join(source, 'nested'));
  const data = Buffer.alloc(2 * 1024 * 1024 + 11, 71); fs.writeFileSync(path.join(source, 'nested', '二进制.bin'), data);
  fs.writeFileSync(path.join(source, 'zero'), '');
  const dest = path.join(remote.dir, 'download-copy');
  const actions = nativeFileActions({ files, window: () => null, dialog: {
    showOpenDialog: async () => ({ canceled: false, filePaths: [source] }),
    showSaveDialog: async () => ({ canceled: false, filePath: dest }),
    showMessageBox: async () => ({ response: 1 }),
  } });
  const upload = await actions.uploadDirectory({ sessionId: id, remotePath: root });
  assert.equal((await finish(upload)).status, 'completed'); assert.equal(files.get(upload.id).sent, data.length);
  assert.deepEqual(fs.readFileSync(path.join(root, '发布 目录/nested/二进制.bin')), data);
  assert.ok(fs.statSync(path.join(root, '发布 目录/empty')).isDirectory());
  fs.writeFileSync(path.join(source, 'zero'), 'updated');
  assert.equal((await finish(await actions.uploadDirectory({ sessionId: id, remotePath: root }))).status, 'completed');
  fs.symlinkSync('nested/二进制.bin', path.join(root, '发布 目录', 'alias'));
  const job = await actions.download({ sessionId: id, remotePath: path.join(root, '发布 目录') });
  assert.equal((await finish(job)).status, 'completed', files.get(job.id).error);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'nested/二进制.bin')), data);
  assert.ok(fs.statSync(path.join(dest, 'empty')).isDirectory()); assert.equal(fs.readlinkSync(path.join(dest, 'alias')), 'nested/二进制.bin');
  const saved = path.join(remote.dir, 'existing.bin'); fs.writeFileSync(saved, 'original');
  const cancel = await download(files, id, path.join(root, '发布 目录/nested/二进制.bin'), saved);
  await until(() => files.get(cancel.id).sent > 0); files.cancel(cancel.id);
  assert.equal((await finish(cancel)).status, 'cancelled'); assert.equal(fs.readFileSync(saved, 'utf8'), 'original');
  assert.equal(fs.readdirSync(remote.dir).some(name => name.endsWith('.part')), false);
  fs.symlinkSync('/tmp', path.join(source, 'not-followed'));
  await assert.rejects(uploadDirectory(files, id, source, root), /符号链接/);
  assert.equal(remote.state.connections, 1);
});

test('directory terminal actions reuse saved credentials, keep sessions independent and reject occupied input', { timeout: 15000 }, async t => {
  const { remote, files, sessions, id, root } = await setup(t);
  const directory = path.join(root, "a 'quoted' $directory"); fs.mkdirSync(directory);
  sessions.write(id, 'partial');
  await assert.rejects(files.terminal(id, directory), /清空/);
  sessions.write(id, '\x03');
  await files.terminal(id, directory);
  await until(() => remote.state.input.includes('cd -- '));
  const opened = await files.terminal(id, directory, { newTerminal: true, cols: 91, rows: 30 });
  await until(() => sessions.get(opened.sessionId).status === 'connected');
  assert.notEqual(opened.sessionId, id); assert.equal(sessions.get(id).status, 'connected');
  assert.equal(remote.state.connections, 2); assert.equal(remote.state.authenticated, 2);
  assert.notEqual(sessions.get(opened.sessionId).sshControlPath, sessions.get(id).sshControlPath);
  assert.ok(remote.state.exec.some(command => command.includes("'\"'\"'quoted'\"'\"'") && command.includes('$directory')));
  sessions.stop(id); await until(() => sessions.get(id).status === 'closed');
  assert.equal(sessions.get(opened.sessionId).status, 'connected');
  assert.ok((await files.list(opened.sessionId)).entries.length > 0);
  sessions.write(opened.sessionId, 'exit\r'); await until(() => sessions.get(opened.sessionId).status === 'closed');
});

// Run with packaged Electron, ELECTRON_RUN_AS_NODE=1 and Resources/app as argv[2].
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createRequire } = require('node:module');
const { fixture } = require('./sftp-server.cjs');
const bundled = createRequire(path.join(path.resolve(process.argv[2]), 'package.json'));
const { SessionManager } = bundled('./src/sessions');
const { RemoteFiles } = bundled('./src/remote-files');
const { nativeFileActions } = bundled('./src/native-files');

async function until(check) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Packaged SSH timed out');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

(async () => {
  const remote = await fixture({ otp: true, delay: 5 });
  let files;
  const sessions = new SessionManager({ onClose: id => files.closeSession(id) });
  files = new RemoteFiles({ sessions });
  try {
    const id = sessions.start(remote.profile);
    await until(() => sessions.get(id).authChallenge);
    sessions.authenticate(id, sessions.get(id).authChallenge.id, '654321');
    await until(() => sessions.get(id).status === 'connected');
    const listing = await files.list(id);
    assert.ok(listing.entries.some(entry => entry.name === '上传 目录'));
    const data = Buffer.alloc(1024 * 1024, 85);
    const job = await files.create({ sessionId: id, remotePath: path.join(listing.path, '上传 目录'), fileName: '打包上传.bin', size: data.length });
    const frames = [];
    const unsubscribe = files.subscribe(job.id, frame => frames.push(frame));
    const result = await files.upload(job.id, Readable.from([data]));
    unsubscribe();
    assert.equal(result.status, 'completed', result.error);
    assert.equal(result.percent, 100);
    assert.ok(frames.some(frame => frame.sent > 0 && frame.sent < data.length));
    assert.deepEqual(fs.readFileSync(result.destination), data);
    const localFiles = ['多选 A.bin', '多选 B.bin'].map(name => { const file = path.join(remote.dir, name); fs.writeFileSync(file, data); return file; });
    const selectedActions = nativeFileActions({ files, window: () => null, dialog: {
      showOpenDialog: async (_, options) => { assert.ok(options.properties.includes('multiSelections')); return { canceled: false, filePaths: localFiles }; },
    } });
    const selected = await selectedActions.chooseFiles();
    const batch = await selectedActions.uploadFiles({ sessionId: id, remotePath: listing.path, refs: selected.files.map(file => file.ref) });
    assert.equal(batch.errors.length, 0); assert.equal(batch.jobs.length, 2);
    await until(() => batch.jobs.every(job => files.get(job.id).status === 'completed'));
    for (const file of localFiles) assert.deepEqual(fs.readFileSync(path.join(listing.path, path.basename(file))), data);
    const source = path.join(remote.dir, '文件夹上传');
    const destination = path.join(remote.dir, '文件夹下载');
    fs.mkdirSync(source); fs.mkdirSync(path.join(source, '空目录'));
    fs.writeFileSync(path.join(source, '内容.bin'), data);
    const actions = nativeFileActions({ files, window: () => null, dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [source] }),
      showSaveDialog: async () => ({ canceled: false, filePath: destination }),
    } });
    const finish = async job => {
      await until(() => ['completed', 'cancelled', 'failed'].includes(files.get(job.id).status));
      const final = files.view(files.get(job.id));
      assert.equal(final.status, 'completed', final.error); assert.equal(final.percent, 100);
      return final;
    };
    await finish(await actions.uploadDirectory({ sessionId: id, remotePath: listing.path }));
    const downloaded = await finish(await actions.download({ sessionId: id, remotePath: path.join(listing.path, '文件夹上传') }));
    assert.deepEqual(fs.readFileSync(path.join(destination, '内容.bin')), data);
    assert.ok(fs.statSync(path.join(destination, '空目录')).isDirectory());
    const renamed = await files.operate(id, { action: 'rename', path: result.destination, name: '已重命名.bin' });
    await files.operate(id, { action: 'chmod', path: renamed.path, mode: '600' });
    assert.equal(fs.statSync(renamed.path).mode & 0o777, 0o600);
    assert.equal(remote.state.connections, 1);
    assert.equal(remote.state.authenticated, 1);
    const second = await files.terminal(id, listing.path, { newTerminal: true });
    await until(() => sessions.get(second.sessionId).authChallenge);
    sessions.authenticate(second.sessionId, sessions.get(second.sessionId).authChallenge.id, '654321');
    await until(() => sessions.get(second.sessionId).status === 'connected');
    sessions.write(id, 'exit\r');
    await until(() => sessions.get(id).status === 'closed');
    assert.equal(sessions.get(second.sessionId).status, 'connected');
    assert.ok((await files.list(second.sessionId)).entries.length > 0);
    sessions.write(second.sessionId, 'exit\r');
    await until(() => sessions.get(second.sessionId).status === 'closed');
    assert.equal(files.channels.size, 0);
    console.log(JSON.stringify({ ok: true, electron: process.versions.electron, arch: process.arch, mfaLogins: remote.state.authenticated,
      fileChannelExtraLogins: 0, realSftp: true, bytes: data.length, downloadedBytes: downloaded.sent, percent: result.percent,
      multiFileQueue: true, directoryUploadDownload: true, renameAndPermissions: true, independentTerminals: true, terminalExitClosesFiles: true }));
  } finally {
    sessions.stopAll();
    await remote.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });

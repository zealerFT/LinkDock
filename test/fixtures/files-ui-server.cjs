// Isolated browser fixture: real SSH and platform SFTP, only test data.
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { fixture } = require('./sftp-server.cjs');
(async () => {
  const remote = await fixture({ delay: 35 });
  process.env.LINKDOCK_DATA_DIR = remote.dir;
  const { startServer, store, sessions, metrics, remoteFiles } = require('../../src/server');
  metrics.start = () => {}; // The fixture shell has no Linux /proc metrics.
  store.saveProfile({ ...remote.profile, name: '文件面板验证' });
  store.saveProfile({ ...remote.profile, name: '第二台测试机', group: '客户 B' });
  store.saveUiPreferences({ aiDockMinimized: true, sidebarCollapsed: false });
  const samplePath = path.join(__dirname, '.files-ui-sample.bin');
  fs.writeFileSync(samplePath, Buffer.alloc(4 * 1024 * 1024, 73));
  const secondPath = path.join(__dirname, '.files-ui-second.bin'); fs.writeFileSync(secondPath, Buffer.alloc(262144, 83));
  let release;
  if (process.env.LINKDOCK_QUEUE_FIXTURE) {
    store.saveSettings({ transfers: { maxConcurrent: 1 } });
    const held = new Promise(resolve => { release = resolve; }), transfer = remoteFiles.transferContent.bind(remoteFiles);
    remoteFiles.transferContent = async (job, input) => { if (job.fileName === '.files-ui-sample.bin') await held; return transfer(job, input); };
  }
  const server = startServer({ port: 0 });
  server.once('listening', () => console.log(JSON.stringify({ url: server.ownerUrl(), samplePath, secondPath, remote: remote.remote })));
  readline.createInterface({ input: process.stdin }).on('line', async line => {
    if (line === 'inspect') console.log(JSON.stringify({ ssh: remote.state, uploads: [...remoteFiles.jobs.values()].map(job => remoteFiles.view(job)), files: fs.readdirSync(path.join(remote.remote, '上传 目录')) }));
    if (line === 'release') release?.();
    if (line === 'quit') {
      release?.();
      metrics.stopAll(); sessions.stopAll(); server.closeAllConnections();
      await new Promise(resolve => server.close(resolve)); await remote.close();
      fs.rmSync(samplePath, { force: true }); fs.rmSync(secondPath, { force: true }); process.exit(0);
    }
  });
})().catch(error => { console.error(error); process.exitCode = 1; });

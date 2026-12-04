const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { TransferQueue } = require('../src/transfer-queue');
const { Store } = require('../src/store');
const { nativeFileActions } = require('../src/native-files');
const { fixture } = require('./fixtures/sftp-server.cjs');

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
async function until(check) { const end = Date.now() + 8000; while (!check()) { if (Date.now() > end) throw new Error('Timed out'); await new Promise(r => setTimeout(r, 10)); } }

test('transfer setting validates atomically, persists, and leaves other settings intact', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-transfer-settings-')); t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new Store({ dataDir });
  assert.deepEqual(store.getSettings().transfers, { maxConcurrent: 3 });
  store.saveSettings({ transfers: { maxConcurrent: 8 }, ui: { theme: 'light' } });
  for (const value of [0, 9, 1.2, '2', null]) assert.throws(() => store.saveSettings({ transfers: { maxConcurrent: value }, ui: { theme: 'dark' } }), /1–8/);
  const restored = new Store({ dataDir });
  assert.equal(restored.getTransferSettings().maxConcurrent, 8); assert.equal(restored.getSettings().ui.theme, 'light');
  restored.saveSettings({ ssh: { connectTimeout: 30 } }); assert.equal(restored.getTransferSettings().maxConcurrent, 8);
});

test('queue admits appended work, supports both limit changes and pending cancellation, and recovers after a failure', async () => {
  let limit = 2; const queue = new TransferQueue(() => limit);
  const gates = Array.from({ length: 5 }, deferred), jobs = gates.map((_, id) => ({ id })), starts = [];
  const results = jobs.map((job, i) => queue.run(job, async () => { starts.push(i); await gates[i].promise; if (i === 2) throw new Error('fixture failure'); }).then(() => 'done', error => error.message));
  await until(() => starts.length === 2); assert.deepEqual(starts, [0, 1]);
  queue.cancel(jobs[3]); assert.equal(await results[3], '传输已取消');
  limit = 1; gates[0].resolve(); await results[0]; await new Promise(r => setImmediate(r)); assert.deepEqual(starts, [0, 1]);
  gates[1].resolve(); await until(() => starts.includes(2));
  limit = 2; queue.pump(); await until(() => starts.includes(4));
  gates[2].resolve(); gates[4].resolve(); assert.equal(await results[2], 'fixture failure'); await results[4];
  await queue.run({ id: 5 }, () => starts.push(5)); assert.deepEqual(starts, [0, 1, 2, 4, 5]);
});

test('native multiselect and appended batches share HTTP progress, cancellation and configured slots without a second SSH login', { timeout: 25000 }, async t => {
  const remote = await fixture({ delay: 5 }); process.env.LINKDOCK_DATA_DIR = remote.dir;
  const { startServer, sessions, metrics, remoteFiles: files } = require('../src/server'); metrics.start = () => {};
  const server = startServer({ port: 0 }); await once(server, 'listening');
  const gate = deferred(), control = new AbortController();
  t.after(async () => { gate.resolve(); control.abort(); sessions.stopAll(); metrics.stopAll(); server.closeAllConnections(); await new Promise(r => server.close(r)); await remote.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (url, method = 'GET', body) => { const res = await fetch(base + url, { method, headers: server.ownerHeaders, body: body === undefined ? undefined : JSON.stringify(body) }); assert.ok(res.ok, await (!res.ok ? res.text() : Promise.resolve(''))); return res.json(); };
  assert.equal((await fetch(`${base}/api/transfers/events`)).status, 401);
  await api('/api/settings', 'PUT', { transfers: { maxConcurrent: 1 } });
  const id = sessions.start(remote.profile); await until(() => sessions.get(id).status === 'connected');
  const directory = (await files.list(id)).path, data = Buffer.alloc(512 * 1024, 42);
  const paths = ['a.bin', 'b.bin', 'c.bin'].map(name => { const target = path.join(remote.dir, name); fs.writeFileSync(target, data); return target; });
  let selection = paths.slice(0, 2), requested;
  const actions = nativeFileActions({ files, window: () => null, dialog: { showOpenDialog: async (_, options) => { requested = options; return { canceled: false, filePaths: selection }; } } });
  const picked = await actions.chooseFiles(); assert.ok(requested.properties.includes('multiSelections'));
  assert.equal(picked.files.length, 2); assert.doesNotMatch(JSON.stringify(picked), /localPath|linkdock-sftp-fixture/);
  const transfer = files.transferContent.bind(files);
  files.transferContent = async (job, stream) => { if (job.fileName === 'a.bin') await gate.promise; return transfer(job, stream); };
  const frames = [], response = await fetch(`${base}/api/transfers/events`, { headers: server.ownerHeaders, signal: control.signal });
  const read = (async () => { const reader = response.body.getReader(); let text = ''; try { for (;;) { const next = await reader.read(); if (next.done) return; text += new TextDecoder().decode(next.value); let end; while ((end = text.indexOf('\n\n')) >= 0) { const event = text.slice(0, end); text = text.slice(end + 2); const line = event.split('\n').find(s => s.startsWith('data: ')); if (line) frames.push(JSON.parse(line.slice(6))); } } } catch (error) { if (error.name !== 'AbortError') throw error; } })();
  const first = await actions.uploadFiles({ sessionId: id, remotePath: directory, refs: picked.files.map(file => file.ref) });
  assert.equal(first.errors.length, 0); await until(() => files.get(first.jobs[0].id).status === 'uploading');
  assert.equal(files.get(first.jobs[1].id).status, 'queued');
  selection = paths.slice(2); const more = await actions.chooseFiles();
  const added = await actions.uploadFiles({ sessionId: id, remotePath: directory, refs: more.files.map(file => file.ref) });
  assert.equal(files.get(added.jobs[0].id).status, 'queued');
  await api(`/api/transfers/${first.jobs[1].id}`, 'DELETE');
  await api('/api/settings', 'PUT', { transfers: { maxConcurrent: 2 } });
  await until(() => files.get(added.jobs[0].id).status === 'completed');
  assert.equal(files.get(first.jobs[0].id).status, 'uploading');
  gate.resolve(); await until(() => files.get(first.jobs[0].id).status === 'completed');
  assert.deepEqual(fs.readFileSync(path.join(directory, 'a.bin')), data); assert.deepEqual(fs.readFileSync(path.join(directory, 'c.bin')), data);
  assert.equal(fs.existsSync(path.join(directory, 'b.bin')), false);
  await until(() => frames.some(job => job.id === first.jobs[0].id && job.status === 'completed'));
  assert.ok(frames.some(job => job.id === added.jobs[0].id && job.sent > 0));
  const listed = (await api('/api/transfers')).jobs;
  assert.equal(listed.find(job => job.id === first.jobs[1].id).status, 'cancelled');
  assert.equal(remote.state.authenticated, 1); assert.equal(remote.state.connections, 1);
  control.abort(); await read;
});

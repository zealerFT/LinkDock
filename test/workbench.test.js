const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { AuditLog, redact } = require('../src/audit');
const { Store } = require('../src/store');
const { SessionManager } = require('../src/sessions');
const { MetricsManager, parseLinux, parseKubernetes, quantity, sample, run, LINUX_SAMPLE } = require('../src/metrics');
const { create } = require('../public/preferences');

function temporary(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-workbench-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

const profile = { id: 'test-host', name: '测试机器', mode: 'ssh', kind: 'shell', host: 'host.test', password: 'fake-P@ss-123' };

test('UI position and collapse choices survive process restart and a fresh browser origin', async t => {
  const dataDir = temporary(t);
  const store = new Store({ dataDir });
  store.saveSettings({ ai: { apiKey: 'fake-key', model: 'saved-model' } });
  const client = create({ native: { read: () => store.getSettings().ui, save: patch => store.saveUiPreferences(patch) }, storage: new Map() });
  assert.equal((await client.load()).aiDockMinimized, false);
  const patch = { aiDockMinimized: true, aiOrbPosition: { left: 312, top: 128 }, sidebarCollapsed: true, terminalFocus: false };
  client.save(patch); // Saving is durable before the call returns, even at quit.
  const processResult = spawnSync(process.execPath, ['-e', "const {Store}=require('./src/store'); process.stdout.write(JSON.stringify(new Store({dataDir:process.argv[1]}).getSettings().ui));", dataDir], { cwd: path.join(__dirname, '..'), encoding: 'utf8' });
  assert.equal(processResult.status, 0);
  assert.deepEqual(JSON.parse(processResult.stdout), patch);
  const restarted = new Store({ dataDir });
  const otherOrigin = create({ native: { read: () => restarted.getSettings().ui, save: p => restarted.saveUiPreferences(p) }, storage: new Map() });
  assert.deepEqual(await otherOrigin.load(), patch);
  await otherOrigin.save({ aiDockMinimized: false });
  assert.equal(new Store({ dataDir }).getSettings().ui.aiDockMinimized, false);
  assert.deepEqual(new Store({ dataDir }).getSettings().ui.aiOrbPosition, patch.aiOrbPosition);
  assert.equal(new Store({ dataDir }).getAiSettings().apiKey, 'fake-key');
  assert.throws(() => restarted.saveUiPreferences({ aiOrbPosition: { left: Infinity, top: 0 } }));
  restarted.saveUiPreferences({ ai: { apiKey: 'override' }, arbitraryPath: '/etc/passwd' });
  assert.equal(restarted.getAiSettings().apiKey, 'fake-key');
});

test('a slow preference load cannot undo a newer drag or minimize action; browser writes stay ordered', async () => {
  let resolveLoad;
  const writes = [];
  const api = (url, options) => options ? (writes.push(JSON.parse(options.body)), Promise.resolve({})) : new Promise(resolve => { resolveLoad = resolve; });
  const client = create({ storage: new Map(), api });
  const loading = client.load();
  const first = client.save({ aiDockMinimized: true, aiOrbPosition: { left: 20, top: 30 } });
  const last = client.save({ aiDockMinimized: false });
  resolveLoad({ ui: { aiDockMinimized: true, aiOrbPosition: { left: 500, top: 600 }, sidebarCollapsed: true } });
  const value = await loading;
  await Promise.all([first, last]);
  assert.deepEqual(value, { aiDockMinimized: false, aiOrbPosition: { left: 20, top: 30 }, sidebarCollapsed: true });
  assert.equal(writes.at(-1).aiDockMinimized, false);
});

test('audit persists redacted records, paginates matches, and clears only the selected connection', t => {
  const dataDir = temporary(t), audit = new AuditLog({ dataDir });
  audit.record({ type: 'command', status: 'submitted', profile, detail: "curl -H 'Authorization: Bearer fake-bearer' https://user:fake-uri-pass@host.test --password='two words' API_TOKEN=fake-token " + profile.password });
  audit.record({ type: 'upload', status: 'completed', profile, detail: 'build.zip → /tmp · 4096 bytes' });
  audit.record({ type: 'connection', status: 'connected', profile: { ...profile, id: 'other' }, detail: 'connected' });
  const raw = fs.readFileSync(audit.file, 'utf8');
  for (const secret of ['fake-bearer', 'fake-uri-pass', 'two words', 'fake-token', profile.password]) assert.equal(raw.includes(secret), false, secret);
  const loaded = new AuditLog({ dataDir });
  const first = loaded.list({ profileId: profile.id, limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.items[0].type, 'upload');
  assert.equal(loaded.list({ profileId: profile.id, before: first.nextCursor, limit: 1 }).items[0].type, 'command');
  assert.equal(loaded.list({ query: 'build.zip' }).total, 1);
  loaded.clear(profile.id);
  assert.equal(new AuditLog({ dataDir }).list().total, 1);
  loaded.clear();
  assert.equal(new AuditLog({ dataDir }).list().total, 0);
  assert.equal(fs.statSync(audit.file).mode & 0o777, 0o600);
});

test('audit retention bounds storage and recovers a partial trailing record', t => {
  const dataDir = temporary(t), audit = new AuditLog({ dataDir, maxEntries: 2 });
  for (let i = 0; i < 4; i++) audit.record({ type: 'command', status: 'submitted', profile, detail: `echo ${i}` });
  assert.deepEqual(audit.list().items.map(x => x.detail), ['echo 3', 'echo 2']);
  fs.appendFileSync(audit.file, '{unfinished');
  const loaded = new AuditLog({ dataDir, maxEntries: 2 });
  assert.equal(loaded.list().total, 2);
  assert.equal(redact('-----BEGIN OPENSSH PRIVATE KEY-----\nprivate bytes'), '[私钥已隐藏]');
});

test('audit captures terminal lifecycle and input while suppressing authentication input', async t => {
  const audit = new AuditLog({ dataDir: temporary(t) });
  const manager = new SessionManager({ audit });
  t.after(() => manager.stopAll());
  const id = manager.start({ id: 'local-test', name: 'local', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false });
  manager.write(id, 'printf test\n');
  const session = manager.get(id);
  manager.emit(session, { type: 'output', stream: 'stdout', text: '[sudo] password for user: ' });
  manager.write(id, '#secret-auth-value\n');
  manager.write(id, 'exit\n');
  await manager.waitForClose(id, 2000);
  const records = audit.list().items;
  assert.ok(records.some(x => x.status === 'connected'));
  assert.ok(records.some(x => x.status === 'closed'));
  assert.ok(records.some(x => x.detail === 'printf test'));
  assert.equal(fs.readFileSync(audit.file, 'utf8').includes('secret-auth-value'), false);
});

const linux = `__LD_HOST__
server-1
__LD_KERNEL__
Linux 6.8
__LD_MODEL__
Test CPU
__LD_CORES__
4
__LD_CPU1__
cpu 100 0 100 800 0 0 0 0 0 0
__LD_CPU2__
cpu 120 0 110 870 0 0 0 0 0 0
__LD_MEM__
MemTotal: 1000000 kB
MemAvailable: 250000 kB
__LD_LOAD__
1.2 1.0 0.8 1/100 20
__LD_UPTIME__
3600.5 300
__LD_DISK__
Filesystem 1024-blocks Used Available Capacity Mounted on
/dev/test 100000 30000 70000 30% /
`;

test('Linux metrics use interval CPU and MemAvailable; unavailable readings are never zero', () => {
  const data = parseLinux(linux);
  assert.equal(data.cpuPercent, 30);
  assert.equal(data.memoryPercent, 75);
  assert.equal(data.diskPercent, 30);
  assert.deepEqual(data.load, [1.2, 1, 0.8]);
  const missing = parseLinux(linux.split('__LD_DISK__')[0].replace('cpu 120 0 110 870 0 0 0 0 0 0', 'cpu 100 0 100 800 0 0 0 0 0 0'));
  assert.equal(missing.cpuPercent, null);
  assert.equal(missing.diskPercent, null);
  assert.throws(() => parseLinux('permission denied'));
  const syntax = spawnSync('/bin/sh', ['-n'], { input: LINUX_SAMPLE, encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('Kubernetes metrics respect container limits and missing Metrics Server', () => {
  const resource = { spec: { containers: [{ name: 'app', resources: { limits: { cpu: '2', memory: '1Gi' } } }] }, status: { phase: 'Running' } };
  const usage = { containers: [{ name: 'app', usage: { cpu: '500m', memory: '512Mi' } }] };
  const data = parseKubernetes(resource, usage, { pod: 'p', container: 'app' });
  assert.equal(data.cpuPercent, 25);
  assert.equal(data.memoryPercent, 50);
  assert.equal(quantity('100000000n', true), .1);
  const missing = parseKubernetes(resource, null, { pod: 'p' });
  assert.equal(missing.cpuPercent, null);
  assert.equal(missing.memoryUsed, null);
  assert.match(missing.note, /Metrics/);
});

test('sampling is shared per session and cancelled on disconnect', async () => {
  let calls = 0, signal;
  const manager = new MetricsManager((profile, abort) => { calls++; signal = abort; return new Promise((resolve, reject) => abort.addEventListener('abort', () => reject(new Error('cancelled')))); });
  const session = { id: 's1', status: 'connected', profile };
  const first = manager.read(session), second = manager.read(session);
  assert.equal(first, second);
  await Promise.resolve();
  manager.stop('s1');
  await assert.rejects(first, /cancelled/);
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
  await assert.rejects(manager.read({ ...session, status: 'closed' }), /连接成功/);
});

test('local metrics return real values and child collection has a bounded timeout', async () => {
  const data = await sample({ mode: 'local' });
  assert.ok(data.memoryTotal > 0);
  assert.ok(data.cores > 0);
  assert.ok(data.cpuPercent >= 0 && data.cpuPercent <= 100);
  await assert.rejects(run({ command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] }, { timeout: 100 }), /超时/);
});

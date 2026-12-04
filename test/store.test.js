const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { Store } = require('../src/store');

test('profiles encrypt secrets and preserve them on edit', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-test-'));
  try {
    const first = new Store({ dataDir });
    const created = first.saveProfile({
      name: '测试 SSH', kind: 'shell', mode: 'ssh', group: '测试', host: 'example.test', port: 22,
      username: 'root', password: 'p@ss-word', transferProtocol: 'sftp',
    });
    assert.equal(created.hasPassword, true);
    const raw = fs.readFileSync(path.join(dataDir, 'profiles.json'), 'utf8');
    assert.equal(raw.includes('p@ss-word'), false);
    assert.equal(first.getProfile(created.id).password, 'p@ss-word');

    const second = new Store({ dataDir });
    const publicProfiles = second.listProfiles();
    const publicProfile = publicProfiles.find((item) => item.id === created.id);
    assert.equal(publicProfile.password, undefined);
    assert.equal(publicProfile.hasPassword, true);
    second.saveProfile({ id: created.id, name: '测试 SSH（改名）', group: '测试' }, created.id);
    assert.equal(second.getProfile(created.id).password, 'p@ss-word');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AI settings never expose the encrypted key', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-test-'));
  try {
    const store = new Store({ dataDir });
    store.saveSettings({ ai: { provider: 'openai', apiKey: 'secret-api-key', model: 'gpt-test' } });
    const publicSettings = store.getSettings();
    assert.equal(publicSettings.ai.apiKey, '');
    assert.equal(publicSettings.ai.hasApiKey, true);
    assert.equal(store.getAiSettings().apiKey, 'secret-api-key');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('UI preferences persist across Store instances', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-test-'));
  try {
    const first = new Store({ dataDir });
    assert.equal(first.getSettings().ui.aiDockMinimized, false);
    first.saveSettings({ ui: { aiDockMinimized: true } });
    assert.equal(first.getSettings().ui.aiDockMinimized, true);

    const second = new Store({ dataDir });
    assert.equal(second.getSettings().ui.aiDockMinimized, true);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('duplicating a connection preserves secrets privately and creates an independent editable record', t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-copy-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new Store({ dataDir });
  const original = store.saveProfile({ name: 'B端一', group: '客户', kind: 'shell', mode: 'ssh', host: '192.0.2.1', username: 'deploy', port: 1022,
    password: 'copy-password-fixture', privateKeyPassphrase: 'copy-passphrase-fixture', sshSettings: { connectTimeout: 40 }, customCommands: ['pwd'], sshOptions: { ProxyJump: 'gateway' } });
  const copy = store.duplicateProfile(original.id, { id: original.id, name: 'B端二', host: '192.0.2.2', password: '' });
  assert.notEqual(copy.id, original.id); assert.equal(copy.group, '客户'); assert.equal(copy.port, 1022); assert.equal(copy.username, 'deploy');
  assert.equal(copy.hasPassword, true); assert.equal(copy.password, undefined); assert.equal(copy.privateKeyPassphrase, undefined);
  assert.equal(new Store({ dataDir }).getProfile(copy.id).password, 'copy-password-fixture');
  assert.equal(store.getProfile(copy.id).privateKeyPassphrase, 'copy-passphrase-fixture');
  assert.equal(copy.sshSettings.connectTimeout, 40); assert.equal(copy.sshOptions.ProxyJump, 'gateway');
  store.saveProfile({ password: 'changed-copy', host: '192.0.2.3' }, copy.id);
  assert.equal(store.getProfile(original.id).host, '192.0.2.1'); assert.equal(store.getProfile(original.id).password, 'copy-password-fixture');
  assert.doesNotMatch(fs.readFileSync(store.profilesPath, 'utf8'), /copy-password-fixture|copy-passphrase-fixture|changed-copy/);
});

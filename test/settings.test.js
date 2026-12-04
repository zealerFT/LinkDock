const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/store');
const { create } = require('../public/appearance');
const { create: preferences } = require('../public/preferences');

function temporary(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-settings-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return dataDir;
}

test('legacy AI settings migrate once with the same ciphertext, endpoint, model and UI', t => {
  const dataDir = temporary(t);
  const seed = new Store({ dataDir });
  const encrypted = seed.encrypt('legacy-fixture-key');
  const legacy = { ai: { provider: 'deepseek', model: 'legacy-model', baseUrl: 'https://gateway.test/claudecode', proxyUrl: 'http://localhost:7890', apiKey: encrypted }, ui: { aiDockMinimized: true, aiOrbPosition: { left: 80, top: 90 } } };
  fs.writeFileSync(seed.settingsPath, JSON.stringify(legacy));
  const migrated = new Store({ dataDir });
  const publicSettings = migrated.getSettings();
  const config = migrated.getAiSettings();
  assert.equal(publicSettings.aiProfiles.length, 1);
  assert.equal(config.apiKey, 'legacy-fixture-key');
  assert.equal(config.model, legacy.ai.model);
  assert.equal(config.baseUrl, legacy.ai.baseUrl);
  assert.equal(config.proxyUrl, legacy.ai.proxyUrl);
  assert.deepEqual(publicSettings.ui, legacy.ui);
  assert.equal(publicSettings.ai.hasApiKey, true);
  assert.equal(publicSettings.ai.apiKey, '');
  const raw = fs.readFileSync(seed.settingsPath, 'utf8');
  assert.equal(JSON.parse(raw).aiProfiles[0].apiKey, encrypted);
  assert.equal(raw.includes('legacy-fixture-key'), false);
  assert.equal(JSON.stringify(publicSettings).includes(encrypted), false);
  const restarted = new Store({ dataDir });
  assert.equal(restarted.getAiSettings().id, config.id);
  assert.equal(fs.readFileSync(seed.settingsPath, 'utf8'), raw);
});

test('AI profiles isolate credentials, preserve blank edits, switch durably and survive theme saves', t => {
  const dataDir = temporary(t), store = new Store({ dataDir });
  const a = store.getSettings().activeAiProfileId;
  store.saveAiProfile({ name: '工作', model: 'work-model', apiKey: 'key-A' }, a);
  const b = store.saveAiProfile({ name: '个人', provider: 'openai', model: 'personal-model', apiKey: 'key-B' }).savedProfileId;
  const c = store.saveAiProfile({ name: '尚未填密钥', apiKey: '' }).savedProfileId;
  assert.equal(store.getAiSettings(c).apiKey, '');
  store.saveAiProfile({ name: '个人已改名', apiKey: '' }, b);
  assert.equal(store.getAiSettings(b).apiKey, 'key-B');
  assert.equal(store.getAiSettings(a).apiKey, 'key-A');
  store.saveSettings({ activeAiProfileId: b });
  store.saveUiPreferences({ theme: 'system', sidebarCollapsed: true });
  const restarted = new Store({ dataDir });
  assert.equal(restarted.getAiSettings().id, b);
  assert.equal(restarted.getAiSettings().apiKey, 'key-B');
  assert.equal(restarted.getSettings().ai.name, '个人已改名');
  assert.equal(restarted.getSettings().ui.theme, 'system');
  assert.equal(restarted.getSettings().aiProfiles.length, 3);
  const publicText = JSON.stringify(restarted.getSettings());
  const disk = fs.readFileSync(store.settingsPath, 'utf8');
  for (const key of ['key-A', 'key-B']) { assert.equal(publicText.includes(key), false); assert.equal(disk.includes(key), false); }
  assert.equal(fs.statSync(store.settingsPath).mode & 0o777, 0o600);
  // Legacy settings updates target only the active configuration.
  restarted.saveSettings({ ai: { model: 'personal-next', apiKey: '' } });
  assert.equal(restarted.getAiSettings(b).apiKey, 'key-B');
  assert.equal(restarted.getAiSettings(a).model, 'work-model');
});

test('deleting the active profile chooses a remaining one, and invalid writes change nothing', t => {
  const store = new Store({ dataDir: temporary(t) });
  const first = store.getSettings().activeAiProfileId;
  const second = store.saveAiProfile({ name: '第二套' }).savedProfileId;
  store.saveSettings({ activeAiProfileId: second });
  const result = store.deleteAiProfile(second);
  assert.equal(result.activeAiProfileId, first);
  assert.throws(() => store.getAiSettings(second), /不存在/);
  const before = fs.readFileSync(store.settingsPath, 'utf8');
  for (const write of [() => store.deleteAiProfile(first), () => store.saveSettings({ activeAiProfileId: 'missing' }), () => store.saveAiProfile({ name: '' }, first), () => store.saveUiPreferences({ theme: 'invalid' }), () => store.saveAiProfile({ maxTokens: -1 }, first)]) assert.throws(write);
  assert.equal(fs.readFileSync(store.settingsPath, 'utf8'), before);
});

test('appearance responds to system changes only in system mode and saves through UI preferences', async t => {
  const dataDir = temporary(t), store = new Store({ dataDir });
  const media = new EventTarget();
  media.matches = false;
  const root = { dataset: {} };
  const client = preferences({ native: { read: () => store.getSettings().ui, save: patch => store.saveUiPreferences(patch) }, storage: new Map() });
  const themes = create({ root, media, save: patch => client.save(patch) });
  themes.set('system');
  assert.equal(root.dataset.theme, 'light');
  media.matches = true; media.dispatchEvent(new Event('change'));
  assert.equal(root.dataset.theme, 'dark');
  themes.set('light');
  media.dispatchEvent(new Event('change'));
  assert.equal(root.dataset.theme, 'light');
  themes.set('dark');
  media.matches = false; media.dispatchEvent(new Event('change'));
  assert.equal(root.dataset.theme, 'dark');
  themes.set('system');
  const restarted = new Store({ dataDir });
  const freshRoot = { dataset: {} };
  create({ root: freshRoot, media, save: () => { throw Error('Loading should not write'); } }).set(restarted.getSettings().ui.theme, false);
  assert.equal(freshRoot.dataset.theme, 'light');
  assert.equal((await client.load()).theme, 'system');
});

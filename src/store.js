const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { uiPatch } = require('./ui-preferences');
const { normalizeSshSettings, SSH_OPTIONS } = require('./ssh-settings');
const { normalizeSshProfile } = require('./ssh-profile');
const { transferSettings } = require('./transfer-queue');

const SECRET_FIELDS = ['password', 'privateKeyPassphrase', 'apiKey', 'token'];
const AI_DEFAULTS = { name: '默认配置', provider: 'deepseek', model: 'deepseek-chat', baseUrl: '', proxyUrl: '', protocol: 'auto', maxTokens: 4096, apiKey: '' };

function aiFields(input, existing = AI_DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('AI 配置格式无效');
  const result = { ...AI_DEFAULTS, ...existing };
  for (const field of ['name', 'provider', 'model', 'baseUrl', 'proxyUrl', 'protocol']) {
    if (!Object.hasOwn(input, field)) continue;
    if (typeof input[field] !== 'string') throw new Error('AI 配置字段必须是文本');
    result[field] = input[field].trim();
  }
  if (!result.name) throw new Error('配置名称不能为空');
  if (!['openai', 'claude', 'deepseek', 'glm', 'kimi', 'gemini', 'custom'].includes(result.provider)) throw new Error('AI 供应商不受支持');
  if (!['auto', 'openai', 'claude', 'gemini'].includes(result.protocol)) throw new Error('AI 接口协议不受支持');
  if (Object.hasOwn(input, 'maxTokens')) result.maxTokens = Number(input.maxTokens);
  if (!Number.isInteger(result.maxTokens) || result.maxTokens < 256 || result.maxTokens > 65536) throw new Error('最大输出 Token 必须是 256–65536 之间的整数');
  return result;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function safeReadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.warn(`[linkdock] ignoring invalid JSON at ${file}: ${error.message}`);
    }
    return fallback;
  }
}

function writeJson(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch (_) {
    // Windows may not support chmod semantics; the file is still user-scoped.
  }
}

function id(prefix = 'profile') {
  return `${prefix}_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

function defaultProfiles() {
  return [{
    id: 'local-shell',
    name: '本机 Shell',
    group: '本机',
    kind: 'shell',
    mode: 'local',
    host: 'localhost',
    port: 22,
    username: os.userInfo().username,
    shell: process.env.SHELL || '/bin/zsh',
    transferProtocol: 'sftp',
    favorite: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    secrets: {},
  }];
}

class Store {
  constructor(options = {}) {
    this.dataDir = options.dataDir || process.env.LINKDOCK_DATA_DIR || path.join(os.homedir(), '.linkdock');
    ensureDir(this.dataDir);
    this.keyPath = path.join(this.dataDir, 'master.key');
    this.profilesPath = path.join(this.dataDir, 'profiles.json');
    this.settingsPath = path.join(this.dataDir, 'settings.json');
    this.key = this.loadKey();
    this.rawProfiles = safeReadJson(this.profilesPath, defaultProfiles());
    if (!Array.isArray(this.rawProfiles) || this.rawProfiles.length === 0) {
      this.rawProfiles = defaultProfiles();
      this.persistProfiles();
    }
    this.rawSettings = safeReadJson(this.settingsPath, {
      ai: {
        provider: 'deepseek',
        model: 'deepseek-chat',
        baseUrl: '',
        proxyUrl: '',
        apiKey: '',
      },
      ui: {
        aiDockMinimized: false,
      },
    });
    if (!Array.isArray(this.rawSettings.aiProfiles) || !this.rawSettings.aiProfiles.length) {
      const first = { ...AI_DEFAULTS, ...this.rawSettings.ai, id: 'ai-default', name: this.rawSettings.ai?.name || '默认配置' };
      // Keep existing ciphertext intact. Migration never decrypts into a file.
      this.commitSettings({ ...this.rawSettings, aiProfiles: [first], activeAiProfileId: first.id });
    } else if (!this.rawSettings.aiProfiles.some(item => item.id === this.rawSettings.activeAiProfileId)) {
      this.commitSettings({ ...this.rawSettings, activeAiProfileId: this.rawSettings.aiProfiles[0].id });
    }
  }

  loadKey() {
    if (process.env.LINKDOCK_SECRET) {
      return crypto.createHash('sha256').update(process.env.LINKDOCK_SECRET).digest();
    }
    try {
      return fs.readFileSync(this.keyPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const key = crypto.randomBytes(32);
      fs.writeFileSync(this.keyPath, key, { mode: 0o600 });
      return key;
    }
  }

  encrypt(value) {
    if (value === undefined || value === null || value === '') return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return [iv, tag, ciphertext].map((part) => part.toString('base64url')).join('.');
  }

  decrypt(value) {
    if (!value) return '';
    try {
      const [ivText, tagText, ciphertextText] = String(value).split('.');
      const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        this.key,
        Buffer.from(ivText, 'base64url'),
      );
      decipher.setAuthTag(Buffer.from(tagText, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextText, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch (error) {
      console.warn(`[linkdock] unable to decrypt a stored secret: ${error.message}`);
      return '';
    }
  }

  hydrate(raw) {
    const profile = { ...raw };
    const encrypted = raw.secrets || {};
    delete profile.secrets;
    for (const key of SECRET_FIELDS) {
      profile[key] = this.decrypt(encrypted[key]);
    }
    return profile;
  }

  serialize(profile) {
    const result = { ...profile, secrets: {} };
    delete result.password;
    delete result.privateKeyPassphrase;
    delete result.apiKey;
    delete result.token;
    for (const key of SECRET_FIELDS) {
      const value = profile[key];
      if (value !== undefined && value !== null && value !== '') {
        result.secrets[key] = this.encrypt(value);
      }
    }
    return result;
  }

  persistProfiles() {
    writeJson(this.profilesPath, this.rawProfiles);
  }

  listProfiles() {
    return this.rawProfiles.map((raw) => this.toPublic(this.hydrate(raw)));
  }

  getProfile(profileId) {
    const raw = this.rawProfiles.find((item) => item.id === profileId);
    return raw ? this.hydrate(raw) : null;
  }

  toPublic(profile) {
    const publicProfile = { ...profile };
    for (const key of SECRET_FIELDS) {
      delete publicProfile[key];
    }
    publicProfile.hasPassword = Boolean(profile.password);
    publicProfile.hasPrivateKeyPassphrase = Boolean(profile.privateKeyPassphrase);
    publicProfile.hasToken = Boolean(profile.token);
    publicProfile.hasApiKey = Boolean(profile.apiKey);
    return publicProfile;
  }

  saveProfile(input, profileId = input.id) {
    const existing = profileId ? this.getProfile(profileId) : null;
    const now = new Date().toISOString();
    let merged = {
      ...(existing || {}),
      ...input,
      id: profileId || id(),
      updatedAt: now,
      createdAt: existing?.createdAt || now,
    };
    for (const key of SECRET_FIELDS) {
      if (input[key] === undefined || input[key] === null || input[key] === '') {
        if (existing?.[key]) merged[key] = existing[key];
        else delete merged[key];
      }
    }
    if (!merged.name) throw new Error('连接名称不能为空');
    if (!['shell', 'k8s'].includes(merged.kind)) throw new Error('连接类型不受支持');
    if (Object.hasOwn(input, 'sshSettings')) {
      merged.sshSettings = input.sshSettings === null ? null : normalizeSshSettings(input.sshSettings, this.getSshSettings());
      // The visible form now owns these parameters, including returning to
      // global defaults. Do not leave hidden imported overrides in effect.
      merged.sshOptions = Object.fromEntries(Object.entries(merged.sshOptions || {}).filter(([key]) => !SSH_OPTIONS[key.toLowerCase()]));
    }
    merged = normalizeSshProfile(merged);
    const serialized = this.serialize(merged);
    const index = this.rawProfiles.findIndex((item) => item.id === serialized.id);
    if (index === -1) this.rawProfiles.push(serialized);
    else this.rawProfiles[index] = serialized;
    this.persistProfiles();
    return this.toPublic(merged);
  }

  duplicateProfile(sourceId, changes = {}) {
    const source = this.getProfile(sourceId);
    if (!source) throw Object.assign(new Error('源连接不存在'), { statusCode: 404 });
    const copy = { ...source, ...changes, id: undefined, name: changes.name || `${source.name} 副本` };
    for (const key of SECRET_FIELDS) if (!changes[key]) copy[key] = source[key];
    delete copy.createdAt; delete copy.updatedAt;
    return this.saveProfile(copy);
  }

  deleteProfile(profileId) {
    if (profileId === 'local-shell') throw new Error('本机 Shell 不能删除');
    const before = this.rawProfiles.length;
    this.rawProfiles = this.rawProfiles.filter((item) => item.id !== profileId);
    if (this.rawProfiles.length === before) throw new Error('连接不存在');
    this.persistProfiles();
  }

  getSettings() {
    const settings = JSON.parse(JSON.stringify(this.rawSettings));
    settings.ssh = this.getSshSettings();
    settings.transfers = this.getTransferSettings();
    settings.aiProfiles = settings.aiProfiles.map(profile => ({ ...profile, apiKey: '', hasApiKey: Boolean(profile.apiKey) }));
    settings.ai = { ...settings.aiProfiles.find(profile => profile.id === settings.activeAiProfileId) };
    if (settings.ui && typeof settings.ui === 'object' && !Array.isArray(settings.ui)) {
      settings.ui = { ...settings.ui };
      if (Object.hasOwn(settings.ui, 'aiDockMinimized')) settings.ui.aiDockMinimized = settings.ui.aiDockMinimized === true;
    } else {
      settings.ui = {};
    }
    return settings;
  }

  getAiSettings(profileId = this.rawSettings.activeAiProfileId) {
    const ai = this.rawSettings.aiProfiles.find(profile => profile.id === profileId);
    if (!ai) throw new Error('AI 配置不存在，请重新选择');
    return { ...ai, apiKey: this.decrypt(ai.apiKey || '') };
  }

  getSshSettings() {
    return normalizeSshSettings(this.rawSettings.ssh);
  }

  getTransferSettings() { return transferSettings(this.rawSettings.transfers); }

  saveSettings(input = {}) {
    const activeAiProfileId = input.activeAiProfileId ?? this.rawSettings.activeAiProfileId;
    let profiles = this.rawSettings.aiProfiles;
    const current = profiles.find(profile => profile.id === activeAiProfileId);
    if (!current) throw new Error('AI 配置不存在，请重新选择');
    if (input.ai) {
      const updated = this.serializeAiProfile(input.ai, current);
      profiles = profiles.map(profile => profile.id === current.id ? updated : profile);
    }
    const ui = { ...(this.rawSettings.ui || {}), ...uiPatch(input.ui || {}) };
    const ssh = Object.hasOwn(input, 'ssh') ? normalizeSshSettings(input.ssh, this.getSshSettings()) : this.getSshSettings();
    const transfers = Object.hasOwn(input, 'transfers') ? transferSettings(input.transfers, this.getTransferSettings()) : this.getTransferSettings();
    return this.commitSettings({ ...this.rawSettings, aiProfiles: profiles, activeAiProfileId, ui, ssh, transfers });
  }

  serializeAiProfile(input, existing) {
    const result = aiFields(input, existing || AI_DEFAULTS);
    result.id = existing?.id || id('ai');
    if (input.apiKey !== undefined && typeof input.apiKey !== 'string') throw new Error('API Key 必须是文本');
    result.apiKey = input.apiKey ? this.encrypt(input.apiKey) : (existing?.apiKey || '');
    return result;
  }

  saveAiProfile(input, profileId) {
    const existing = this.rawSettings.aiProfiles.find(profile => profile.id === profileId);
    if (profileId && !existing) throw new Error('AI 配置不存在');
    const saved = this.serializeAiProfile(input, existing);
    const profiles = existing ? this.rawSettings.aiProfiles.map(profile => profile.id === profileId ? saved : profile) : [...this.rawSettings.aiProfiles, saved];
    const settings = this.commitSettings({ ...this.rawSettings, aiProfiles: profiles });
    return { ...settings, savedProfileId: saved.id };
  }

  deleteAiProfile(profileId) {
    const profiles = this.rawSettings.aiProfiles.filter(profile => profile.id !== profileId);
    if (profiles.length === this.rawSettings.aiProfiles.length) throw new Error('AI 配置不存在');
    if (!profiles.length) throw new Error('至少保留一套 AI 配置');
    const activeAiProfileId = this.rawSettings.activeAiProfileId === profileId ? profiles[0].id : this.rawSettings.activeAiProfileId;
    return this.commitSettings({ ...this.rawSettings, aiProfiles: profiles, activeAiProfileId });
  }

  commitSettings(settings) {
    const active = settings.aiProfiles.find(profile => profile.id === settings.activeAiProfileId);
    const next = { ...settings, ai: { ...active } };
    writeJson(this.settingsPath, next);
    this.rawSettings = next;
    return this.getSettings();
  }

  saveUiPreferences(input) {
    return this.saveSettings({ ui: uiPatch(input) }).ui;
  }
}

module.exports = { Store, SECRET_FIELDS };

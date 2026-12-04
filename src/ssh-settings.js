const SSH_DEFAULTS = Object.freeze({ connectTimeout: 15, authTimeout: 120, serverAliveInterval: 15, serverAliveCountMax: 3 });
const SSH_FIELDS = [
  ['connectTimeout', 1, 600, '连接超时（秒）'],
  ['authTimeout', 10, 3600, '认证等待（秒）'],
  ['serverAliveInterval', 0, 3600, '心跳间隔（秒）'],
  ['serverAliveCountMax', 1, 100, '连续无响应次数'],
];
const SSH_OPTIONS = { connecttimeout: 'connectTimeout', serveraliveinterval: 'serverAliveInterval', serveralivecountmax: 'serverAliveCountMax' };

function normalizeSshSettings(input = {}, existing = SSH_DEFAULTS) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('SSH 设置格式无效');
  const result = {};
  for (const [key, min, max, label] of SSH_FIELDS) {
    const value = Object.hasOwn(input, key) ? input[key] : existing[key] ?? SSH_DEFAULTS[key];
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${label}必须是 ${min}–${max} 的整数`);
    result[key] = value;
  }
  return result;
}

function resolveSshSettings(profile, defaults = SSH_DEFAULTS) {
  const legacy = {};
  for (const [key, value] of Object.entries(Object.hasOwn(profile, 'sshSettings') ? {} : profile.sshOptions || {})) {
    if (SSH_OPTIONS[key.toLowerCase()]) legacy[SSH_OPTIONS[key.toLowerCase()]] = Number(value);
  }
  return normalizeSshSettings(profile.sshSettings || {}, normalizeSshSettings(legacy, normalizeSshSettings(defaults)));
}

module.exports = { SSH_DEFAULTS, SSH_FIELDS, SSH_OPTIONS, normalizeSshSettings, resolveSshSettings };

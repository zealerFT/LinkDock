function isLocalShell(profile) {
  return profile.mode === 'local' || (profile.mode !== 'ssh' && (!profile.host || profile.host === 'localhost'));
}

function invalid(message) {
  const error = new Error(message);
  error.statusCode = 400;
  throw error;
}

// One boundary for saved profiles, unsaved connection tests and legacy entries.
// A blank username must never silently select the Mac's login account.
function normalizeSshProfile(profile) {
  if (profile.kind === 'k8s' || isLocalShell(profile)) return profile;
  const host = typeof profile.host === 'string' ? profile.host.trim() : '';
  const username = typeof profile.username === 'string' ? profile.username.trim() : '';
  if (!host) invalid('请填写 SSH 主机地址');
  if (!username) invalid('请填写 SSH 登录用户（例如 root）；不会自动使用本机用户名。请编辑连接后重试。');
  if (/[\s\x00-\x1f\x7f]/.test(username)) invalid('SSH 登录用户不能包含空格或控制字符');
  const port = profile.port === undefined || profile.port === '' ? 22 : Number(profile.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) invalid('SSH 端口必须是 1–65535 之间的整数');
  return { ...profile, host, username, port };
}

module.exports = { isLocalShell, normalizeSshProfile };

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { normalizeSshProfile } = require('./ssh-profile');

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...options,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

function normalizeRemotePath(value = '/') {
  const clean = String(value).replace(/[\u0000\r\n]/g, '').trim() || '/';
  return clean.startsWith('/') ? clean : `/${clean}`;
}

async function uploadFile(profile, buffer, fileName, remotePath = '/', { signal } = {}) {
  if (!profile || !fileName) throw new Error('缺少上传目标');
  profile = normalizeSshProfile(profile);
  if (profile.kind !== 'k8s') {
    if (!profile.host || profile.mode === 'local') throw new Error('本机 Shell 不需要远程上传，请选择带主机地址的 SSH 连接');
    if (profile.transferProtocol !== 'ftp') throw new Error('请先连接 SSH，再从当前终端的文件面板上传');
  }
  const safeName = path.basename(String(fileName)).replace(/[\u0000\r\n]/g, '');
  if (!safeName) throw new Error('文件名无效');
  const destinationDir = normalizeRemotePath(remotePath);
  const temp = path.join(os.tmpdir(), `linkdock-upload-${crypto.randomUUID()}-${safeName}`);
  fs.writeFileSync(temp, buffer, { mode: 0o600 });
  try {
    if (profile.kind === 'k8s') {
      if (!profile.pod) throw new Error('Kubernetes 上传需要填写 Pod');
      const target = `${profile.namespace ? `${profile.namespace}/` : ''}${profile.pod}:${path.posix.join(destinationDir, safeName)}`;
      const args = [];
      if (profile.context) args.push('--context', profile.context);
      args.push('cp', temp, target);
      if (profile.container) args.splice(-1, 0, '-c', profile.container);
      const result = await run('kubectl', args, { env: process.env, signal });
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || `kubectl cp 失败（${result.code}）`);
      return { message: `已上传到 ${target}`, detail: result.stdout.trim() };
    }

    if (profile.transferProtocol === 'ftp') {
      const args = ['--fail', '--silent', '--show-error', '--ftp-create-dirs', '--user', `${profile.username || 'anonymous'}:${profile.password || ''}`];
      if (profile.proxyUrl) args.push('--proxy', profile.proxyUrl);
      if (profile.port) args.push('--port', String(profile.port));
      args.push('--upload-file', temp, `ftp://${profile.host}${path.posix.join(destinationDir, safeName)}`);
      const result = await run('curl', args, { env: process.env, signal });
      if (result.code !== 0) throw new Error(result.stderr || `FTP 上传失败（${result.code}）`);
      return { message: `已通过 FTP 上传到 ${path.posix.join(destinationDir, safeName)}` };
    }

  } finally {
    try { fs.unlinkSync(temp); } catch (_) {}
  }
}

module.exports = { uploadFile, normalizeRemotePath };

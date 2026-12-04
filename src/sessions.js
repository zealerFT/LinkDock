const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const pty = require('node-pty');
const { createTerminalBuffer, terminalSize, terminalData, InputJournal } = require('./terminal-buffer');
const { SSH_DEFAULTS, SSH_OPTIONS, resolveSshSettings } = require('./ssh-settings');
const { isLocalShell, normalizeSshProfile } = require('./ssh-profile');

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const SSH_AUTH_TIMEOUT_MS = 120_000;

function createAskpass(password) {
  const file = path.join(os.tmpdir(), `linkdock-askpass-${crypto.randomUUID()}.sh`);
  const escapedPassword = String(password || '').replaceAll("'", "'\"'\"'");
  // Finder-launched Electron apps do not inherit a shell PATH, so an
  // /usr/bin/env node shebang is not reliable here. SSH_ASKPASS receives the
  // prompt as $1; answer host-key confirmation separately from passwords.
  fs.writeFileSync(file, `#!/bin/sh\ncase "$1" in\n  *yes/no*|*continue*|*fingerprint*) printf '%s\\n' yes ;;\n  *) printf '%s\\n' '${escapedPassword}' ;;\nesac\n`, { mode: 0o700 });
  return file;
}

function removeFile(file) {
  if (!file) return;
  try { fs.unlinkSync(file); } catch (_) {}
}

function cleanupAskpassBridge(bridge) {
  if (!bridge) return;
  removeFile(bridge.promptFile);
  removeFile(bridge.responseFile);
  removeFile(bridge.file);
  removeFile(bridge.logFile);
  try { fs.rmdirSync(bridge.dir); } catch (_) {}
}

function expandHome(value) {
  const text = String(value || '');
  return text === '~' ? os.homedir() : text.startsWith('~/') ? path.join(os.homedir(), text.slice(2)) : text;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}

function createAskpassBridge() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-askpass-'), { mode: 0o700 });
  const promptFile = path.join(dir, 'prompt');
  const responseFile = path.join(dir, 'response');
  const file = path.join(dir, 'askpass.sh');
  const script = `#!/bin/sh
prompt_file=${shellQuote(promptFile)}
response_file=${shellQuote(responseFile)}
printf '%s' "$1" > "$prompt_file"
i=0
while [ ! -f "$response_file" ] && [ "$i" -lt 72000 ]; do
  sleep 0.05
  i=$((i + 1))
done
if [ ! -f "$response_file" ]; then exit 1; fi
cat "$response_file"
rm -f "$response_file" "$prompt_file"
`;
  fs.writeFileSync(file, script, { mode: 0o700 });
  return { dir, file, promptFile, responseFile, logFile: path.join(dir, 'ssh.log') };
}

function cleanSshPrompt(value) {
  return String(value || '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(-1000);
}

function extractSshPrompt(value) {
  const raw = String(value || '')
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g, '\n')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  const lines = raw.split(/[\r\n]+/).map((line) => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    const kind = classifySshPrompt(line);
    if (kind !== 'interactive' && /[:：?]\s*$/.test(line)) return line.slice(-1000);
  }
  return '';
}

function classifySshPrompt(value) {
  const prompt = cleanSshPrompt(value).toLowerCase();
  if (/(?:yes\/no|fingerprint|authenticity of host|continue connecting|主机密钥|指纹)/i.test(prompt)) return 'hostkey';
  if (/(?:verification|vertification)\s+code|one[- ]time|\b(?:otp|mfa|2fa)\b|passcode|security code|authentication code|two[- ]factor|multi[- ]factor|two[- ]step|sms|authenticator|duo|push(?:\s+(?:approval|authentication|notification))?|security key|access code|\b(?:pin|token|challenge|response)\b|enter\s+(?:the\s+)?(?:code|pin)|二次认证|短信|验证码|动态口令|推送确认/i.test(prompt)) return 'challenge';
  if (/(?:password|passphrase|密码|口令)/i.test(prompt)) return 'secret';
  return 'interactive';
}

function commandEnvironment(profile = {}, overrides = {}) {
  const env = { ...process.env, ...(profile.env || {}), ...overrides };
  env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
    .filter(Boolean).join(':');
  return env;
}

function createKubeSessionConfig(profile, options = {}) {
  const env = commandEnvironment(profile, options.env || {});
  if (profile.kubeconfig) env.KUBECONFIG = expandHome(profile.kubeconfig);
  const kubectl = options.kubectl || process.env.LINKDOCK_KUBECTL || 'kubectl';
  const result = spawnSync(kubectl, ['config', 'view', '--raw', '--flatten', '--output=json'], {
    env,
    encoding: 'utf8',
    timeout: options.timeout ?? 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw new Error(`读取 Kubernetes kubeconfig 失败：${result.error.message}`);
  if (result.status !== 0) throw new Error(`读取 Kubernetes kubeconfig 失败：${String(result.stderr || result.stdout || '').trim() || `kubectl 退出 ${result.status}`}`);
  let config;
  try { config = JSON.parse(result.stdout); } catch (error) { throw new Error(`Kubernetes kubeconfig 格式无效：${error.message}`); }
  const contexts = Array.isArray(config.contexts) ? config.contexts : [];
  const requested = String(profile.context || config['current-context'] || '').trim();
  if (!requested) throw new Error('Kubernetes 连接未指定 Context，且 kubeconfig 没有 current-context');
  const selected = contexts.find((item) => String(item.name || '') === requested);
  if (!selected) throw new Error(`Kubernetes context 不存在：${requested}`);
  config['current-context'] = requested;
  if (!selected.context || typeof selected.context !== 'object') selected.context = {};
  if (profile.namespace) selected.context.namespace = String(profile.namespace);
  const file = path.join(os.tmpdir(), `linkdock-kubeconfig-${crypto.randomUUID()}.json`);
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  return { file, context: requested, namespace: String(selected.context.namespace || '') };
}

function shellCommand(profile) {
  const shell = profile.shell || process.env.SHELL || (process.platform === 'win32' ? 'powershell.exe' : '/bin/sh');
  // A normal macOS terminal runs zsh interactively. Aliases and functions
  // such as `docker=podman` are commonly defined in ~/.zshrc, which a
  // login-only non-interactive shell does not source.
  return { command: shell, args: profile.loginShell === false ? [] : ['-l', '-i'] };
}

function sshCommand(profile, defaults = SSH_DEFAULTS, { controlPath } = {}) {
  profile = normalizeSshProfile({ ...profile, kind: 'shell', mode: 'ssh' });
  const keepAlive = resolveSshSettings(profile, defaults);
  const args = ['-tt'];
  if (controlPath) args.push('-S', controlPath, '-o', 'ControlMaster=yes', '-o', 'ControlPersist=no');
  if (profile.port) args.push('-p', String(profile.port));
  const usePrivateKey = profile.privateKeyPath && !['password', 'agent'].includes(profile.authType);
  if (usePrivateKey) args.push('-i', expandHome(profile.privateKeyPath));
  const optionNames = new Set();
  if (profile.sshOptions && typeof profile.sshOptions === 'object') {
    for (const [key, value] of Object.entries(profile.sshOptions)) {
      if (!key || value === undefined || value === null) continue;
      if (controlPath && /^(controlpath|controlmaster|controlpersist)$/i.test(key)) continue;
      if (SSH_OPTIONS[key.toLowerCase()]) continue;
      optionNames.add(key.toLowerCase());
      args.push('-o', `${key}=${String(value)}`);
    }
  }
  if (profile.authType === 'password') {
    if (!optionNames.has('preferredauthentications')) args.push('-o', 'PreferredAuthentications=keyboard-interactive,password');
    if (!optionNames.has('pubkeyauthentication')) args.push('-o', 'PubkeyAuthentication=no');
  }
  if (usePrivateKey && profile.authType === 'key' && !optionNames.has('identitiesonly')) args.push('-o', 'IdentitiesOnly=yes');
  // Keep the connection attempt bounded even when the system SSH defaults are
  // much longer. Explicit profile options still win over these defaults.
  args.push('-o', `ConnectTimeout=${keepAlive.connectTimeout}`);
  if (!optionNames.has('connectionattempts')) args.push('-o', 'ConnectionAttempts=1');
  if (!optionNames.has('stricthostkeychecking')) args.push('-o', 'StrictHostKeyChecking=accept-new');
  // Encrypted SSH probes detect a dead VPN/network even when TCP stays open.
  // An idle shell is healthy as long as the server answers these probes.
  if (!optionNames.has('serveraliveinterval')) args.push('-o', `ServerAliveInterval=${keepAlive.serverAliveInterval}`);
  if (!optionNames.has('serveralivecountmax')) args.push('-o', `ServerAliveCountMax=${keepAlive.serverAliveCountMax}`);
  const target = `${profile.username}@${profile.host}`;
  args.push(target);
  if (profile.remoteCommand) args.push(profile.remoteCommand);
  return { command: 'ssh', args };
}

function kubeCommand(profile) {
  const args = [];
  if (profile.context) args.push('--context', profile.context);
  if (profile.namespace) args.push('--namespace', profile.namespace);
  if (profile.kubeconfig) args.push('--kubeconfig', expandHome(profile.kubeconfig));
  if (!profile.pod) return null;
  args.push('exec', '-it', profile.pod);
  if (profile.container) args.push('-c', profile.container);
  args.push('--', profile.command || '/bin/sh');
  return { command: 'kubectl', args };
}

function connectionTarget(profile) {
  if (profile.kind === 'k8s') {
    const scope = `${profile.context || '默认 context'} / ${profile.namespace || 'default'}`;
    return profile.pod ? `Kubernetes ${scope} / Pod ${profile.pod}` : `Kubernetes ${scope} / kubectl context`;
  }
  if (isLocalShell(profile)) {
    return `本机 Shell ${profile.shell || process.env.SHELL || '/bin/sh'}`;
  }
  return `SSH ${profile.username ? `${profile.username}@` : ''}${profile.host}:${profile.port || 22}`;
}

function quoteCommandPart(value) {
  const text = String(value);
  return /[^A-Za-z0-9_./:@%+=,-]/.test(text) ? JSON.stringify(text) : text;
}

function formatCommand(spec) {
  return [spec.command, ...spec.args].map(quoteCommandPart).join(' ');
}

function testCommand(profile, spec, sshDefaults) {
  if (profile.kind === 'k8s' && profile.pod) return kubeCommand({ ...profile, command: 'true' });
  if (profile.kind === 'k8s') {
    const args = [];
    if (profile.context) args.push('--context', profile.context);
    if (profile.kubeconfig) args.push('--kubeconfig', expandHome(profile.kubeconfig));
    args.push('version', '--request-timeout=10s');
    return { command: 'kubectl', args };
  }
  if (isLocalShell(profile)) {
    return { command: spec.command, args: [...spec.args, '-c', 'true'] };
  }
  return sshCommand({ ...profile, remoteCommand: 'true' }, sshDefaults);
}

class SessionManager {
  constructor({ audit, onClose, getSshSettings = () => SSH_DEFAULTS } = {}) {
    this.sessions = new Map();
    this.audit = audit;
    this.onClose = onClose;
    this.getSshSettings = getSshSettings;
  }

  record(session, type, status, detail) {
    return this.audit?.record({ profile: session.profile, sessionId: session.id, type: session.test ? 'test' : type, status, detail });
  }

  recordLifecycle(session, status, detail) {
    try { this.record(session, 'connection', status, detail); }
    catch (_) { this.emit(session, { type: 'output', stream: 'error', text: '\n[LinkDock] 操作记录写入失败，请检查本机磁盘空间和权限。\n' }); }
  }

  beginAuthWait(session) {
    if (!session || session.status !== 'connecting') return;
    if (session.connectTimer) clearTimeout(session.connectTimer);
    session.connectTimer = null;
    if (session.authTimer) clearTimeout(session.authTimer);
    const timeout = session.authTimeoutMs || SSH_AUTH_TIMEOUT_MS;
    session.authTimer = setTimeout(() => this.timeout(session, `SSH 认证输入超时（${timeout / 1000} 秒）`), timeout);
    session.authTimer.unref?.();
  }

  respondAskpass(session, value) {
    const bridge = session?.askpassBridge;
    if (!bridge) return false;
    const response = String(value ?? '').replace(/[\u0000\r\n]/g, '');
    const temp = `${bridge.responseFile}.${process.pid}.${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(temp, `${response}\n`, { mode: 0o600 });
      fs.renameSync(temp, bridge.responseFile);
      session.awaitingAskpass = false;
      session.awaitingSecret = false;
      session.promptTail = '';
      this.clearAuthChallenge(session);
      return true;
    } catch (_) {
      removeFile(temp);
      return false;
    }
  }

  announceAuthPrompt(session, kind, prompt) {
    if (!session || session.status === 'closed' || !prompt) return;
    const challenge = { id: crypto.randomUUID(), kind, prompt, at: new Date().toISOString() };
    if (session.authChallenge && session.authChallenge.kind === kind && session.authChallenge.prompt === prompt) return;
    session.authChallenge = challenge;
    this.emit(session, { type: 'auth', challenge });
  }

  clearAuthChallenge(session) {
    if (!session?.authChallenge) return;
    session.authChallenge = null;
    this.emit(session, { type: 'auth', challenge: null });
  }

  handleAskpassPrompt(session, rawPrompt) {
    if (!session || session.status === 'closed') return;
    const prompt = extractSshPrompt(rawPrompt) || cleanSshPrompt(rawPrompt);
    if (!prompt) return;
    const kind = classifySshPrompt(prompt);
    if (kind === 'challenge' || kind === 'interactive') session.interactiveAuth = true;
    session.awaitingAskpass = true;
    session.awaitingSecret = true;
    session.promptTail = prompt;
    this.beginAuthWait(session);
    if (kind === 'secret') {
      const lower = prompt.toLowerCase();
      const secretType = /passphrase|私钥|private key|key password/i.test(lower) ? 'passphrase' : 'password';
      const secret = session.askpassSecrets[secretType];
      session.usedSavedSecrets ||= new Set();
      if (secret && !session.usedSavedSecrets.has(secretType)) {
        session.usedSavedSecrets.add(secretType);
        this.emit(session, { type: 'output', stream: 'system', text: '[SSH] 正在使用已保存的密码或私钥口令继续认证…\n' });
        this.respondAskpass(session, secret);
        return;
      }
    }
    // The one-shot test has no live terminal or auth subscription. Return a
    // useful result instead of waiting two minutes for an invisible prompt.
    if (session.test) {
      const reason = kind === 'secret'
        ? `SSH 认证未完成（${session.profile.username}@${session.profile.host}）：请检查登录用户，在编辑页填写正确的密码或私钥口令后重新测试`
        : '服务器要求验证码或其他交互式认证；请保存配置后点击连接，在认证弹窗中完成验证';
      this.timeout(session, reason);
      return;
    }
    const instruction = kind === 'challenge'
      ? '[SSH] 服务器需要短信 / 动态验证码，请在认证弹窗中输入。'
      : kind === 'hostkey'
        ? '[SSH] 服务器请求主机指纹确认，请在认证弹窗中输入 yes 或 no。'
        : kind === 'secret'
          ? '[SSH] 服务器需要密码或私钥口令，请在认证弹窗中输入。'
          : '[SSH] 服务器需要交互式认证，请在认证弹窗中输入。';
    this.announceAuthPrompt(session, kind, prompt);
    this.emit(session, { type: 'output', stream: 'system', text: `${instruction}\n${prompt}\n` });
  }

  watchAskpass(session) {
    const bridge = session?.askpassBridge;
    if (!bridge) return;
    session.askpassTimer = setInterval(() => {
      if (session.status === 'closed') return;
      this.readSshLog(session);
      let prompt;
      try { prompt = fs.readFileSync(bridge.promptFile, 'utf8'); } catch (_) { return; }
      removeFile(bridge.promptFile);
      this.handleAskpassPrompt(session, prompt);
    }, 50);
    session.askpassTimer.unref?.();
  }

  readSshLog(session) {
    if (!session.askpassBridge?.logFile) return;
    let fd;
    try {
      fd = fs.openSync(session.askpassBridge.logFile, 'r');
      const buffer = Buffer.alloc(64 * 1024);
      const length = fs.readSync(fd, buffer, 0, buffer.length, session.sshLogOffset || 0);
      session.sshLogOffset = (session.sshLogOffset || 0) + length;
      const lines = `${session.sshLogTail || ''}${buffer.toString('utf8', 0, length)}`.split(/\r?\n/);
      session.sshLogTail = lines.pop();
      for (const line of lines) {
        const openedChannel = line.match(/^debug1: channel (\d+): new session \[client-session\]/);
        if (openedChannel && session.primarySshChannel === undefined) session.primarySshChannel = Number(openedChannel[1]);
        const endedChannel = line.match(/^debug1: client_input_channel_req: channel (\d+) rtype exit-(?:status|signal)\b/)
          || line.match(/^debug1: channel (\d+): free: client-session\b/);
        if (session.sshControlPath && endedChannel && Number(endedChannel[1]) === session.primarySshChannel && !session.sshSessionEnded) {
          // Closing the interactive channel must also release mux children;
          // otherwise OpenSSH waits for an idle SFTP channel after `exit`.
          session.sshSessionEnded = true;
          // The shell ended, even if a multiplexed subsystem is still open.
          // Do not wait for its process to keep the terminal falsely alive.
          try { session.child?.kill('SIGTERM'); } catch (_) {}
          this.finish(session, null, null, { reason: '远端终端已退出' });
        }
        if (/^Timeout, server .* not responding\./i.test(line)) session.disconnectReason = 'SSH 心跳检测超时，服务器未响应，请检查网络或 VPN 后重新连接';
        else if (/Permission denied \(/i.test(line)) session.disconnectReason = `SSH 认证失败（${session.profile.username}@${session.profile.host}）：服务器拒绝登录，请检查登录用户和认证信息`;
        else if (/Connection (?:reset by|to .* (?:closed by remote host|timed out))|client_loop: send disconnect:|ssh_dispatch_run_fatal:/i.test(line)) session.disconnectReason = cleanSshPrompt(line);
        // A PTY merges stdout and stderr. Warnings and password prompts are
        // not evidence of login; use OpenSSH's authentication/session signal.
        if (/^Authenticated to |^Authentication succeeded|^debug1: Entering interactive session|^debug1: mux_client_request_session: master session id:/.test(line)) this.markConnected(session);
        if (line && !/^(debug\d:|Authenticated to |Transferred:|Bytes per second:)/.test(line)) {
          this.emit(session, { type: 'output', stream: 'system', text: `${line}\n` });
        }
      }
    } catch (_) { /* The log is created after SSH starts. */ }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  start(profile, options = {}) {
    if (!profile) throw new Error('连接不存在');
    profile = normalizeSshProfile(profile);
    const size = terminalSize(options.cols, options.rows);
    const id = `session_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    let spec;
    let sshDefaults;
    let askpassFile;
    let askpassBridge;
    let sshControlDir;
    let sshControlPath;
    let askpassSecrets = { password: '', passphrase: '' };
    let kubeconfigFile;
    let kubeSessionProfile = profile;
    if (profile.kind === 'k8s') {
      if (!profile.pod && !options.test) {
        const prepared = createKubeSessionConfig(profile);
        kubeconfigFile = prepared.file;
        kubeSessionProfile = { ...profile, kubeconfig: prepared.file, context: prepared.context, namespace: prepared.namespace || profile.namespace };
      }
      spec = kubeCommand(profile) || shellCommand(profile);
    } else if (isLocalShell(profile)) {
      spec = shellCommand(profile);
    } else {
      sshDefaults = this.getSshSettings();
      if (!options.test) {
        // Keep the path short enough for macOS Unix-domain sockets, including
        // OpenSSH's temporary suffix. Each terminal gets its own master.
        sshControlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ld-'));
        fs.chmodSync(sshControlDir, 0o700);
        sshControlPath = path.join(sshControlDir, 'c');
      }
      spec = sshCommand(profile, sshDefaults, { controlPath: sshControlPath });
      askpassBridge = createAskpassBridge();
      askpassFile = askpassBridge.file;
      askpassSecrets = {
        password: ['agent', 'key'].includes(profile.authType) ? '' : String(profile.password || ''),
        passphrase: ['agent', 'password'].includes(profile.authType) ? '' : String(profile.privateKeyPassphrase || ''),
      };
    }
    if (options.test) spec = testCommand(profile, spec, sshDefaults);
    if (askpassBridge) spec = { ...spec, args: ['-v', '-E', askpassBridge.logFile, ...spec.args] };

    const env = commandEnvironment(profile);
    if (profile.kind === 'k8s') {
      if (kubeSessionProfile.kubeconfig) env.KUBECONFIG = expandHome(kubeSessionProfile.kubeconfig);
      if (kubeSessionProfile.context) env.LINKDOCK_KUBE_CONTEXT = kubeSessionProfile.context;
      if (kubeSessionProfile.namespace) env.LINKDOCK_KUBE_NAMESPACE = kubeSessionProfile.namespace;
    }
    if (askpassFile) {
      env.SSH_ASKPASS = askpassFile;
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = env.DISPLAY || 'linkdock';
      env.LINKDOCK_ASKPASS_PROMPT = askpassBridge.promptFile;
      env.LINKDOCK_ASKPASS_RESPONSE = askpassBridge.responseFile;
    }
    const session = {
      id,
      profile,
      spec,
      child: null,
      ...createTerminalBuffer(size),
      size,
      status: 'connecting',
      createdAt: new Date().toISOString(),
      history: [],
      sequence: 0,
      listeners: new Set(),
      askpassFile,
      askpassBridge,
      sshControlDir,
      sshControlPath,
      askpassSecrets,
      askpassTimer: null,
      authTimer: null,
      authChallenge: null,
      awaitingAskpass: false,
      kubeconfigFile,
      kubeContext: kubeSessionProfile.context || '',
      kubeNamespace: kubeSessionProfile.namespace || '',
      target: connectionTarget(kubeSessionProfile),
      connectTimeoutMs: spec.command === 'ssh' ? resolveSshSettings(profile, sshDefaults).connectTimeout * 1000 : DEFAULT_CONNECT_TIMEOUT_MS,
      authTimeoutMs: spec.command === 'ssh' ? resolveSshSettings(profile, sshDefaults).authTimeout * 1000 : SSH_AUTH_TIMEOUT_MS,
      connectTimer: null,
      handshakeRequired: profile.kind === 'k8s' ? Boolean(profile.pod) : !isLocalShell(profile),
      manualStop: false,
      failed: false,
      failureReason: null,
      test: Boolean(options.test),
    };
    session.journal = new InputJournal((type, detail) => this.record(session, type, 'submitted', detail));
    this.sessions.set(id, session);
    this.recordLifecycle(session, 'connecting', '开始连接');

    this.emit(session, {
      type: 'output',
      stream: 'system',
      text: `[LinkDock] 正在尝试连接\n目标: ${session.target}\n${spec.command === 'ssh' ? `连接超时: ${session.connectTimeoutMs / 1000} 秒；认证等待: ${session.authTimeoutMs / 1000} 秒` : `超时: ${session.connectTimeoutMs / 1000} 秒`}\n命令: ${formatCommand(askpassBridge ? { ...spec, args: spec.args.slice(3) } : spec)}\n\n`,
    });

    try {
      session.child = pty.spawn(spec.command, spec.args, {
        name: 'xterm-256color',
        ...size,
        env: { ...env, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
        cwd: profile.cwd || (profile.mode === 'local' ? os.homedir() : process.cwd()),
      });
    } catch (error) {
      this.emit(session, { type: 'error', text: error.message });
      this.finish(session, 1, null, { failed: true, reason: error.message });
      return id;
    }

    this.watchAskpass(session);

    if (profile.kind === 'k8s' && !profile.pod) {
      // zsh startup files commonly replace PS1 after reading the environment.
      // Set a session-only prompt after startup so the terminal cannot be
      // mistaken for an ordinary local shell.
      const prompt = `k8s[${String(session.kubeContext || 'context').replace(/[\r\n]/g, ' ')}${session.kubeNamespace ? `/${String(session.kubeNamespace).replace(/[\r\n]/g, ' ')}` : ''}] %~ %# `;
      setTimeout(() => {
        if (session.status === 'closed' || !session.child) return;
        try { session.child.write(`PROMPT=${shellQuote(prompt)}; PS1=$PROMPT; RPROMPT=''\r`); } catch (_) {}
      }, 50).unref?.();
    }

    session.child.onData((text) => {
      if (session.status === 'closed') return;
      if (session.spec.command === 'ssh') this.readSshLog(session);
      else this.markConnected(session);
      this.emit(session, { type: 'output', stream: 'stdout', text: String(text) });
    });
    session.child.onExit(({ exitCode, signal }) => {
      this.readSshLog(session);
      this.finish(session, exitCode, signal || null);
    });

    if (session.handshakeRequired) {
      session.connectTimer = setTimeout(() => this.timeout(session), session.connectTimeoutMs);
      session.connectTimer.unref?.();
    } else {
      this.markConnected(session);
    }
    if (profile.kind === 'k8s' && !profile.pod) {
      this.emit(session, {
        type: 'output',
        stream: 'system',
        text: `Kubernetes 命令终端已就绪：${session.kubeContext || '当前 context'}${session.kubeNamespace ? ` / ${session.kubeNamespace}` : ''}\nkubectl 当前 context：${session.kubeContext || '未指定'}\n可直接输入 kubectl 命令；本会话使用隔离 kubeconfig，不会修改原配置。\n`,
      });
    }
    return id;
  }

  markConnected(session) {
    if (!session || session.status !== 'connecting') return;
    session.status = 'connected';
    this.clearAuthChallenge(session);
    this.recordLifecycle(session, 'connected', '会话已建立');
    if (session.connectTimer) clearTimeout(session.connectTimer);
    session.connectTimer = null;
    if (session.authTimer) clearTimeout(session.authTimer);
    session.authTimer = null;
    session.awaitingAskpass = false;
    session.awaitingSecret = false;
    session.promptTail = '';
    session.journal?.reset();
    this.emit(session, {
      type: 'status',
      status: 'connected',
      target: session.target,
    });
  }

  timeout(session, reason = `连接超时（${session?.connectTimeoutMs / 1000 || DEFAULT_CONNECT_TIMEOUT_MS / 1000} 秒）`) {
    if (!session || session.status !== 'connecting') return;
    try { session.child.kill('SIGTERM'); } catch (_) {}
    this.finish(session, null, 'SIGTERM', { failed: true, reason });
  }

  finish(session, code, signal, details = {}) {
    if (!session || session.status === 'closed') return;
    let wasConnecting = session.status === 'connecting';
    if (session.connectTimer) clearTimeout(session.connectTimer);
    session.connectTimer = null;
    if (session.authTimer) clearTimeout(session.authTimer);
    session.authTimer = null;
    if (session.askpassTimer) clearInterval(session.askpassTimer);
    session.askpassTimer = null;
    this.clearAuthChallenge(session);
    // A test command intentionally exits after authentication. Treat a clean
    // exit as a successful handshake even when the remote shell produced no
    // stdout (common for `ssh host true` and `kubectl exec ... true`).
    if (session.test && wasConnecting && !details.failed && !session.manualStop && code === 0) {
      this.markConnected(session);
      wasConnecting = false;
    }
    const transportFailure = session.spec.command === 'ssh' && !session.manualStop && (code === 255 || signal || session.disconnectReason);
    const failed = Boolean(details.failed || (wasConnecting && !session.manualStop) || transportFailure);
    const reason = details.reason || session.disconnectReason || (code !== null && code !== undefined ? `进程退出，状态码 ${code}` : signal ? `进程收到信号 ${signal}` : '进程提前退出');
    session.failed = failed;
    session.failureReason = failed ? reason : null;
    if (failed) {
      this.emit(session, {
        type: 'output',
        stream: 'error',
        text: `\n[LinkDock] ${wasConnecting ? '连接失败' : '连接已中断'}\n目标: ${session.target}\n原因: ${reason}\n${wasConnecting ? '请检查地址、端口、VPN、Kubernetes context 或凭据。' : '可点击“重新连接”在当前标签中重新建立会话。'}\n\n`,
      });
    } else if (!session.manualStop && !wasConnecting) {
      this.emit(session, { type: 'output', stream: 'system', text: `\n[LinkDock] 会话已结束（${session.target}）\n` });
    }
    session.status = 'closed';
    this.recordLifecycle(session, failed ? 'failed' : 'closed', session.manualStop ? '用户断开 / 退出应用' : reason);
    this.onClose?.(session.id);
    this.emit(session, { type: 'status', status: 'closed', code, signal, failed, reason, target: session.target });
    removeFile(session.askpassFile);
    cleanupAskpassBridge(session.askpassBridge);
    removeFile(session.kubeconfigFile);
    if (session.sshControlDir) fs.rmSync(session.sshControlDir, { recursive: true, force: true });
    setTimeout(() => {
      session.listeners.clear();
      session.terminal?.dispose();
      this.sessions.delete(session.id);
    }, 60_000).unref();
  }

  emit(session, event) {
    let emitted = event;
    if (event.text) {
      if (event.stream === 'stdout' || event.stream === 'stderr') {
        session.promptTail = `${session.promptTail || ''}${event.text}`.slice(-512);
        const prompt = extractSshPrompt(event.text) || extractSshPrompt(session.promptTail);
        if (prompt) {
          const kind = classifySshPrompt(prompt);
          session.awaitingSecret = kind !== 'interactive' && /[:：?]\s*$/.test(prompt);
          if (session.spec.command === 'ssh' && session.status === 'connecting') {
            if (session.awaitingSecret) {
              this.beginAuthWait(session);
              this.announceAuthPrompt(session, kind, prompt);
            }
          }
        }
      }
      emitted = { ...event, seq: ++session.sequence, at: new Date().toISOString() };
      emitted.data = terminalData(event);
      session.terminal?.write(emitted.data);
      session.history.push(emitted);
      if (session.history.length > 500) session.history.shift();
    }
    for (const listener of session.listeners) {
      try { listener(emitted); } catch (_) {}
    }
  }

  get(id) {
    return this.sessions.get(id) || null;
  }

  info(id) {
    const session = this.get(id);
    if (!session) return null;
    return {
      id: session.id,
      profileId: session.profile.id,
      status: session.status,
      createdAt: session.createdAt,
      target: session.target,
      failed: session.failed,
      reason: session.failureReason,
      authChallenge: session.authChallenge,
      cols: session.size?.cols,
      rows: session.size?.rows,
      history: session.history,
    };
  }

  subscribe(id, listener) {
    const session = this.get(id);
    if (!session) return () => {};
    const sequence = session.sequence;
    const size = { ...session.size };
    const pending = [];
    let ready = false, cancelled = false;
    const forward = event => ready ? listener(event) : pending.push(event);
    session.listeners.add(forward);
    session.terminal.write('', () => {
      if (cancelled) return;
      listener({ type: 'snapshot', screen: session.serializer.serialize(), seq: sequence, ...size,
        status: session.status, failed: session.failed, reason: session.failureReason, authChallenge: session.authChallenge });
      ready = true;
      for (const event of pending) listener(event);
    });
    return () => { cancelled = true; session.listeners.delete(forward); };
  }

  waitForClose(id, timeoutMs) {
    const session = this.get(id);
    if (!session) return Promise.reject(new Error('终端会话不存在'));
    timeoutMs ??= session.connectTimeoutMs + 5000;
    if (session.status === 'closed') return Promise.resolve(this.info(id));
    return new Promise((resolve) => {
      let timer;
      const finishWait = () => {
        if (timer) clearTimeout(timer);
        session.listeners.delete(onEvent);
        resolve(this.info(id));
      };
      const onEvent = (event) => {
        if (event.type === 'status' && event.status === 'closed') finishWait();
      };
      session.listeners.add(onEvent);
      timer = setTimeout(() => {
        if (session.status !== 'closed') {
          try { session.child.kill('SIGTERM'); } catch (_) {}
          this.finish(session, null, 'SIGTERM', { failed: true, reason: '测试连接超时' });
        }
        finishWait();
      }, timeoutMs);
      timer.unref?.();
    });
  }

  write(id, data, { agentRequestId } = {}) {
    const session = this.get(id);
    if (!session || session.status === 'closed') throw new Error('终端会话已关闭');
    if (session.agentHold?.expiresAt > Date.now() && session.agentHold.requestId !== agentRequestId) {
      throw Object.assign(new Error('正在确认 Agent 操作，当前终端输入暂时锁定'), { statusCode: 409 });
    }
    const text = String(data ?? '');
    if (text.length > 100_000) throw new Error('单次输入过大');
    if (session.authChallenge || session.awaitingAskpass) {
      if (text === '\x03') { this.stop(id); return; }
      throw new Error('请在认证弹窗中输入认证信息');
    }
    session.journal.write(text, session.awaitingSecret || session.status === 'connecting' || session.terminal.buffer.active.type === 'alternate');
    if (/[\r\n\x03]/.test(text)) session.awaitingSecret = false;
    session.promptTail = '';
    session.inputRevision = (session.inputRevision || 0) + 1;
    session.child.write(text);
  }

  authenticate(id, challengeId, value) {
    const session = this.get(id);
    if (!session || session.status === 'closed') throw new Error('终端会话已关闭');
    if (!session.authChallenge || session.authChallenge.id !== challengeId) throw new Error('认证请求已过期，请按当前提示重新输入');
    const response = String(value ?? '').replace(/[\u0000\r\n]/g, '');
    if (response.length > 4096) throw new Error('认证输入过长');
    if (session.awaitingAskpass) {
      if (!this.respondAskpass(session, response)) throw new Error('无法提交认证信息');
    } else {
      session.child.write(`${response}\r`);
      session.awaitingSecret = false;
      session.promptTail = '';
      this.clearAuthChallenge(session);
    }
    session.journal?.reset();
  }

  resize(id, cols, rows) {
    const session = this.get(id);
    if (!session || session.status === 'closed') throw new Error('终端会话已关闭');
    const size = terminalSize(cols, rows);
    session.child.resize(size.cols, size.rows);
    session.terminal.write('', () => session.terminal.resize(size.cols, size.rows));
    session.size = size;
  }

  stop(id) {
    const session = this.get(id);
    if (!session) return false;
    session.manualStop = true;
    try { session.child.kill('SIGHUP'); } catch (_) {}
    return true;
  }

  stopAll() {
    for (const session of this.sessions.values()) {
      if (session.status === 'closed') continue;
      this.stop(session.id);
      this.finish(session, null, 'SIGTERM');
    }
  }
}

module.exports = {
  SessionManager,
  shellCommand,
  sshCommand,
  kubeCommand,
  connectionTarget,
  createAskpass,
  createAskpassBridge,
  cleanupAskpassBridge,
  classifySshPrompt,
  extractSshPrompt,
  createKubeSessionConfig,
  expandHome,
};

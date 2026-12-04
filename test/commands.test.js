const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');
const { complete } = require('../src/commands');
const { SessionManager, classifySshPrompt, cleanupAskpassBridge, createAskpass, createAskpassBridge, createKubeSessionConfig, extractSshPrompt, kubeCommand, shellCommand, sshCommand } = require('../src/sessions');
const { normalizeRemotePath } = require('../src/transfers');
const { mergeShellEntries } = require('../scripts/import-local-config');

test('command completion prioritizes prefix matches and respects connection kind', () => {
  const kubectl = complete('kubectl get', 'k8s');
  assert.ok(kubectl.length > 0);
  assert.ok(kubectl.every((item) => item.command.startsWith('kubectl get') || item.command.includes('kubectl')));
  assert.equal(complete('docker', 'k8s').some((item) => item.command === 'docker ps'), false);
});

test('SSH and Kubernetes commands are assembled as argument arrays', () => {
  const ssh = sshCommand({ port: 2200, username: 'root', host: '192.0.2.2', privateKeyPath: '/tmp/id' });
  assert.equal(ssh.command, 'ssh');
  assert.deepEqual(ssh.args.slice(0, 5), ['-tt', '-p', '2200', '-i', '/tmp/id']);
  assert.ok(ssh.args.includes('-o'));
  assert.ok(ssh.args.includes('ConnectTimeout=15'));
  assert.ok(ssh.args.includes('ConnectionAttempts=1'));
  assert.ok(ssh.args.includes('StrictHostKeyChecking=accept-new'));
  assert.equal(ssh.args.at(-1), 'root@192.0.2.2');
  const kube = kubeCommand({ context: 'prod', namespace: 'api', pod: 'api-1', container: 'app' });
  assert.deepEqual(kube.args, ['--context', 'prod', '--namespace', 'api', 'exec', '-it', 'api-1', '-c', 'app', '--', '/bin/sh']);
});

test('Kubernetes shell sessions isolate the selected context and namespace', () => {
  const root = fs.mkdtempSync('/tmp/linkdock-kube-config-');
  const fixture = `${root}/fixture-kubectl`;
  const output = {
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'dev',
    contexts: [
      { name: 'dev', context: { cluster: 'dev', user: 'dev', namespace: 'default' } },
      { name: 'example-cluster', context: { cluster: 'prod', user: 'prod', namespace: 'example-app' } },
    ],
    clusters: [],
    users: [],
  };
  fs.writeFileSync(fixture, `#!/bin/sh\nprintf '%s' '${JSON.stringify(output).replaceAll("'", "'\\''")}'\n`, { mode: 0o700 });
  try {
    const prepared = createKubeSessionConfig({ context: 'example-cluster', namespace: 'example-app' }, { kubectl: fixture });
    const isolated = JSON.parse(fs.readFileSync(prepared.file, 'utf8'));
    assert.equal(prepared.context, 'example-cluster');
    assert.equal(isolated['current-context'], 'example-cluster');
    assert.equal(isolated.contexts.find(item => item.name === 'example-cluster').context.namespace, 'example-app');
    fs.unlinkSync(prepared.file);
    assert.throws(() => createKubeSessionConfig({ context: 'missing' }, { kubectl: fixture }), /context 不存在/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local shells start as login-interactive sessions so zsh aliases are loaded', () => {
  assert.deepEqual(shellCommand({ shell: '/bin/zsh' }), { command: '/bin/zsh', args: ['-l', '-i'] });
  assert.deepEqual(shellCommand({ shell: '/bin/sh', loginShell: false }), { command: '/bin/sh', args: [] });
});

test('SSH askpass works without a Node executable in PATH', () => {
  const file = createAskpass("p'ass-word");
  try {
    const password = spawnSync(file, ['Password:'], { encoding: 'utf8' });
    const hostKey = spawnSync(file, ['Are you sure you want to continue connecting (yes/no)?'], { encoding: 'utf8' });
    assert.equal(password.status, 0);
    assert.equal(password.stdout, "p'ass-word\n");
    assert.equal(hostKey.status, 0);
    assert.equal(hostKey.stdout, 'yes\n');
  } finally {
    try { fs.unlinkSync(file); } catch (_) {}
  }
});

test('SSH askpass bridge forwards an OTP instead of guessing the saved password', { timeout: 10000 }, async t => {
  assert.equal(classifySshPrompt('Verification code:'), 'challenge');
  assert.equal(classifySshPrompt('(user) Please Input Mfa Code (SMS):'), 'challenge');
  assert.equal(classifySshPrompt('Two-Step Vertification required'), 'challenge');
  assert.equal(classifySshPrompt('Duo push approval:'), 'challenge');
  assert.equal(extractSshPrompt('Two-Step Vertification required\n(user) Please Input Mfa Code (SMS):\n\u001b]0;GateShell\u0007\u001b[23;1HNo more instances'), '(user) Please Input Mfa Code (SMS):');
  assert.equal(classifySshPrompt('Enter passphrase for key:'), 'secret');
  assert.equal(classifySshPrompt('Are you sure you want to continue connecting (yes/no)?'), 'hostkey');
  const bridge = createAskpassBridge();
  const child = spawn(bridge.file, ['Verification code:'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', stderr = '', spawnError;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', error => { spawnError = error; });
  const closed = new Promise(resolve => child.once('close', code => resolve(code)));
  t.after(() => { try { child.kill('SIGTERM'); } catch (_) {} cleanupAskpassBridge(bridge); });
  let prompt = '';
  // Parallel SSH fixtures and macOS executable checks can delay process startup.
  // Wait for the actual protocol event, with a bounded failure and diagnostics.
  const deadline = Date.now() + 8000;
  while (!prompt && Date.now() < deadline) {
    if (spawnError) throw spawnError;
    if (child.exitCode !== null) throw new Error(`Askpass exited before prompting: ${stderr}`);
    try { prompt = fs.readFileSync(bridge.promptFile, 'utf8'); } catch (_) {}
    if (!prompt) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(prompt, 'Verification code:', `Askpass did not publish its prompt: ${stderr}`);
  fs.writeFileSync(bridge.responseFile, '654321\n', { mode: 0o600 });
  const code = await closed;
  assert.equal(code, 0);
  assert.equal(output, '654321\n');
  assert.equal(fs.existsSync(bridge.promptFile), false);
});

test('SSH MFA prompts emit a dedicated authentication challenge for the UI', () => {
  const manager = new SessionManager();
  const events = [];
  const session = {
    id: 'session_auth_test',
    status: 'connecting',
    authChallenge: null,
    askpassBridge: { responseFile: '/tmp/linkdock-auth-test-response' },
    askpassSecrets: { password: '', passphrase: '' },
    askpassTimer: null,
    authTimer: null,
    connectTimer: null,
    awaitingAskpass: false,
    awaitingSecret: false,
    promptTail: '',
    history: [],
    sequence: 0,
    listeners: new Set([event => events.push(event)]),
    profile: { id: 'profile_auth_test', name: 'MFA test' },
    spec: { command: 'ssh' },
  };
  manager.sessions.set(session.id, session);
  manager.handleAskpassPrompt(session, '(user) Please Input Mfa Code (SMS):');
  assert.equal(session.authChallenge.kind, 'challenge');
  assert.equal(session.authChallenge.prompt, '(user) Please Input Mfa Code (SMS):');
  assert.ok(events.some(event => event.type === 'auth' && event.challenge?.kind === 'challenge'));
  manager.clearAuthChallenge(session);
  clearTimeout(session.authTimer);
});

test('remote paths are normalized without control characters', () => {
  assert.equal(normalizeRemotePath('tmp\n/releases'), '/tmp/releases');
  assert.equal(normalizeRemotePath('/var/lib'), '/var/lib');
});

test('Xterminal imports retain the display title and original group', () => {
  const [profile] = mergeShellEntries([], [{
    source: 'xterminal',
    host: '192.0.2.2',
    port: 22,
    username: 'root',
    password: 'secret',
    title: '生产 API 节点',
    group: '生产环境',
  }]);
  assert.equal(profile.name, '生产 API 节点');
  assert.equal(profile.group, '生产环境');
  assert.deepEqual(profile.importedFrom, ['xterminal']);
});

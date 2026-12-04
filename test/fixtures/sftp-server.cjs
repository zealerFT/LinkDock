const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { Transform } = require('node:stream');
const { once } = require('node:events');
const { Server } = require('ssh2');

async function fixture({ otp = false, delay = 0, noSftp = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-sftp-fixture-'));
  const remote = path.join(dir, 'remote'); fs.mkdirSync(remote);
  fs.mkdirSync(path.join(remote, '上传 目录'));
  fs.writeFileSync(path.join(remote, '说明.txt'), 'fixture directory');
  fs.writeFileSync(path.join(dir, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /dev/null "$@"\n', { mode: 0o700 });
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' } });
  const clients = new Set(), children = new Set();
  const state = { connections: 0, authenticated: 0, input: '', sftpChannels: 0, exec: [] };
  const server = new Server({ hostKeys: [privateKey] }, client => {
    state.connections++; clients.add(client);
    client.on('error', () => {}); client.on('close', () => clients.delete(client));
    client.on('authentication', ctx => {
      if (ctx.username !== 'fixture') return ctx.reject(['password', 'keyboard-interactive']);
      if (otp) {
        if (ctx.method !== 'keyboard-interactive') return ctx.reject(['keyboard-interactive']);
        ctx.prompt([{ prompt: 'Password:', echo: false }], values => {
          if (values[0] !== 'fixture-password') return ctx.reject(['keyboard-interactive']);
          ctx.prompt([{ prompt: 'Please Input Mfa Code (SMS):', echo: false }], codes => codes[0] === '654321' ? ctx.accept() : ctx.reject(['keyboard-interactive']));
        });
      } else if (ctx.method === 'password' && ctx.password === 'fixture-password') ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      state.authenticated++;
      client.on('session', accept => {
        const session = accept();
        session.on('pty', accept => accept());
        const shell = accept => {
          const stream = accept(); stream.write('fixture> ');
          stream.on('data', data => {
            state.input += data.toString();
            if (data.toString().trim() === 'exit') { stream.exit(0); stream.end(); }
            else stream.write(`received: ${data.toString()}\r\nfixture> `);
          });
        };
        session.on('shell', shell);
        session.on('exec', (accept, reject, info) => {
          state.exec.push(info.command);
          if (info.command.startsWith('cd -- ')) return shell(accept);
          const stream = accept(); stream.exit(0); stream.end();
        });
        // Run the real platform SFTP server, including OpenSSH extensions,
        // over this already-authenticated SSH channel. No system sshd setup.
        session.on('subsystem', (accept, reject, info) => {
          if (noSftp || info.name !== 'sftp') return reject();
          state.sftpChannels++;
          const stream = accept();
          const child = spawn('/usr/libexec/sftp-server', ['-d', remote], { cwd: remote, stdio: ['pipe', 'pipe', 'pipe'] });
          children.add(child);
          child.on('error', () => stream.end());
          child.stdin.on('error', () => {});
          stream.on('error', () => {});
          stream.pipe(child.stdin);
          if (delay) child.stdout.pipe(new Transform({ transform(chunk, encoding, callback) { setTimeout(() => callback(null, chunk), delay); } })).pipe(stream);
          else child.stdout.pipe(stream);
          child.stderr.pipe(stream.stderr);
          child.on('close', code => { children.delete(child); if (!stream.destroyed) { stream.exit(code || 0); stream.end(); } });
          stream.on('close', () => child.kill());
        });
      });
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const profile = { name: 'SFTP 测试机', group: '文件测试', kind: 'shell', mode: 'ssh', host: '127.0.0.1', port: server.address().port,
    username: 'fixture', authType: 'password', password: 'fixture-password', transferProtocol: 'sftp', env: { PATH: dir },
    sshOptions: { UserKnownHostsFile: path.join(dir, 'known_hosts'), GlobalKnownHostsFile: '/dev/null', IdentityAgent: 'none' } };
  return { dir, remote, profile, state, async close() {
    for (const child of children) child.kill();
    for (const client of clients) client.end();
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  } };
}
module.exports = { fixture };

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const u32 = value => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const u64 = value => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b; };
const string = value => { const b = Buffer.isBuffer(value) ? value : Buffer.from(String(value)); return Buffer.concat([u32(b.length), b]); };

class Reader {
  constructor(buffer) { this.buffer = buffer; this.offset = 0; }
  uint() { const value = this.buffer.readUInt32BE(this.offset); this.offset += 4; return value; }
  long() { const value = Number(this.buffer.readBigUInt64BE(this.offset)); this.offset += 8; return value; }
  bytes() {
    const size = this.uint();
    if (size > this.buffer.length - this.offset) throw new Error('SFTP 返回了不完整的数据');
    const result = this.buffer.subarray(this.offset, this.offset + size); this.offset += size; return result;
  }
  text() { return this.bytes().toString('utf8'); }
  attrs() {
    const flags = this.uint(), result = {};
    if (flags & 1) result.size = this.long();
    if (flags & 2) { this.uint(); this.uint(); }
    if (flags & 4) result.mode = this.uint();
    if (flags & 8) { this.uint(); result.modifiedAt = this.uint() * 1000; }
    if (flags & 0x80000000) { const count = this.uint(); for (let i = 0; i < count; i++) { this.bytes(); this.bytes(); } }
    result.type = (result.mode & 0o170000) === 0o040000 ? 'directory' : (result.mode & 0o170000) === 0o120000 ? 'symlink' : 'file';
    return result;
  }
}

function expect(packet, type) {
  const reader = new Reader(packet.subarray(1));
  reader.uint(); // request ID
  if (packet[0] === 101) {
    const code = reader.uint(), message = reader.text();
    if (code === 0 && type === 101) return reader;
    const labels = { 1: '目录读取完成', 2: '路径不存在', 3: '没有权限访问目录或写入文件', 4: '远端文件操作失败', 8: '服务器不支持此文件操作' };
    const error = new Error(`${labels[code] || 'SFTP 操作失败'}${message ? `：${message}` : ''}`);
    error.sftpCode = code;
    throw error;
  }
  if (packet[0] !== type) throw new Error('SFTP 返回了意外的数据类型');
  return reader;
}

// SFTP v3 runs over a subsystem channel in the terminal's authenticated
// OpenSSH connection. No password, MFA answer or remote shell command here.
class SftpChannel {
  constructor(session, { timeout = 30000 } = {}) {
    this.session = session;
    this.timeout = timeout;
    this.pending = new Map();
    this.sequence = 0;
    this.buffer = Buffer.alloc(0);
    this.extensions = new Map();
    this.stderr = '';
    this.closed = false;
    this.ready = new Promise((resolve, reject) => { this.resolveReady = resolve; this.rejectReady = reject; });
    this.ready.catch(() => {});
    if (!session.sshControlPath || !fs.existsSync(session.sshControlPath)) {
      this.fail(new Error('当前 SSH 会话尚未准备好文件服务，请稍后刷新；旧会话请重新连接'));
      return;
    }
    const args = ['-T', '-S', session.sshControlPath, '-o', 'ControlMaster=no', '-o', 'ControlPersist=no',
      // OpenSSH otherwise falls back to a fresh TCP login if a master dies.
      '-o', 'ProxyCommand=/usr/bin/false', '-o', 'BatchMode=yes', '-o', 'LogLevel=ERROR',
      '-p', String(session.profile.port || 22), '-s', `${session.profile.username}@${session.profile.host}`, 'sftp'];
    this.child = spawn(session.spec.command, args, { env: { ...process.env, ...session.profile.env }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.on('error', error => this.fail(error));
    this.child.on('close', () => this.fail(new Error(`文件通道已关闭${this.stderr.trim() ? `：${this.stderr.trim()}` : '，请检查服务器是否允许 SFTP'}`)));
    this.child.stdin.on('error', error => this.fail(error));
    this.child.stdout.on('data', chunk => this.receive(chunk));
    this.child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk.toString()).slice(-1200); });
    this.readyTimer = setTimeout(() => this.fail(new Error('SFTP 服务响应超时；服务器可能未开放文件传输')), 15000);
    this.readyTimer.unref?.();
    this.send(Buffer.concat([Buffer.from([1]), u32(3)]));
  }

  send(packet) { this.child.stdin.write(Buffer.concat([u32(packet.length), packet])); }

  receive(chunk) {
    if (this.closed) return;
    try {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 4) {
        const length = this.buffer.readUInt32BE(0);
        if (length < 5 || length > 4 * 1024 * 1024) throw new Error('SFTP 数据帧长度无效');
        if (this.buffer.length < length + 4) return;
        const packet = this.buffer.subarray(4, length + 4);
        this.buffer = this.buffer.subarray(length + 4);
        if (packet[0] === 2) {
          const reader = new Reader(packet.subarray(1));
          if (reader.uint() !== 3) throw new Error('服务器不支持 SFTP v3');
          while (reader.offset < reader.buffer.length) this.extensions.set(reader.text(), reader.text());
          clearTimeout(this.readyTimer); this.resolveReady(this);
          continue;
        }
        const id = packet.readUInt32BE(1), pending = this.pending.get(id);
        if (!pending) throw new Error('SFTP 返回了未知的请求编号');
        this.pending.delete(id); clearTimeout(pending.timer); pending.resolve(packet);
      }
    } catch (error) { this.fail(error); }
  }

  async request(type, ...parts) {
    await this.ready;
    if (this.closed) throw this.error;
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error('远端文件操作超时，请检查 SSH 连接')), this.timeout);
      timer.unref?.(); this.pending.set(id, { resolve, reject, timer });
      this.send(Buffer.concat([Buffer.from([type]), u32(id), ...parts]));
    });
  }

  async realpath(value) {
    const reader = expect(await this.request(16, string(value)), 104);
    if (!reader.uint()) throw new Error('服务器未返回目录路径');
    return reader.text();
  }

  async stat(value) {
    try { return expect(await this.request(17, string(value)), 105).attrs(); }
    catch (error) { if (error.sftpCode === 2) return null; throw error; }
  }

  async lstat(value) {
    try { return expect(await this.request(7, string(value)), 105).attrs(); }
    catch (error) { if (error.sftpCode === 2) return null; throw error; }
  }

  async mkdir(value, mode = 0o755) { expect(await this.request(14, string(value), u32(4), u32(mode)), 101); }
  async rmdir(value) { expect(await this.request(15, string(value)), 101); }
  async chmod(value, mode) { expect(await this.request(9, string(value), u32(4), u32(mode)), 101); }
  async readlink(value) { const reader = expect(await this.request(19, string(value)), 104); reader.uint(); return reader.text(); }

  async read(handle, offset, size) {
    try { return expect(await this.request(5, string(handle), u64(offset), u32(size)), 103).bytes(); }
    catch (error) { if (error.sftpCode === 1) return null; throw error; }
  }

  async *readFile(value, size, check = () => {}) {
    const handle = expect(await this.request(3, string(value), u32(1), u32(0)), 102).bytes();
    const pending = []; let offset = 0;
    const block = async (position, length) => {
      const chunks = []; let received = 0;
      while (received < length) {
        check(); const data = await this.read(handle, position + received, length - received);
        if (!data?.length) throw new Error('远端文件在下载期间变小，请刷新后重试');
        received += data.length; chunks.push(data);
      }
      return Buffer.concat(chunks);
    };
    try {
      while (offset < size || pending.length) {
        check();
        while (offset < size && pending.length < 16) {
          const length = Math.min(32768, size - offset);
          pending.push(block(offset, length).then(data => ({ data }), error => ({ error }))); offset += length;
        }
        const result = await pending.shift();
        if (result.error) throw result.error;
        yield result.data;
      }
    } finally { await Promise.all(pending); await this.closeHandle(handle).catch(() => {}); }
  }

  async list(value) {
    const directory = await this.realpath(value || '.');
    const handle = expect(await this.request(11, string(directory)), 102).bytes();
    const entries = []; let truncated = false;
    try {
      while (true) {
        let reader;
        try { reader = expect(await this.request(12, string(handle)), 104); }
        catch (error) { if (error.sftpCode === 1) break; throw error; }
        const count = reader.uint();
        if (!count) break;
        for (let i = 0; i < count; i++) {
          const name = reader.text(); reader.text(); const attrs = reader.attrs();
          if (name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0')) entries.push({ name, ...attrs });
        }
        if (entries.length >= 10000) { truncated = true; break; }
      }
    } finally { await this.closeHandle(handle).catch(() => {}); }
    entries.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
    return { path: directory, entries, truncated };
  }

  async open(value, mode = 0o644) { return expect(await this.request(3, string(value), u32(2 | 8 | 32), u32(4), u32(mode)), 102).bytes(); }
  async write(handle, offset, data) { expect(await this.request(6, string(handle), u64(offset), string(data)), 101); }
  async closeHandle(handle) { expect(await this.request(4, string(handle)), 101); }
  async remove(value) { expect(await this.request(13, string(value)), 101); }
  async rename(from, to, overwrite) {
    if (overwrite) {
      if (!this.extensions.has('posix-rename@openssh.com')) throw new Error('服务器不支持安全覆盖，请更改文件名后上传');
      expect(await this.request(200, string('posix-rename@openssh.com'), string(from), string(to)), 101);
    } else expect(await this.request(18, string(from), string(to)), 101);
  }

  fail(error = new Error('文件通道已关闭')) {
    if (this.closed) return;
    this.closed = true; this.error = error;
    clearTimeout(this.readyTimer); this.rejectReady(error);
    for (const { reject, timer } of this.pending.values()) { clearTimeout(timer); reject(error); }
    this.pending.clear(); this.child?.stdin.end(); this.child?.kill();
  }
}

module.exports = { SftpChannel };

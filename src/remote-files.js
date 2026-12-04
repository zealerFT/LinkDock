const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SftpChannel } = require('./sftp-channel');
const { TransferQueue } = require('./transfer-queue');

function problem(message, statusCode = 400) { const error = new Error(message); error.statusCode = statusCode; return error; }
function remotePath(value = '.') {
  if (typeof value !== 'string' || !value || value.includes('\0') || Buffer.byteLength(value) > 4096) throw problem('远程路径无效');
  return value;
}
function entryName(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\/\0]/.test(value)) throw problem('名称无效，不能包含 /');
  return value;
}
const shellQuote = value => `'${String(value).replaceAll("'", "'\"'\"'")}'`;
const finished = job => ['completed', 'failed', 'cancelled'].includes(job.status);

class RemoteFiles {
  constructor({ sessions, audit, getTransferSettings }) {
    this.sessions = sessions; this.audit = audit; this.channels = new Map(); this.jobs = new Map(); this.listeners = new Set();
    this.queue = new TransferQueue(getTransferSettings ? () => getTransferSettings().maxConcurrent : undefined);
  }

  session(id) {
    const session = this.sessions.get(id);
    if (!session || session.status !== 'connected' || session.sshSessionEnded) throw problem('请先连接 SSH；当前终端已经断开或仍在认证', 409);
    if (session.spec.command !== 'ssh') throw problem('文件面板仅用于 SSH 连接', 409);
    return session;
  }

  async channel(id) {
    let session = this.session(id);
    // OpenSSH's authenticated signal can precede creation of the mux socket.
    for (let i = 0; session.sshControlPath && !fs.existsSync(session.sshControlPath) && i < 40; i++) {
      await new Promise(resolve => setTimeout(resolve, 50)); session = this.session(id);
    }
    let client = this.channels.get(id);
    if (!client || client.closed) { client = new SftpChannel(session); this.channels.set(id, client); }
    await client.ready;
    this.session(id);
    return client;
  }

  async list(id, directory = '.') { return (await this.channel(id)).list(remotePath(directory)); }

  async directory(id, value) {
    const client = await this.channel(id), directory = await client.realpath(remotePath(value));
    if ((await client.stat(directory))?.type !== 'directory') throw problem('目标不是文件夹');
    return directory;
  }

  async walk(id, source) {
    const client = await this.channel(id), entries = [];
    const visit = async (target, relative = '', depth = 0) => {
      this.session(id);
      if (depth > 64 || entries.length >= 10000) throw problem('目录过大，请分批操作（最多 10000 项、64 层）');
      const attrs = await client.lstat(target);
      if (!attrs) throw problem('路径不存在', 404);
      entries.push({ ...attrs, path: target, relative });
      if (attrs.type === 'directory') {
        const listing = await client.list(target);
        if (listing.truncated) throw problem('目录过大，请分批操作');
        for (const entry of listing.entries) await visit(path.posix.join(target, entry.name), path.posix.join(relative, entry.name), depth + 1);
      }
    };
    await visit(remotePath(source)); return entries;
  }

  async operate(id, { action, path: target, name, mode, recursive = false }) {
    const session = this.session(id), client = await this.channel(id);
    target = remotePath(target);
    const operationId = crypto.randomUUID();
    const detail = `${action} · ${target}${name ? ` → ${name}` : ''}${mode ? ` · ${mode}` : ''}`;
    const record = (status, extra = '') => this.audit?.record({ type: 'file', status, profile: session.profile, sessionId: id, operationId, detail: detail + extra });
    if (!['touch', 'mkdir', 'rename', 'chmod', 'delete'].includes(action)) throw problem('不支持的文件操作');
    record('started');
    try {
      if (action === 'touch' || action === 'mkdir') {
        target = path.posix.join(await this.directory(id, target), entryName(name));
        if (await client.lstat(target)) throw problem('同名文件或文件夹已存在', 409);
        if (action === 'mkdir') await client.mkdir(target);
        else { const handle = await client.open(target); await client.closeHandle(handle); }
      } else {
        if (!target.startsWith('/') || path.posix.normalize(target) === '/') throw problem('不能操作远程根目录');
        const attrs = await client.lstat(target);
        if (!attrs) throw problem('路径不存在', 404);
        if (action === 'rename') {
          const destination = path.posix.join(path.posix.dirname(target), entryName(name));
          if (await client.lstat(destination)) throw problem('同名文件或文件夹已存在', 409);
          await client.rename(target, destination, false); target = destination;
        } else if (action === 'chmod') {
          if (attrs.type === 'symlink') throw problem('请打开符号链接的目标后修改权限');
          if (typeof mode !== 'string' || !/^[0-7]{3,4}$/.test(mode)) throw problem('请输入 3 或 4 位八进制权限，例如 644、755');
          await client.chmod(target, parseInt(mode, 8));
        } else if (attrs.type === 'directory') {
          if (recursive !== true) throw problem('删除文件夹需要确认同时删除所有内容');
          for (const entry of (await this.walk(id, target)).reverse()) {
            this.session(id);
            // Recheck the type: never traverse a link introduced after listing.
            const now = await client.lstat(entry.path);
            if (entry.type === 'directory' && now?.type === 'directory') await client.rmdir(entry.path);
            else if (now) await client.remove(entry.path);
          }
        } else await client.remove(target);
      }
      record('completed'); return { ok: true, path: target };
    } catch (error) { record('failed', `\n${error.message}`); throw error; }
  }

  async terminal(id, target, { newTerminal = false, cols, rows } = {}) {
    const directory = await this.directory(id, target), session = this.session(id);
    if (/[\r\n]/.test(directory)) throw problem('目录名含换行符，无法提交到交互终端');
    if (newTerminal) {
      const remoteCommand = `cd -- ${shellQuote(directory)} && exec "\${SHELL:-/bin/sh}" -l`;
      const sessionId = this.sessions.start({ ...session.profile, remoteCommand }, { cols, rows });
      return { sessionId, session: this.sessions.info(sessionId) };
    }
    if (session.terminal.buffer.active.type === 'alternate' || session.journal.line.length || session.journal.edited) throw problem('请先退出全屏应用并清空当前输入行，再进入目录', 409);
    const command = `cd -- ${shellQuote(directory)}`;
    this.sessions.write(id, `${command}\r`); return { ok: true, command };
  }

  async createTask(id, fields) {
    const session = this.session(id), client = await this.channel(id);
    this.prune();
    const job = { id: crypto.randomUUID(), sessionId: id, profile: session.profile, client, sent: 0, status: 'pending', listeners: new Set(), startedAt: Date.now(), ...fields };
    this.jobs.set(job.id, job); this.record(job, 'started'); this.emit(job, true); return job;
  }

  checkTask(job) { if (job.cancelled) throw new Error('传输已取消'); if (job.inputError) throw job.inputError; if (job.sessionId) this.session(job.sessionId); }
  async runTask(job, work, parentJob) {
    try {
      this.checkTask(job); job.status = 'queued'; this.emit(job, true);
      const execute = async () => {
        this.checkTask(job); job.status = 'uploading'; this.emit(job, true);
        await work(); if (!job.committing) this.checkTask(job); job.status = 'completed';
      };
      if (parentJob && job.parentId === parentJob.id && this.queue.active.has(parentJob)) await execute();
      else await this.queue.run(job, execute);
    } catch (error) { job.status = job.cancelled ? 'cancelled' : 'failed'; job.error = error.message; }
    this.record(job, job.status, job.error); this.emit(job, true); return this.view(job);
  }

  async external(profile, fields, work) {
    const job = { id: crypto.randomUUID(), profile, sent: 0, status: 'pending', listeners: new Set(), startedAt: Date.now(), indeterminate: true, ...fields };
    this.prune(); this.jobs.set(job.id, job); this.record(job, 'started');
    const controller = new AbortController(); job.onCancel = () => controller.abort();
    return this.runTask(job, async () => { await work(controller.signal); job.sent = job.size; });
  }

  prune() {
    for (const [id, job] of this.jobs) if (this.jobs.size >= 50 && finished(job) && !job.listeners.size) this.jobs.delete(id);
    if (this.jobs.size >= 1000) throw problem('传输队列已满，请等待部分任务完成', 429);
  }

  listJobs() { return [...this.jobs.values()].filter(job => !job.parentId).map(job => this.view(job)); }
  subscribeAll(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }

  view(job) {
    return { id: job.id, sessionId: job.sessionId, profileName: job.profile.name, fileName: job.fileName,
      directory: job.directory, destination: job.destination, size: job.size, sent: job.sent,
      percent: job.size ? Math.floor(job.sent / job.size * 100) : job.status === 'completed' ? 100 : 0,
      status: job.status, operation: job.operation || 'upload', filesDone: job.filesDone, filesTotal: job.filesTotal,
      clientId: job.clientId || '', indeterminate: Boolean(job.indeterminate),
      error: job.error || '', startedAt: job.startedAt, auditWarning: job.auditWarning || '' };
  }

  get(id) { const job = this.jobs.get(id); if (!job) throw problem('上传任务不存在', 404); return job; }
  emit(job, force = false) {
    if (!force && Date.now() - (job.lastEvent || 0) < 80) return;
    job.lastEvent = Date.now();
    for (const listener of job.listeners) listener(this.view(job));
    if (!job.parentId) for (const listener of this.listeners) listener(this.view(job));
  }
  subscribe(id, listener) { const job = this.get(id); job.listeners.add(listener); listener(this.view(job)); return () => job.listeners.delete(listener); }
  record(job, status, error = '') {
    try { this.audit?.record({ type: job.operation === 'download' ? 'download' : 'upload', status, profile: job.profile, sessionId: job.sessionId, operationId: job.id,
      detail: `${job.fileName} → ${job.destination} · ${job.sent}/${job.size} bytes · ${job.protocol || 'SFTP'}${error ? `\n${error}` : ''}` }); }
    catch (_) { job.auditWarning = '操作记录写入失败，请检查本机磁盘'; }
  }

  async create({ sessionId, fileName, remotePath: directory = '.', size, overwrite = false, clientId }, { parentJob } = {}) {
    if (typeof fileName !== 'string' || !fileName || fileName === '.' || fileName === '..' || /[\/\0]/.test(fileName)) throw problem('文件名无效');
    if (!Number.isSafeInteger(size) || size < 0) throw problem('文件大小无效');
    if (typeof overwrite !== 'boolean') throw problem('覆盖选项无效');
    const session = this.session(sessionId), client = await this.channel(sessionId);
    directory = await client.realpath(remotePath(directory));
    const attrs = await client.stat(directory);
    if (attrs?.type !== 'directory') throw problem('上传目标不是文件夹');
    const destination = path.posix.join(directory, fileName), existing = await client.stat(destination);
    if (existing && !overwrite) throw problem('目标文件已存在，是否覆盖？', 409);
    if (existing && existing.type !== 'file') throw problem('同名目标不是普通文件，请选择其他文件名');
    if (existing && !client.extensions.has('posix-rename@openssh.com')) throw problem('服务器不支持安全覆盖，请更改文件名后上传');
    this.prune();
    const id = crypto.randomUUID();
    const job = { id, sessionId, profile: session.profile, client, fileName, directory, destination, size, sent: 0,
      overwrite: Boolean(existing && overwrite), mode: existing?.mode ? existing.mode & 0o777 : 0o644, status: 'pending', listeners: new Set(), startedAt: Date.now(),
      parentId: parentJob?.id, clientId: typeof clientId === 'string' ? clientId.slice(0, 100) : '' };
    job.tempPath = path.posix.join(directory, `.linkdock-${id}.part`);
    job.timer = setTimeout(() => this.cancel(id), 60000); job.timer.unref?.();
    this.jobs.set(id, job); this.record(job, 'started'); this.emit(job, true);
    return this.view(job);
  }

  async upload(id, input, { parentJob } = {}) {
    const job = this.get(id);
    if (job.status !== 'pending') throw problem('上传任务已开始或已结束', 409);
    clearTimeout(job.timer);
    const onError = error => { job.inputError = error; if (job.status === 'queued') this.queue.cancel(job, error); };
    if (typeof input !== 'function') { job.input = input; input.on('error', onError); }
    try { return await this.runTask(job, () => this.transferContent(job, typeof input === 'function' ? input() : input), parentJob); }
    finally { if (typeof input !== 'function') { input.off('error', onError); if (!input.readableEnded) input.destroy(); } job.input = null; }
  }

  async transferContent(job, input) {
    job.input = input;
    input.setTimeout?.(60000, () => input.destroy(new Error('文件数据接收超时')));
    let handle, opened = false, offset = 0, writeError;
    // A stop/disconnect can arrive while SFTP OPEN is still in flight, before
    // the async iterator has installed its own input error listener.
    const inputError = error => { writeError ||= error; };
    input.on('error', inputError);
    const writes = new Set();
    const check = () => {
      if (job.cancelled) throw problem('上传已取消', 409);
      if (writeError) throw writeError;
      this.session(job.sessionId);
    };
    try {
      handle = await job.client.open(job.tempPath, job.mode); opened = true; check();
      for await (const chunk of input) {
        check();
        if (offset + chunk.length > job.size) throw problem('文件数据超过声明大小');
        for (let start = 0; start < chunk.length; start += 32768) {
          check();
          const data = chunk.subarray(start, start + 32768), position = offset; offset += data.length;
          let write;
          write = job.client.write(handle, position, data).then(() => { job.sent += data.length; this.emit(job); }, error => { writeError ||= error; })
            .finally(() => writes.delete(write));
          writes.add(write);
          if (writes.size >= 16) { await Promise.race(writes); check(); }
        }
      }
      await Promise.all(writes); check();
      if (offset !== job.size) throw problem('上传中断：收到的文件大小不完整');
      job.status = 'finalizing'; this.emit(job, true);
      await job.client.closeHandle(handle); handle = null; check();
      const stored = await job.client.stat(job.tempPath);
      if (stored?.size !== job.size) throw new Error('远端文件大小校验失败');
      if (!job.overwrite && await job.client.stat(job.destination)) throw problem('目标文件已存在，请重新上传并确认是否覆盖', 409);
      check();
      // Once the rename starts it is a commit; cancellation cannot undo it.
      job.committing = true;
      await job.client.rename(job.tempPath, job.destination, job.overwrite);
      opened = false;
    } catch (error) {
      await Promise.all(writes);
      if (handle) await job.client.closeHandle(handle).catch(() => {});
      let remaining = '';
      if (opened) await job.client.remove(job.tempPath).catch(() => { remaining = `；未完成的临时文件可能保留在 ${job.tempPath}`; });
      throw new Error(`${job.cancelled ? '上传已取消' : error.message}${remaining}`);
    } finally { input.off('error', inputError); if (!input.readableEnded) input.destroy(); job.input = null; }
  }

  cancel(id) {
    const job = this.get(id);
    if (finished(job) || job.committing) return this.view(job);
    job.cancelled = true; clearTimeout(job.timer);
    if (job.status === 'pending') { job.status = 'cancelled'; this.record(job, 'cancelled'); }
    else if (job.status === 'queued') { job.status = 'cancelled'; this.queue.cancel(job); job.input?.destroy(); }
    else { job.status = 'cancelling'; job.input?.destroy(new Error('上传已取消')); job.onCancel?.(); }
    this.emit(job, true); return this.view(job);
  }

  closeSession(id) {
    const client = this.channels.get(id); client?.fail(new Error('SSH 已断开，文件操作已停止')); this.channels.delete(id);
    for (const job of this.jobs.values()) {
      if (job.sessionId !== id || finished(job)) continue;
      clearTimeout(job.timer);
      if (job.status === 'queued') { this.queue.cancel(job, new Error('SSH 已断开，文件操作已停止')); job.input?.destroy(); continue; }
      if (job.status === 'pending') { job.status = 'failed'; job.error = 'SSH 已断开，请重新连接后上传'; this.record(job, 'failed', job.error); this.emit(job, true); }
      else job.input?.destroy(new Error('SSH 已断开，上传已停止'));
    }
  }
}

module.exports = { RemoteFiles };

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

async function localTree(root) {
  const entries = [];
  const visit = async (absolute, relative = '', depth = 0) => {
    if (depth > 64 || entries.length >= 10000) throw new Error('文件夹过大，请分批上传（最多 10000 项、64 层）');
    const stat = await fs.promises.lstat(absolute);
    if (stat.isSymbolicLink()) throw new Error(`文件夹包含符号链接，请单独处理后上传：${relative}`);
    if (!stat.isFile() && !stat.isDirectory()) throw new Error(`不支持上传特殊文件：${relative}`);
    entries.push({ absolute, relative, directory: stat.isDirectory(), size: stat.isFile() ? stat.size : 0 });
    if (stat.isDirectory()) for (const name of await fs.promises.readdir(absolute)) await visit(path.join(absolute, name), path.posix.join(relative, name), depth + 1);
  };
  await visit(root); return entries;
}

async function uploadDirectory(files, sessionId, localRoot, remoteDirectory, overwrite = false) {
  const tree = await localTree(localRoot), directory = await files.directory(sessionId, remoteDirectory);
  const destination = path.posix.join(directory, path.basename(localRoot));
  const job = await files.createTask(sessionId, { operation: 'uploadDirectory', fileName: path.basename(localRoot), directory, destination,
    size: tree.reduce((sum, entry) => sum + entry.size, 0), filesDone: 0, filesTotal: tree.filter(entry => !entry.directory).length });
  void files.runTask(job, async () => {
    let completedBytes = 0;
    for (const entry of tree) {
      files.checkTask(job);
      const target = path.posix.join(destination, entry.relative);
      if (entry.directory) {
        const existing = await job.client.lstat(target);
        if (existing && existing.type !== 'directory') throw new Error(`同名目标不是文件夹：${target}`);
        if (!existing) await job.client.mkdir(target);
      } else {
        const child = await files.create({ sessionId, remotePath: path.posix.dirname(target), fileName: path.posix.basename(target), size: entry.size, overwrite }, { parentJob: job });
        job.onCancel = () => files.cancel(child.id);
        if (job.cancelled) job.onCancel();
        files.checkTask(job);
        const off = files.subscribe(child.id, snapshot => { job.sent = completedBytes + snapshot.sent; files.emit(job); });
        let result;
        try { result = await files.upload(child.id, () => fs.createReadStream(entry.absolute), { parentJob: job }); }
        finally { off(); job.onCancel = null; }
        if (result.status !== 'completed') throw new Error(result.error || '文件上传未完成');
        completedBytes += entry.size; job.filesDone++; files.emit(job, true);
      }
    }
  });
  return files.view(job);
}

async function download(files, sessionId, source, localTarget) {
  const tree = await files.walk(sessionId, source);
  const directory = tree[0].type === 'directory';
  if (tree[0].type === 'symlink') throw new Error('请打开符号链接的目标后下载');
  if (directory && fs.existsSync(localTarget)) throw new Error('本地已有同名文件夹，请选择一个新名称');
  const job = await files.createTask(sessionId, { operation: 'download', fileName: path.posix.basename(source), directory: path.posix.dirname(source), destination: source,
    size: tree.reduce((sum, entry) => sum + (entry.type === 'file' ? entry.size || 0 : 0), 0), filesDone: 0, filesTotal: tree.filter(entry => entry.type === 'file').length });
  const temp = path.join(path.dirname(localTarget), `.linkdock-${crypto.randomUUID()}.part`);
  void files.runTask(job, async () => {
    try {
      for (const entry of tree) {
        files.checkTask(job);
        const target = directory ? path.join(temp, entry.relative) : temp;
        if (entry.type === 'directory') await fs.promises.mkdir(target, { mode: 0o755 });
        else if (entry.type === 'file') {
          const handle = await fs.promises.open(target, 'wx', 0o600);
          try {
            for await (const chunk of job.client.readFile(entry.path, entry.size, () => files.checkTask(job))) {
              files.checkTask(job);
              let offset = 0;
              while (offset < chunk.length) offset += (await handle.write(chunk, offset, chunk.length - offset)).bytesWritten;
              job.sent += chunk.length; files.emit(job);
            }
          } finally { await handle.close(); }
          const current = await job.client.stat(entry.path);
          if (current?.size !== entry.size || current?.modifiedAt !== entry.modifiedAt) throw new Error(`文件在下载期间发生变化，请重试：${entry.path}`);
          job.filesDone++; files.emit(job, true);
        }
      }
      // Preserve links, but only after all regular files are written. Never
      // follow a remote link to read another directory or write through it.
      for (const entry of tree.filter(item => item.type === 'symlink')) {
        files.checkTask(job);
        await fs.promises.symlink(await job.client.readlink(entry.path), path.join(temp, entry.relative));
      }
      files.checkTask(job); job.status = 'finalizing'; job.committing = true; files.emit(job, true);
      await fs.promises.rename(temp, localTarget);
    } finally { await fs.promises.rm(temp, { recursive: directory, force: true }); }
  });
  return files.view(job);
}

// Only native dialogs choose local paths. Renderer input is limited to the
// current SSH session and remote path; the result contains no local path.
function nativeFileActions({ files, dialog, window }) {
  const selections = new Map();
  return {
    async chooseFiles() {
      const chosen = await dialog.showOpenDialog(window(), { title: '选择要上传的文件（可多选）', properties: ['openFile', 'multiSelections'], buttonLabel: '选择文件' });
      if (chosen.canceled) return { cancelled: true };
      for (const [id, item] of selections) if (Date.now() - item.createdAt > 3600000) selections.delete(id);
      if (chosen.filePaths.length + selections.size > 1000) throw new Error('待选文件过多，请先上传已选择的文件');
      const result = [];
      for (const localPath of chosen.filePaths) {
        const stat = await fs.promises.stat(localPath);
        if (!stat.isFile()) throw new Error('请选择普通文件');
        const ref = crypto.randomUUID();
        const entry = { localPath, createdAt: Date.now(), name: path.basename(localPath), size: stat.size, modifiedAt: stat.mtimeMs };
        selections.set(ref, entry); result.push({ ref, name: entry.name, size: entry.size });
      }
      return { files: result };
    },
    async uploadFiles({ sessionId, remotePath, refs, overwrite = false }) {
      if (!Array.isArray(refs) || !refs.length || refs.length > 1000 || refs.some(ref => typeof ref !== 'string')) throw new Error('文件选择无效');
      const items = [...new Set(refs)].map(ref => ({ ref, ...selections.get(ref) }));
      if (items.some(item => !item.localPath)) throw new Error('文件选择已过期，请重新选择');
      const directory = await files.directory(sessionId, remotePath), client = await files.channel(sessionId);
      const conflicts = [];
      if (!overwrite) for (const item of items) if (await client.lstat(path.posix.join(directory, item.name))) conflicts.push(item.name);
      if (conflicts.length) return { conflicts };
      const jobs = [], errors = [];
      for (const item of items) {
        try {
          const stat = await fs.promises.stat(item.localPath);
          if (stat.size !== item.size || stat.mtimeMs !== item.modifiedAt) throw new Error('文件选择后发生变化，请重新选择');
          const job = await files.create({ sessionId, remotePath: directory, fileName: item.name, size: stat.size, overwrite });
          void files.upload(job.id, () => fs.createReadStream(item.localPath));
          jobs.push(files.view(files.get(job.id))); selections.delete(item.ref);
        } catch (error) { errors.push({ name: item.name, error: error.message, ref: item.ref }); }
      }
      return { jobs, errors };
    },
    async uploadDirectory({ sessionId, remotePath }) {
      const directory = await files.directory(sessionId, remotePath);
      const chosen = await dialog.showOpenDialog(window(), { title: '选择要上传的文件夹', properties: ['openDirectory'], buttonLabel: '选择文件夹' });
      if (chosen.canceled || !chosen.filePaths[0]) return { cancelled: true };
      const root = chosen.filePaths[0], client = await files.channel(sessionId);
      const target = path.posix.join(directory, path.basename(root));
      let overwrite = false;
      if (await client.lstat(target)) {
        const answer = await dialog.showMessageBox(window(), { type: 'warning', message: '远程已有同名文件夹', detail: `${target}\n合并目录并覆盖同名文件？`, buttons: ['取消', '合并并覆盖'], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) return { cancelled: true };
        overwrite = true;
      }
      return uploadDirectory(files, sessionId, root, directory, overwrite);
    },
    async download({ sessionId, remotePath }) {
      const client = await files.channel(sessionId), attrs = await client.lstat(remotePath);
      if (!attrs) throw new Error('远程路径不存在');
      const chosen = await dialog.showSaveDialog(window(), { title: attrs.type === 'directory' ? '保存文件夹（请选择新名称）' : '下载文件', defaultPath: path.posix.basename(remotePath), buttonLabel: '下载' });
      if (chosen.canceled || !chosen.filePath) return { cancelled: true };
      return download(files, sessionId, remotePath, chosen.filePath);
    },
  };
}

module.exports = { nativeFileActions, uploadDirectory, download, localTree };

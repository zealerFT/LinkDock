(() => {
  const $ = selector => document.querySelector(selector);
  const done = job => ['completed', 'failed', 'cancelled'].includes(job.status);
  const bytes = size => size >= 1048576 ? `${(size / 1048576).toFixed(1)} MB` : size >= 1024 ? `${(size / 1024).toFixed(1)} KB` : `${size || 0} B`;

  function create({ api, openModal, toast, onComplete }) {
    const jobs = new Map(), requests = new Map(), hidden = new Set();
    let feed, httpActive = 0, maxConcurrent = 3, renderFrame;
    const open = () => { render(); openModal('transferQueueBackdrop'); };
    function add(job, notify = true) {
      if (job.clientId) {
        if (job.id !== job.clientId) jobs.delete(job.clientId);
        const request = requests.get(job.clientId);
        if (request && !job.id.startsWith('client-')) request.jobId = job.id;
      }
      const previous = jobs.get(job.id);
      const phase = { pending: 0, queued: 1, preparing: 1, uploading: 2, finalizing: 3, cancelling: 4, completed: 5, failed: 5, cancelled: 5 };
      if (previous && (phase[previous.status] > phase[job.status] || (!done(job) && previous.sent > job.sent))) return;
      jobs.set(job.id, job);
      if (notify && job.status === 'completed' && previous && !done(previous)) onComplete?.(job);
      if (!renderFrame) renderFrame = requestAnimationFrame(() => { renderFrame = null; render(); });
    }
    function watch() {
      if (feed) return;
      feed = new EventSource('/api/transfers/events');
      feed.addEventListener('snapshot', event => { try { for (const job of JSON.parse(event.data).jobs) add(job, false); } catch (_) {} });
      feed.addEventListener('progress', event => { try { add(JSON.parse(event.data)); } catch (_) {} });
    }
    function render() {
      const all = [...jobs.values()].filter(job => !hidden.has(job.id));
      const active = all.filter(job => !done(job));
      $('#transferQueueButton').textContent = `⇅ 传输${active.length ? ` (${active.length})` : ''}`;
      $('#transferQueueSummary').textContent = `${active.length} 项未完成 · ${all.filter(job => job.status === 'completed').length} 项完成 · 同时传输上限 ${maxConcurrent}`;
      $('#transferQueueEmpty').classList.toggle('hidden', all.length > 0);
      const list = $('#transferQueueList');
      const present = new Set(all.map(job => job.id));
      for (const row of list.children) if (!present.has(row.dataset.jobId)) row.remove();
      for (const job of all) {
        let row = [...list.children].find(item => item.dataset.jobId === job.id);
        if (!row) {
          row = document.createElement('li'); row.dataset.jobId = job.id; row.className = 'transfer-job';
          row.innerHTML = '<div class="transfer-job-heading"><strong></strong><span></span><button class="ghost-button" type="button">取消</button></div><small class="transfer-job-target"></small><progress max="100"></progress><div class="transfer-job-detail"></div>';
          row.querySelector('button').addEventListener('click', () => void cancel(job.id)); list.appendChild(row);
        }
        const labels = { pending: '准备中', preparing: '正在读取文件', queued: '排队中', uploading: job.operation === 'download' ? '下载中' : '上传中', finalizing: '正在确认完成', cancelling: '正在停止', cancelled: '已取消', completed: '已完成', failed: '失败' };
        row.querySelector('strong').textContent = `${job.operation === 'download' ? '↓' : '↑'} ${job.fileName}`;
        row.querySelector('.transfer-job-heading span').textContent = `${labels[job.status] || job.status}${!job.indeterminate ? ` · ${job.percent || 0}%` : ''}`;
        row.querySelector('.transfer-job-target').textContent = `${job.profileName} · ${job.destination}`;
        const progress = row.querySelector('progress'); progress.setAttribute('aria-label', `${job.fileName} 进度`);
        if (job.indeterminate && !done(job) && job.status !== 'queued') progress.removeAttribute('value'); else progress.value = job.percent || 0;
        const detail = row.querySelector('.transfer-job-detail'); detail.classList.toggle('danger-text', job.status === 'failed');
        detail.textContent = job.error || (job.indeterminate && !done(job) ? '等待服务器确认结果' : `${bytes(job.sent)} / ${bytes(job.size)}${job.filesTotal !== undefined ? ` · ${job.filesDone}/${job.filesTotal} 个文件` : ''}`);
        const button = row.querySelector('button'); button.classList.toggle('hidden', done(job)); button.disabled = ['finalizing', 'cancelling'].includes(job.status);
      }
      const status = $('#filesTransferStatus');
      status.classList.toggle('hidden', all.length === 0); status.textContent = active.length ? `${active.length} 个传输任务进行中 · 查看队列` : '传输任务已结束 · 查看结果';
    }
    async function cancel(id) {
      const job = jobs.get(id), request = requests.get(job?.clientId || id);
      try {
        if (request) {
          request.cancelled = true;
          if (request.jobId) add(await api(`/api/transfers/${encodeURIComponent(request.jobId)}`, { method: 'DELETE' }));
          request.controller.abort();
          if (!request.jobId) add({ ...job, status: 'cancelled', error: '' });
          if (!request.started) { requests.delete(request.id); request.file = null; }
        } else if (job && !done(job)) add(await api(`/api/transfers/${encodeURIComponent(id)}`, { method: 'DELETE' }));
        pump();
      } catch (error) { toast(error.message, 'error'); }
    }
    function enqueue(files, target) {
      watch();
      for (const file of files) {
        const id = `client-${crypto.randomUUID()}`;
        const request = { id, file, target: { ...target }, controller: new AbortController() };
        requests.set(id, request);
        add({ id, clientId: id, fileName: file.name, size: file.size, profileName: target.name, destination: `${target.directory.replace(/\/$/, '')}/${file.name}`, sent: 0, percent: 0, status: 'queued' });
      }
      pump(); open();
    }
    function pump() {
      // Keep HTTP connections available for the terminal, shared progress and
      // cancellation. Native file uploads are scheduled in the app process.
      for (const request of requests.values()) {
        if (httpActive >= Math.min(2, maxConcurrent)) break;
        if (request.started || request.cancelled) continue;
        request.started = true; httpActive++;
        void run(request).finally(() => { request.file = null; requests.delete(request.id); httpActive--; pump(); });
      }
    }
    async function run(request) {
      const { file, target, controller, id } = request;
      try {
        add({ ...jobs.get(id), status: 'preparing' });
        if (target.legacy) {
          if (file.size > 100 * 1024 * 1024) throw new Error('FTP / Kubernetes 单个文件不能超过 100 MB');
          const data = await new Promise((resolve, reject) => {
            const reader = new FileReader(); reader.onload = () => resolve(String(reader.result).split(',')[1] || ''); reader.onerror = () => reject(new Error('读取文件失败')); reader.readAsDataURL(file);
          });
          if (request.cancelled) return;
          add(await api('/api/uploads', { method: 'POST', signal: controller.signal, body: JSON.stringify({ profileId: target.profileId, fileName: file.name, remotePath: target.directory, clientId: id, data }) }));
          return;
        }
        const body = { sessionId: target.sessionId, remotePath: target.directory, fileName: file.name, size: file.size, clientId: id };
        let job;
        try { job = await api('/api/transfers', { method: 'POST', body: JSON.stringify(body) }); }
        catch (error) {
          if (error.status !== 409 || !error.message.includes('目标文件已存在')) throw error;
          if (!confirm(`${target.name}\n${target.directory}/${file.name} 已存在，是否覆盖？`)) { add({ ...jobs.get(id), status: 'cancelled' }); return; }
          job = await api('/api/transfers', { method: 'POST', body: JSON.stringify({ ...body, overwrite: true }) });
        }
        request.jobId = job.id; add(job);
        if (request.cancelled) { add(await api(`/api/transfers/${job.id}`, { method: 'DELETE' })); return; }
        const response = await fetch(`/api/transfers/${encodeURIComponent(job.id)}/content`, { method: 'POST', signal: controller.signal, headers: { 'content-type': 'application/octet-stream' }, body: file });
        const result = await response.json(); if (!response.ok) throw new Error(result.error || '上传失败'); add(result);
      } catch (error) {
        if (request.jobId) {
          try { const latest = await api(`/api/transfers/${request.jobId}`); add(done(latest) ? latest : await api(`/api/transfers/${request.jobId}`, { method: 'DELETE' })); } catch (_) {}
        } else add({ ...jobs.get(id), id, status: request.cancelled ? 'cancelled' : 'failed', error: request.cancelled ? '' : error.message });
      }
    }
    $('#transferQueueButton').addEventListener('click', open);
    $('#filesTransferStatus').addEventListener('click', open);
    $('#clearFinishedTransfers').addEventListener('click', () => { for (const job of jobs.values()) if (done(job)) hidden.add(job.id); render(); });
    watch();
    return { add, enqueue, open, configure: settings => { maxConcurrent = settings?.maxConcurrent || 3; render(); pump(); } };
  }
  window.LinkDockTransferQueue = { create };
})();

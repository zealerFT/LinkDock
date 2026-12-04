(() => {
  const $ = selector => document.querySelector(selector);
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const join = (directory, name) => `${directory === '/' ? '' : directory}/${name}`;
  const done = job => job && ['completed', 'failed', 'cancelled'].includes(job.status);
  function bytes(value) {
    if (!Number.isFinite(value)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB']; let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${value.toFixed(unit ? 1 : 0)} ${units[unit]}`;
  }

  function create({ api, tabs, getProfile, openModal, closeModal, toast, onOpen, onTerminal, transfers }) {
    const directories = new Map();
    let opened = false, selectedId = '', menuTarget, uploadTarget, selectedFiles = [], enqueuing = false, selectionGeneration = 0;
    let operationTarget;
    const ssh = () => { const p = getProfile(); return p?.kind === 'shell' && p.mode !== 'local'; };
    const connected = () => ssh() && tabs.active?.status === 'connected' && !tabs.active.transportLost && tabs.active.sessionId;
    const directoryState = id => {
      if (!directories.has(id)) directories.set(id, { path: '.', entries: [], loaded: false, loading: false, limit: 100, revision: 0 });
      return directories.get(id);
    };
    function hideMenu() {
      document.querySelectorAll('.files-menu').forEach(menu => menu.classList.add('hidden'));
      document.querySelectorAll('[data-file-submenu]').forEach(button => button.setAttribute('aria-expanded', 'false'));
      menuTarget = null;
    }
    function close() {
      opened = false; hideMenu();
      $('#remoteFilesPanel').classList.add('hidden'); $('.workspace').classList.remove('files-open');
      $('#openFilesButton').setAttribute('aria-expanded', 'false');
    }
    function changed() {
      const id = connected() || '';
      $('#openFilesButton').disabled = !id && !opened;
      $('#uploadButton').disabled = ssh() && getProfile()?.transferProtocol !== 'ftp' ? !id : getProfile()?.kind !== 'k8s' && getProfile()?.mode === 'local';
      if (id !== selectedId) { selectedId = id; hideMenu(); }
      // Drop cache entries for closed/reconnected tabs.
      const live = new Set([...tabs.tabs.values()].map(tab => tab.sessionId));
      for (const key of directories.keys()) if (!live.has(key)) directories.delete(key);
      if (!opened) return;
      $('#filesTarget').textContent = id ? `${tabs.active.title || tabs.active.name} · SFTP` : '当前终端未连接 SSH';
      for (const element of $('#filesPathForm').elements) element.disabled = !id;
      $('#filesUploadButton').disabled = !id;
      $('#filesRefreshButton').disabled = !id;
      if (!id) {
        $('#filesPath').value = ''; $('#filesList').replaceChildren(); $('#filesMoreButton').classList.add('hidden');
        $('#filesStatus').textContent = '请先连接 SSH，再查看此终端的文件。';
        return;
      }
      const view = directoryState(id);
      render(view);
      if (!view.loaded && !view.loading) load(id, view.path);
    }
    function open() {
      if (!connected()) return toast('请先连接 SSH，再打开文件面板', 'error');
      opened = true; onOpen();
      $('.workspace').classList.add('files-open'); $('#remoteFilesPanel').classList.remove('hidden');
      $('#openFilesButton').setAttribute('aria-expanded', 'true'); changed();
    }
    function render(view) {
      $('#filesPath').value = view.path;
      $('#filesStatus').textContent = view.loading ? '正在读取目录…' : view.error || `${view.entries.length} 项${view.truncated ? ' · 目录较大，仅显示前 10000 项' : ''}`;
      $('#filesStatus').classList.toggle('error', Boolean(view.error));
      $('#filesList').innerHTML = view.entries.slice(0, view.limit).map((entry, index) => {
        const folder = entry.type === 'directory', date = entry.modifiedAt ? new Date(entry.modifiedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
        return `<div role="listitem"><button type="button" class="remote-file" data-file-index="${index}" aria-haspopup="menu" title="${escape(join(view.path, entry.name))}"><span class="remote-file-icon ${folder ? 'folder' : ''}">${folder ? '▱' : entry.type === 'symlink' ? '↗' : '▤'}</span><span class="remote-file-name">${escape(entry.name)}<small>${escape(date)}</small></span><span class="remote-file-size">${folder ? '文件夹' : bytes(entry.size)}</span></button></div>`;
      }).join('');
      if (!view.entries.length && !view.loading && !view.error) $('#filesList').innerHTML = '<p class="files-empty">文件夹为空，可以拖入文件上传</p>';
      $('#filesMoreButton').classList.toggle('hidden', view.limit >= view.entries.length);
    }
    async function load(id, directory) {
      if (!id) return;
      const view = directoryState(id), revision = ++view.revision;
      view.loading = true; view.error = '';
      if (opened && selectedId === id) render(view);
      try {
        const result = await api(`/api/sessions/${encodeURIComponent(id)}/files?path=${encodeURIComponent(directory)}`);
        if (view.revision !== revision) return;
        Object.assign(view, result, { loaded: true, limit: 100 });
      } catch (error) { if (view.revision === revision) { view.error = error.message; view.loaded = true; } }
      finally { if (view.revision === revision) { view.loading = false; if (opened && selectedId === id) render(view); } }
    }
    function entryTarget(element) {
      if (!selectedId) return null;
      const view = directoryState(selectedId), row = element.closest('[data-file-index]');
      const entry = row ? view.entries[Number(row.dataset.fileIndex)] : null;
      return { sessionId: selectedId, directory: view.path, path: entry ? join(view.path, entry.name) : view.path,
        folder: entry?.type === 'directory' || entry?.type === 'symlink', entry };
    }
    function showMenu(event) {
      event.preventDefault(); menuTarget = entryTarget(event.target);
      if (!menuTarget) return;
      const menu = $('#filesContextMenu');
      $('#fileMenuOpen').classList.toggle('hidden', !menuTarget.folder);
      menu.querySelectorAll('[data-needs-entry]').forEach(button => { button.disabled = !menuTarget.entry; });
      $('#fileMenuUpload').textContent = menuTarget.folder ? '上传文件到此文件夹' : '上传文件';
      menu.classList.remove('hidden');
      menu.style.left = `${Math.max(4, Math.min(event.clientX, window.innerWidth - menu.offsetWidth - 8))}px`;
      menu.style.top = `${Math.max(4, Math.min(event.clientY, window.innerHeight - menu.offsetHeight - 8))}px`;
    }

    function submenu(button) {
      for (const id of ['fileTerminalMenu', 'fileUploadMenu']) $(`#${id}`).classList.add('hidden');
      document.querySelectorAll('[data-file-submenu]').forEach(item => item.setAttribute('aria-expanded', String(item === button)));
      const menu = $(`#${button.dataset.fileSubmenu}`), box = button.getBoundingClientRect();
      menu.classList.remove('hidden');
      menu.style.left = `${Math.max(4, box.right + menu.offsetWidth + 8 < window.innerWidth ? box.right : box.left - menu.offsetWidth)}px`;
      menu.style.top = `${Math.max(4, Math.min(box.top, window.innerHeight - menu.offsetHeight - 8))}px`;
    }

    function refreshTarget(target) {
      const view = directoryState(target.sessionId); view.loaded = false;
      if (opened && selectedId === target.sessionId) load(target.sessionId, view.path);
    }

    function editFile(target, action) {
      operationTarget = { ...target, action };
      const titles = { touch: '新建文件', mkdir: '新建文件夹', rename: '重命名', chmod: '修改权限', delete: '删除远程文件' };
      $('#fileActionTitle').textContent = titles[action];
      $('#fileActionTarget').textContent = `${[...tabs.tabs.values()].find(tab => tab.sessionId === target.sessionId)?.title || ''}\n${target.path}`;
      $('#fileActionField').classList.toggle('hidden', action === 'delete');
      $('#fileActionLabel').textContent = action === 'chmod' ? '八进制权限' : '名称';
      const input = $('#fileActionValue'); input.disabled = action === 'delete'; input.required = action !== 'delete';
      input.value = action === 'rename' ? target.entry.name : action === 'chmod' ? ((target.entry.mode || 0) & 0o7777).toString(8).padStart(3, '0') : '';
      input.placeholder = action === 'chmod' ? '例如 644 或 755' : '输入名称';
      input.removeAttribute('pattern'); if (action === 'chmod') input.pattern = '[0-7]{3,4}';
      $('#fileActionHelp').textContent = action === 'delete' ? (target.entry?.type === 'directory' ? '将永久删除此文件夹及其中所有内容，无法从回收站恢复。' : '将永久删除此文件，无法从回收站恢复。') : action === 'chmod' ? '644：所有者可读写；755：所有者可读写执行，其他用户可读执行。仅修改所选项目。' : '';
      $('#fileActionError').textContent = ''; $('#fileActionSubmit').disabled = false;
      $('#fileActionSubmit').textContent = action === 'delete' ? '永久删除' : '确定';
      $('#fileActionSubmit').classList.toggle('danger-action', action === 'delete');
      openModal('fileActionBackdrop'); if (action !== 'delete') { input.focus(); input.select(); }
    }

    async function nativeTransfer(target, action) {
      if (!window.linkdockFiles) return toast('请在 LinkDock 桌面版中使用系统文件选择窗口', 'error');
      try {
        const job = await window.linkdockFiles[action]({ sessionId: target.sessionId, remotePath: action === 'uploadDirectory' ? target.folder ? target.path : target.directory : target.path });
        if (job.cancelled) return;
        transfers.add(job); transfers.open();
      } catch (error) { toast(error.message, 'error'); }
    }

    function choose(files) {
      selectedFiles = Array.from(files || []);
      $('#dropZone strong').textContent = selectedFiles.length ? `已选择 ${selectedFiles.length} 个文件 · ${bytes(selectedFiles.reduce((sum, file) => sum + file.size, 0))}` : '拖拽一个或多个文件到这里';
      $('#dropZone strong').title = selectedFiles.map(file => file.name).join('\n');
    }
    async function chooseFiles() {
      if (enqueuing) return;
      if (!window.linkdockFiles?.chooseFiles || uploadTarget?.legacy) return $('#uploadFileInput').click();
      const generation = selectionGeneration;
      try {
        const result = await window.linkdockFiles.chooseFiles();
        if (!result.cancelled && generation === selectionGeneration) choose(result.files);
      } catch (error) { toast(error.message, 'error'); }
    }
    function controls() {
      $('#startUploadButton').disabled = enqueuing;
      $('#startUploadButton').textContent = enqueuing ? '正在加入队列…' : '加入上传队列';
      $('#chooseFileButton').disabled = enqueuing;
      $('#uploadFileInput').disabled = enqueuing;
      $('#uploadRemotePath').disabled = enqueuing;
    }
    function showUpload(directory, files, forceSftp = false) {
      const profile = getProfile();
      if (!profile || (profile.kind !== 'k8s' && profile.mode === 'local')) { toast('请先选择远程连接', 'error'); return true; }
      const legacy = !forceSftp && (profile.kind === 'k8s' || profile.transferProtocol === 'ftp');
      const sessionId = legacy ? null : connected();
      if (!legacy && !sessionId) { toast('请先连接 SSH，再上传到此终端', 'error'); return true; }
      selectionGeneration++;
      uploadTarget = { sessionId, name: legacy ? profile.name : tabs.active.title || tabs.active.name, legacy, profileId: profile.id };
      $('#uploadModalTitle').textContent = '添加上传文件';
      $('#uploadTargetName').value = uploadTarget.name;
      $('#uploadRemotePath').value = directory || (sessionId ? directoryState(sessionId).path : profile.remotePath || '/tmp');
      $('#uploadFileInput').value = ''; choose(files);
      $('#uploadFileHelp').textContent = legacy ? '支持多选 · 单个文件最大 100 MB' : '复用当前 SSH · 支持多选和拖入多个文件';
      $('#uploadProgress').classList.add('hidden'); $('#dropZone').classList.remove('dragover');
      controls(); openModal('uploadModalBackdrop'); return true;
    }
    async function startUpload() {
      if (!uploadTarget || enqueuing) return;
      const files = [...selectedFiles];
      if (!files.length) return toast('请选择一个或多个文件', 'error');
      const target = { ...uploadTarget, directory: $('#uploadRemotePath').value.trim() || '.' }, generation = selectionGeneration;
      enqueuing = true; controls();
      try {
        const native = files.filter(file => file.ref), browser = files.filter(file => !file.ref);
        let errors = [];
        if (native.length) {
          const input = { sessionId: target.sessionId, remotePath: target.directory, refs: native.map(file => file.ref) };
          let result = await window.linkdockFiles.uploadFiles(input);
          if (result.conflicts) {
            if (!confirm(`${target.name} · ${target.directory}\n以下文件已存在，是否覆盖？\n${result.conflicts.join('\n')}`)) return;
            result = await window.linkdockFiles.uploadFiles({ ...input, overwrite: true });
          }
          result.jobs.forEach(job => transfers.add(job)); errors = result.errors;
        }
        if (browser.length) transfers.enqueue(browser, target);
        if (generation === selectionGeneration) {
          choose(files.filter(file => errors.some(error => error.ref === file.ref)));
          if (!errors.length) closeModal('uploadModalBackdrop');
        }
        if (errors.length) toast(errors.map(error => `${error.name}：${error.error}`).join('；'), 'error');
        else transfers.open();
      } catch (error) { toast(error.message, 'error'); }
      finally { enqueuing = false; controls(); }
    }

    $('#openFilesButton').addEventListener('click', () => opened ? close() : open());
    $('#closeFilesButton').addEventListener('click', close);
    $('#filesPathForm').addEventListener('submit', event => { event.preventDefault(); load(selectedId, $('#filesPath').value || '.'); });
    $('#filesUpButton').addEventListener('click', () => load(selectedId, join(directoryState(selectedId).path, '..')));
    $('#filesRefreshButton').addEventListener('click', () => load(selectedId, directoryState(selectedId).path));
    $('#filesMoreButton').addEventListener('click', () => { const view = directoryState(selectedId); view.limit += 100; render(view); });
    $('#filesUploadButton').addEventListener('click', () => showUpload(directoryState(selectedId).path, null, true));
    $('#filesList').addEventListener('dblclick', event => { const target = entryTarget(event.target); if (target?.folder) load(target.sessionId, target.path); });
    $('#filesList').addEventListener('keydown', event => { if (event.key === 'Enter') { const target = entryTarget(event.target); if (target?.folder) { event.preventDefault(); load(target.sessionId, target.path); } } });
    $('#filesList').addEventListener('contextmenu', showMenu);
    $('#fileMenuOpen').addEventListener('click', () => { const target = menuTarget; hideMenu(); if (target) load(target.sessionId, target.path); });
    $('#fileMenuUpload').addEventListener('click', () => { const target = menuTarget; hideMenu(); if (target?.sessionId === selectedId) showUpload(target.folder ? target.path : target.directory, null, true); });
    $('#fileMenuCopy').addEventListener('click', async () => { const target = menuTarget; hideMenu(); if (target) { try { await navigator.clipboard.writeText(target.path); toast('已复制路径', 'success'); } catch (error) { toast(error.message, 'error'); } } });
    document.querySelectorAll('[data-file-submenu]').forEach(button => { button.addEventListener('click', () => submenu(button)); button.addEventListener('mouseenter', () => submenu(button)); });
    document.querySelectorAll('[data-file-action]').forEach(button => button.addEventListener('click', async () => {
      const target = menuTarget, action = button.dataset.fileAction; hideMenu(); if (!target) return;
      try {
        if (action === 'refresh') return load(target.sessionId, target.directory);
        if (action === 'copyName') { await navigator.clipboard.writeText(target.entry.name); return toast('已复制文件名', 'success'); }
        if (action === 'download' || action === 'uploadDirectory') return nativeTransfer(target, action);
        if (action === 'cd' || action === 'newTerminal') return await onTerminal(target, action === 'newTerminal');
        editFile(target, action);
      } catch (error) { toast(error.message, 'error'); }
    }));
    $('#fileActionForm').addEventListener('submit', async event => {
      event.preventDefault(); const target = operationTarget; if (!target || !$('#fileActionForm').reportValidity()) return;
      $('#fileActionSubmit').disabled = true;
      try {
        const creating = ['touch', 'mkdir'].includes(target.action);
        await api(`/api/sessions/${encodeURIComponent(target.sessionId)}/files`, { method: 'POST', body: JSON.stringify({ action: target.action, path: creating ? target.folder ? target.path : target.directory : target.path, name: $('#fileActionValue').value, mode: $('#fileActionValue').value, recursive: target.action === 'delete' && target.entry?.type === 'directory' }) });
        if (operationTarget === target) closeModal('fileActionBackdrop');
        refreshTarget(target); toast('文件操作已完成', 'success');
      } catch (error) { if (operationTarget === target) $('#fileActionError').textContent = error.message; }
      finally { if (operationTarget === target) $('#fileActionSubmit').disabled = false; }
    });
    document.addEventListener('pointerdown', event => { if (!event.target.closest('.files-menu')) hideMenu(); });
    window.addEventListener('keydown', event => { if (event.key === 'Escape') hideMenu(); });
    $('#filesList').addEventListener('scroll', hideMenu);
    for (const type of ['dragenter', 'dragover']) $('#remoteFilesPanel').addEventListener(type, event => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); $('#remoteFilesPanel').classList.add('dragover'); } });
    $('#remoteFilesPanel').addEventListener('dragleave', event => { if (!$('#remoteFilesPanel').contains(event.relatedTarget)) $('#remoteFilesPanel').classList.remove('dragover'); });
    $('#remoteFilesPanel').addEventListener('drop', event => {
      event.preventDefault(); $('#remoteFilesPanel').classList.remove('dragover');
      const target = entryTarget(event.target), files = event.dataTransfer.files;
      if (target && files.length) showUpload(target.folder ? target.path : target.directory, files, true);
    });
    $('#uploadFileInput').addEventListener('change', () => { if (uploadTarget) choose($('#uploadFileInput').files); });
    $('#dropZone').addEventListener('drop', event => { if (uploadTarget && !enqueuing) choose(event.dataTransfer.files); });
    return { changed, close, showUpload, startUpload, chooseFiles, completed: job => { if (job.sessionId && job.operation !== 'download') refreshTarget(job); } };
  }
  window.LinkDockRemoteFiles = { create };
})();

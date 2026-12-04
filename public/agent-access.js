(function (root) {
  root.LinkDockAgentUI = { create({ api, tabs, openModal, closeModal, toast }) {
    const $ = selector => document.querySelector(selector);
    let data = { grants: [], requests: [], holds: [] }, sharing = null, shareTabId = '', review = null;
    let refreshing = false, generating = false, approving = false, preparing = false, disposed = false, signature = '';
    let mutation = 0;
    const seen = new Set();
    const kindLabel = kind => ({ command: '执行命令', interrupt: '发送 Ctrl+C', reconnect: '重新连接' })[kind];
    const findTab = id => [...tabs.tabs.values()].find(tab => tab.sessionId === id || (!tab.sessionId && tab.lastSessionId === id));
    const endpoint = (id, action) => `/api/agent/requests/${encodeURIComponent(id)}/${action}`;
    const post = (url, body) => api(url, { method: 'POST', ...(body ? { body: JSON.stringify(body) } : {}) });
    function clearCopy() { sharing = null; $('#agentConfigText').value = ''; $('#agentCopySection').classList.add('hidden'); }
    function changed() {
      const tab = tabs.tabs.get(shareTabId), id = tab?.sessionId || tab?.lastSessionId;
      $('#createAgentAccessButton').disabled = generating || !tab?.sessionId || tab.status !== 'connected' || tab.transportLost || Boolean(tab.authChallenge);
      const grant = data.grants.find(g => g.sessionId === id && g.status === 'active');
      $('#revokeAgentAccessButton').disabled = !grant;
      $('#agentGrantStatus').textContent = grant ? `当前授权：${grant.mode === 'read' ? '只读' : '写入逐次确认'} · ${new Date(grant.expiresAt).toLocaleString()} 到期` : '此终端尚未授权。';
      if (sharing && (!tab || sharing.grant.sessionId !== tab.sessionId || !data.grants.some(g => g.id === sharing.grant.id && g.status === 'active'))) clearCopy();
      if (shareTabId && !tab) $('#agentShareTarget').textContent = '原终端标签已关闭。';
      const button = $('#agentAccessButton');
      button.textContent = data.requests.length ? `◇ Agent · ${data.requests.length} 待确认` : '◇ Agent 接入';
      button.classList.toggle('has-pending', data.requests.length > 0);
      const menuButton = $('#workspaceMenuButton');
      menuButton.classList.toggle('has-pending', data.requests.length > 0);
      menuButton.dataset.pending = String(data.requests.length);
      menuButton.setAttribute('aria-label', data.requests.length ? `更多终端操作，${data.requests.length} 项 Agent 操作待确认` : '更多终端操作');
    }
    function renderRequests() {
      const next = JSON.stringify(data.requests);
      if (signature === next) return;
      signature = next;
      const list = $('#agentPendingList'); list.replaceChildren();
      if (!data.requests.length) {
        const empty = document.createElement('p'); empty.className = 'settings-description'; empty.textContent = '暂无待确认操作。Agent 提交后会在这里显示。'; list.append(empty);
      }
      for (const request of data.requests) {
        const row = document.createElement('div'); row.className = 'agent-request-row';
        const info = document.createElement('div'), title = document.createElement('strong'), detail = document.createElement('p'), button = document.createElement('button');
        title.textContent = `${request.label} · ${kindLabel(request.kind)}`;
        detail.textContent = request.command || request.reason;
        button.className = 'secondary-button'; button.textContent = '查看并确认';
        button.addEventListener('click', () => beginReview(request));
        info.append(title, detail); row.append(info, button); list.append(row);
        if (!seen.has(request.id)) { seen.add(request.id); toast(`Agent 请求${kindLabel(request.kind)}：${request.label}。在“更多 → Agent 接入”中确认。`); }
      }
    }
    function reviewControls() {
      const valid = review && (review.request.kind === 'reconnect' || (review.prepared?.review?.expiresAt > Date.now()));
      $('#approveAgentRequestButton').disabled = approving || preparing || !valid || (review?.request.kind === 'command' && !$('#agentPromptReady').checked);
      $('#denyAgentRequestButton').disabled = approving || !review;
      $('#refreshAgentPreviewButton').disabled = approving || preparing || !review;
      if (review?.prepared?.review && review.prepared.review.expiresAt <= Date.now()) $('#agentReviewStatus').textContent = '预览已过期，输入锁已释放。请刷新预览后再确认。';
    }
    async function refresh() {
      if (refreshing || disposed || generating || preparing || approving) return;
      refreshing = true;
      const version = mutation;
      try {
        const result = await api('/api/agent/state');
        if (disposed || version !== mutation) return;
        data = result;
        for (const tab of tabs.tabs.values()) {
          const held = data.holds.some(h => h.sessionId === tab.sessionId && h.expiresAt > Date.now());
          tabs.setAgentHeld(tab.tabId, held || Boolean(preparing && review?.tabId === tab.tabId));
        }
        if (review && !approving && !preparing && !data.requests.some(r => r.id === review.request.id)) {
          toast('Agent 请求已处理或失效'); closeModal('agentReviewBackdrop');
        }
        renderRequests(); changed(); reviewControls();
      } catch (error) {
        if (!$('#agentModalBackdrop').classList.contains('hidden')) $('#agentGrantStatus').textContent = `接入服务不可用：${error.message}`;
      } finally { refreshing = false; }
    }
    async function open() {
      clearCopy(); shareTabId = tabs.active?.tabId || '';
      $('#agentShareTarget').textContent = tabs.active ? `${tabs.active.title} · ${tabs.active.sessionId || '已断开'}` : '先打开一个终端，再生成接入信息。';
      openModal('agentModalBackdrop'); changed(); await refresh();
    }
    async function generate() {
      const tab = tabs.tabs.get(shareTabId), sessionId = tab?.sessionId;
      if (!sessionId || generating) return;
      generating = true; mutation++; changed();
      try {
        const result = await post('/api/agent/grants', { sessionId, label: tab.title, mode: $('#agentPermission').value, ttlMinutes: Number($('#agentTtl').value) });
        if (tabs.tabs.get(shareTabId) !== tab || tab.sessionId !== sessionId || $('#agentModalBackdrop').classList.contains('hidden')) {
          await api(`/api/agent/grants/${result.grant.id}`, { method: 'DELETE' }); return;
        }
        data.grants = data.grants.filter(g => g.sessionId !== sessionId).concat(result.grant);
        sharing = result;
        $('#agentConfigText').value = JSON.stringify(result.config, null, 2);
        $('#agentCopySection').classList.remove('hidden');
        toast('已生成仅绑定此终端的临时接入信息');
      } catch (error) { toast(error.message, 'error'); }
      finally { generating = false; changed(); }
    }
    async function revoke() {
      const tab = tabs.tabs.get(shareTabId), id = tab?.sessionId || tab?.lastSessionId;
      if (!id) return;
      mutation++;
      try { await api(`/api/agent/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }); clearCopy(); await refresh(); toast('此终端授权已撤销'); }
      catch (error) { toast(error.message, 'error'); }
    }
    async function copy(instructions) {
      if (!sharing) return;
      try { await navigator.clipboard.writeText(instructions ? sharing.instructions : JSON.stringify(sharing.config, null, 2)); toast('已复制 Agent 接入信息'); }
      catch (_) { $('#agentConfigText').focus(); $('#agentConfigText').select(); toast('剪贴板不可用，请按 ⌘C 复制选中的配置'); }
    }
    async function beginReview(request) {
      if (approving || preparing) return;
      if (review) await releaseReview();
      const tab = findTab(request.sessionId);
      if (!tab) { toast('对应终端标签已关闭，请撤销旧授权', 'error'); return; }
      review = { request, tabId: tab.tabId, prepared: null };
      tabs.select(tab.tabId, false);
      $('#agentReviewTitle').textContent = `确认${kindLabel(request.kind)}`;
      $('#agentReviewTarget').textContent = `${request.label} · ${request.target}\n${request.sessionId}`;
      $('#agentReviewReason').textContent = `Agent 说明：${request.reason}`;
      $('#agentReviewCommand').textContent = request.kind === 'command' ? request.command : request.kind === 'interrupt' ? 'Ctrl+C — 中断当前前台任务' : '重新建立此终端会话；新会话需要重新复制接入信息';
      $('#agentPromptReadyLabel').classList.toggle('hidden', request.kind !== 'command');
      openModal('agentReviewBackdrop');
      await prepareReview();
    }
    async function prepareReview() {
      if (!review || preparing || approving) return;
      const current = review, tab = tabs.tabs.get(current.tabId);
      if (!tab) { closeModal('agentReviewBackdrop'); return; }
      preparing = true; mutation++; current.prepared = null; $('#agentPromptReady').checked = false;
      $('#agentReviewStatus').textContent = '正在读取终端预览…';
      $('#agentReviewScreen').textContent = '';
      if (current.request.kind !== 'reconnect') tabs.setAgentHeld(tab.tabId, true);
      reviewControls();
      try {
        const result = await post(endpoint(current.request.id, 'prepare'));
        if (review !== current) { await post(endpoint(current.request.id, 'release')); return; }
        current.prepared = result;
        $('#agentReviewScreen').textContent = result.screen?.text || '此会话已断开。重连将复用原连接配置，二次认证仍由你完成。';
        $('#agentReviewScreen').scrollTop = $('#agentReviewScreen').scrollHeight;
        $('#agentReviewStatus').textContent = current.request.kind === 'reconnect' ? '允许后在原标签重连；旧凭证不会自动接管。' : '审核期间此终端输入最多锁定 60 秒。关闭窗口即可恢复；内容变化后需要刷新预览。';
      } catch (error) { if (review === current) $('#agentReviewStatus').textContent = error.message; }
      finally { preparing = false; reviewControls(); await refresh(); }
    }
    async function releaseReview() {
      const current = review; review = null;
      if (!current) return;
      mutation++;
      try { await post(endpoint(current.request.id, 'release')); }
      catch (error) { toast(`输入锁将在 60 秒内自动释放：${error.message}`, 'error'); }
      finally { await refresh(); }
    }
    async function resolve(decision) {
      if (!review || approving || preparing) return;
      const current = review, tab = tabs.tabs.get(current.tabId);
      if (!tab) { closeModal('agentReviewBackdrop'); return; }
      approving = true; mutation++; reviewControls();
      try {
        const result = await post(endpoint(current.request.id, 'resolve'), { decision, promptReady: $('#agentPromptReady').checked,
          review: current.prepared?.review, ...tab.terminal.size() });
        if (result.connection) await tabs.adoptConnection(tab.tabId, result.connection);
        if (result.request.status === 'failed') toast(result.request.result?.message || '操作失败', 'error');
        else toast(decision === 'deny' ? '已拒绝 Agent 操作' : result.request.result?.message || '请求已处理');
        closeModal('agentReviewBackdrop');
      } catch (error) { $('#agentReviewStatus').textContent = error.message; if (current.request.kind !== 'reconnect') current.prepared = null; }
      finally { approving = false; reviewControls(); await refresh(); }
    }
    $('#agentAccessButton').addEventListener('click', open);
    $('#createAgentAccessButton').addEventListener('click', generate);
    $('#revokeAgentAccessButton').addEventListener('click', revoke);
    $('#copyAgentConfigButton').addEventListener('click', () => copy(false));
    $('#copyAgentInfoButton').addEventListener('click', () => copy(true));
    $('#refreshAgentRequestsButton').addEventListener('click', refresh);
    $('#refreshAgentPreviewButton').addEventListener('click', prepareReview);
    $('#agentPromptReady').addEventListener('change', reviewControls);
    $('#approveAgentRequestButton').addEventListener('click', () => resolve('approve'));
    $('#denyAgentRequestButton').addEventListener('click', () => resolve('deny'));
    const auditOption = document.createElement('option'); auditOption.value = 'agent'; auditOption.textContent = 'Agent 接入'; $('#auditType').append(auditOption);
    const timer = setInterval(refresh, 1500); refresh();
    window.addEventListener('pagehide', () => { disposed = true; clearInterval(timer); clearCopy(); navigator.sendBeacon('/api/agent/revoke-all'); });
    return { changed, onClose(id) {
      if (id === 'agentModalBackdrop') clearCopy();
      if (id === 'agentReviewBackdrop') void releaseReview();
    } };
  } };
})(window);

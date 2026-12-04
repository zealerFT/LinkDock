(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LinkDockSessionTabs = factory();
})(typeof window === 'undefined' ? globalThis : window, () => {
  function presentation(tab) {
    if (tab?.transportLost && tab.sessionId) return { label: '连接中断', dot: 'connecting', hint: '数据通道中断，正在恢复…' };
    if (tab?.authChallenge) return { label: '待认证', dot: 'connecting', hint: '等待认证输入…' };
    const status = tab?.status || 'idle';
    return {
      label: ({ idle: '未连接', connecting: '连接中', connected: '已连接', closed: '已断开' })[status] || '未连接',
      dot: status,
      hint: ({ connecting: '正在建立会话…', connected: '会话已建立', closed: '会话已结束，可重新连接' })[status] || '',
    };
  }

  // Normal sessions need no extra row. Keep failures and input locks visible
  // even with the action toolbar collapsed into the overflow menu.
  function notice(tab) {
    if (!tab) return null;
    if (tab.reconnecting) return { tone: 'info', text: '正在重新连接当前终端…' };
    if (tab.stopping) return { tone: 'info', text: '正在断开当前终端…' };
    if (tab.transportLost && tab.sessionId) return { tone: 'warning', text: '终端数据通道中断，正在尝试恢复；暂时无法确认远端连接状态。', reconnect: true };
    if (tab.status === 'closed') return { tone: 'warning', text: `连接已断开${tab.failureReason ? `：${tab.failureReason}` : '，终端输出已保留。'}`, reconnect: true };
    if (tab.authChallenge) return { tone: 'info', text: '服务器等待认证输入，请完成认证后继续。', action: 'auth' };
    if (tab.agentHeld) return { tone: 'info', text: '正在等待确认 Agent 操作，当前终端输入暂时锁定。', action: 'agent' };
    return null;
  }

  function create({ api, createTerminal, inputQueue, createEventSource, revokeAgent = async () => {}, onChange = () => {}, onNotify = () => {} }) {
    const tabs = new Map(); // tabId -> live terminal session; several may share a profileId
    const profileNumbers = new Map();
    let selectedId = '', feed = null, feedScheduled = false, nextTabNumber = 1, feedTimer, disposed = false;
    const current = tab => Boolean(tab && tabs.get(tab.tabId) === tab);
    const profileTabs = profileId => [...tabs.values()].filter(tab => tab.profileId === profileId);
    function tabForProfile(profileId) {
      const matching = profileTabs(profileId);
      if (!matching.length) return null;
      const selected = tabs.get(selectedId);
      return selected?.profileId === profileId ? selected : matching.at(-1);
    }
    function changed(tab, reason) {
      tab?.terminal.setEnabled(tab.status === 'connected' && tab.ready && !tab.transportLost && !tab.authChallenge && !tab.stopping && !tab.agentHeld);
      onChange(tab, reason);
    }
    async function request(url, options, timeoutMs = 10_000) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try { return await api(url, { ...options, signal: controller.signal }); }
      catch (error) {
        if (controller.signal.aborted) throw new Error('本地连接服务响应超时，请稍后重试');
        throw error;
      } finally { clearTimeout(timer); }
    }
    function transportLost(tab) {
      if (!tab.sessionId || tab.transportLost) return;
      tab.transportLost = true;
      tab.queue.reset();
      changed(tab, 'transport');
    }
    function watchFeed(source) {
      clearTimeout(feedTimer);
      feedTimer = setTimeout(() => {
        if (source !== feed || disposed) return;
        for (const tab of tabs.values()) transportLost(tab);
        refreshFeed();
      }, 45_000);
      feedTimer.unref?.();
    }
    function refreshFeed() {
      if (feedScheduled || disposed) return;
      feedScheduled = true;
      queueMicrotask(() => {
        feedScheduled = false;
        if (disposed) return;
        clearTimeout(feedTimer);
        feed?.close(); feed = null;
        const ids = [...tabs.values()].map(tab => tab.sessionId).filter(Boolean);
        if (!ids.length) return;
        // One SSE connection for all tabs avoids the browser's six-connection
        // HTTP/1 limit while inactive terminals continue receiving output.
        const source = feed = createEventSource(`/api/sessions/events?${new URLSearchParams({ ids: ids.join(',') })}`);
        watchFeed(source);
        for (const type of ['snapshot', 'output', 'status', 'auth', 'error', 'heartbeat']) {
          source.addEventListener(type, event => {
            if (source !== feed) return;
            if (type === 'error' && !event.data) {
              for (const tab of tabs.values()) transportLost(tab);
              return;
            }
            watchFeed(source);
            if (type === 'heartbeat') return;
            const payload = JSON.parse(event.data);
            const tab = [...tabs.values()].find(item => item.sessionId === payload.sessionId);
            if (!tab) return;
            if (type === 'output' || (type === 'error' && payload.text)) {
              if (Number.isInteger(payload.seq) && payload.seq <= tab.lastSeq) return;
              if (Number.isInteger(payload.seq)) tab.lastSeq = payload.seq;
              tab.terminal.write(payload.data ?? String(payload.text || '').replace(/\r?\n/g, '\r\n'));
              return;
            }
            if (type === 'snapshot') {
              if (!tab.ready || payload.seq > tab.lastSeq) tab.terminal.restore(payload);
              tab.lastSeq = payload.seq;
              tab.ready = true;
              tab.transportLost = false;
              tab.authChallenge = payload.authChallenge || null;
              resize(tab);
            }
            if (type === 'auth') {
              tab.authChallenge = payload.challenge || null;
              tab.authSubmitting = false;
              tab.authError = '';
            }
            if (payload.status) {
              const previous = tab.status;
              tab.status = payload.status;
              if (tab.status === 'connected' || tab.status === 'closed') {
                tab.authChallenge = null;
                tab.authSubmitting = false;
                tab.authError = '';
              }
              if (tab.status === 'connected' && previous !== 'connected') onNotify(`已连接到 ${tab.name}`, 'success');
              if (tab.status === 'closed') {
                tab.lastSessionId = tab.sessionId;
                tab.sessionId = null;
                tab.transportLost = false;
                tab.failureReason = payload.reason || '';
                tab.queue.reset();
                clearTimeout(tab.resizeTimer);
                if (payload.failed) onNotify(`${tab.name} ${previous === 'connected' ? '连接已中断' : '连接失败'}：${payload.reason || '未知原因'}`, 'error');
                refreshFeed();
              }
            }
            changed(tab, type);
          });
        }
      });
    }

    function resize(tab) {
      clearTimeout(tab.resizeTimer);
      if (!current(tab) || tab.tabId !== selectedId || !tab.sessionId) return;
      const sessionId = tab.sessionId;
      tab.resizeTimer = setTimeout(() => {
        if (!current(tab) || tab.sessionId !== sessionId || selectedId !== tab.tabId) return;
        api(`/api/sessions/${encodeURIComponent(sessionId)}/resize`, { method: 'POST', body: JSON.stringify(tab.terminal.size()) })
          .catch(error => { if (current(tab) && tab.sessionId === sessionId) onNotify(`${tab.name}：终端尺寸同步失败：${error.message}`, 'error'); });
      }, 80);
    }

    function select(tabId, focus = true) {
      const tab = tabs.get(tabId);
      selectedId = tab ? tab.tabId : '';
      for (const item of tabs.values()) item.terminal.setVisible(item.tabId === selectedId);
      if (tab) {
        tab.terminal.size();
        resize(tab);
        if (focus && !tab.authChallenge) tab.terminal.focus();
      }
      changed(tab, 'selection');
      return tab;
    }

    function selectProfile(profileId, focus = false) {
      const tab = tabForProfile(profileId);
      return select(tab?.tabId || '', focus);
    }

    function createTab(profile) {
      const tabId = `tab-${nextTabNumber++}`;
      const number = (profileNumbers.get(profile.id) || 0) + 1;
      profileNumbers.set(profile.id, number);
      const tab = { tabId, number, profileId: profile.id, name: profile.name, sessionId: null, status: 'idle', generation: 0,
        get title() { return `${this.name} · ${this.number}`; },
        authChallenge: null, authSubmitting: false, authError: '', lastSeq: 0, ready: false, transportLost: false, notifiedChallenge: '', sessionIds: new Set(), agentHeld: false };
      tabs.set(tabId, tab);
      tab.queue = inputQueue({
        send: (sessionId, data) => request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'POST', body: JSON.stringify({ data }) }),
        onError: error => {
          if (!current(tab)) return;
          if (error.status === 409 && /Agent/.test(error.message)) { tab.queue.reset(); onNotify(error.message); return; }
          transportLost(tab); refreshFeed();
          onNotify(`${tab.name}：终端输入未确认：${error.message}`, 'error');
        },
      });
      tab.terminal = createTerminal(tab, {
        onData: data => {
          if (current(tab) && tab.sessionId && tab.ready && !tab.transportLost && !tab.authChallenge && !tab.stopping && !tab.agentHeld) tab.queue.write(tab.sessionId, data);
        },
        onResize: () => resize(tab),
      });
      return tab;
    }

    async function connect(profile, { tabId, fromDirectory } = {}) {
      // Opening a saved connection always starts a new session. Only an
      // explicit tabId (the reconnect button) can reuse an existing terminal.
      const tab = tabId ? tabs.get(tabId) : createTab(profile);
      if (!tab || tab.profileId !== profile.id) throw new Error('终端标签与连接配置不匹配');
      select(tab.tabId);
      if (tab.sessionId || tab.opening || tab.stopping) return tab.opening || tab;
      const generation = ++tab.generation;
      tab.name = profile.name;
      tab.status = 'connecting'; tab.ready = false; tab.lastSeq = 0; tab.transportLost = false;
      tab.failureReason = '';
      tab.authChallenge = null; tab.authSubmitting = false; tab.authError = '';
      tab.queue.reset(); tab.terminal.reset();
      tab.terminal.write(`[LinkDock] 正在连接 ${profile.name.replace(/[\x00-\x1f\x7f]/g, '')}…\r\n`);
      changed(tab, 'connecting');
      tab.opening = (async () => {
        try {
          for (const id of tab.sessionIds) await revokeAgent(id);
          const result = await request(fromDirectory ? `/api/sessions/${encodeURIComponent(fromDirectory.sessionId)}/files/terminal` : '/api/sessions', { method: 'POST', body: JSON.stringify(fromDirectory ? { path: fromDirectory.path, newTerminal: true, ...tab.terminal.size() } : { profileId: profile.id, ...tab.terminal.size() }) }, 20_000);
          if (!current(tab) || tab.generation !== generation) {
            await request(`/api/sessions/${encodeURIComponent(result.sessionId)}`, { method: 'DELETE' });
            return tab;
          }
          tab.sessionId = result.sessionId;
          tab.sessionIds.add(result.sessionId); tab.lastSessionId = result.sessionId;
          tab.status = result.session?.status || 'connecting';
          tab.authChallenge = result.session?.authChallenge || null;
          refreshFeed();
          changed(tab, 'started');
        } catch (error) {
          if (current(tab) && tab.generation === generation) {
            tab.status = 'closed';
            tab.terminal.write(`\r\n[LinkDock] ${error.message}\r\n`);
            onNotify(`${tab.name}：${error.message}`, 'error');
            changed(tab, 'failed');
          }
        } finally {
          if (tab.generation === generation) {
            tab.opening = null;
            if (current(tab)) changed(tab, 'opened');
          }
        }
        return tab;
      })();
      return tab.opening;
    }

    async function disconnect(tabId = selectedId) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      if (tab.stopping) return tab.stopping;
      const sessionId = tab.sessionId;
      ++tab.generation; tab.opening = null;
      tab.queue.reset();
      tab.stopping = (async () => {
        if (sessionId) await request(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
        tab.lastSessionId = sessionId || tab.lastSessionId;
        tab.sessionId = null; tab.status = 'closed'; tab.authChallenge = null; tab.authSubmitting = false; tab.authError = '';
        tab.transportLost = false;
        tab.queue.reset(); clearTimeout(tab.resizeTimer);
        tab.terminal.write('\r\n[LinkDock] 已断开连接\r\n');
        refreshFeed();
      })();
      changed(tab, 'stopping');
      try { await tab.stopping; }
      catch (error) { transportLost(tab); refreshFeed(); throw error; }
      finally { tab.stopping = null; changed(tab, 'stopped'); }
    }

    async function reconnect(profile, tabId = selectedId) {
      const tab = tabs.get(tabId);
      if (!tab) return connect(profile);
      if (tab.profileId !== profile.id) throw new Error('终端标签与连接配置不匹配');
      if (tab.reconnecting) return tab.reconnecting;
      tab.reconnecting = (async () => {
        await disconnect(tabId);
        if (current(tab)) return connect(profile, { tabId });
      })();
      changed(tab, 'reconnecting');
      try { return await tab.reconnecting; }
      finally { tab.reconnecting = null; if (current(tab)) changed(tab, 'reconnected'); }
    }

    async function close(tabId = selectedId) {
      const tab = tabs.get(tabId);
      if (!tab) return;
      for (const id of tab.sessionIds) await revokeAgent(id);
      await disconnect(tab.tabId);
      if (!current(tab)) return;
      const order = [...tabs.keys()], index = order.indexOf(tab.tabId);
      tabs.delete(tab.tabId);
      tab.terminal.dispose();
      if (selectedId === tab.tabId) select(order[index + 1] || order[index - 1] || '');
      else changed(null, 'removed');
    }

    async function closeProfile(profileId) {
      for (const tab of profileTabs(profileId)) await close(tab.tabId);
    }

    async function authenticate(tab, value) {
      if (!current(tab) || !tab.sessionId || !tab.authChallenge || tab.authSubmitting) return;
      const sessionId = tab.sessionId, challengeId = tab.authChallenge.id;
      tab.authSubmitting = true; tab.authError = ''; changed(tab, 'auth');
      try {
        await api(`/api/sessions/${encodeURIComponent(sessionId)}/auth`, { method: 'POST', body: JSON.stringify({ challengeId, data: value }) });
        if (!current(tab) || tab.sessionId !== sessionId || tab.authChallenge?.id !== challengeId) return;
        tab.authChallenge = null; tab.authSubmitting = false;
        changed(tab, 'auth');
      } catch (error) {
        if (!current(tab) || tab.sessionId !== sessionId || tab.authChallenge?.id !== challengeId) return;
        tab.authError = error.message; tab.authSubmitting = false; changed(tab, 'auth');
      }
    }

    async function adoptConnection(tabId, result) {
      const tab = tabs.get(tabId);
      if (tab?.sessionId === result.sessionId) return tab;
      if (!current(tab) || tab.sessionId || tab.opening || tab.stopping) {
        await api(`/api/sessions/${encodeURIComponent(result.sessionId)}`, { method: 'DELETE' });
        throw new Error('原标签已关闭或已连接，取消 Agent 重连');
      }
      ++tab.generation; tab.queue.reset(); tab.terminal.reset(); tab.ready = false; tab.lastSeq = 0;
      tab.sessionId = result.sessionId; tab.lastSessionId = result.sessionId; tab.sessionIds.add(result.sessionId);
      tab.status = result.session?.status || 'connecting'; tab.transportLost = false; tab.agentHeld = false;
      tab.failureReason = ''; tab.authChallenge = result.session?.authChallenge || null;
      refreshFeed(); select(tabId); changed(tab, 'started');
      return tab;
    }

    return { tabs, connect, reconnect, select, selectProfile, close, closeProfile, disconnect, authenticate, adoptConnection,
      move(tabId, targetId, after = false) {
        if (tabId === targetId || !tabs.has(tabId) || !tabs.has(targetId)) return;
        const moving = tabs.get(tabId), order = [...tabs.values()].filter(tab => tab.tabId !== tabId);
        order.splice(order.findIndex(tab => tab.tabId === targetId) + Number(after), 0, moving);
        tabs.clear(); for (const tab of order) tabs.set(tab.tabId, tab);
        changed(null, 'order');
      },
      reopen(profile, tabId) {
        const tab = tabs.get(tabId);
        if (!tab || tab.sessionId || tab.opening || tab.stopping || tab.reconnecting || !['idle', 'closed'].includes(tab.status)) return;
        return connect(profile, { tabId });
      },
      setAgentHeld(tabId, held) {
        const tab = tabs.get(tabId);
        if (!tab || tab.agentHeld === held) return;
        tab.agentHeld = held; if (held) tab.queue.reset(); changed(tab, 'agent');
      },
      profileTabs,
      dispose() {
        disposed = true; clearTimeout(feedTimer); feed?.close(); feed = null;
        for (const tab of tabs.values()) { clearTimeout(tab.resizeTimer); tab.queue.reset(); tab.terminal.dispose(); }
        tabs.clear();
      },
      hasLive(profileId) { return profileTabs(profileId).some(tab => Boolean(tab.sessionId || tab.opening || tab.status === 'connecting')); },
      hasConnected(profileId) { return profileTabs(profileId).some(tab => tab.status === 'connected' && tab.ready && !tab.transportLost); },
      get active() { return tabs.get(selectedId) || null; },
      get selectedId() { return selectedId; },
    };
  }
  return { create, presentation, notice };
});

(() => {
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => [...document.querySelectorAll(selector)];
  let sessionTabs, idleTerminal, agentUI, filesUI, transfersUI;
  const state = {
    profiles: [],
    groups: [],
    activeProfileId: '',
    activeGroup: '全部',
    groupView: false,
    search: '',
    get sessionId() { return sessionTabs?.active?.sessionId || null; },
    get sessionStatus() { return sessionTabs?.active?.status || 'idle'; },
    get authChallenge() { return sessionTabs?.active?.authChallenge || null; },
    get authSubmitting() { return sessionTabs?.active?.authSubmitting || false; },
    visibleAuthKey: '',
    expandedGroups: new Set(),
    knownGroups: new Set(),
    expandedGroupsInitialized: false,
    contextProfileId: '',
    ssh: { settings: null, saving: false },
    ai: {
      messages: [],
      busy: false,
      switching: false,
      saving: false,
      profiles: [],
      activeId: '',
      editingId: '',
      editingDirty: false,
      conversations: new Map(),
      includeContext: true,
      settings: { provider: 'deepseek', model: 'deepseek-chat', baseUrl: '', proxyUrl: '', hasApiKey: false },
      providers: {},
    },
    aiOrbDrag: { active: false, moved: false, pointerId: null, offsetX: 0, offsetY: 0 },
    terminalFocus: true,
    sidebarCollapsed: false,
    aiOrbPosition: null,
    metricsSessionId: null,
    metricsTimer: null,
    auditCursor: null,
    auditShown: 0,
    auditRequest: 0,
    profileAction: Promise.resolve(),
  };

  const preferences = window.LinkDockPreferences.create({
    native: window.linkdockPreferences,
    storage: window.localStorage,
    api,
    onError: () => toast('界面设置保存或读取失败，请检查本机磁盘空间与权限', 'error'),
  });
  let terminalSelectionToolbar;
  function activeTerminal() { return sessionTabs?.active?.terminal || idleTerminal; }

  function createTerminalPane(id, handlers) {
    const element = document.createElement('div');
    element.className = 'terminal-pane';
    element.id = id;
    element.setAttribute('role', 'tabpanel');
    element.setAttribute('aria-label', '交互式终端');
    $('#terminalOutput').appendChild(element);
    const view = window.LinkDockTerminal.create({ element, ...handlers, onError: error => toast(error.message, 'error'), recentCommands: async query => {
      const tab = [...(sessionTabs?.tabs.values() || [])].find(item => item.terminal === view);
      if (!tab || tab !== sessionTabs.active || !tab.sessionId) return [];
      return (await api('/api/commands/recent', { method: 'POST', body: JSON.stringify({ sessionId: tab.sessionId, query }) })).items;
    } });
    const settings = appearance.settings;
    view.theme(document.documentElement.dataset.theme || 'dark', { ...settings, colors: settings.colorPreset === 'mint' ? window.LinkDockAppearance.mint : settings.colorPreset === 'custom' ? settings.customColors : null });
    view.onSelectionChange(() => { if (activeTerminal() === view) terminalSelectionToolbar?.refresh(); });
    const dispose = view.dispose;
    view.setVisible = visible => { if (!visible) view.hideTools(); element.classList.toggle('hidden', !visible); element.inert = !visible; };
    view.dispose = () => { dispose(); element.remove(); };
    return view;
  }

  function bindTerminal() {
    idleTerminal = createTerminalPane('terminalIdle', { onData: () => {}, onResize: () => {} });
    idleTerminal.write('在左侧选择连接并双击，或点击顶部 ＋ 新开所选连接的终端。\r\n');
    sessionTabs = window.LinkDockSessionTabs.create({
      api, inputQueue: window.LinkDockTerminal.inputQueue,
      revokeAgent: id => api(`/api/agent/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
      createEventSource: url => new EventSource(url),
      createTerminal: (tab, handlers) => createTerminalPane(`terminal-${tab.tabId}`, handlers),
      onNotify: toast,
      onChange: (tab, reason) => {
        if (reason === 'selection') {
          hideWorkspaceMenu();
          setGroupView(false);
          state.activeProfileId = tab?.profileId || state.activeProfileId || state.profiles[0]?.id || '';
          hideTerminalContextMenu();
        }
        idleTerminal.setVisible(!sessionTabs.active);
        if (!tab || tab === sessionTabs.active) renderWorkspace();
        else { renderSessionTabs(); renderProfileStates(); renderGroupOverview(); }
        if (tab?.authChallenge && tab !== sessionTabs.active && tab.notifiedChallenge !== tab.authChallenge.id) {
          tab.notifiedChallenge = tab.authChallenge.id;
          toast(`${tab.title} 等待认证，点击对应标签输入。`);
        }
        if (reason === 'selection') document.getElementById(`session-tab-${sessionTabs.selectedId}`)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        agentUI?.changed();
        filesUI?.changed();
      },
    });
  }

  function renderSessionTabs() {
    if (!sessionTabs) return;
    const holder = $('#sessionTabList'), left = holder.scrollLeft;
    const focused = holder.contains(document.activeElement) ? document.activeElement.id : '';
    $('#sessionTabsRow').classList.toggle('hidden', !sessionTabs.tabs.size);
    $('#sessionEmptyLabel').classList.toggle('hidden', Boolean(sessionTabs.tabs.size));
    const nodes = new Map([...holder.children].map(node => [node.dataset.tabId, node]));
    let index = 0;
    for (const tab of sessionTabs.tabs.values()) {
      const selected = tab.tabId === sessionTabs.selectedId;
      const display = window.LinkDockSessionTabs.presentation(tab), status = display.label;
      let node = nodes.get(tab.tabId);
      if (!node) {
        node = document.createElement('div'); node.className = 'session-tab'; node.dataset.tabId = tab.tabId; node.setAttribute('role', 'presentation');
        node.innerHTML = `<button type="button" draggable="true" role="tab" id="session-tab-${escapeHtml(tab.tabId)}" aria-controls="terminal-${escapeHtml(tab.tabId)}" data-session-select="${escapeHtml(tab.tabId)}"><i></i><span></span><small></small><small></small></button><button type="button" class="session-tab-close" data-session-close="${escapeHtml(tab.tabId)}" title="关闭此标签并断开连接">×</button>`;
      }
      nodes.delete(tab.tabId);
      node.classList.toggle('active', selected);
      const button = node.querySelector('[role="tab"]');
      button.setAttribute('aria-selected', String(selected)); button.tabIndex = selected ? 0 : -1;
      button.title = `${tab.title} · ${status} · 拖动排序 / 双击已断开的标签重新连接`;
      button.setAttribute('aria-label', `${tab.title} · ${status}`);
      const indicator = button.querySelector('i');
      indicator.className = `session-tab-dot ${display.dot}`;
      indicator.textContent = display.dot === 'connected' ? '✓' : display.dot === 'connecting' ? '…' : '○';
      indicator.setAttribute('aria-hidden', 'true');
      button.querySelector('span').textContent = tab.name;
      const small = button.querySelectorAll('small'); small[0].textContent = `· ${tab.number}`; small[1].textContent = status;
      small[1].className = `session-tab-status${display.dot === 'connected' ? ' hidden' : ''}`;
      node.querySelector('.session-tab-close').setAttribute('aria-label', `关闭 ${tab.title} 的终端标签`);
      if (holder.children[index] !== node) holder.insertBefore(node, holder.children[index] || null);
      index++;
    }
    for (const node of nodes.values()) node.remove();
    holder.scrollLeft = left;
    if (focused) document.getElementById(focused)?.focus({ preventScroll: true });
    if (!sessionTabs.active) holder.querySelector('[role="tab"]')?.setAttribute('tabindex', '0');
  }

  async function closeSessionTab(id) {
    try { await sessionTabs.close(id); }
    catch (error) { toast(`无法关闭连接：${error.message}`, 'error'); }
  }

  const aiWelcome = $('#aiMessages').firstElementChild.cloneNode(true);
  const appearance = window.LinkDockAppearance.create({
    root: document.documentElement,
    media: window.matchMedia('(prefers-color-scheme: dark)'),
    save: patch => preferences.save(patch),
    onChange: (mode, resolved, settings) => {
      idleTerminal?.theme(resolved, settings);
      for (const tab of sessionTabs?.tabs.values() || []) tab.terminal.theme(resolved, settings);
      document.documentElement.style.setProperty('--terminal-bg', window.LinkDockTerminal.themeFor(resolved, settings).background);
      $$('[data-theme-mode]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.themeMode === mode)));
      $$('[data-color-preset]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.colorPreset === settings.colorPreset)));
      $('#terminalTheme').value = settings.terminalTheme;
      $('#windowOpacity').value = settings.windowOpacity;
      $('#windowOpacityValue').textContent = `${100 - settings.windowOpacity}%`;
      $('#windowOpacity').disabled = !window.linkdockPreferences;
      $('#opacityHelp').textContent = window.linkdockPreferences ? '0% 为完全不透明。透明度影响整个窗口，可看到后面的页面。' : '窗口透明度仅在 macOS 桌面 App 中生效。';
      $('#recentCommandsEnabled').checked = settings.recentCommandsEnabled;
      $('#logHighlights').checked = settings.logHighlights;
      $$('[data-custom-color]').forEach(input => { input.value = settings.customColors[input.dataset.customColor]; });
      $('#appearanceStatus').textContent = mode === 'system' ? `跟随系统，当前为${resolved === 'dark' ? '深色' : '浅色'}外观` : `已使用${mode === 'dark' ? '深色' : '浅色'}外观`;
    },
  });

  async function api(path, options = {}) {
    const response = await fetch(path, {
      ...options,
      headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) },
    });
    const text = await response.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { error: text }; }
    if (!response.ok) throw Object.assign(new Error(data.error || `请求失败（${response.status}）`), { status: response.status });
    return data;
  }

  function toast(message, type = '') {
    const item = document.createElement('div');
    item.className = `toast ${type}`;
    item.textContent = message;
    $('#toastStack').appendChild(item);
    setTimeout(() => item.remove(), 3500);
  }

  function iconFor(profile) {
    return profile.kind === 'k8s' ? '◈' : profile.mode === 'local' ? '⌂' : '⌁';
  }

  function kindLabel(profile) {
    return profile.kind === 'k8s' ? 'Kubernetes' : profile.mode === 'local' ? '本机 Shell' : 'SSH / Shell';
  }

  function activeProfile() {
    return state.profiles.find((profile) => profile.id === state.activeProfileId) || state.profiles[0] || null;
  }

  function filteredProfiles() {
    const query = state.search.trim().toLowerCase();
    return state.profiles.filter((profile) => {
      if (!query) return true;
      return [profile.name, profile.host, profile.group, profile.context, profile.namespace, profile.pod]
        .filter(Boolean).join(' ').toLowerCase().includes(query);
    }).sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || a.name.localeCompare(b.name, 'zh-CN'));
  }

  function groupName(profile) { return profile.group || '未分组'; }

  function profileCardMarkup(profile) {
    return `
      <button class="profile-card ${profile.id === state.activeProfileId ? 'active' : ''} ${sessionTabs?.hasConnected(profile.id) ? 'connected' : ''}" data-profile-id="${escapeHtml(profile.id)}" title="单击选择，双击新开终端标签" aria-haspopup="menu">
        <span class="profile-icon ${profile.kind === 'k8s' ? 'k8s' : 'shell'}">${iconFor(profile)}</span>
        <span class="profile-text"><strong>${escapeHtml(profile.name)}</strong><small>${escapeHtml(profileSubtitle(profile))}</small></span>
        <i class="profile-status"></i>
      </button>`;
  }

  function renderProfileStates() {
    // Keep each row mounted between the two clicks of a double-click.
    // Rebuilding the tree here changes the event target and loses dblclick.
    for (const button of $$('#groupList [data-profile-id]')) {
      const id = button.dataset.profileId;
      button.classList.toggle('active', id === state.activeProfileId);
      button.classList.toggle('connected', sessionTabs.hasConnected(id));
    }
  }

  function renderGroups() {
    const holder = $('#groupList');
    if (!holder) return;
    const scrollTop = holder.scrollTop;
    const profiles = filteredProfiles();
    const grouped = profiles.reduce((map, profile) => {
      const key = groupName(profile);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(profile);
      return map;
    }, new Map());
    const groups = [...grouped.keys()].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    if (!state.expandedGroupsInitialized) {
      // Keep the tree compact on first launch. A user can expand one group,
      // or use the all-groups control; searching still reveals matching rows.
      state.expandedGroups.clear();
      state.expandedGroupsInitialized = true;
      state.knownGroups = new Set(groups);
    } else {
      // New groups can appear after importing a profile library. Expand those
      // once so an old localStorage snapshot cannot make their machines look
      // missing; keep the user's collapsed state for groups already known.
      groups.forEach((group) => {
        if (!state.knownGroups.has(group)) state.expandedGroups.add(group);
        state.knownGroups.add(group);
      });
    }
    const allExpanded = groups.length > 0 && groups.every((group) => state.expandedGroups.has(group));
    const expandAllButton = $('#clearGroupButton');
    if (expandAllButton) {
      expandAllButton.textContent = allExpanded ? '⌃' : '⌄';
      expandAllButton.title = allExpanded ? '收起全部分组' : '展开全部分组';
      expandAllButton.setAttribute('aria-label', expandAllButton.title);
    }
    $('#profileCount').textContent = String(state.profiles.length);
    if (!groups.length) {
      holder.innerHTML = '<div class="empty-state">没有匹配的连接<br><small>换个搜索词，或新建一个连接</small></div>';
      return;
    }
    holder.innerHTML = `
      <button class="group-tree-row root ${state.activeGroup === '全部' ? 'active' : ''}" data-expand-all="true">
        <span class="tree-chevron">${allExpanded ? '▾' : '▸'}</span><span class="tree-symbol">✦</span><span class="group-tree-name">全部连接</span><span class="group-count">${profiles.length}${profiles.length !== state.profiles.length ? ` / ${state.profiles.length}` : ''}</span>
      </button>
      ${groups.map((group) => {
        const expanded = state.search.trim() || state.expandedGroups.has(group);
        const items = grouped.get(group) || [];
        return `<section class="group-tree-section">
          <div class="group-tree-row ${state.activeGroup === group ? 'active' : ''}">
            <button class="tree-chevron" data-group-toggle="${escapeHtml(group)}" aria-label="${expanded ? '收起' : '展开'} ${escapeHtml(group)}" aria-expanded="${Boolean(expanded)}">${expanded ? '▾' : '▸'}</button><button class="group-name-button" data-group-open="${escapeHtml(group)}"><span class="tree-symbol">▱</span><span class="group-tree-name">${escapeHtml(group)}</span><span class="group-count">${items.length}</span></button>
          </div>
          <div class="group-tree-children ${expanded ? '' : 'collapsed'}">${items.map(profileCardMarkup).join('')}</div>
        </section>`;
      }).join('')}`;
    holder.scrollTop = scrollTop;
    holder.querySelector('[data-expand-all]')?.addEventListener('click', () => {
      state.activeGroup = '全部';
      setGroupView(true); renderGroups(); renderWorkspace();
    });
    $$('#groupList [data-group-toggle]').forEach((button) => button.addEventListener('click', () => {
      const group = button.dataset.groupToggle;
      if (state.expandedGroups.has(group)) state.expandedGroups.delete(group);
      else state.expandedGroups.add(group);
      persistExpandedGroups();
      renderGroups();
    }));
    $$('#groupList [data-group-open]').forEach(button => button.addEventListener('click', () => {
      state.activeGroup = button.dataset.groupOpen;
      state.expandedGroups.add(state.activeGroup);
      setGroupView(true); persistExpandedGroups(); renderGroups(); renderWorkspace();
    }));
    $$('#groupList [data-profile-id]').forEach((button) => {
      button.addEventListener('click', () => queueProfileAction(() => selectProfile(button.dataset.profileId)));
      button.addEventListener('dblclick', (event) => {
        event.preventDefault();
        event.stopPropagation();
        queueProfileAction(() => connectProfile(button.dataset.profileId));
      });
      button.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        event.stopPropagation();
        showProfileContextMenu(button.dataset.profileId, event.clientX, event.clientY);
      });
    });
  }

  function persistExpandedGroups() {
    try {
      localStorage.setItem('linkdock.expandedGroups', JSON.stringify({
        expanded: [...state.expandedGroups],
        known: [...state.knownGroups],
      }));
    } catch (_) {}
  }

  function restoreExpandedGroups() {
    try {
      const saved = JSON.parse(localStorage.getItem('linkdock.expandedGroups') || 'null');
      if (Array.isArray(saved)) {
        state.expandedGroups = new Set(saved);
        state.knownGroups = new Set(saved);
        state.expandedGroupsInitialized = true;
      } else if (saved && Array.isArray(saved.expanded)) {
        state.expandedGroups = new Set(saved.expanded);
        state.knownGroups = new Set(Array.isArray(saved.known) ? saved.known : saved.expanded);
        state.expandedGroupsInitialized = true;
      }
    } catch (_) {}
  }

  function renderProfiles() { renderGroups(); }

  function profileSubtitle(profile) {
    if (profile.kind === 'k8s') return [profile.context, profile.namespace, profile.pod].filter(Boolean).join(' · ') || 'kubectl context';
    if (profile.mode === 'local') return 'localhost · 本机';
    return `${profile.username ? `${profile.username}@` : ''}${profile.host || '未配置主机'}:${profile.port || 22}`;
  }

  function setTerminalFocus(enabled, persist = true) {
    if (!enabled) setGroupView(false);
    if (!enabled) filesUI?.close();
    state.terminalFocus = Boolean(enabled);
    const workspace = $('.workspace');
    const button = $('#toggleWorkspaceButton');
    if (workspace) workspace.classList.toggle('terminal-focus', state.terminalFocus);
    if (button) {
      button.setAttribute('aria-expanded', String(!state.terminalFocus));
      button.title = state.terminalFocus ? '显示机器状态与连接详情' : '收起机器状态';
      const label = button.querySelector('#toggleWorkspaceLabel');
      const icon = button.querySelector('.focus-toggle-icon');
      if (label) label.textContent = state.terminalFocus ? '机器状态' : '收起状态';
      if (icon) icon.textContent = '▥';
    }
    if (persist) {
      preferences.save({ terminalFocus: state.terminalFocus });
    }
  }

  function setSidebarCollapsed(collapsed, persist = true) {
    state.sidebarCollapsed = Boolean(collapsed);
    $('.app-shell').classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
    const button = $('#toggleSidebarButton');
    const title = `${state.sidebarCollapsed ? '展开' : '收起'}连接侧栏`;
    button.title = `${title} · ⌘B`;
    button.setAttribute('aria-label', title);
    button.setAttribute('aria-expanded', String(!state.sidebarCollapsed));
    if (persist) preferences.save({ sidebarCollapsed: state.sidebarCollapsed });
  }

  function toggleTerminalFocus() {
    setTerminalFocus(!state.terminalFocus);
  }

  function authChallengeTitle(kind) {
    return ({
      challenge: '需要输入验证码',
      hostkey: '确认主机指纹',
      secret: '需要输入密码',
      interactive: '需要继续认证',
    })[kind] || '需要继续认证';
  }

  function authChallengeMessage(kind) {
    return ({
      challenge: '服务器正在进行短信、OTP、PIN、Duo 或其他二次认证。输入完成后，LinkDock 会把它交给当前 SSH 会话。',
      hostkey: '服务器请求确认主机指纹。只有确认你信任这台服务器时才输入 yes。',
      secret: '服务器要求输入密码或私钥口令。认证信息只会发送给当前会话，不会写入操作记录。',
      interactive: '服务器要求输入额外的交互式认证信息。请按服务器提示完成认证。',
    })[kind] || '服务器要求输入额外的认证信息。';
  }

  function renderAuthChallenge() {
    const backdrop = $('#authModalBackdrop');
    const challenge = state.authChallenge;
    const visible = Boolean(challenge && state.sessionId);
    if (!visible) {
      backdrop.classList.add('hidden');
      if (state.visibleAuthKey) { $('#authInput').value = ''; state.visibleAuthKey = ''; }
      return;
    }
    const key = `${state.sessionId}:${challenge.id}`;
    const wasHidden = backdrop.classList.contains('hidden') || state.visibleAuthKey !== key;
    const input = $('#authInput');
    if (state.visibleAuthKey !== key) input.value = '';
    state.visibleAuthKey = key;
    $('#authModalTitle').textContent = `${authChallengeTitle(challenge.kind)} · ${sessionTabs.active.title}`;
    $('#authModalMessage').textContent = authChallengeMessage(challenge.kind);
    $('#authPromptText').textContent = challenge.prompt || '服务器未提供文字提示，请按要求输入。';
    $('#authInputLabel').firstChild.textContent = challenge.kind === 'hostkey' ? '输入 yes 或 no' : challenge.kind === 'secret' ? '密码或私钥口令' : challenge.kind === 'challenge' ? '验证码 / MFA 响应' : '认证信息';
    input.type = challenge.kind === 'secret' ? 'password' : 'text';
    input.inputMode = 'text';
    input.autocomplete = challenge.kind === 'challenge' ? 'one-time-code' : 'off';
    input.disabled = state.authSubmitting;
    $('#submitAuthButton').disabled = state.authSubmitting;
    $('#cancelAuthButton').disabled = state.authSubmitting;
    $('#cancelAuthActionButton').disabled = state.authSubmitting;
    $('#submitAuthButton').textContent = state.authSubmitting ? '等待认证…' : '提交并继续';
    const error = sessionTabs.active.authError;
    $('#authModalStatus').classList.toggle('error', Boolean(error));
    $('#authModalStatus').textContent = error ? `提交失败：${error}` : state.authSubmitting ? '正在提交认证…' : '';
    backdrop.classList.remove('hidden');
    if (wasHidden) {
      setAiAboveDialogs(false);
      requestAnimationFrame(() => { if (!input.disabled) { input.focus(); input.select(); } });
    }
  }

  async function cancelAuthChallenge() {
    if (!state.sessionId) return;
    await disconnectSession();
  }

  async function submitAuthChallenge(event) {
    event.preventDefault();
    const tab = sessionTabs.active;
    if (!tab?.authChallenge || tab.authSubmitting) return;
    const input = $('#authInput');
    const value = input.value.replace(/[\r\n]+/g, '');
    if (!value.trim()) {
      tab.authError = '请输入认证信息后再继续。';
      renderAuthChallenge(); input.focus(); return;
    }
    await sessionTabs.authenticate(tab, value);
    if (sessionTabs.active === tab && !tab.authChallenge) activeTerminal().focus();
  }

  function renderWorkspace() {
    renderSessionTabs();
    const profile = activeProfile();
    if (!profile) return;
    $('#contextIcon').textContent = iconFor(profile);
    $('#contextIcon').className = `profile-icon large ${profile.kind === 'k8s' ? 'k8s' : 'shell'}`;
    $('#contextName').textContent = profile.name;
    $('#contextHost').textContent = profileSubtitle(profile);
    $('#connectionDetails').innerHTML = detailsFor(profile).map(([name, value]) => `<div class="detail-row"><span>${escapeHtml(name)}</span><span title="${escapeHtml(value)}">${escapeHtml(value)}</span></div>`).join('');
    $('#uploadMiniCard').style.display = profile.kind === 'k8s' || profile.mode !== 'local' ? 'flex' : 'none';
    const tab = sessionTabs?.active;
    const activeSession = Boolean(tab && (tab.sessionId || tab.opening || tab.status === 'connecting'));
    $('#connectButton').title = `新开 ${profile.name} 的终端`;
    $('#connectButton').setAttribute('aria-label', `新开 ${profile.name} 的终端`);
    $('#workspaceMenuTarget').textContent = tab?.title || profile.name;
    const notice = window.LinkDockSessionTabs.notice(tab);
    const canReconnect = Boolean(notice?.reconnect && !tab?.stopping && !tab?.reconnecting && !tab?.opening);
    $('#sessionNotice').classList.toggle('hidden', !notice);
    $('#sessionNotice').dataset.tone = notice?.tone || 'info';
    $('#sessionNoticeText').textContent = notice?.text || '';
    $('#sessionNoticeText').title = notice?.text || '';
    $('#reconnectSessionButton').classList.toggle('hidden', !notice?.reconnect);
    $('#reconnectSessionButton').disabled = !canReconnect;
    $('#menuReconnectButton').disabled = !canReconnect;
    $('#sessionAttentionButton').classList.toggle('hidden', !notice?.action);
    $('#sessionAttentionButton').textContent = notice?.action === 'auth' ? '输入认证' : '查看确认';
    $('#stopSessionButton').disabled = !activeSession || Boolean(tab?.stopping || tab?.reconnecting);
    $('#recentCommandsButton').disabled = !tab?.sessionId || tab.status !== 'connected' || Boolean(tab.transportLost || tab.authChallenge || tab.agentHeld);
    $('#uploadButton').classList.toggle('hidden', profile.kind !== 'k8s' && profile.transferProtocol !== 'ftp');
    $('#uploadButton').disabled = profile.kind !== 'k8s' && profile.mode === 'local';
    syncMachineMetrics();
    renderProfileStates();
    renderAuthChallenge();
    filesUI?.changed();
    renderGroupOverview();
    positionWorkspaceMenu();
  }

  function setGroupView(show) {
    state.groupView = show;
    $('.workspace').classList.toggle('group-view', show);
    $('#groupOverview').classList.toggle('hidden', !show);
  }

  let groupOverviewSignature = '';
  function renderGroupOverview() {
    if (!state.groupView) return;
    const items = filteredProfiles().filter(profile => state.activeGroup === '全部' || groupName(profile) === state.activeGroup);
    const signature = JSON.stringify([state.activeGroup, state.search, items.map(profile => [profile, sessionTabs.hasConnected(profile.id)])]);
    if (signature === groupOverviewSignature) return;
    groupOverviewSignature = signature;
    $('#groupOverviewTitle').textContent = state.activeGroup === '全部' ? '全部连接' : state.activeGroup;
    $('#groupOverviewCount').textContent = `${items.length} 个连接 · 双击打开新终端`;
    $('#groupOverviewEmpty').classList.toggle('hidden', items.length > 0);
    $('#groupOverviewRows').innerHTML = items.map(profile => `<tr data-overview-id="${escapeHtml(profile.id)}"><td><strong>${escapeHtml(profile.name)}</strong><small>${escapeHtml(groupName(profile))}</small></td><td>${escapeHtml(profile.kind === 'k8s' ? profile.context || '默认 Context' : profile.mode === 'local' ? '本机' : `${profile.host}:${profile.port || 22}`)}</td><td>${escapeHtml(profile.username || '—')}</td><td>${escapeHtml(kindLabel(profile))}</td><td><span class="group-state ${sessionTabs.hasConnected(profile.id) ? 'connected' : ''}">${sessionTabs.hasConnected(profile.id) ? '已连接' : '未连接'}</span></td><td class="group-row-actions"><button class="secondary-button" data-row-action="connect">连接</button><button class="ghost-button" data-row-action="edit">编辑</button><button class="ghost-button" data-row-action="duplicate">复制</button><button class="icon-button" data-row-action="more" aria-label="${escapeHtml(profile.name)} 更多操作">⋯</button></td></tr>`).join('');
    for (const row of $$('#groupOverviewRows tr')) {
      row.addEventListener('dblclick', event => { if (!event.target.closest('button')) queueProfileAction(() => connectProfile(row.dataset.overviewId)); });
      row.addEventListener('contextmenu', event => { event.preventDefault(); showProfileContextMenu(row.dataset.overviewId, event.clientX, event.clientY); });
      row.addEventListener('click', event => {
        const actionButton = event.target.closest('[data-row-action]');
        const action = actionButton?.dataset.rowAction;
        if (!action) return;
        // The document-level click handler closes the profile menu when the
        // click originated outside the menu. Keep the trigger click from
        // bubbling there, otherwise the menu opens and is immediately hidden.
        if (action === 'more') {
          event.stopPropagation();
          const box = actionButton.getBoundingClientRect();
          return showProfileContextMenu(row.dataset.overviewId, box.left, box.bottom);
        }
        state.contextProfileId = row.dataset.overviewId; handleProfileContextAction(action);
      });
    }
  }

  function bytes(value) {
    if (!Number.isFinite(value)) return '—';
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GiB`;
    return `${Math.round(value / 1024 ** 2)} MiB`;
  }

  function renderMachineMetrics(data) {
    const pct = value => Number.isFinite(value) ? `${value.toFixed(1)}%` : '—';
    const meter = (label, value, detail) => `<div class="metric"><div class="metric-label"><span>${label}</span><strong>${pct(value)}</strong></div><div class="metric-track"><span class="${value >= 85 ? 'busy' : ''}" style="width:${Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : 0}%"></span></div><small>${escapeHtml(detail)}</small></div>`;
    const cpuDetail = data.kind === 'k8s'
      ? `使用 ${Number.isFinite(data.cpuUsedCores) ? `${Math.round(data.cpuUsedCores * 1000)}m` : '—'} / ${data.cores ?? '未设上限'} 核`
      : `${data.cores ?? '—'} 核 · ${data.cpuModel || 'CPU'}`;
    const load = data.load?.length ? data.load.map(n => Number.isFinite(n) ? n.toFixed(2) : '—').join(' / ') : '';
    $('#machineMetrics').innerHTML = meter('CPU', data.cpuPercent, cpuDetail)
      + meter('内存', data.memoryPercent, `${bytes(data.memoryUsed)} / ${bytes(data.memoryTotal)}`)
      + (data.kind === 'host' ? meter('磁盘 /', data.diskPercent, `${bytes(data.diskUsed)} / ${bytes(data.diskTotal)}`) : '')
      + `<div class="machine-facts">${escapeHtml(data.hostname)}<br>${escapeHtml(data.platform)}${load ? `<br>负载 1 / 5 / 15 分钟：${load}` : ''}${Number.isFinite(data.uptimeSeconds) ? `<br>运行时间：${Math.floor(data.uptimeSeconds / 86400)} 天 ${Math.floor(data.uptimeSeconds % 86400 / 3600)} 小时` : ''}${data.note ? `<br>${escapeHtml(data.note)}` : ''}</div>`;
    $('#metricsStatus').classList.remove('error');
    $('#metricsStatus').textContent = `${new Date(data.sampledAt).toLocaleTimeString()} 更新 · 每 5 秒采样`;
    $('#metricsSummary').textContent = `CPU ${pct(data.cpuPercent)} · 内存 ${bytes(data.memoryUsed)} / ${bytes(data.memoryTotal)}${load ? ` · 负载 ${load}` : ''}`;
  }

  function syncMachineMetrics() {
    const sessionId = state.sessionStatus === 'connected' ? state.sessionId : null;
    if (state.metricsSessionId === sessionId) return;
    state.metricsSessionId = sessionId;
    clearTimeout(state.metricsTimer);
    $('#machineMetrics').replaceChildren();
    $('#metricsStatus').classList.remove('error');
    $('#metricsStatus').textContent = sessionId ? '正在读取机器状态…' : '未连接 · 采样已停止';
    $('#metricsSummary').textContent = sessionId ? '正在读取机器状态…' : '连接后显示机器状态';
    if (!sessionId) return;
    const poll = async () => {
      try {
        if (document.hidden) return;
        const data = await api(`/api/sessions/${encodeURIComponent(sessionId)}/metrics`);
        if (state.metricsSessionId === sessionId) renderMachineMetrics(data);
      } catch (error) {
        if (state.metricsSessionId !== sessionId) return;
        $('#machineMetrics').replaceChildren();
        $('#metricsStatus').classList.add('error');
        $('#metricsStatus').textContent = `暂不可用：${error.message}`;
        $('#metricsSummary').textContent = '机器状态暂不可用 · 点击查看原因';
      } finally {
        if (state.metricsSessionId === sessionId) state.metricsTimer = setTimeout(poll, 5000);
      }
    };
    poll();
  }

  function auditQuery() {
    const params = new URLSearchParams({ profileId: $('#auditProfile').value, type: $('#auditType').value, query: $('#auditSearch').value.trim(), limit: '100' });
    if ($('#auditPeriod').value) params.set('since', new Date(Date.now() - Number($('#auditPeriod').value) * 86400000).toISOString());
    return params;
  }

  async function loadAudit(append = false) {
    const request = ++state.auditRequest;
    const params = auditQuery();
    if (append && state.auditCursor) params.set('before', state.auditCursor);
    if (!append) {
      $('#auditList').replaceChildren();
      state.auditCursor = null;
      state.auditShown = 0;
      $('#loadMoreAuditButton').textContent = '加载更早记录';
    }
    $('#auditCount').textContent = '正在读取…';
    $('#loadMoreAuditButton').disabled = true;
    try {
      const result = await api(`/api/audit?${params}`);
      if (request !== state.auditRequest) return;
      const types = { connection: '连接', test: '连接测试', command: '终端输入', control: '终端控制', upload: '文件上传', download: '文件下载', file: '文件操作', agent: 'Agent 接入' };
      const statuses = { connecting: '连接中', connected: '已连接', closed: '已断开', failed: '失败', submitted: '已提交', started: '开始上传', completed: '上传完成', granted: '已授权', called: '工具调用', pending: '待确认', approved: '已允许', denied: '已拒绝', revoked: '已撤销', expired: '已过期' };
      for (const entry of result.items) {
        const row = document.createElement('article');
        row.className = 'audit-entry';
        row.innerHTML = `<div class="audit-entry-header"><time>${escapeHtml(new Date(entry.at).toLocaleString())}</time><span>${escapeHtml(types[entry.type] || entry.type)}</span><strong>${escapeHtml(entry.profileName)}</strong><span class="audit-status ${entry.status === 'failed' ? 'failed' : ''}">${escapeHtml(statuses[entry.status] || entry.status)}</span><button class="icon-button" title="复制记录">⧉</button></div><pre></pre><small>${escapeHtml(entry.target)}${entry.sessionId ? ` · ${escapeHtml(entry.sessionId)}` : ''}</small>`;
        row.querySelector('pre').textContent = entry.detail;
        row.querySelector('button').addEventListener('click', () => navigator.clipboard.writeText(entry.detail).then(() => toast('记录已复制')).catch(() => toast('复制失败，请手动选择文字', 'error')));
        $('#auditList').appendChild(row);
      }
      if (!result.total) $('#auditList').innerHTML = '<div class="empty-state">没有匹配的操作记录</div>';
      state.auditShown = $('#auditList').querySelectorAll('.audit-entry').length;
      $('#auditCount').textContent = `共 ${result.total} 条 · 已显示 ${state.auditShown} 条`;
      state.auditCursor = result.nextCursor;
      const remaining = Math.max(0, result.total - state.auditShown);
      $('#loadMoreAuditButton').textContent = remaining ? `加载更早记录 · 还有 ${remaining} 条` : '已加载全部';
      $('#loadMoreAuditButton').classList.toggle('hidden', !state.auditCursor);
    } catch (error) { if (request === state.auditRequest) $('#auditCount').textContent = `读取失败：${error.message}`; }
    finally { if (request === state.auditRequest) $('#loadMoreAuditButton').disabled = false; }
  }

  function openAudit() {
    $('#auditProfile').innerHTML = '<option value="">全部连接</option>' + state.profiles.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
    $('#auditProfile').value = state.activeProfileId;
    openModal('auditBackdrop');
    loadAudit();
  }

  async function exportAudit() {
    try {
      const params = auditQuery();
      params.set('limit', '10000');
      const result = await api(`/api/audit?${params}`);
      const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), records: result.items }, null, 2)], { type: 'application/json' });
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = `LinkDock-操作记录-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    } catch (error) { toast(`导出失败：${error.message}`, 'error'); }
  }

  async function clearAudit() {
    const profileId = $('#auditProfile').value;
    const scope = profileId ? $('#auditProfile').selectedOptions[0].textContent : '全部连接';
    if (!window.confirm(`清空“${scope}”的全部本地操作记录？此操作不受搜索与时间筛选限制，且无法恢复。`)) return;
    try {
      await api(`/api/audit?${new URLSearchParams({ profileId })}`, { method: 'DELETE' });
      await loadAudit();
    } catch (error) { toast(`清空失败：${error.message}`, 'error'); }
  }

  function detailsFor(profile) {
    if (profile.kind === 'k8s') return [
      ['类型', 'Kubernetes'],
      ['Context', profile.context || '默认'],
      ['Namespace', profile.namespace || 'default'],
      ['Pod', profile.pod || 'kubectl context'],
      ...(profile.container ? [['Container', profile.container]] : []),
    ];
    return [
      ['类型', kindLabel(profile)],
      ['主机', profile.mode === 'local' ? 'localhost' : profile.host || '未配置'],
      ['端口', profile.mode === 'local' ? '—' : String(profile.port || 22)],
      ['用户', profile.mode === 'local' ? '当前用户' : profile.username || '—'],
      ['上传', profile.mode === 'local' ? '—' : (profile.transferProtocol || 'sftp').toUpperCase()],
    ];
  }

  async function loadProfiles() {
    const data = await api('/api/profiles');
    // Temporarily hide Kubernetes in the UI; keep saved profiles in the store.
    state.profiles = (data.profiles || []).filter(profile => profile.kind !== 'k8s');
    state.groups = [...new Set(state.profiles.map(groupName))];
    restoreExpandedGroups();
    if (!state.activeProfileId || !state.profiles.some((item) => item.id === state.activeProfileId)) state.activeProfileId = state.profiles[0]?.id || '';
    for (const tab of sessionTabs.tabs.values()) {
      const profile = state.profiles.find(item => item.id === tab.profileId);
      if (profile) tab.name = profile.name;
    }
    renderGroups();
    sessionTabs.selectProfile(state.activeProfileId, false);
  }

  function selectProfile(id) {
    state.activeProfileId = id;
    sessionTabs.selectProfile(id, false);
  }

  function queueProfileAction(action) {
    const next = state.profileAction.then(action, action);
    state.profileAction = next.catch(() => {});
    return next;
  }

  function connectProfile(id) {
    const profile = state.profiles.find(item => item.id === id);
    if (profile) {
      state.activeProfileId = id;
      return sessionTabs.connect(profile);
    }
  }

  function clearTerminal() {
    activeTerminal().clear();
    activeTerminal().focus();
  }

  function appendTerminal(text, stream = 'stdout', sequence = null, rawData = null) {
    activeTerminal().write(rawData ?? (['system', 'error'].includes(stream) ? text.replace(/\r?\n/g, '\r\n') : text));
  }

  async function disconnectSession(id) {
    try { await sessionTabs.disconnect(id); }
    catch (error) { toast(`断开失败：${error.message}`, 'error'); }
  }

  async function reconnectSession() {
    const profile = activeProfile();
    if (!profile) return;
    try { await sessionTabs.reconnect(profile); }
    catch (error) { toast(`重新连接失败：${error.message}`, 'error'); }
  }

  function contextProfile() {
    return state.profiles.find((profile) => profile.id === state.contextProfileId) || null;
  }

  function showProfileContextMenu(id, clientX, clientY) {
    const profile = state.profiles.find((item) => item.id === id);
    const menu = $('#profileContextMenu');
    if (!profile || !menu) return;
    hideTerminalContextMenu();
    state.contextProfileId = id;
    menu.querySelector('[data-context-action="connect"]').textContent = '↗ 新开终端标签';
    menu.querySelector('[data-context-action="favorite"]').textContent = profile.favorite ? '★ 取消收藏' : '☆ 收藏到顶部';
    menu.classList.remove('hidden');
    const left = Math.min(clientX, Math.max(8, window.innerWidth - menu.offsetWidth - 8));
    const top = Math.min(clientY, Math.max(8, window.innerHeight - menu.offsetHeight - 8));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
  }

  function hideProfileContextMenu() {
    $('#profileContextMenu')?.classList.add('hidden');
    state.contextProfileId = '';
  }

  async function handleProfileContextAction(action) {
    const profile = contextProfile();
    hideProfileContextMenu();
    if (!profile) return;
    if (action === 'connect') {
      await queueProfileAction(() => connectProfile(profile.id));
      return;
    }
    if (action === 'edit') {
      openProfileModal(profile);
      return;
    }
    if (action === 'duplicate') { openProfileModal(profile, true); return; }
    if (action === 'rename') {
      openProfileModal(profile);
      setTimeout(() => { $('#profileName').focus(); $('#profileName').select(); }, 40);
      return;
    }
    if (action === 'copy') {
      copyConnection(profile);
      return;
    }
    if (action === 'favorite') {
      try {
        await api(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'PUT', body: JSON.stringify({ favorite: !profile.favorite }) });
        await loadProfiles();
        toast(profile.favorite ? '已取消收藏' : '已收藏到顶部', 'success');
      } catch (error) { toast(error.message, 'error'); }
      return;
    }
    if (action === 'delete') await deleteProfile(profile);
  }

  function setAiAboveDialogs(above) {
    for (const element of [$('#aiDock'), $('#aiOrb')]) element.classList.toggle('above-dialog', above);
  }

  function openModal(id) { hideWorkspaceMenu(); setAiAboveDialogs(false); hideTerminalContextMenu(); $(`#${id}`).classList.remove('hidden'); }
  function closeModal(id) {
    agentUI?.onClose(id);
    $(`#${id}`).classList.add('hidden');
    if (!$('.modal-backdrop:not(.hidden)')) setAiAboveDialogs(false);
  }

  function openProfileModal(profile = null, duplicate = false) {
    const item = profile || { kind: 'shell', mode: 'ssh', name: '', group: state.activeGroup !== '全部' ? state.activeGroup : '未分组', port: 22, transferProtocol: 'sftp', authType: 'password' };
    $('#profileModalTitle').textContent = duplicate ? '复制为新连接' : profile ? '编辑连接' : '新建连接';
    $('#profileId').value = duplicate ? '' : item.id || '';
    $('#profileSourceId').value = duplicate ? item.id : '';
    $('#profileName').value = duplicate ? `${item.name} 副本` : item.name || '';
    populateProfileGroups(item.group || '未分组');
    $('#profileKind').value = item.kind || 'shell';
    $('#profileMode').value = item.mode || 'ssh';
    $('#profileTransfer').value = item.transferProtocol || 'sftp';
    $('#profileHost').value = item.host || '';
    $('#profilePort').value = item.port || 22;
    $('#profileUsername').value = item.username || '';
    $('#profileAuthType').value = item.authType || (item.privateKeyPath ? 'key' : item.hasPassword ? 'password' : 'agent');
    $('#profilePassword').value = '';
    $('#profilePassword').placeholder = item.hasPassword ? '已保存密码；留空保留，输入可更换' : '留空则在连接时询问';
    $('#profilePrivateKey').value = item.privateKeyPath || '';
    $('#profilePrivateKeyPassphrase').value = '';
    $('#profilePrivateKeyPassphrase').placeholder = item.hasPrivateKeyPassphrase ? '已保存口令；留空保留，输入可更换' : '可选；加密私钥使用';
    $('#profileRemoteCommand').value = item.remoteCommand || '';
    $('#profileContext').value = item.context || '';
    $('#profileNamespace').value = item.namespace || 'default';
    $('#profilePod').value = item.pod || '';
    $('#profileContainer').value = item.container || '';
    $('#profileKubeCommand').value = item.command || '/bin/sh';
    $('#profileKubeconfig').value = item.kubeconfig || '';
    $('#kubeContextOptions').innerHTML = [...new Set(state.profiles.filter((entry) => entry.kind === 'k8s' && entry.context).map((entry) => entry.context))]
      .map((context) => `<option value="${escapeHtml(context)}"></option>`).join('');
    $('#profileFavorite').checked = Boolean(item.favorite);
    $('#profileCommands').value = (item.customCommands || []).map((command) => typeof command === 'string' ? command : command.command).join(', ');
    const legacy = {};
    if (!Object.hasOwn(item, 'sshSettings')) for (const [key, value] of Object.entries(item.sshOptions || {})) {
      const field = { connecttimeout: 'connectTimeout', serveraliveinterval: 'serverAliveInterval', serveralivecountmax: 'serverAliveCountMax' }[key.toLowerCase()];
      if (field) legacy[field] = Number(value);
    }
    const custom = item.sshSettings || (Object.keys(legacy).length ? legacy : null);
    const settings = { connectTimeout: 15, authTimeout: 120, serverAliveInterval: 15, serverAliveCountMax: 3, ...state.ssh.settings, ...custom };
    $('#profileSshPolicy').value = custom ? 'custom' : 'global';
    for (const [field, key] of [['profileConnectTimeout', 'connectTimeout'], ['profileAuthTimeout', 'authTimeout'], ['profileAliveInterval', 'serverAliveInterval'], ['profileAliveCountMax', 'serverAliveCountMax']]) $(`#${field}`).value = settings[key];
    updateProfileSshPolicy();
    $('#profileAdvanced').open = false;
    $('#profileTestStatus').classList.add('hidden');
    updateProfileKindUi();
    openModal('profileModalBackdrop');
    setTimeout(() => $('#profileName').focus(), 30);
  }

  function updateProfileSshPolicy() {
    const custom = $('#profileSshPolicy').value === 'custom';
    $('#profileSshFields').classList.toggle('hidden', !custom);
    $$('#profileSshFields input').forEach(input => { input.disabled = !custom || $('#profileKind').value !== 'shell' || $('#profileMode').value === 'local'; });
    const settings = state.ssh.settings || { connectTimeout: 15, authTimeout: 120, serverAliveInterval: 15, serverAliveCountMax: 3 };
    $('#profileSshSummary').textContent = custom ? '仅对这个连接生效；保存后在新建或重新连接时应用。' : `全局：连接 ${settings.connectTimeout} 秒，认证 ${settings.authTimeout} 秒；心跳 ${settings.serverAliveInterval} 秒 / ${settings.serverAliveCountMax} 次。`;
  }

  function populateProfileGroups(value) {
    const names = [...new Set(['未分组', ...state.groups, ...state.profiles.map(groupName)].filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'));
    $('#profileGroupSelect').innerHTML = names.map(name => `<option value="${escapeHtml(name)}">${escapeHtml(name)}</option>`).join('') + '<option value="">＋ 新建分组…</option>';
    $('#profileGroupSelect').value = names.includes(value) ? value : '';
    $('#profileGroup').value = names.includes(value) ? '' : value;
    updateProfileGroupInput(false);
  }

  function updateProfileGroupInput(focus = true) {
    const creating = !$('#profileGroupSelect').value;
    $('#newProfileGroupField').classList.toggle('hidden', !creating);
    $('#profileGroup').required = creating;
    $('#profileGroup').disabled = !creating;
    if (creating && focus) $('#profileGroup').focus();
  }

  function updateProfileKindUi() {
    const kind = $('#profileKind').value;
    const remote = kind === 'shell' && $('#profileMode').value !== 'local';
    const authType = $('#profileAuthType').value;
    $$('#profileKindControl button').forEach((button) => {
      const active = button.dataset.kind === kind && (kind === 'k8s' || button.dataset.mode === $('#profileMode').value);
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });
    $('#shellFields').classList.toggle('hidden', kind !== 'shell');
    $('#k8sFields').classList.toggle('hidden', kind !== 'k8s');
    $$('.remote-fields').forEach((field) => field.classList.toggle('hidden', !remote));
    $('#profilePasswordField').classList.toggle('hidden', !remote || authType !== 'password');
    $('#profileKeyFields').classList.toggle('hidden', !remote || authType !== 'key');
    $('#profileAgentHelp').classList.toggle('hidden', !remote || authType !== 'agent');
    $('#profileLocalHelp').classList.toggle('hidden', kind !== 'shell' || remote);
    for (const input of $$('#shellFields input, #shellFields select, #k8sFields input, .profile-advanced .remote-fields input, .profile-advanced .remote-fields select')) {
      const hidden = input.closest('.hidden');
      input.disabled = Boolean(hidden && hidden.id !== 'profileModalBackdrop');
    }
    $('#profileHost').required = remote;
    $('#profileUsername').required = remote;
    $('#profilePrivateKey').required = remote && authType === 'key';
    updateProfileSshPolicy();
  }

  function profileFormData() {
    const id = $('#profileId').value;
    const kind = $('#profileKind').value;
    const data = {
      id: id || undefined,
      name: $('#profileName').value.trim(),
      group: ($('#profileGroupSelect').value || $('#profileGroup').value).trim() || '未分组',
      kind,
      mode: kind === 'k8s' ? 'kubectl' : $('#profileMode').value,
      transferProtocol: $('#profileTransfer').value,
      host: $('#profileHost').value.trim(),
      port: Number($('#profilePort').value || 22),
      username: $('#profileUsername').value.trim(),
      authType: $('#profileAuthType').value,
      privateKeyPath: $('#profilePrivateKey').value.trim(),
      remoteCommand: $('#profileRemoteCommand').value.trim(),
      context: $('#profileContext').value.trim(),
      namespace: $('#profileNamespace').value.trim(),
      pod: $('#profilePod').value.trim(),
      container: $('#profileContainer').value.trim(),
      command: $('#profileKubeCommand').value.trim() || '/bin/sh',
      kubeconfig: $('#profileKubeconfig').value.trim(),
      favorite: $('#profileFavorite').checked,
      customCommands: $('#profileCommands').value.split(',').map((value) => value.trim()).filter(Boolean),
      sshSettings: $('#profileSshPolicy').value === 'custom' ? { connectTimeout: Number($('#profileConnectTimeout').value), authTimeout: Number($('#profileAuthTimeout').value), serverAliveInterval: Number($('#profileAliveInterval').value), serverAliveCountMax: Number($('#profileAliveCountMax').value) } : null,
    };
    const password = $('#profilePassword').value;
    if (password && data.authType === 'password') data.password = password;
    const privateKeyPassphrase = $('#profilePrivateKeyPassphrase').value;
    if (privateKeyPassphrase && data.authType === 'key') data.privateKeyPassphrase = privateKeyPassphrase;
    return data;
  }

  function profileTestStatus(message, status) {
    const output = $('#profileTestStatus');
    output.textContent = message;
    output.dataset.state = status;
    output.classList.remove('hidden');
  }

  async function testProfileConnection() {
    const form = $('#profileForm');
    if (!form.reportValidity()) return;
    const id = $('#profileId').value;
    const data = profileFormData();
    const button = $('#testProfileButton');
    button.disabled = true;
    button.textContent = '测试中…';
    const draft = JSON.stringify(data);
    const target = data.kind === 'shell' && data.mode === 'ssh' ? `${data.username}@${data.host}:${data.port}` : data.name;
    profileTestStatus(`正在测试 ${target}…`, 'pending');
    try {
      const result = await api('/api/sessions/test', { method: 'POST', body: JSON.stringify({ profileId: id || $('#profileSourceId').value || undefined, profile: data }) });
      if (!state.sessionId) for (const item of result.session?.history || []) appendTerminal(item.text, item.stream, null, item.data);
      if (draft !== JSON.stringify(profileFormData())) return;
      if (result.ok) profileTestStatus(`${target} · 连接测试成功`, 'success');
      else profileTestStatus(`连接测试失败：${result.session?.reason || '请查看终端输出'}`, 'error');
    } catch (error) {
      if (draft === JSON.stringify(profileFormData())) profileTestStatus(`连接测试失败：${error.message}`, 'error');
      appendTerminal(`[LinkDock] 测试连接失败：${error.message}\n`, 'error');
    } finally {
      button.disabled = false;
      button.textContent = '测试连接';
    }
  }

  async function saveProfile(event) {
    event.preventDefault();
    if (!$('#profileForm').reportValidity()) return;
    const id = $('#profileId').value;
    const data = profileFormData();
    try {
      const source = $('#profileSourceId').value;
      const result = await api(id ? `/api/profiles/${encodeURIComponent(id)}` : source ? `/api/profiles/${encodeURIComponent(source)}/duplicate` : '/api/profiles', { method: id ? 'PUT' : 'POST', body: JSON.stringify(data) });
      closeModal('profileModalBackdrop');
      state.activeProfileId = result.profile.id;
      await loadProfiles();
      toast(id ? '连接已更新' : '连接已创建', 'success');
    } catch (error) { profileTestStatus(error.message, 'error'); }
  }

  async function deleteProfile(profileOverride = null) {
    const profile = profileOverride || activeProfile();
    if (!profile || profile.id === 'local-shell') return toast('本机 Shell 不能删除', 'error');
    if (!window.confirm(`确定删除“${profile.name}”吗？`)) return;
    try {
      await sessionTabs.closeProfile(profile.id);
      await api(`/api/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' });
      if (state.activeProfileId === profile.id) state.activeProfileId = '';
      await loadProfiles();
      toast('连接已删除', 'success');
    } catch (error) { toast(error.message, 'error'); }
  }

  function openUploadModal() { filesUI?.showUpload(); }
  function startUpload() { return filesUI?.startUpload(); }

  async function loadSettings() {
    try {
      const [settings, providers] = await Promise.all([api('/api/settings'), api('/api/ai/providers')]);
      state.ai.providers = providers.providers || {};
      state.ssh.settings = settings.ssh;
      applyTransferSettings(settings.transfers);
      populateSshSettings();
      applyAiSettings(settings);
      populateAiSettings(state.ai.activeId);
    } catch (error) { toast(`设置读取失败：${error.message}`, 'error'); }
  }

  function applyAiSettings(settings) {
    const nextId = settings.activeAiProfileId;
    if (state.ai.activeId && state.ai.activeId !== nextId) {
      state.ai.conversations.set(state.ai.activeId, { messages: state.ai.messages, nodes: [...$('#aiMessages').childNodes], draft: $('#aiInput').value });
      const saved = state.ai.conversations.get(nextId);
      state.ai.messages = saved?.messages || [];
      $('#aiMessages').replaceChildren(...(saved?.nodes || [aiWelcome.cloneNode(true)]));
      $('#aiInput').value = saved?.draft || '';
      $('#aiInput').style.height = 'auto';
      $('#aiMessages').scrollTop = $('#aiMessages').scrollHeight;
    }
    state.ai.activeId = nextId;
    state.ai.profiles = settings.aiProfiles || [];
    state.ai.settings = settings.ai;
    $('#activeAiProfile').innerHTML = state.ai.profiles.map(profile => `<option value="${escapeHtml(profile.id)}">${escapeHtml(profile.name)}</option>`).join('');
    $('#activeAiProfile').value = nextId;
    renderAiProfiles();
    updateAiLabel();
    updateAiControls();
  }

  function renderAiProfiles() {
    $('#aiProfileList').innerHTML = state.ai.profiles.map(profile => `<button type="button" class="ai-config-item ${profile.id === state.ai.editingId ? 'selected' : ''}" data-ai-profile="${escapeHtml(profile.id)}" aria-pressed="${profile.id === state.ai.editingId}"><strong>${escapeHtml(profile.name)}</strong><small>${escapeHtml(profile.model || state.ai.providers[profile.provider]?.model || profile.provider)}</small>${profile.id === state.ai.activeId ? '<span>当前使用</span>' : ''}</button>`).join('');
  }

  function populateAiSettings(profileId = state.ai.activeId) {
    const profile = state.ai.profiles.find(item => item.id === profileId) || { name: '', provider: 'deepseek', model: state.ai.providers.deepseek?.model || 'deepseek-chat' };
    state.ai.editingId = profile.id || '';
    state.ai.editingDirty = false;
    const select = $('#aiProvider');
    const current = profile.provider || 'deepseek';
    select.innerHTML = Object.entries(state.ai.providers).map(([key, value]) => `<option value="${key}">${escapeHtml(value.label)}</option>`).join('');
    select.value = current;
    select.dataset.previousValue = current;
    $('#aiConfigName').value = profile.name || '';
    $('#aiProfileEditorTitle').textContent = profile.id ? '编辑配置' : '新建配置';
    $('#aiModel').value = profile.model || state.ai.providers[current]?.model || '';
    $('#aiBaseUrl').value = profile.baseUrl || '';
    $('#aiProxyUrl').value = profile.proxyUrl || '';
    $('#aiProtocol').value = profile.protocol || 'auto';
    $('#aiMaxTokens').value = profile.maxTokens || 4096;
    $('#aiApiKey').value = '';
    $('#aiApiKey').placeholder = profile.hasApiKey ? '已保存密钥，留空保留' : '请输入此配置的 API Key';
    renderAiProfiles();
    updateAiControls();
  }

  function updateAiLabel() {
    const provider = state.ai.providers[state.ai.settings.provider];
    const label = `${provider?.label || 'AI'} · ${state.ai.settings.model || provider?.model || ''}`;
    $('#aiProviderLabel').textContent = label;
    $('#aiProviderLabel').title = label;
    $('#aiUsageHint').textContent = state.ai.busy ? '正在请求 AI…' : state.ai.settings.hasApiKey ? '已配置 API Key' : '未配置 API Key';
  }

  function updateAiControls() {
    const locked = state.ai.busy || state.ai.switching || state.ai.saving;
    $('#activeAiProfile').disabled = locked || !state.ai.activeId;
    $('#sendAiButton').disabled = locked || !state.ai.activeId;
    $$('.quick-prompts button').forEach(button => { button.disabled = locked || !state.ai.activeId; });
    $('#terminalContextMenu [data-terminal-action="ai"]').disabled = locked || !state.ai.activeId;
    $('#saveAiProfileButton').disabled = state.ai.saving || state.ai.switching;
    $$('#settingsForm input, #settingsForm select').forEach(field => { field.disabled = state.ai.saving || state.ai.switching; });
    $('#newAiProfileButton').disabled = state.ai.saving || state.ai.switching;
    $('#activateAiProfileButton').disabled = locked || state.ai.editingDirty || !state.ai.editingId || state.ai.editingId === state.ai.activeId;
    $('#activateAiProfileButton').textContent = state.ai.editingId === state.ai.activeId ? '正在使用' : '使用此配置';
    $('#deleteAiProfileButton').disabled = locked || !state.ai.editingId || state.ai.profiles.length <= 1;
    $$('#aiProfileList button').forEach(button => { button.disabled = state.ai.saving || state.ai.switching; });
  }

  function selectSettingsSection(section) {
    $$('[data-settings-section]').forEach(button => {
      const active = button.dataset.settingsSection === section;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      $(`#${button.getAttribute('aria-controls')}`).classList.toggle('hidden', !active);
    });
  }

  function openSettings(section = 'appearance') {
    populateAiSettings(state.ai.activeId);
    populateSshSettings();
    $('#sshSettingsStatus').textContent = '';
    if (!state.ssh.settings) void loadSettings();
    selectSettingsSection(section);
    openModal('settingsModalBackdrop');
  }

  function applyTransferSettings(settings) {
    $('#transferMaxConcurrent').value = settings?.maxConcurrent || 3;
    transfersUI?.configure(settings);
  }

  async function saveTransferSettings(event) {
    event.preventDefault();
    if (!$('#transferSettingsForm').reportValidity()) return;
    $('#saveTransferSettings').disabled = true;
    try {
      const settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ transfers: { maxConcurrent: Number($('#transferMaxConcurrent').value) } }) });
      applyTransferSettings(settings.transfers);
      $('#transferSettingsStatus').textContent = '已保存，对后续排队任务立即生效。';
      toast('传输设置已保存', 'success');
    } catch (error) { $('#transferSettingsStatus').textContent = error.message; }
    finally { $('#saveTransferSettings').disabled = false; }
  }

  function updateSshControls() {
    $$('#sshSettingsForm input, #sshSettingsForm button').forEach(field => { field.disabled = !state.ssh.settings || state.ssh.saving; });
    $('#saveSshSettingsButton').textContent = state.ssh.saving ? '保存中…' : '保存设置';
  }

  function updateSshSummary() {
    const interval = $('#sshAliveInterval'), count = $('#sshAliveCountMax');
    $('#sshKeepAliveSummary').textContent = !interval.validity.valid || !count.validity.valid ? '请输入有效的心跳间隔和次数。'
      : Number(interval.value) === 0 ? '已关闭 SSH 心跳检测。'
        : `连续 ${Number(count.value)} 次未收到响应时断开，通常约 ${Number(interval.value) * Number(count.value)} 秒后判定断线。`;
  }

  function populateSshSettings() {
    if (state.ssh.settings) {
      $('#sshConnectTimeout').value = state.ssh.settings.connectTimeout;
      $('#sshAuthTimeout').value = state.ssh.settings.authTimeout;
      $('#sshAliveInterval').value = state.ssh.settings.serverAliveInterval;
      $('#sshAliveCountMax').value = state.ssh.settings.serverAliveCountMax;
    }
    updateSshControls(); updateSshSummary();
  }

  async function saveSshSettings(event) {
    event.preventDefault();
    if (state.ssh.saving || !state.ssh.settings || !$('#sshSettingsForm').reportValidity()) return;
    const ssh = { connectTimeout: Number($('#sshConnectTimeout').value), authTimeout: Number($('#sshAuthTimeout').value), serverAliveInterval: Number($('#sshAliveInterval').value), serverAliveCountMax: Number($('#sshAliveCountMax').value) };
    state.ssh.saving = true; updateSshControls();
    $('#sshSettingsStatus').textContent = '';
    try {
      const settings = await api('/api/settings', { method: 'PUT', body: JSON.stringify({ ssh }) });
      state.ssh.settings = settings.ssh;
      populateSshSettings();
      $('#sshSettingsStatus').textContent = '已保存，下次新建或重新连接 SSH 会话时生效。';
      toast('SSH 连接设置已保存', 'success');
    } catch (error) {
      $('#sshSettingsStatus').textContent = `保存失败：${error.message}`;
      toast(`SSH 设置保存失败：${error.message}`, 'error');
    } finally { state.ssh.saving = false; updateSshControls(); }
  }

  function editAiProfile(profileId) {
    if (state.ai.editingDirty && !confirm('当前配置有未保存的修改，要放弃修改吗？')) return;
    populateAiSettings(profileId);
  }

  async function switchAiProfile(profileId) {
    if (state.ai.busy || state.ai.switching || state.ai.saving) { $('#activeAiProfile').value = state.ai.activeId; return; }
    if (profileId === state.ai.activeId) return;
    state.ai.switching = true;
    updateAiControls();
    try {
      applyAiSettings(await api('/api/settings', { method: 'PUT', body: JSON.stringify({ activeAiProfileId: profileId }) }));
      toast(`已切换到 ${state.ai.settings.name}`, 'success');
    } catch (error) { $('#activeAiProfile').value = state.ai.activeId; toast(error.message, 'error'); }
    finally { state.ai.switching = false; updateAiControls(); }
  }

  async function deleteAiProfile() {
    const profile = state.ai.profiles.find(item => item.id === state.ai.editingId);
    if (!profile || state.ai.busy || state.ai.saving || state.ai.switching) return;
    if (!confirm(`删除 AI 配置“${profile.name}”？${profile.id === state.ai.activeId ? '将切换到另一套配置。' : ''}`)) return;
    state.ai.saving = true;
    updateAiControls();
    try {
      applyAiSettings(await api(`/api/ai/profiles/${encodeURIComponent(profile.id)}`, { method: 'DELETE' }));
      state.ai.conversations.delete(profile.id);
      populateAiSettings(state.ai.activeId);
      toast('AI 配置已删除', 'success');
    } catch (error) { toast(error.message, 'error'); }
    finally { state.ai.saving = false; updateAiControls(); }
  }

  async function saveAiSettings(event) {
    event.preventDefault();
    if (state.ai.saving || state.ai.switching) return;
    const ai = {
      name: $('#aiConfigName').value.trim(),
      provider: $('#aiProvider').value,
      model: $('#aiModel').value.trim(),
      baseUrl: $('#aiBaseUrl').value.trim(),
      proxyUrl: $('#aiProxyUrl').value.trim(),
      protocol: $('#aiProtocol').value,
      maxTokens: Number($('#aiMaxTokens').value),
    };
    if ($('#aiApiKey').value) ai.apiKey = $('#aiApiKey').value;
    const id = state.ai.editingId;
    state.ai.saving = true;
    updateAiControls();
    try {
      const settings = await api(id ? `/api/ai/profiles/${encodeURIComponent(id)}` : '/api/ai/profiles', { method: id ? 'PUT' : 'POST', body: JSON.stringify(ai) });
      applyAiSettings(settings);
      populateAiSettings(settings.savedProfileId);
      toast('AI 配置已保存', 'success');
    } catch (error) { toast(error.message, 'error'); }
    finally { state.ai.saving = false; updateAiControls(); }
  }

  function addAiMessage(role, text, meta = '', remember = true) {
    const item = { role, content: text };
    if (remember) state.ai.messages.push(item);
    const node = document.createElement('div');
    node.className = `ai-message ${role}`;
    node.innerHTML = `<div class="message-avatar">${role === 'assistant' ? '✦' : 'F'}</div><div><p></p><div class="message-meta">${escapeHtml(meta || (role === 'assistant' ? 'AI 建议 · 请人工确认命令' : '刚刚'))}</div></div>`;
    node.querySelector('p').textContent = text;
    $('#aiMessages').appendChild(node);
    $('#aiMessages').scrollTop = $('#aiMessages').scrollHeight;
    return node;
  }

  function updateAiReply(node, text, meta, phase = '') {
    const list = $('#aiMessages');
    const follow = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    node.classList.toggle('waiting', phase === 'waiting');
    node.classList.toggle('streaming', phase === 'streaming');
    node.querySelector('p').textContent = text;
    node.querySelector('.message-meta').textContent = meta;
    if (follow) list.scrollTop = list.scrollHeight;
  }

  function setAiBusy(busy) {
    state.ai.busy = busy;
    updateAiControls();
    $('#sendAiButton').textContent = busy ? '…' : '↑';
    $('#aiDock').setAttribute('aria-busy', String(busy));
    const action = $('#terminalContextMenu [data-terminal-action="ai"]');
    action.textContent = busy ? '✦ AI 回复中…' : '✦ 发给 AI 排查';
    if (busy) $('#aiUsageHint').textContent = '正在请求 AI…';
    else updateAiLabel();
  }

  async function sendAi(promptOverride = '', { selectedOnly = false } = {}) {
    if (state.ai.busy) return toast('AI 正在回复，请稍候');
    if (state.ai.switching || state.ai.saving || !state.ai.activeId) return toast('AI 配置正在更新，请稍候');
    const input = $('#aiInput');
    const prompt = (promptOverride || input.value).trim();
    if (!prompt) return;
    addAiMessage('user', prompt, selectedOnly ? '选区提问 · 仅发送选中内容' : '', false);
    if (!promptOverride) {
      input.value = '';
      input.style.height = 'auto';
    }
    setAiBusy(true);
    const reply = addAiMessage('assistant', '', '正在等待模型返回…', false);
    reply.classList.add('waiting');
    reply.querySelector('p').innerHTML = '<span class="ai-waiting" role="status">小鹿正在回复<span class="ai-waiting-dots" aria-hidden="true"><i></i><i></i><i></i></span></span>';
    $('#aiMessages').scrollTop = $('#aiMessages').scrollHeight;
    let partial = '';
    const profile = activeProfile();
    const context = !selectedOnly && state.ai.includeContext ? `\n\n当前连接：${profile ? profileSubtitle(profile) : '未选择'}\n终端最近输出：\n${activeTerminal().text()}` : '';
    const messages = window.LinkDockAiContext.buildMessages(state.ai.messages, prompt, context, selectedOnly);
    try {
      const response = await fetch('/api/ai/chat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileId: state.ai.activeId, messages, stream: true }) });
      const result = await window.LinkDockAiStream.readReply(response, text => {
        partial += text;
        updateAiReply(reply, partial, '正在回复…', 'streaming');
      });
      if (typeof result.text !== 'string' || !result.text.trim()) throw new Error('AI 服务没有返回正文，请检查接口协议和模型设置');
      if (selectedOnly) state.ai.messages = [];
      state.ai.messages.push({ role: 'user', content: prompt });
      state.ai.messages.push({ role: 'assistant', content: result.text });
      updateAiReply(reply, result.text, `${result.model || 'AI'} · ${result.warning || '建议人工确认'}`);
    } catch (error) {
      updateAiReply(reply, partial ? `${partial}\n\n[回复中断：${error.message}]` : `暂时无法请求 AI：${error.message}`, partial ? '回复未完成' : '请求失败');
      toast(error.message, 'error');
    } finally { setAiBusy(false); }
  }

  function hideTerminalContextMenu() {
    terminalSelectionToolbar?.hide();
  }

  async function handleTerminalContextAction(action, selected) {
    if (!selected) return;
    if (action === 'ai' && state.ai.busy) return toast('AI 正在回复，请稍候');
    hideTerminalContextMenu();
    if (action === 'copy') {
      try { await navigator.clipboard.writeText(selected); toast('选中内容已复制', 'success'); }
      catch (_) { toast('复制失败，请使用 ⌘C', 'error'); }
      return;
    }
    if (action === 'ai') {
      restoreAi();
      setAiAboveDialogs(Boolean($('.modal-backdrop:not(.hidden)')));
      await sendAi(`请分析下面选中的内容，解释含义或可能的问题，并给出建议；如果是操作记录、日志或错误，请给出排查步骤：\n\n${selected}`, { selectedOnly: true });
    }
  }

  function connectionText(profile) {
    return profile.kind === 'k8s'
      ? `kubectl --context ${profile.context || '<context>'} -n ${profile.namespace || 'default'}${profile.pod ? ` exec -it ${profile.pod}${profile.container ? ` -c ${profile.container}` : ''} -- ${profile.command || '/bin/sh'}` : ''}`
      : profile.mode === 'local' ? '本机 Shell' : `ssh -p ${profile.port || 22} ${profile.username ? `${profile.username}@` : ''}${profile.host}`;
  }

  function copyConnection(profileOverride = null) {
    const profile = profileOverride || activeProfile();
    if (!profile) return;
    const text = connectionText(profile);
    navigator.clipboard?.writeText(text).then(() => toast('连接信息已复制', 'success')).catch(() => toast(text));
  }

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
  }

  function hideWorkspaceMenu(restoreFocus = false) {
    $('#workspaceMenu').classList.add('hidden');
    $('#workspaceMenuButton').setAttribute('aria-expanded', 'false');
    if (restoreFocus) $('#workspaceMenuButton').focus();
  }

  function positionWorkspaceMenu() {
    const menu = $('#workspaceMenu');
    if (menu.classList.contains('hidden')) return;
    const rect = $('#workspaceMenuButton').getBoundingClientRect();
    menu.style.left = `${Math.max(8, Math.min(rect.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8))}px`;
    menu.style.top = `${Math.max(8, Math.min(rect.bottom + 6, window.innerHeight - menu.offsetHeight - 8))}px`;
  }

  function bindWorkspaceMenu() {
    const menu = $('#workspaceMenu'), trigger = $('#workspaceMenuButton');
    const enabled = () => [...menu.querySelectorAll('[role="menuitem"]')].filter(button => !button.disabled && !button.classList.contains('hidden'));
    function show(last = false) {
      if ($('.modal-backdrop:not(.hidden)')) return;
      hideProfileContextMenu(); hideTerminalContextMenu();
      menu.classList.remove('hidden'); trigger.setAttribute('aria-expanded', 'true');
      positionWorkspaceMenu(); (last ? enabled().at(-1) : enabled()[0])?.focus();
    }
    trigger.addEventListener('click', () => menu.classList.contains('hidden') ? show() : hideWorkspaceMenu(true));
    trigger.addEventListener('keydown', event => {
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return;
      event.preventDefault(); show(event.key === 'ArrowUp');
    });
    // Dismiss before the existing action handlers run, so searches, dialogs
    // and terminal focus are never covered or stolen by the overflow menu.
    menu.addEventListener('click', event => {
      const button = event.target.closest('[role="menuitem"]');
      if (!button || button.disabled) return;
      hideWorkspaceMenu();
      if (['terminalSearchButton', 'recentCommandsButton', 'menuReconnectButton', 'clearTerminalButton', 'stopSessionButton', 'agentAccessButton'].includes(button.id)) setGroupView(false);
      queueMicrotask(() => {
        if (!$('.modal-backdrop:not(.hidden)') && (menu.contains(document.activeElement) || document.activeElement === document.body)) activeTerminal().focus();
      });
    }, true);
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); hideWorkspaceMenu(true); return; }
      if (event.key === 'Tab') { hideWorkspaceMenu(true); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault(); event.stopPropagation();
      const items = enabled(), index = items.indexOf(document.activeElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
      items[next]?.focus();
    });
    document.addEventListener('pointerdown', event => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) hideWorkspaceMenu();
    });
    document.addEventListener('focusin', event => {
      if (!menu.contains(event.target) && !trigger.contains(event.target)) hideWorkspaceMenu();
    });
    window.addEventListener('resize', () => hideWorkspaceMenu());
  }

  function bind() {
    bindWorkspaceMenu();
    $('#newProfileButton').addEventListener('click', () => openProfileModal());
    $('#editProfileButton').addEventListener('click', () => activeProfile() && openProfileModal(activeProfile()));
    $('#deleteProfileButton').addEventListener('click', () => deleteProfile());
    $('#toggleWorkspaceButton').addEventListener('click', toggleTerminalFocus);
    $('#toggleSidebarButton').addEventListener('click', () => setSidebarCollapsed(!state.sidebarCollapsed));
    $('#hideSidebarButton').addEventListener('click', () => setSidebarCollapsed(true));
    $('#closeInspectorButton').addEventListener('click', () => setTerminalFocus(true));
    $('#metricsSummary').addEventListener('click', () => setTerminalFocus(false));
    $('#openAuditButton').addEventListener('click', openAudit);
    $('#refreshAuditButton').addEventListener('click', () => loadAudit());
    $('#exportAuditButton').addEventListener('click', exportAudit);
    $('#clearAuditButton').addEventListener('click', clearAudit);
    $('#loadMoreAuditButton').addEventListener('click', () => loadAudit(true));
    for (const id of ['auditProfile', 'auditType', 'auditPeriod']) $(`#${id}`).addEventListener('change', () => loadAudit());
    let auditSearchTimer;
    $('#auditSearch').addEventListener('input', () => { clearTimeout(auditSearchTimer); auditSearchTimer = setTimeout(() => loadAudit(), 250); });
    $('#connectButton').addEventListener('click', () => {
      const profile = activeProfile();
      if (!profile) { setSidebarCollapsed(false); return openProfileModal(); }
      Promise.resolve(connectProfile(profile.id)).catch(error => toast(error.message, 'error'));
    });
    $('#stopSessionButton').addEventListener('click', () => disconnectSession());
    $('#reconnectSessionButton').addEventListener('click', reconnectSession);
    $('#menuReconnectButton').addEventListener('click', reconnectSession);
    $('#sessionAttentionButton').addEventListener('click', () => {
      if (state.authChallenge) renderAuthChallenge();
      else $('#agentAccessButton').click();
    });
    $('#menuSettingsButton').addEventListener('click', () => $('#openSettingsButton').click());
    $('#openFilesButton').addEventListener('click', () => setGroupView(false), true);
    $('#clearTerminalButton').addEventListener('click', clearTerminal);
    $('#authForm').addEventListener('submit', submitAuthChallenge);
    $('#cancelAuthButton').addEventListener('click', cancelAuthChallenge);
    $('#cancelAuthActionButton').addEventListener('click', cancelAuthChallenge);
    terminalSelectionToolbar = window.LinkDockAiContext.bindSelectionToolbar({
      view: window, root: document.body, output: $('#terminalOutput'), input: idleTerminal.input, toolbar: $('#terminalContextMenu'),
      terminalSelection: () => activeTerminal().selection(),
      onShow: hideProfileContextMenu, onAction: handleTerminalContextAction,
    });
    $('#profileGroupSelect').addEventListener('change', () => updateProfileGroupInput());
    $('#sessionTabList').addEventListener('click', event => {
      const close = event.target.closest('[data-session-close]');
      if (close) { closeSessionTab(close.dataset.sessionClose); return; }
      const tab = event.target.closest('[data-session-select]');
      if (tab) sessionTabs.select(tab.dataset.sessionSelect);
    });
    $('#sessionTabList').addEventListener('dblclick', event => {
      const button = event.target.closest('[data-session-select]');
      const tab = sessionTabs.tabs.get(button?.dataset.sessionSelect);
      const profile = tab && state.profiles.find(item => item.id === tab.profileId);
      if (profile) Promise.resolve(sessionTabs.reopen(profile, tab.tabId)).catch(error => toast(error.message, 'error'));
    });
    window.LinkDockTabDrag.bind($('#sessionTabList'), (id, target, after) => sessionTabs.move(id, target, after));
    $('#sessionTabList').addEventListener('keydown', event => {
      const button = event.target.closest('[role="tab"]');
      if (!button || !['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Delete'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === 'Delete') { closeSessionTab(button.dataset.sessionSelect); return; }
      const buttons = [...$('#sessionTabList').querySelectorAll('[role="tab"]')];
      const index = buttons.indexOf(button);
      const target = event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : buttons[(index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length];
      if (event.altKey && event.shiftKey && ['ArrowLeft', 'ArrowRight'].includes(event.key)) {
        sessionTabs.move(button.dataset.sessionSelect, target.dataset.sessionSelect, event.key === 'ArrowRight'); return;
      }
      sessionTabs.select(target.dataset.sessionSelect, false);
      document.getElementById(target.id)?.focus();
    });
    $('#sessionTabList').addEventListener('wheel', event => {
      const list = event.currentTarget;
      if (list.scrollWidth > list.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
        event.preventDefault(); list.scrollLeft += event.deltaY;
      }
    }, { passive: false });
    $('#profileSearch').addEventListener('input', (event) => { state.search = event.target.value; renderProfiles(); renderGroupOverview(); });
    $('#clearGroupButton').addEventListener('click', () => {
      state.activeGroup = '全部';
      const groups = new Set(state.profiles.map(groupName));
      state.expandedGroups = [...groups].every(group => state.expandedGroups.has(group)) ? new Set() : groups;
      state.knownGroups = new Set(state.expandedGroups);
      state.expandedGroupsInitialized = true;
      persistExpandedGroups();
      renderGroups();
    });
    $('#uploadButton').addEventListener('click', openUploadModal);
    $('#miniUploadButton').addEventListener('click', openUploadModal);
    $('#chooseFileButton').addEventListener('click', () => filesUI?.chooseFiles());
    $('#addMoreUploads').addEventListener('click', () => { closeModal('transferQueueBackdrop'); openUploadModal(); });
    $('#startUploadButton').addEventListener('click', startUpload);
    $('#dropZone').addEventListener('dragover', (event) => { event.preventDefault(); $('#dropZone').classList.add('dragover'); });
    $('#dropZone').addEventListener('dragleave', () => $('#dropZone').classList.remove('dragover'));
    $('#dropZone').addEventListener('drop', event => { event.preventDefault(); $('#dropZone').classList.remove('dragover'); });
    $('#copyConnectionButton').addEventListener('click', () => copyConnection());
    $('#testProfileButton').addEventListener('click', testProfileConnection);
    $('#profileSshPolicy').addEventListener('change', updateProfileSshPolicy);
    $('#groupBackTerminal').addEventListener('click', () => { setGroupView(false); renderWorkspace(); activeTerminal().focus(); });
    $('#groupAddProfile').addEventListener('click', () => openProfileModal());
    $$('#profileContextMenu [data-context-action]').forEach((button) => button.addEventListener('click', () => handleProfileContextAction(button.dataset.contextAction)));
    document.addEventListener('click', (event) => { if (!event.target.closest('#profileContextMenu')) hideProfileContextMenu(); });
    window.addEventListener('blur', hideProfileContextMenu);
    $('#openSettingsButton').addEventListener('click', () => openSettings());
    $('#aiSettingsButton').addEventListener('click', () => openSettings('ai'));
    $$('[data-settings-section]').forEach(button => button.addEventListener('click', () => selectSettingsSection(button.dataset.settingsSection)));
    $('.settings-nav').addEventListener('keydown', event => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      const tabs = $$('[data-settings-section]');
      const next = tabs[(tabs.indexOf(document.activeElement) + (event.key === 'ArrowDown' ? 1 : -1) + tabs.length) % tabs.length];
      selectSettingsSection(next.dataset.settingsSection); next.focus();
    });
    $$('[data-theme-mode]').forEach(button => button.addEventListener('click', () => appearance.configure({ theme: button.dataset.themeMode, colorPreset: 'default' })));
    $$('[data-color-preset]').forEach(button => button.addEventListener('click', () => appearance.configure({ colorPreset: button.dataset.colorPreset, ...(button.dataset.colorPreset === 'mint' ? { theme: 'light', terminalTheme: 'auto' } : {}) })));
    $$('[data-custom-color]').forEach(input => input.addEventListener('input', () => appearance.configure({ colorPreset: 'custom', terminalTheme: 'auto', customColors: { ...appearance.settings.customColors, [input.dataset.customColor]: input.value } })));
    $('#terminalTheme').addEventListener('change', event => appearance.configure({ terminalTheme: event.target.value }));
    $('#windowOpacity').addEventListener('input', event => appearance.configure({ windowOpacity: Number(event.target.value) }));
    $('#resetAppearance').addEventListener('click', () => appearance.configure({ colorPreset: 'default', customColors: window.LinkDockAppearance.mint, terminalTheme: 'auto', windowOpacity: 100 }));
    for (const key of ['recentCommandsEnabled', 'logHighlights']) $(`#${key}`).addEventListener('change', event => appearance.configure({ [key]: event.target.checked }));
    $('#clearRecentCommands').addEventListener('click', async () => {
      if (!confirm('清空 LinkDock 的命令记录？最近命令提示和操作记录中的命令条目将一起删除，连接和文件操作记录会保留。')) return;
      try { await api('/api/commands/recent', { method: 'DELETE' }); for (const tab of sessionTabs.tabs.values()) tab.terminal.hideTools(); toast('命令记录已清空', 'success'); }
      catch (error) { toast(error.message, 'error'); }
    });
    $('#terminalSearchButton').addEventListener('click', () => activeTerminal().openSearch());
    $('#recentCommandsButton').addEventListener('click', () => activeTerminal().openRecent());
    $('#activeAiProfile').addEventListener('change', event => switchAiProfile(event.target.value));
    $('#aiProfileList').addEventListener('click', event => { const button = event.target.closest('[data-ai-profile]'); if (button && !button.disabled) editAiProfile(button.dataset.aiProfile); });
    $('#newAiProfileButton').addEventListener('click', () => editAiProfile(''));
    $('#activateAiProfileButton').addEventListener('click', () => switchAiProfile(state.ai.editingId));
    $('#deleteAiProfileButton').addEventListener('click', deleteAiProfile);
    for (const eventName of ['input', 'change']) $('#settingsForm').addEventListener(eventName, () => { state.ai.editingDirty = true; updateAiControls(); });
    $('#aiProvider').addEventListener('change', event => {
      const old = state.ai.providers[event.target.dataset.previousValue];
      const next = state.ai.providers[event.target.value];
      if (!$('#aiModel').value || $('#aiModel').value === old?.model) $('#aiModel').value = next?.model || '';
      if ($('#aiBaseUrl').value === old?.baseUrl) $('#aiBaseUrl').value = '';
      event.target.dataset.previousValue = event.target.value;
    });
    $('#settingsForm').addEventListener('submit', saveAiSettings);
    $('#sshSettingsForm').addEventListener('submit', saveSshSettings);
    $('#transferSettingsForm').addEventListener('submit', saveTransferSettings);
    $('#sshSettingsForm').addEventListener('input', () => { $('#sshSettingsStatus').textContent = ''; updateSshSummary(); });
    $('#resetSshSettingsButton').addEventListener('click', () => {
      $('#sshSettingsForm').reset(); updateSshSummary();
      $('#sshSettingsStatus').textContent = '已恢复默认值：连接 15 秒、认证 120 秒、心跳 15 秒 / 3 次。点击保存后生效。';
    });
    $('#sendAiButton').addEventListener('click', () => sendAi());
    $('#aiInput').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); sendAi(); } });
    $('#aiInput').addEventListener('input', () => { $('#aiInput').style.height = 'auto'; $('#aiInput').style.height = `${Math.min($('#aiInput').scrollHeight, 100)}px`; });
    $$('.quick-prompts button').forEach((button) => button.addEventListener('click', () => sendAi(button.dataset.prompt)));
    $('#clearAiContextButton').addEventListener('click', () => { state.ai.includeContext = !state.ai.includeContext; $('#clearAiContextButton').textContent = state.ai.includeContext ? '清除' : '恢复'; $('.ai-context-strip span:nth-child(2)').textContent = state.ai.includeContext ? '附带最近输出 · 选区单独发送' : '未带入终端上下文'; });
    $('#minimizeAiButton').addEventListener('click', minimizeAi);
    bindAiOrbDrag();
    $$('.modal-backdrop').forEach((backdrop) => backdrop.addEventListener('click', (event) => { if (event.target === backdrop && backdrop.id !== 'authModalBackdrop') closeModal(backdrop.id); }));
    $$('[data-close-modal]').forEach((button) => button.addEventListener('click', () => closeModal(button.dataset.closeModal)));
    $$('#profileKindControl button').forEach((button) => button.addEventListener('click', () => { $('#profileKind').value = button.dataset.kind; $('#profileMode').value = button.dataset.mode; updateProfileKindUi(); $('#profileTestStatus').classList.add('hidden'); }));
    $('#profileMode').addEventListener('change', updateProfileKindUi);
    $('#profileAuthType').addEventListener('change', updateProfileKindUi);
    $('#profileForm').addEventListener('input', () => $('#profileTestStatus').classList.add('hidden'));
    $('#profileForm').addEventListener('submit', saveProfile);
    window.addEventListener('keydown', (event) => {
      if (event.isComposing) return;
      if (event.key === 'Escape') {
        if (state.authChallenge) { event.preventDefault(); cancelAuthChallenge(); return; }
        hideProfileContextMenu();
        hideTerminalContextMenu();
        $$('.modal-backdrop:not(.hidden)').forEach(modal => closeModal(modal.id));
      }
      if (event.metaKey && event.key.toLowerCase() === 'b') { event.preventDefault(); setSidebarCollapsed(!state.sidebarCollapsed); }
      if ((event.metaKey || (event.ctrlKey && !event.target.closest?.('.xterm'))) && event.key.toLowerCase() === 'p') { event.preventDefault(); setSidebarCollapsed(false); $('#profileSearch').focus(); }
      if (event.metaKey && event.key.toLowerCase() === 'k') { event.preventDefault(); activeTerminal().focus(); }
    });
    document.addEventListener('keydown', event => {
      if (!event.metaKey || event.isComposing || $('.modal-backdrop:not(.hidden)')) return;
      if (event.key === 'F5' || (event.key.toLowerCase() === 'f' && !event.target.closest?.('#aiDock, input:not(.xterm-helper-textarea), textarea:not(.xterm-helper-textarea)'))) {
        event.preventDefault(); event.stopPropagation(); setGroupView(false); activeTerminal().openSearch();
      }
    }, true);
    window.addEventListener('resize', () => { applyAiOrbPosition(state.aiOrbPosition); hideTerminalContextMenu(); });
  }

  function applyAiOrbPosition(position) {
    const orb = $('#aiOrb');
    if (!position || !Number.isFinite(position.left) || !Number.isFinite(position.top)) {
      orb.style.left = '';
      orb.style.top = '';
      orb.style.right = '';
      return;
    }
    orb.style.left = `${Math.max(0, Math.min(window.innerWidth - 42, position.left))}px`;
    orb.style.top = `${Math.max(0, Math.min(window.innerHeight - 42, position.top))}px`;
    orb.style.right = 'auto';
  }

  function saveAiOrbPosition() {
    const orb = $('#aiOrb');
    const rect = orb.getBoundingClientRect();
    const position = { left: Math.round(rect.left), top: Math.round(rect.top) };
    state.aiOrbPosition = position;
    preferences.save({ aiOrbPosition: position });
    applyAiOrbPosition(position);
  }

  function bindAiOrbDrag() {
    const orb = $('#aiOrb');
    const drag = state.aiOrbDrag;
    const stop = (event) => {
      if (!drag.active || (drag.pointerId !== null && event.pointerId !== drag.pointerId)) return;
      drag.active = false;
      orb.classList.remove('dragging');
      try { orb.releasePointerCapture(event.pointerId); } catch (_) {}
      if (drag.moved) saveAiOrbPosition();
    };
    orb.addEventListener('pointerdown', (event) => {
      if (event.button !== 0 || !orb.classList.contains('minimized')) return;
      drag.active = true;
      drag.moved = false;
      drag.pointerId = event.pointerId;
      const rect = orb.getBoundingClientRect();
      drag.startX = event.clientX;
      drag.startY = event.clientY;
      drag.offsetX = event.clientX - rect.left;
      drag.offsetY = event.clientY - rect.top;
      orb.classList.add('dragging');
      orb.setPointerCapture?.(event.pointerId);
      event.preventDefault();
    });
    orb.addEventListener('pointermove', (event) => {
      if (!drag.active || event.pointerId !== drag.pointerId) return;
      const width = orb.offsetWidth || 42;
      const height = orb.offsetHeight || 42;
      const left = Math.max(0, Math.min(window.innerWidth - width, event.clientX - drag.offsetX));
      const top = Math.max(0, Math.min(window.innerHeight - height, event.clientY - drag.offsetY));
      if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 4) drag.moved = true;
      if (!drag.moved) return;
      orb.style.left = `${Math.round(left)}px`;
      orb.style.top = `${Math.round(top)}px`;
      orb.style.right = 'auto';
      event.preventDefault();
    });
    orb.addEventListener('pointerup', stop);
    orb.addEventListener('pointercancel', stop);
    orb.addEventListener('click', (event) => {
      if (drag.moved && event.detail !== 0) { drag.moved = false; event.preventDefault(); event.stopPropagation(); return; }
      restoreAi();
    });
  }

  function setAiDockState(minimized, persist = true) {
    $('#aiDock').classList.toggle('minimized', minimized);
    $('#aiOrb').classList.toggle('minimized', minimized);
    $('#aiDock').inert = minimized;
    $('#aiDock').setAttribute('aria-hidden', String(minimized));
    if (persist) {
      preferences.save({ aiDockMinimized: Boolean(minimized) });
    }
  }

  function minimizeAi() { setAiDockState(true); $('#aiOrb').focus(); }
  function restoreAi() { setAiDockState(false); $('#aiInput').focus(); }

  async function init() {
    bindTerminal();
    bind();
    for (const [value, label] of [['file', '文件操作'], ['download', '文件下载']]) $('#auditType').add(new Option(label, value));
    agentUI = window.LinkDockAgentUI.create({ api, tabs: sessionTabs, openModal, closeModal, toast });
    transfersUI = window.LinkDockTransferQueue.create({ api, openModal, toast, onComplete: job => filesUI?.completed(job) });
    filesUI = window.LinkDockRemoteFiles.create({ api, transfers: transfersUI, tabs: sessionTabs, getProfile: activeProfile, openModal, closeModal, toast, onOpen: () => setTerminalFocus(true, false), onTerminal: async (target, newTerminal) => {
      const tab = [...sessionTabs.tabs.values()].find(item => item.sessionId === target.sessionId);
      if (!tab) throw new Error('原终端已关闭');
      const directory = target.folder ? target.path : target.directory;
      if (newTerminal) return sessionTabs.connect(state.profiles.find(profile => profile.id === tab.profileId), { fromDirectory: { sessionId: target.sessionId, path: directory } });
      await api(`/api/sessions/${encodeURIComponent(target.sessionId)}/files/terminal`, { method: 'POST', body: JSON.stringify({ path: directory }) });
      sessionTabs.select(tab.tabId); activeTerminal().focus();
    } });
    updateAiControls();
    const savedUi = await preferences.load();
    appearance.configure(savedUi, false);
    setTerminalFocus(savedUi.terminalFocus !== false, false);
    setSidebarCollapsed(savedUi.sidebarCollapsed === true, false);
    setAiDockState(savedUi.aiDockMinimized === true, false);
    state.aiOrbPosition = savedUi.aiOrbPosition || null;
    $('#aiOrb').classList.remove('hidden');
    $('#aiDock').classList.remove('hidden');
    applyAiOrbPosition(state.aiOrbPosition);
    try { await loadProfiles(); } catch (error) { toast(`连接列表读取失败：${error.message}`, 'error'); }
    await loadSettings();
  }

  init();
})();

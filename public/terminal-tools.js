(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LinkDockTerminalTools = factory();
})(typeof window === 'undefined' ? globalThis : window, () => {
  // Deliberately stop suggesting after shell-side editing: the remote line
  // editor owns Tab, history and cursor movement, and may change the text.
  class InputTracker {
    constructor() { this.reset(); }
    reset() { this.line = ''; this.known = true; }
    write(data) {
      if (/^\x1b\[200~[^\r\n\x1b]*\x1b\[201~$/.test(data)) data = data.slice(6, -6);
      for (const char of data) {
        if (/^[\r\n\x03\x15]$/.test(char)) { this.reset(); continue; }
        if (!this.known) continue;
        if (char === '\x7f' || char === '\b') this.line = [...this.line].slice(0, -1).join('');
        else if (char < ' ' || this.line.length >= 8192) { this.known = false; this.line = ''; }
        else this.line += char;
      }
      return this.known ? this.line : null;
    }
  }

  function levelTokens(text) {
    return [...text.matchAll(/\b(ERROR|FATAL|FAIL(?:ED|URE)?|WARN(?:ING)?|INFO|DEBUG|TRACE|SUCCESS|PASSED)\b/gi)]
      .slice(0, 24).map(match => ({ index: match.index, length: match[0].length,
        color: /error|fatal|fail/i.test(match[0]) ? 'red' : /warn/i.test(match[0]) ? 'yellow' : /success|passed/i.test(match[0]) ? 'green' : /info/i.test(match[0]) ? 'cyan' : 'magenta' }));
  }

  function attach({ terminal, element, view, recentCommands = async () => [], onError = () => {} }) {
    const document = element.ownerDocument, tracker = new InputTracker();
    const search = document.createElement('div');
    search.className = 'terminal-search hidden'; search.dataset.aiSelectionIgnore = '';
    search.setAttribute('role', 'search'); search.setAttribute('aria-label', '搜索当前终端');
    search.innerHTML = '<input type="search" aria-label="搜索终端日志" placeholder="搜索当前终端 · ⌘ F5 / ⌘ F" spellcheck="false"><output aria-live="polite">0 / 0</output><button type="button" data-find="case" aria-pressed="false" title="区分大小写">Aa</button><button type="button" data-find="regex" aria-pressed="false" title="正则表达式">.*</button><button type="button" data-find="previous" aria-label="上一个匹配" title="上一个 · Shift+Enter">↑</button><button type="button" data-find="next" aria-label="下一个匹配" title="下一个 · Enter">↓</button><button type="button" data-find="close" aria-label="关闭终端搜索">×</button>';
    const recent = document.createElement('div');
    recent.className = 'terminal-recent hidden'; recent.dataset.aiSelectionIgnore = '';
    recent.setAttribute('aria-label', '最近使用的命令');
    const recentTitle = document.createElement('div'); recentTitle.className = 'terminal-recent-title';
    recentTitle.textContent = '最近命令 · ⌥→ 补齐首条 · 点击填入 · Esc 收起';
    const recentList = document.createElement('div');
    recent.append(recentTitle, recentList); element.append(search, recent);
    const searchInput = search.querySelector('input'), counter = search.querySelector('output');
    const addon = new view.SearchAddon.SearchAddon({ highlightLimit: 1000 }); terminal.loadAddon(addon);
    const subscriptions = [];
    let caseSensitive = false, regex = false, enabled = false, options = {}, disposed = false;
    let timer, request = 0, items = [], query = '', frame, marks = [], dismissed = false, highlightSignature = '';
    const find = (previous = false, incremental = false) => {
      if (!searchInput.value) { addon.clearDecorations(); terminal.clearSelection(); counter.textContent = '0 / 0'; return; }
      if (regex) {
        try { new RegExp(searchInput.value); } catch (_) { addon.clearDecorations(); counter.textContent = '正则无效'; return; }
      }
      const theme = terminal.options.theme;
      const dark = view.LinkDockAppearance.isDark(theme.background);
      const found = addon[previous ? 'findPrevious' : 'findNext'](searchInput.value, { caseSensitive, regex, incremental,
        decorations: { matchBackground: dark ? '#4b452e' : '#f7e4a5', activeMatchBackground: dark ? '#645125' : '#f5c86b', activeMatchBorder: '#e89a35', matchOverviewRuler: theme.yellow, activeMatchColorOverviewRuler: theme.yellow } });
      if (!found) counter.textContent = '0 / 0';
    };
    subscriptions.push(addon.onDidChangeResults(({ resultIndex, resultCount }) => { counter.textContent = `${resultIndex + 1} / ${resultCount}${resultCount >= 1000 ? '+' : ''}`; }));
    searchInput.addEventListener('input', () => find(false, true));
    searchInput.addEventListener('keydown', event => {
      event.stopPropagation();
      if (event.key === 'Enter') { event.preventDefault(); find(event.shiftKey); }
      if (event.key === 'Escape') { event.preventDefault(); closeSearch(); }
    });
    search.addEventListener('click', event => {
      const button = event.target.closest('[data-find]');
      if (!button) return;
      const action = button.dataset.find;
      if (action === 'close') return closeSearch();
      if (action === 'case' || action === 'regex') {
        if (action === 'case') caseSensitive = !caseSensitive; else regex = !regex;
        button.setAttribute('aria-pressed', String(action === 'case' ? caseSensitive : regex));
        find(false, true);
      } else find(action === 'previous');
      searchInput.focus();
    });
    function closeSearch(focus = true) {
      search.classList.add('hidden'); addon.clearDecorations(); terminal.clearSelection();
      if (focus) terminal.focus();
    }
    function hideRecent() {
      clearTimeout(timer); request++; items = []; recent.classList.add('hidden');
    }
    function safe() {
      return enabled && options.recentCommandsEnabled !== false && tracker.known && terminal.buffer.active.type === 'normal';
    }
    function positionRecent() {
      const screen = element.querySelector('.xterm-screen');
      if (!screen?.getBoundingClientRect || recent.classList.contains('hidden')) return;
      const rect = screen.getBoundingClientRect(), host = element.getBoundingClientRect(), buffer = terminal.buffer.active;
      const row = buffer.baseY + buffer.cursorY - buffer.viewportY, cell = rect.height / terminal.rows;
      const cursorTop = rect.top - host.top + row * cell;
      const top = cursorTop >= recent.offsetHeight + 8 ? cursorTop - recent.offsetHeight - 4 : cursorTop + cell + 4;
      recent.style.bottom = 'auto';
      recent.style.top = `${Math.max(0, Math.min(top, element.clientHeight - recent.offsetHeight))}px`;
    }
    function schedule(explicit = false) {
      hideRecent();
      if (!safe() || (!explicit && (tracker.line.length < 2 || dismissed)) || !search.classList.contains('hidden')) return;
      const generation = request, prefix = tracker.line;
      timer = setTimeout(async () => {
        try {
          const result = await recentCommands(prefix);
          if (disposed || generation !== request || !safe() || tracker.line !== prefix) return;
          items = result.filter(item => typeof item.command === 'string' && item.command.startsWith(prefix) && item.command !== prefix && !/[\r\n\x00-\x1f\x7f]/.test(item.command));
          query = prefix; recentList.replaceChildren();
          for (const [index, item] of items.entries()) {
            const button = document.createElement('button'); button.type = 'button'; button.dataset.recentIndex = index;
            const command = document.createElement('code'), from = document.createElement('small');
            command.textContent = item.command; from.textContent = item.sameProfile ? '当前连接' : item.profileName;
            button.append(command, from); button.title = `${item.command} · 仅填入，不执行`; recentList.append(button);
          }
          recent.classList.toggle('hidden', !items.length);
          positionRecent();
        } catch (error) { if (generation === request) { hideRecent(); if (explicit) onError(error); } }
      }, explicit ? 0 : 180);
    }
    function accept(index) {
      const command = items[index]?.command;
      if (!safe() || tracker.line !== query || !command?.startsWith(query)) return hideRecent();
      const suffix = command.slice(query.length);
      hideRecent(); terminal.focus();
      // Only an append on a known unedited line; never send Enter or Ctrl+U.
      terminal.input(suffix, true);
    }
    recent.addEventListener('pointerdown', event => event.preventDefault());
    recent.addEventListener('click', event => { const button = event.target.closest('[data-recent-index]'); if (button) accept(Number(button.dataset.recentIndex)); });
    function openSearch() {
      hideRecent(); search.classList.remove('hidden');
      const selection = terminal.getSelection();
      if (selection && !selection.includes('\n')) searchInput.value = selection;
      searchInput.focus(); searchInput.select(); find(false, true);
    }
    terminal.attachCustomKeyEventHandler(event => {
      if (event.isComposing) return true;
      if (event.metaKey && (event.key === 'F5' || event.key.toLowerCase() === 'f')) {
        if (event.type === 'keydown') openSearch(); event.preventDefault(); return false;
      }
      if (event.metaKey && event.shiftKey && event.code === 'Space') {
        if (event.type === 'keydown') { dismissed = false; schedule(true); } event.preventDefault(); return false;
      }
      if (!recent.classList.contains('hidden') && ((event.altKey && event.key === 'ArrowRight') || event.key === 'Escape')) {
        if (event.type === 'keydown') {
          if (event.key === 'Escape') { dismissed = true; hideRecent(); } else accept(0);
        }
        event.preventDefault(); return false;
      }
      return true;
    });

    function clearMarks() { for (const [marker, decoration] of marks) { decoration?.dispose(); marker.dispose(); } marks = []; highlightSignature = ''; }
    function paintLevels() {
      if (disposed || options.logHighlights === false || !element.clientWidth || terminal.buffer.active.type !== 'normal') { clearMarks(); return; }
      const buffer = terminal.buffer.active, theme = terminal.options.theme;
      const lines = [];
      for (let y = buffer.viewportY; y < Math.min(buffer.length, buffer.viewportY + terminal.rows); y++) {
        // Leave the actively edited line to the shell. Typing should not
        // recreate decorations across the viewport or disturb the cursor.
        if (y === buffer.baseY + buffer.cursorY) continue;
        const line = buffer.getLine(y), text = line?.translateToString(true) || '';
        lines.push({ y, line, text });
      }
      const signature = JSON.stringify([buffer.viewportY, buffer.baseY, terminal.cols, theme, lines.map(({ y, text }) => [y, text])]);
      if (signature === highlightSignature) return;
      clearMarks(); highlightSignature = signature;
      for (const { y, line, text } of lines) {
        for (const token of levelTokens(text)) {
          let index = 0, x = 0;
          for (; x < terminal.cols && index < token.index; x++) index += line.getCell(x)?.getChars().length || (line.getCell(x)?.getWidth() ? 1 : 0);
          const marker = terminal.registerMarker(y - buffer.baseY - buffer.cursorY);
          if (!marker) continue;
          const decoration = terminal.registerDecoration({ marker, x, width: token.length, foregroundColor: theme[token.color], layer: 'bottom' });
          marks.push([marker, decoration]);
        }
      }
    }
    function repaint() { view.cancelAnimationFrame(frame); frame = view.requestAnimationFrame(paintLevels); }
    subscriptions.push(terminal.onWriteParsed(() => {
      if (terminal.buffer.active.type !== 'normal') { tracker.known = false; hideRecent(); }
      const buffer = terminal.buffer.active;
      const prompt = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(true) || '';
      if (/(?:password|passphrase|verification|otp|mfa|pin|验证码|口令|密码)[^\n]{0,50}[:：]\s*$/i.test(prompt)) { tracker.known = false; hideRecent(); }
      repaint();
    }), terminal.onScroll(repaint), terminal.onResize(repaint));
    element.addEventListener('wheel', hideRecent, { passive: true });
    return {
      openSearch,
      openRecent() { dismissed = false; schedule(true); },
      input(data) { tracker.write(data); dismissed = false; schedule(); },
      enabled(value) { if (enabled && !value) { tracker.reset(); hideRecent(); } enabled = value; },
      configure(value) { options = value; if (options.recentCommandsEnabled === false) hideRecent(); repaint(); },
      hide() { hideRecent(); closeSearch(false); },
      dispose() { disposed = true; hideRecent(); clearMarks(); view.cancelAnimationFrame(frame); subscriptions.forEach(s => s.dispose()); search.remove(); recent.remove(); },
    };
  }
  return { attach, InputTracker, levelTokens };
});

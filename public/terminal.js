(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LinkDockTerminal = factory();
})(typeof window === 'undefined' ? globalThis : window, () => {
  // One in-flight request per session preserves key order, including paste,
  // arrows and control sequences. A failed write is never retried blindly.
  function inputQueue({ send, onError }) {
    let generation = 0, tail = Promise.resolve();
    return {
      reset() { generation += 1; tail = Promise.resolve(); },
      write(sessionId, data) {
        const current = generation;
        const result = tail.then(() => current === generation ? send(sessionId, data) : undefined);
        tail = result.catch(error => {
          if (current !== generation) return;
          generation += 1;
          onError(error);
        });
        return tail;
      },
    };
  }

  const themes = {
    dark: { background: '#090f1c', foreground: '#cdd7f1', cursor: '#85f2d4', selectionBackground: '#3c506d', black: '#18212f', red: '#f87185', green: '#85d8a5', yellow: '#e8ce8b', blue: '#82aaff', magenta: '#c792ea', cyan: '#89ddff', white: '#d9e2f1', brightBlack: '#65758d', brightRed: '#ff9aaa', brightGreen: '#b7efc5', brightYellow: '#ffe4a3', brightBlue: '#aecbff', brightMagenta: '#dfb9ff', brightCyan: '#b3efff', brightWhite: '#ffffff' },
    light: { background: '#fcfdff', foreground: '#26374f', cursor: '#147b69', selectionBackground: '#c8dced', black: '#26374f', red: '#b32346', green: '#257144', yellow: '#866007', blue: '#285db8', magenta: '#8848ad', cyan: '#087283', white: '#b5bbc5', brightBlack: '#64758b', brightRed: '#d63b5b', brightGreen: '#308b55', brightYellow: '#9b731b', brightBlue: '#467bce', brightMagenta: '#a16ac1', brightCyan: '#148c9d', brightWhite: '#e3e8ef' },
  };

  function ansi(background, foreground, cursor, colors) {
    return { background, foreground, cursor, selectionBackground: '#52607766', ...Object.fromEntries(
      ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite'].map((key, i) => [key, colors[i % colors.length]])) };
  }
  themes.tokyo = ansi('#1a1b26', '#c0caf5', '#c0caf5', ['#15161e', '#f7768e', '#9ece6a', '#e0af68', '#7aa2f7', '#bb9af7', '#7dcfff', '#a9b1d6', '#565f89', '#ff899d', '#b9f27c', '#ffcf8a', '#9ab8ff', '#d1b0ff', '#a4e4ff', '#c0caf5']);
  themes.dracula = ansi('#282a36', '#f8f8f2', '#f8f8f2', ['#21222c', '#ff5555', '#50fa7b', '#f1fa8c', '#bd93f9', '#ff79c6', '#8be9fd', '#f8f8f2', '#6272a4', '#ff6e6e', '#69ff94', '#ffffa5', '#d6acff', '#ff92df', '#a4ffff', '#ffffff']);
  themes.solarized = ansi('#fdf6e3', '#657b83', '#586e75', ['#073642', '#dc322f', '#859900', '#b58900', '#268bd2', '#d33682', '#2aa198', '#eee8d5', '#586e75', '#cb4b16', '#586e75', '#657b83', '#839496', '#6c71c4', '#93a1a1', '#fdf6e3']);
  function themeFor(mode, options = {}) {
    const theme = { ...(themes[options.terminalTheme] || themes[mode] || themes.dark) };
    if ((!options.terminalTheme || options.terminalTheme === 'auto') && options.colors) {
      theme.background = options.colors.terminalBackground; theme.foreground = options.colors.terminalForeground; theme.cursor = options.colors.accent;
    }
    return theme;
  }

  function create({ element, onData, onResize, recentCommands, onError, view = window }) {
    const terminal = new view.Terminal({
      cols: 100, rows: 30, scrollback: 3000, allowProposedApi: true,
      fontFamily: 'Menlo, Monaco, "SFMono-Regular", Consolas, monospace',
      fontSize: 13, lineHeight: 1.25, cursorBlink: true,
      disableStdin: true, macOptionIsMeta: true, theme: themes.dark,
    });
    const fitAddon = new view.FitAddon.FitAddon();
    terminal.loadAddon(fitAddon);
    terminal.open(element);
    terminal.textarea.setAttribute('aria-label', '交互式终端');
    terminal.textarea.setAttribute('data-ai-selection-ignore', '');
    const tools = view.LinkDockTerminalTools?.attach({ terminal, element, view, recentCommands, onError });
    terminal.onData(data => { tools?.input(data); onData(data); });
    terminal.onResize(onResize);
    let frame;
    const fit = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      fitAddon.fit();
    };
    const observer = new view.ResizeObserver(() => {
      view.cancelAnimationFrame(frame);
      frame = view.requestAnimationFrame(fit);
    });
    observer.observe(element);
    view.document.fonts?.ready.then(fit);
    fit();
    return {
      input: terminal.textarea,
      focus: () => terminal.focus(),
      size() { fit(); return { cols: terminal.cols, rows: terminal.rows }; },
      setEnabled(enabled) { terminal.options.disableStdin = !enabled; tools?.enabled(enabled); },
      theme(mode, options) { terminal.options.theme = themeFor(mode, options); tools?.configure(options || {}); },
      openSearch: () => tools?.openSearch(),
      openRecent: () => tools?.openRecent(),
      hideTools: () => tools?.hide(),
      write: data => terminal.write(data),
      reset() { tools?.hide(); terminal.reset(); },
      clear() { tools?.hide(); terminal.clear(); },
      restore(snapshot) {
        terminal.resize(snapshot.cols, snapshot.rows);
        terminal.write(`\x1bc${snapshot.screen}`, fit);
      },
      text() {
        const buffer = terminal.buffer.active, lines = [];
        for (let i = Math.max(0, buffer.length - 150); i < buffer.length; i += 1) lines.push(buffer.getLine(i).translateToString(true));
        return lines.join('\n').trimEnd().slice(-7000);
      },
      selection() {
        const text = terminal.getSelection(), position = terminal.getSelectionPosition();
        if (!text || !position) return null;
        const screen = element.querySelector('.xterm-screen').getBoundingClientRect();
        const row = position.end.y - terminal.buffer.active.viewportY;
        if (row < 0 || row >= terminal.rows) return null;
        const cellWidth = screen.width / terminal.cols, cellHeight = screen.height / terminal.rows;
        const left = screen.left + Math.max(0, position.end.x - 1) * cellWidth;
        const top = screen.top + row * cellHeight;
        return { text, rect: { left, width: cellWidth, top, bottom: top + cellHeight } };
      },
      onSelectionChange: callback => terminal.onSelectionChange(callback),
      dispose() { tools?.dispose(); observer.disconnect(); view.cancelAnimationFrame(frame); terminal.dispose(); },
    };
  }

  return { create, inputQueue, themeFor };
});

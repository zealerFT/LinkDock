(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LinkDockAppearance = factory();
})(typeof window === 'undefined' ? globalThis : window, () => {
  function resolve(mode, systemDark) { return mode === 'system' ? (systemDark ? 'dark' : 'light') : mode; }
  const mint = { background: '#e7f2e6', foreground: '#253e32', accent: '#29785b', terminalBackground: '#eaf4e8', terminalForeground: '#253e32' };
  const defaults = { theme: 'dark', colorPreset: 'default', customColors: mint, terminalTheme: 'auto', windowOpacity: 100, recentCommandsEnabled: true, logHighlights: true };
  function mix(a, b, weight) {
    return '#' + [1, 3, 5].map(i => Math.round(parseInt(a.slice(i, i + 2), 16) * (1 - weight) + parseInt(b.slice(i, i + 2), 16) * weight).toString(16).padStart(2, '0')).join('');
  }
  function isDark(color) { return [1, 3, 5].reduce((sum, i, n) => sum + parseInt(color.slice(i, i + 2), 16) * [0.2126, 0.7152, 0.0722][n], 0) < 140; }
  function palette(colors) {
    const bg = colors.background, fg = colors.foreground;
    return { '--bg': bg, '--bg-soft': mix(bg, fg, .035), '--panel': bg, '--panel-solid': bg,
      '--panel-light': mix(bg, fg, .06), '--line': mix(bg, fg, .14), '--line-bright': mix(bg, fg, .28),
      '--text': fg, '--muted': mix(bg, fg, .78), '--dim': mix(bg, fg, .65), '--mint': colors.accent, '--mint-strong': colors.accent };
  }
  function create({ root, media, save, onChange = () => {} }) {
    let settings = { ...defaults };
    const apply = () => {
      const colors = settings.colorPreset === 'mint' ? mint : settings.colorPreset === 'custom' ? settings.customColors : null;
      const theme = colors ? (isDark(colors.background) ? 'dark' : 'light') : resolve(settings.theme, media.matches);
      root.dataset.theme = theme;
      root.dataset.colorPreset = settings.colorPreset;
      for (const key of Object.keys(palette(mint))) root.style?.removeProperty(key);
      if (colors) for (const [key, value] of Object.entries(palette(colors))) root.style?.setProperty(key, value);
      onChange(settings.theme, theme, { ...settings, colors });
    };
    media.addEventListener('change', () => { if (settings.theme === 'system') apply(); });
    return {
      set(value, persist = true) {
        settings.theme = ['dark', 'light', 'system'].includes(value) ? value : 'dark';
        apply();
        if (persist) save({ theme: settings.theme });
      },
      configure(patch, persist = true) {
        const allowed = Object.fromEntries(Object.entries(patch).filter(([key]) => Object.hasOwn(defaults, key)));
        settings = { ...settings, ...allowed };
        apply();
        if (persist) save(allowed);
      },
      get settings() { return { ...settings, customColors: { ...settings.customColors } }; },
    };
  }
  return { create, resolve, mint, palette, isDark };
});

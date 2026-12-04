(function (root) {
  function create({ native, storage, api, onError = () => {} }) {
    let values = {}, pending = Promise.resolve();
    const changed = new Set();
    for (const key of ['aiDockMinimized', 'aiOrbPosition', 'sidebarCollapsed', 'terminalFocus', 'theme', 'colorPreset', 'customColors', 'terminalTheme', 'windowOpacity', 'recentCommandsEnabled', 'logHighlights']) {
      try {
        const value = storage.getItem(`linkdock.${key}`);
        if (value !== null) values[key] = JSON.parse(value);
      } catch (_) {}
    }
    return {
      async load() {
        try {
          const saved = native ? native.read() : (await api('/api/settings')).ui;
          for (const [key, value] of Object.entries(saved || {})) if (!changed.has(key)) values[key] = value;
        } catch (error) { onError(error); }
        return { ...values };
      },
      save(patch) {
        Object.assign(values, patch);
        for (const [key, value] of Object.entries(patch)) {
          changed.add(key);
          try { storage.setItem(`linkdock.${key}`, JSON.stringify(value)); } catch (_) {}
        }
        if (native) {
          try { native.save(patch); } catch (error) { onError(error); }
          return Promise.resolve();
        }
        pending = pending.then(() => api('/api/ui-preferences', { method: 'PUT', keepalive: true, body: JSON.stringify(patch) })).catch(onError);
        return pending;
      },
    };
  }
  if (typeof module !== 'undefined' && module.exports) module.exports = { create };
  else root.LinkDockPreferences = { create };
})(typeof window === 'undefined' ? globalThis : window);

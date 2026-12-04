// Isolated macOS UI acceptance fixture. No saved servers, credentials or shell config.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const assert = require('node:assert/strict');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-desktop-'));
process.env.LINKDOCK_DATA_DIR = dir;
app.setPath('userData', path.join(dir, 'electron'));
const { store } = require('../../src/server');
const localId = store.listProfiles()[0].id;
store.saveProfile({ name: '终端验证 A', group: '体验验证', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'fixture> ' } }, localId);
store.saveProfile({ name: '终端验证 B', group: '体验验证', kind: 'shell', mode: 'local', shell: '/bin/sh', loginShell: false, cwd: dir, env: { PS1: 'fixture> ' } });
store.saveUiPreferences({ aiDockMinimized: true, sidebarCollapsed: false });
if (process.argv.includes('--opacity-smoke')) {
  store.saveUiPreferences({ windowOpacity: 75 });
  let windows = 0;
  app.on('browser-window-created', (_, window) => {
    const phase = ++windows;
    window.once('ready-to-show', () => setImmediate(() => {
      try {
        assert.ok(Math.abs(window.getOpacity() - (phase === 1 ? .75 : .65)) < .01);
        if (phase === 1) {
          const event = { sender: window.webContents, senderFrame: { url: window.webContents.getURL() } };
          ipcMain.emit('linkdock:ui-save', event, { windowOpacity: 65 });
          assert.equal(event.returnValue.ui.windowOpacity, 65); assert.ok(Math.abs(window.getOpacity() - .65) < .01);
          window.once('closed', () => setImmediate(() => app.emit('activate'))); window.close();
        } else { console.log('OPACITY_SMOKE_OK: restored 75%, IPC saved/applied 65%, reopened window restored 65%'); app.quit(); }
      } catch (error) { console.error(error); app.exit(1); }
    }));
  });
}
console.log('DESKTOP_FIXTURE_DATA=' + dir);
require('../../electron/main');
ipcMain.on('linkdock:ui-save', () => setImmediate(() => console.log('DESKTOP_OPACITY=' + BrowserWindow.getAllWindows()[0]?.getOpacity())));

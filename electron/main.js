const path = require('node:path');
const { app, BrowserWindow, Menu, Tray, nativeImage, nativeTheme, shell, ipcMain, dialog } = require('electron');
const { startServer, store, sessions, metrics, remoteFiles } = require('../src/server');
const { nativeFileActions } = require('../src/native-files');

let mainWindow;
let tray;
let backend;

const fileActions = nativeFileActions({ files: remoteFiles, dialog, window: () => mainWindow });
for (const action of ['chooseFiles', 'uploadFiles', 'uploadDirectory', 'download']) ipcMain.handle(`linkdock:files-${action}`, async (event, input) => {
  try {
    const origin = `http://127.0.0.1:${backend?.address()?.port}`;
    if (event.sender !== mainWindow?.webContents || new URL(event.senderFrame.url).origin !== origin) throw new Error('无效的文件请求');
    if (action === 'chooseFiles') return await fileActions.chooseFiles();
    if (!input || typeof input.sessionId !== 'string' || typeof input.remotePath !== 'string' || input.remotePath.includes('\0')) throw new Error('文件请求参数无效');
    return await fileActions[action]({ sessionId: input.sessionId, remotePath: input.remotePath, refs: input.refs, overwrite: input.overwrite === true });
  } catch (error) { return { error: error.message }; }
});

function applyWindowTheme(mode = 'dark') {
  nativeTheme.themeSource = ['dark', 'light', 'system'].includes(mode) ? mode : 'dark';
  mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#080d1b' : '#f3f5fa');
}
nativeTheme.on('updated', () => mainWindow?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#080d1b' : '#f3f5fa'));

for (const channel of ['linkdock:ui-read', 'linkdock:ui-save']) {
  ipcMain.on(channel, (event, patch) => {
    try {
      const origin = `http://127.0.0.1:${backend?.address()?.port}`;
      if (event.sender !== mainWindow?.webContents || new URL(event.senderFrame.url).origin !== origin) throw new Error('无效的设置请求');
      const ui = channel === 'linkdock:ui-read' ? store.getSettings().ui : store.saveUiPreferences(patch);
      if (channel === 'linkdock:ui-save' && Object.hasOwn(patch, 'theme')) applyWindowTheme(ui.theme);
      if (channel === 'linkdock:ui-save' && Object.hasOwn(patch, 'windowOpacity')) mainWindow?.setOpacity(ui.windowOpacity / 100);
      event.returnValue = { ui };
    } catch (error) { event.returnValue = { error: error.message }; }
  });
}

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

function trayIcon() {
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">
      <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#8cf5df"/><stop offset="1" stop-color="#a78bfa"/></linearGradient></defs>
      <rect x="2" y="2" width="28" height="28" rx="9" fill="#11182c"/>
      <path d="M16 7l2.2 5.2L24 14.5l-5.8 2.1L16 22l-2.2-5.4L8 14.5l5.8-2.3z" fill="url(#g)"/>
    </svg>`;
  return nativeImage.createFromDataURL(`data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`).resize({ width: 18, height: 18 });
}

async function createWindow(port) {
  applyWindowTheme(store.getSettings().ui.theme);
  mainWindow = new BrowserWindow({
    width: 1480,
    height: 940,
    minWidth: 1100,
    minHeight: 680,
    title: 'LinkDock · 连接工作台',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#080d1b' : '#f3f5fa',
    vibrancy: 'under-window',
    visualEffectState: 'active',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      devTools: process.env.NODE_ENV !== 'production',
    },
  });
  const origin = `http://127.0.0.1:${port}`;
  mainWindow.setOpacity(Math.max(0.4, Math.min(1, (store.getSettings().ui.windowOpacity ?? 100) / 100)));
  await mainWindow.webContents.session.cookies.set({ url: origin, ...backend.ownerCookie(), httpOnly: true, sameSite: 'strict', path: '/' });
  mainWindow.loadURL(origin);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => { mainWindow = null; backend.agent.revokeAll(); metrics.stopAll(); sessions.stopAll(); });
  mainWindow.webContents.on('render-process-gone', () => { backend.agent.revokeAll(); metrics.stopAll(); sessions.stopAll(); });
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== origin) { event.preventDefault(); if (/^https?:/i.test(url)) shell.openExternal(url); }
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.setToolTip('LinkDock 连接工作台');
  tray.on('click', () => {
    if (!mainWindow) { createWindow(backend.address().port); return; }
    if (mainWindow.isVisible()) mainWindow.hide();
    else { mainWindow.show(); mainWindow.focus(); }
  });
  const menu = Menu.buildFromTemplate([
    { label: '打开 LinkDock', click: () => { if (!mainWindow) createWindow(backend.address().port); else { mainWindow.show(); mainWindow.focus(); } } },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

async function boot() {
  if (backend?.listening) { createWindow(backend.address().port); return; }
  backend = startServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve, reject) => {
    backend.once('listening', resolve);
    backend.once('error', reject);
  });
  await createWindow(backend.address().port);
  createTray();
}

if (hasLock) {
  app.whenReady().then(boot).catch((error) => {
    console.error('[linkdock] unable to start', error);
    app.quit();
  });
}

if (hasLock) {
  app.on('activate', () => {
    if (!mainWindow) boot();
    else mainWindow.show();
  });
}

app.on('before-quit', () => {
  metrics.stopAll();
  sessions.stopAll();
  if (backend) backend.close();
  if (tray) tray.destroy();
});

app.on('window-all-closed', () => {
  // Keep LinkDock in the menu bar on macOS until the user explicitly quits.
});

const { contextBridge, ipcRenderer } = require('electron');

function request(channel, value) {
  const result = ipcRenderer.sendSync(channel, value);
  if (result.error) throw new Error(result.error);
  return result.ui;
}

contextBridge.exposeInMainWorld('linkdockPreferences', {
  read: () => request('linkdock:ui-read'),
  save: patch => request('linkdock:ui-save', patch),
});

contextBridge.exposeInMainWorld('linkdockFiles', Object.fromEntries(['chooseFiles', 'uploadFiles', 'uploadDirectory', 'download'].map(action => [action, async input => {
  const result = await ipcRenderer.invoke(`linkdock:files-${action}`, input);
  if (result.error) throw new Error(result.error);
  return result;
}])));

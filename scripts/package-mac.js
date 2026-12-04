const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
require('./prepare-pty')();

if (process.platform !== 'darwin' || process.arch !== 'arm64') {
  throw new Error('Build the Apple Silicon package on an arm64 Mac.');
}

const root = path.resolve(__dirname, '..');
// Recent Electron versions download the runtime on first use, not npm install.
require('electron');
const electronPackage = path.dirname(require.resolve('electron/package.json'));
const electronVersion = require(path.join(electronPackage, 'package.json')).version;
const cacheDir = path.join(root, '.electron-cache');
const zipName = `electron-v${electronVersion}-darwin-arm64.zip`;
const zipPath = path.join(cacheDir, zipName);
fs.mkdirSync(cacheDir, { recursive: true });

if (!fs.existsSync(zipPath)) {
  const result = spawnSync('/usr/bin/ditto', [
    '-c', '-k', '--sequesterRsrc', '--keepParent',
    path.join(electronPackage, 'dist', 'Electron.app'),
    zipPath,
  ], { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status || 1);
}

const packagerBin = path.join(path.dirname(require.resolve('@electron/packager')), '..', 'bin', 'electron-packager.mjs');
const args = [
  packagerBin,
  '.', 'LinkDock',
  '--platform=darwin',
  '--arch=arm64',
  '--out=dist',
  '--overwrite',
  '--prune=true',
  // node-pty launches a native spawn-helper by filesystem path. Keep that
  // executable outside ASAR; packing only its .node library is insufficient.
  '--no-asar',
  `--icon=${path.join(root, 'assets', 'linkdock.icns')}`,
  '--app-bundle-id=com.linkdock.app',
  '--app-category=public.app-category.developer-tools',
  // Only runtime sources and licenses belong in the distributable. Never
  // package an entire development folder, even if a private file is ignored by Git.
  '--ignore=^/(?!(?:package\\.json|package-lock\\.json|LICENSE|THIRD_PARTY_NOTICES\\.md)$|(?:assets|electron|public|src|node_modules)(?:/|$))',
  '--ignore=(?:^|/)(?:\\.DS_Store|\\._[^/]*|\\.git|\\.env(?:\\.[^/]*)?|master\\.key|profiles\\.json|settings\\.json|audit\\.jsonl)(?:/|$)',
  `--electron-zip-dir=${path.relative(root, cacheDir)}`,
];
const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
if (result.status !== 0) process.exit(result.status || 1);

// Keep the distributable archive in sync with the freshly packaged app. This
// avoids handing out a stale zip after a UI or backend fix.
const appPath = path.join(root, 'dist', 'LinkDock-darwin-arm64');
const bundlePath = path.join(appPath, 'LinkDock.app');
// The cached Electron archive contains the .app only. Preserve the upstream
// notices inside the installed app, including when users move just the bundle.
const notices = path.join(bundlePath, 'Contents', 'Resources', 'licenses');
fs.mkdirSync(notices, { recursive: true });
fs.copyFileSync(path.join(electronPackage, 'dist', 'LICENSE'), path.join(notices, 'Electron-LICENSE.txt'));
fs.copyFileSync(path.join(electronPackage, 'dist', 'LICENSES.chromium.html'), path.join(notices, 'LICENSES.chromium.html'));
for (const args of [['--force', '--deep', '--sign', '-', bundlePath], ['--verify', '--deep', '--strict', bundlePath]]) {
  const signed = spawnSync('/usr/bin/codesign', args, { stdio: 'inherit' });
  if (signed.status !== 0) process.exit(signed.status || 1);
}
const archivePath = path.join(root, 'dist', 'LinkDock-darwin-arm64.zip');
const archiveResult = spawnSync('/usr/bin/ditto', [
  '-c', '-k', '--sequesterRsrc', '--keepParent', appPath, archivePath,
], { cwd: root, stdio: 'inherit' });
process.exit(archiveResult.status || 0);

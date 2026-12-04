const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const output = path.join(root, 'dist', 'LinkDock-darwin-arm64');
const app = path.join(output, 'LinkDock.app');
const resources = path.join(app, 'Contents', 'Resources', 'app');
const electronDist = path.join(path.dirname(require.resolve('electron/package.json')), 'dist');
for (const [source, target] of [['LICENSE', 'Electron-LICENSE.txt'], ['LICENSES.chromium.html', 'LICENSES.chromium.html']]) {
  assert.ok(fs.readFileSync(path.join(electronDist, source)).equals(fs.readFileSync(path.join(app, 'Contents', 'Resources', 'licenses', target))), `Missing or altered upstream notice: ${target}`);
}
const allowed = new Set(['assets', 'electron', 'public', 'src', 'node_modules', 'package.json', 'package-lock.json', 'LICENSE', 'THIRD_PARTY_NOTICES.md']);
for (const item of fs.readdirSync(resources)) assert.ok(allowed.has(item), `Unexpected packaged file: ${item}`);
for (const file of ['public/app.js', 'public/index.html', 'src/agent-mcp.js', 'src/agent-access.js', 'electron/main.js', 'LICENSE']) {
  assert.ok(fs.readFileSync(path.join(root, file)).equals(fs.readFileSync(path.join(resources, file))), `Packaged source mismatch: ${file}`);
}
for (const name of ['@modelcontextprotocol/sdk', '@xterm/xterm', 'node-pty', 'cross-spawn']) {
  const relative = path.join('node_modules', name, 'package.json');
  assert.equal(JSON.parse(fs.readFileSync(path.join(resources, relative))).version, JSON.parse(fs.readFileSync(path.join(root, relative))).version, `Packaged dependency mismatch: ${name}`);
}
const forbidden = /^(?:\.env(?:\..*)?|\.DS_Store|master\.key|profiles\.json|settings\.json|audit\.jsonl)$|\.(?:log|pid)$/i;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    assert.ok(!forbidden.test(entry.name), `Private/generated file in app: ${path.relative(resources, file)}`);
    if (entry.isDirectory() && entry.name !== 'node_modules') walk(file);
  }
}
walk(resources);
assert.equal(execFileSync('/usr/bin/lipo', ['-archs', path.join(app, 'Contents', 'MacOS', 'LinkDock')], { encoding: 'utf8' }).trim(), 'arm64');
execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
assert.ok(fs.statSync(path.join(root, 'dist', 'LinkDock-darwin-arm64.zip')).size > 0);
console.log('Packaged runtime allowlist, source identity, upstream licenses, architecture and ad-hoc signature verified.');

const fs = require('node:fs');
const path = require('node:path');

// node-pty 1.1.0 ships its Darwin spawn-helper without the executable bit.
// Fix the installed payload before packaging, never inside a signed app.
function preparePty() {
  if (process.platform === 'win32') return;
  const root = path.dirname(require.resolve('node-pty/package.json'));
  for (const dir of ['build/Release', 'build/Debug', `prebuilds/${process.platform}-${process.arch}`]) {
    const helper = path.join(root, dir, 'spawn-helper');
    if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);
  }
}

if (require.main === module) preparePty();
module.exports = preparePty;

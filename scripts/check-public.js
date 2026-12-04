// Check only the Git publication set. Never print a matched secret to the log.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
if (!files.length) throw new Error('No tracked files. Stage the intended public files before checking.');
const forbiddenPath = /(?:^|\/)(?:node_modules|dist|\.electron-cache|\.linkdock|\.relay-preview|ai-dev|\.env(?:\..*)?|master\.key|profiles\.json|settings\.json|audit\.jsonl|known_hosts|id_rsa[^/]*|id_ed25519[^/]*)(?:\/|$)|\.(?:log|pid|p12|p8|keychain|mobileprovision)$/i;
const checks = [
  ['personal home directory', /\/Users\/(?!Shared(?:\/|\b))[^\s/<>"'`]+/g],
  ['private IPv4 example (use RFC 5737 addresses)', /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b/g],
  ['API key', /\bsk-(?:proj-|ant-api\d{2}-)?[A-Za-z0-9_-]{24,}\b/g],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['private key material', /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----\r?\n(?:[A-Za-z0-9+/=]{40,}\r?\n){2,}/g],
];
let failures = 0;
for (const name of files) {
  if (forbiddenPath.test(name) && name !== '.env.example') {
    console.error(`${name}: private or generated file in publication set`); failures++; continue;
  }
  const file = path.join(root, name);
  if (fs.lstatSync(file).isSymbolicLink()) { console.error(`${name}: review symlinks before publication`); failures++; continue; }
  if (!/\.(?:js|cjs|mjs|json|md|html|css|svg|yml|yaml|sh|txt)$/.test(name)) continue;
  // Inspect the staged blob, so a clean working copy cannot mask a secret that
  // was already staged in an older version of the same file.
  const body = execFileSync('git', ['show', `:${name}`], { cwd: root, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  for (const [label, pattern] of checks) {
    for (const match of body.matchAll(pattern)) {
      console.error(`${name}:${body.slice(0, match.index).split('\n').length}: ${label}`); failures++;
    }
  }
}
if (failures) { console.error(`Public-file check failed: ${failures} finding(s).`); process.exitCode = 1; }
else console.log(`Public-file check passed for ${files.length} tracked files. Review remains necessary for screenshots and unrecognized secrets.`);

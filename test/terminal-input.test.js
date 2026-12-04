const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inputQueue } = require('../public/terminal');
const { InputJournal } = require('../src/terminal-buffer');
const { SessionManager } = require('../src/sessions');

async function until(check, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for terminal fixture');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('raw transport preserves Tab, arrows, Ctrl+C, paste and order; disconnect drops queued input', async () => {
  const received = [], pending = [];
  const queue = inputQueue({ send: (id, data) => new Promise(resolve => { received.push({ id, data }); pending.push(resolve); }), onError: error => { throw error; } });
  const keys = ['a', '\t', '\x1b[A', '\x7f', '\x03', '中文\r\n'];
  const done = keys.map(data => queue.write('one', data));
  for (let i = 0; i < keys.length; i += 1) {
    await until(() => pending.length > 0);
    assert.equal(received.length, i + 1);
    pending.shift()();
  }
  await Promise.all(done);
  assert.deepEqual(received.map(x => x.data), keys);
  const blocked = queue.write('old', 'old');
  await until(() => pending.length > 0);
  const dropped = queue.write('old', 'must-not-run');
  queue.reset(); pending.shift()();
  await Promise.all([blocked, dropped]);
  assert.equal(received.some(x => x.data === 'must-not-run'), false);
});

test('a failed raw write reports once without retrying or sending later queued keys', async () => {
  const errors = [], sent = [];
  const queue = inputQueue({ send: async (id, data) => { sent.push(data); throw new Error('offline'); }, onError: e => errors.push(e.message) });
  await Promise.all([queue.write('one', 'a'), queue.write('one', 'b')]);
  assert.deepEqual(sent, ['a']);
  assert.deepEqual(errors, ['offline']);
});

test('input journal groups typing at Enter and omits secrets and full-screen input', () => {
  const records = [], journal = new InputJournal((type, detail) => records.push({ type, detail }));
  for (const char of 'echo abc\x7fd\r\n') journal.write(char);
  assert.deepEqual(records, [{ type: 'command', detail: 'echo abd' }]);
  for (const char of '654321\r') journal.write(char, true);
  journal.write('echo safe\r');
  assert.equal(records[1].detail, 'echo safe');
  journal.write('\x1b[A\r');
  assert.match(records[2].detail, /交互输入/);
  assert.equal(JSON.stringify(records).includes('654321'), false);
  journal.write('\x03');
  assert.equal(records.at(-1).detail, 'Ctrl+C');
});

test('local zsh has a real PTY: native Tab/history, size changes and Ctrl+C work', { timeout: 10000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-pty-test-'));
  fs.writeFileSync(path.join(dir, '.zshrc'), "PROMPT='TEST> '\nRPROMPT=''\nHISTFILE=/dev/null\nfunction fixture_unique_command() { print COMPLETION_OK; }\nbindkey -e\n");
  const manager = new SessionManager();
  t.after(() => { manager.stopAll(); fs.rmSync(dir, { recursive: true, force: true }); });
  const id = manager.start({ id: 'local-test', kind: 'shell', mode: 'local', shell: '/bin/zsh', cwd: dir, env: { ZDOTDIR: dir } }, { cols: 111, rows: 33 });
  const session = manager.get(id);
  const output = () => session.history.map(x => x.text).join('');
  await until(() => output().includes('TEST> '));
  manager.write(id, 'test -t 0 && test -t 1 && echo TTY_OK; stty size\r');
  await until(() => output().includes('\r\n33 111\r\n'));
  assert.match(output(), /\r\nTTY_OK\r\n/);
  manager.resize(id, 132, 42);
  manager.write(id, 'stty size\r');
  await until(() => output().includes('\r\n42 132\r\n'));
  manager.write(id, 'fixture_unique_\t');
  await until(() => output().includes('command'));
  manager.write(id, '\r');
  await until(() => output().includes('\r\nCOMPLETION_OK\r\n'));
  manager.write(id, '\x1b[A\r');
  await until(() => output().split('\r\nCOMPLETION_OK\r\n').length === 3);
  manager.write(id, 'sleep 30\r');
  await new Promise(resolve => setTimeout(resolve, 80));
  manager.write(id, '\x03');
  manager.write(id, 'echo INTERRUPT_OK\r');
  await until(() => output().includes('\r\nINTERRUPT_OK\r\n'));
  manager.write(id, 'exit\r');
  const result = await manager.waitForClose(id, 2000);
  assert.equal(result.failed, false);
});

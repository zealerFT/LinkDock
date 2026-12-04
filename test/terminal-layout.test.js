const assert = require('node:assert/strict');
const test = require('node:test');
const { createTerminalBuffer } = require('../src/terminal-buffer');
const { frames } = require('./fixtures/gateshell');
const flush = terminal => new Promise(resolve => terminal.write('', resolve));
const lines = terminal => Array.from({ length: terminal.rows }, (_, y) => terminal.buffer.active.getLine(terminal.buffer.active.baseY + y).translateToString(true));

test('GateShell redraws render a stable menu, colors and cursor instead of ANSI text', async t => {
  const { terminal } = createTerminalBuffer({ cols: 100, rows: 30 });
  t.after(() => terminal.dispose());
  const output = frames.join('');
  for (let i = 0; i < output.length; i += 7) terminal.write(output.slice(i, i + 7));
  await flush(terminal);
  const screen = lines(terminal);
  assert.equal(screen[1], '"     Quit: Use ":q<Enter>".');
  assert.equal(screen[11], '  [Search]');
  assert.equal(screen[12], '  No more instances');
  assert.equal(screen[23], '0/0, name-desc');
  assert.equal(screen.filter(x => x.includes('No more instances')).length, 1);
  assert.equal(screen.join('').includes('\x1b'), false);
  assert.equal(screen.join('').includes('Is getting'), false);
  assert.equal(terminal.buffer.active.getLine(0).getCell(0).getFgColor(), 6);
  assert.ok(terminal.buffer.active.getLine(22).getCell(0).isInverse());
  assert.equal(terminal.buffer.active.cursorX, 19);
  assert.equal(terminal.buffer.active.cursorY, 13);
});

test('screen snapshots restore alternate screen, cursor and modes after event-stream reconnect', async t => {
  const source = createTerminalBuffer({ cols: 100, rows: 30 });
  const target = createTerminalBuffer({ cols: 100, rows: 30 });
  t.after(() => { source.terminal.dispose(); target.terminal.dispose(); });
  source.terminal.write('shell history\r\n\x1b[?1049h\x1b[?1h\x1b[?2004h' + frames.join(''));
  await flush(source.terminal);
  target.terminal.write(source.serializer.serialize());
  await flush(target.terminal);
  assert.deepEqual(lines(target.terminal), lines(source.terminal));
  assert.equal(target.terminal.buffer.active.type, 'alternate');
  assert.equal(target.terminal.buffer.active.cursorX, 19);
  assert.equal(target.terminal.buffer.active.cursorY, 13);
  assert.equal(target.terminal.modes.applicationCursorKeysMode, true);
  assert.equal(target.terminal.modes.bracketedPasteMode, true);
  target.terminal.write('\x1b[?1049l');
  await flush(target.terminal);
  assert.ok(lines(target.terminal).some(line => line.includes('shell history')));
});

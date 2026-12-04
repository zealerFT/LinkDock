const { Terminal } = require('@xterm/headless');
const { SerializeAddon } = require('@xterm/addon-serialize');

function terminalSize(cols = 100, rows = 30) {
  if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 500 || rows < 1 || rows > 300) {
    throw new Error('终端尺寸无效');
  }
  return { cols, rows };
}

// Keep a bounded screen/scrollback for SSE reconnects. Replaying an arbitrary
// slice of raw ANSI chunks loses cursor state and corrupts full-screen apps.
function createTerminalBuffer(size) {
  const terminal = new Terminal({ ...size, allowProposedApi: true, scrollback: 3000 });
  const serializer = new SerializeAddon();
  terminal.loadAddon(serializer);
  return { terminal, serializer };
}

function terminalData(event) {
  const text = String(event.text || '');
  return ['system', 'error'].includes(event.stream) || event.type === 'error'
    ? text.replace(/\r?\n/g, '\r\n') : text;
}

// This is an input journal, not remote shell history. Never log individual
// keystrokes or pretend to reconstruct edits made by a remote line editor.
class InputJournal {
  constructor(record) { this.record = record; this.reset(); }
  reset() { this.line = []; this.hidden = false; this.edited = false; this.escape = ''; this.lastCR = false; }
  write(data, secret = false) {
    // xterm emits a single-line bracketed paste in one event. Its framing is
    // known, unlike cursor/history editing; multi-line/fragmented paste stays
    // conservative and is not reconstructed as a reusable command.
    if (/^\x1b\[200~[^\r\n\x1b]*\x1b\[201~$/.test(data)) data = data.slice(6, -6);
    for (const char of data) {
      if (secret) { this.hidden = true; this.line = []; }
      if (char === '\x03') { this.reset(); this.record('control', 'Ctrl+C'); continue; }
      if (char === '\r' || char === '\n') {
        if (char === '\n' && this.lastCR) { this.lastCR = false; continue; }
        if (!this.hidden) {
          const text = this.line.join('').trim();
          if (text || this.edited) this.record('command', this.edited ? '[交互输入：含补全、历史或光标操作，未记录命令文本]' : text);
        }
        this.reset(); this.lastCR = char === '\r';
        continue;
      }
      this.lastCR = false;
      if (this.hidden) continue;
      if (this.escape) {
        this.escape += char;
        if (/^\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[^\[O])$/.test(this.escape) || this.escape.length > 32) this.escape = '';
        continue;
      }
      if (char === '\x1b') { this.edited = true; this.escape = char; continue; }
      if (char === '\x7f' || char === '\b') { this.line.pop(); continue; }
      if (char === '\x15') { this.line = []; continue; }
      if (char < ' ') { this.edited = true; continue; }
      if (this.line.length < 8192) this.line.push(char);
      else this.edited = true;
    }
  }
}

module.exports = { createTerminalBuffer, terminalSize, terminalData, InputJournal };

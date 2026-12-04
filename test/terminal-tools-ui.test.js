const test = require('node:test');
const assert = require('node:assert/strict');
const { attach } = require('../public/terminal-tools');
const { isDark } = require('../public/appearance');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

class Element extends EventTarget {
  constructor(document) {
    super(); this.ownerDocument = document; this.children = []; this.dataset = {}; this.nodes = new Map(); this.clientWidth = 0;
    this.classes = new Set();
    this.classList = { add: x => this.classes.add(x), remove: x => this.classes.delete(x), contains: x => this.classes.has(x), toggle: (x, force) => force ? this.classes.add(x) : this.classes.delete(x) };
  }
  set className(value) { this.classes = new Set(value.split(' ')); }
  get className() { return [...this.classes].join(' '); }
  append(...items) { this.children.push(...items); }
  setAttribute() {}
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Element(this.ownerDocument)); return this.nodes.get(selector); }
  replaceChildren() { this.children = []; }
  focus() {}
  select() {}
  remove() {}
}

function fixture(t, fetch) {
  const document = { createElement: () => new Element(document) }, root = new Element(document), sent = [], listeners = {};
  const subscribe = name => fn => { listeners[name] = fn; return { dispose() {} }; };
  const terminal = { options: { theme: { background: '#111111', yellow: '#ffee33' } }, buffer: { active: { type: 'normal', getLine: () => null } },
    loadAddon() {}, onWriteParsed: subscribe('write'), onScroll: subscribe('scroll'), onResize: subscribe('resize'),
    attachCustomKeyEventHandler(fn) { this.key = fn; }, focus() {}, clearSelection() {}, getSelection: () => '', input(text) { sent.push(text); tools.input(text); } };
  const view = { requestAnimationFrame: fn => setTimeout(fn, 0), cancelAnimationFrame: clearTimeout, LinkDockAppearance: { isDark },
    SearchAddon: { SearchAddon: class { onDidChangeResults() { return { dispose() {} }; } clearDecorations() {} } } };
  const tools = attach({ terminal, element: root, view, recentCommands: fetch }); tools.enabled(true);
  const recent = root.children.find(e => e.className.includes('terminal-recent'));
  t.after(() => tools.dispose());
  return { tools, terminal, sent, recent, listeners };
}

test('late suggestions cannot reappear after deleting input, changing tabs, disabling input or switching to full screen', async t => {
  let resolve;
  const f = fixture(t, () => new Promise(done => { resolve = done; }));
  for (const invalidate of [() => f.tools.input('\x7f\x7f'), () => f.tools.hide(), () => f.tools.enabled(false), () => { f.terminal.buffer.active.type = 'alternate'; }]) {
    f.tools.enabled(true); f.terminal.buffer.active.type = 'normal'; f.tools.input('\x15ec'); f.tools.openRecent(); await tick();
    invalidate(); resolve([{ command: 'echo hello', sameProfile: true }]); await tick();
    assert.equal(f.recent.classList.contains('hidden'), true);
  }
});

test('accept appends only the suffix, never Enter; Tab and arrows stay native, passwords and raw controls are refused', async t => {
  const f = fixture(t, async () => [{ command: 'echo hello', sameProfile: true }, { command: 'echo invalid\r' }]);
  f.tools.input('ec'); f.tools.openRecent(); await tick();
  assert.equal(f.recent.children[1].children.length, 1);
  const key = (value, extra = {}) => f.terminal.key({ type: 'keydown', key: value, preventDefault() {}, ...extra });
  assert.equal(key('Tab'), true); assert.equal(key('ArrowUp'), true);
  assert.equal(key('ArrowRight', { altKey: true }), false);
  assert.deepEqual(f.sent, ['ho hello']);
  assert.equal(f.recent.classList.contains('hidden'), true);
  f.tools.input('\x15ec'); f.tools.openRecent(); await tick();
  f.terminal.buffer.active.getLine = () => ({ translateToString: () => 'Password: ' });
  // Parsing a password prompt invalidates the input before any response arrives.
  f.listeners.write();
  assert.equal(f.recent.classList.contains('hidden'), true);
});

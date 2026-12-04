const assert = require('node:assert/strict');
const test = require('node:test');
const { bindSelectionToolbar, toolbarPosition } = require('../public/ai-context');

class Element extends EventTarget {
  constructor() {
    super();
    this.children = [];
    const classes = new Set();
    this.classList = { add: x => classes.add(x), remove: x => classes.delete(x), contains: x => classes.has(x) };
    this.style = {};
    this.focusCount = 0;
  }
  contains(node) { return node === this || this.children.some(child => child === node || child.contains?.(node)); }
  getBoundingClientRect() { return { left: 20, right: 480, top: 40, bottom: 260, width: 460 }; }
  querySelectorAll(selector) {
    if (selector === '[data-ai-sensitive]') return this.children.flatMap(child => [...(child.sensitive ? [child] : []), ...(child.querySelectorAll?.(selector) || [])]);
    return this.children.filter(child => !child.disabled);
  }
  querySelector() { return this.querySelectorAll()[0]; }
  focus() { this.focusCount += 1; }
  closest(selector) {
    if (selector.includes('[data-terminal-action]') && this.dataset?.terminalAction) return this;
    if (selector.includes('[data-ai-sensitive]') && this.sensitive) return this;
    if (selector.includes('.hidden') && this.classList.contains('hidden')) return this;
    if (selector.includes('.audit-list') && this.scrollRegion) return this;
    if (selector === 'button, select' && ['BUTTON', 'SELECT'].includes(this.tagName)) return this;
    return this.parentElement?.closest(selector) || null;
  }
}

function fire(target, type, fields = {}) {
  const event = new Event(type, { cancelable: true });
  for (const [key, value] of Object.entries(fields)) Object.defineProperty(event, key, { value });
  target.dispatchEvent(event);
  return event;
}

const settle = () => new Promise(resolve => setTimeout(resolve, 45));

function fixture(globalSelection = false, terminalSelection) {
  const view = new EventTarget(), document = new EventTarget();
  const output = new Element(), input = new Element(), toolbar = new Element();
  const textNode = { nodeType: 3, parentElement: output };
  output.children = [textNode];
  input.value = 'kubectl get pods -n prod';
  input.selectionStart = 0;
  input.selectionEnd = 0;
  document.activeElement = output;
  toolbar.offsetWidth = 220;
  toolbar.offsetHeight = 42;
  toolbar.classList.add('hidden');
  const ask = new Element(), copy = new Element();
  ask.tagName = copy.tagName = 'BUTTON';
  ask.dataset = { terminalAction: 'ai' };
  copy.dataset = { terminalAction: 'copy' };
  for (const button of [ask, copy]) button.focus = () => { button.focusCount += 1; document.activeElement = button; };
  toolbar.children = [ask, copy];
  const body = new Element(), audit = new Element(), aiMessage = new Element(), textarea = new Element(), secret = new Element();
  audit.scrollRegion = true;
  const auditNode = { nodeType: 3, parentElement: audit }, aiNode = { nodeType: 3, parentElement: aiMessage };
  audit.children = [auditNode]; aiMessage.children = [aiNode];
  textarea.tagName = 'TEXTAREA'; textarea.value = '编辑器里选中的问题'; textarea.selectionStart = 0; textarea.selectionEnd = 5;
  secret.tagName = 'INPUT'; secret.type = 'password'; secret.sensitive = true; secret.value = 'must-not-send'; secret.selectionStart = 0; secret.selectionEnd = 13;
  body.children = [output, input, audit, aiMessage, textarea, secret];
  let text = '', visible = true, rangeNode = textNode, intersectsSecret = false;
  const selection = {
    get isCollapsed() { return !text; }, rangeCount: 1,
    toString: () => text,
    getRangeAt: () => ({ startContainer: rangeNode, endContainer: rangeNode, intersectsNode: node => intersectsSecret && node === secret, getClientRects: () => visible ? [{ left: 50, right: 170, width: 120, top: 95, bottom: 115 }] : [] }),
  };
  Object.assign(view, { document, getSelection: () => selection, innerWidth: 500, innerHeight: 300, setTimeout, clearTimeout });
  const actions = [];
  const controller = bindSelectionToolbar({ view, output, input, root: globalSelection ? body : output, toolbar, terminalSelection, onAction: (action, selected) => { actions.push({ action, selected }); controller.hide(); } });
  return { view, document, output, input, toolbar, textNode, ask, copy, actions, body, auditNode, aiNode, textarea, secret, setSource: node => { rangeNode = node; }, setIntersectsSecret: value => { intersectsSecret = value; }, setText: value => { text = value; }, setVisible: value => { visible = value; } };
}

test('mouse selection opens tools on release without focus stealing or a right click', async () => {
  const f = fixture();
  fire(f.document, 'pointerdown', { target: f.textNode, button: 0 });
  f.setText('选中的错误日志');
  fire(f.document, 'selectionchange');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), true);
  fire(f.document, 'pointerup');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  assert.equal(f.ask.focusCount, 0);
  assert.equal(f.copy.focusCount, 0);
  const down = fire(f.document, 'pointerdown', { target: f.ask, button: 0 });
  assert.equal(down.defaultPrevented, true);
  f.setText(''); // The click still uses the captured selection.
  fire(f.toolbar, 'click', { target: f.ask });
  assert.deepEqual(f.actions, [{ action: 'ai', selected: '选中的错误日志' }]);
  assert.equal(f.toolbar.classList.contains('hidden'), true);
});

test('terminal canvas selection exposes the same AI/copy toolbar without a DOM text range', async () => {
  let selected = null;
  const f = fixture(true, () => selected);
  f.document.activeElement = f.input;
  f.input.sensitive = true; // xterm uses a hidden helper textarea.
  fire(f.document, 'pointerdown', { target: f.textNode, button: 0 });
  selected = { text: '  No more instances', rect: { left: 50, width: 120, top: 95, bottom: 115 } };
  fire(f.document, 'pointerup');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  fire(f.toolbar, 'click', { target: f.ask });
  assert.deepEqual(f.actions, [{ action: 'ai', selected: '  No more instances' }]);
});

test('command input selection exposes copy for just the selected substring', async () => {
  const f = fixture();
  f.setText('old output selection');
  f.document.activeElement = f.input;
  fire(f.document, 'pointerdown', { target: f.input, button: 0 });
  f.input.selectionStart = 8;
  f.input.selectionEnd = 16;
  fire(f.input, 'select');
  fire(f.document, 'pointerup');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  fire(f.toolbar, 'click', { target: f.copy });
  assert.deepEqual(f.actions, [{ action: 'copy', selected: 'get pods' }]);
});

test('the optional context menu stays usable after keyboard focus enters its buttons', async () => {
  const f = fixture();
  f.document.activeElement = f.input;
  f.input.selectionStart = 8;
  f.input.selectionEnd = 16;
  fire(f.input, 'contextmenu');
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  assert.equal(f.document.activeElement, f.ask);
  fire(f.document, 'selectionchange');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  fire(f.toolbar, 'click', { target: f.ask });
  assert.deepEqual(f.actions, [{ action: 'ai', selected: 'get pods' }]);
});

test('keyboard selection works; Escape, scrolling and outside clicks dismiss the tools', async () => {
  const f = fixture();
  for (const dismiss of [() => fire(f.view, 'keydown', { key: 'Escape' }), () => fire(f.output, 'scroll'), () => fire(f.document, 'pointerdown', { target: new Element(), button: 0 })]) {
    f.setText('keyboard selection');
    fire(f.output, 'keyup', { key: 'ArrowRight', shiftKey: true });
    await settle();
    assert.equal(f.toolbar.classList.contains('hidden'), false);
    dismiss();
    fire(f.document, 'selectionchange');
    await settle();
    assert.equal(f.toolbar.classList.contains('hidden'), true);
  }
  f.setText('offscreen');
  f.setVisible(false);
  fire(f.document, 'selectionchange');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), true);
});

test('selection tools stay within the viewport and prefer above the selection', () => {
  const viewport = { width: 300, height: 200 };
  const normal = toolbarPosition({ left: 120, width: 20, top: 120, bottom: 140 }, 190, 42, viewport);
  assert.equal(normal.top, 70);
  for (const rect of [{ left: 0, width: 2, top: 0, bottom: 18 }, { left: 295, width: 5, top: 190, bottom: 200 }]) {
    const position = toolbarPosition(rect, 190, 42, viewport);
    assert.ok(position.left >= 8 && position.left + 190 <= 292);
    assert.ok(position.top >= 8 && position.top + 42 <= 192);
  }
});

test('global selections include audit records and AI replies and preserve selected whitespace', async () => {
  const f = fixture(true);
  for (const node of [f.auditNode, f.aiNode]) {
    f.setSource(node);
    fire(f.document, 'pointerdown', { target: node, button: 0 });
    f.setText(' 选中的操作记录\n  保留缩进 ');
    fire(f.document, 'selectionchange'); fire(f.document, 'pointerup');
    await settle();
    assert.equal(f.toolbar.classList.contains('hidden'), false);
    fire(f.toolbar, 'click', { target: f.ask });
  }
  assert.deepEqual(f.actions, [{ action: 'ai', selected: ' 选中的操作记录\n  保留缩进 ' }, { action: 'ai', selected: ' 选中的操作记录\n  保留缩进 ' }]);
});

test('ordinary textareas expose their selection, while passwords and sensitive ranges do not', async () => {
  const f = fixture(true);
  f.document.activeElement = f.textarea;
  fire(f.document, 'select', { target: f.textarea });
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), false);
  fire(f.toolbar, 'click', { target: f.copy });
  assert.deepEqual(f.actions, [{ action: 'copy', selected: f.textarea.value.slice(0, 5) }]);
  f.document.activeElement = f.secret;
  fire(f.document, 'select', { target: f.secret });
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), true);
  f.document.activeElement = f.body;
  f.setText('selection spanning a sensitive region'); f.setSource(f.auditNode); f.setIntersectsSecret(true);
  fire(f.document, 'selectionchange');
  await settle();
  assert.equal(f.toolbar.classList.contains('hidden'), true);
  assert.equal(f.actions.length, 1);
});

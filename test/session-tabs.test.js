const assert = require('node:assert/strict');
const test = require('node:test');
const { create, presentation, notice } = require('../public/session-tabs');
const { inputQueue } = require('../public/terminal');

const tick = () => new Promise(resolve => setImmediate(resolve));

test('compact toolbar notices distinguish a lost data channel, a closed session and input locks', () => {
  assert.equal(notice(null), null);
  assert.equal(notice({ status: 'connected', sessionId: 'a' }), null);
  const lost = notice({ status: 'connected', sessionId: 'a', transportLost: true });
  assert.equal(lost.reconnect, true);
  assert.match(lost.text, /数据通道中断/);
  assert.match(lost.text, /无法确认远端/);
  const closed = notice({ status: 'closed', failureReason: '心跳连续 3 次无响应', agentHeld: true });
  assert.match(closed.text, /心跳连续 3 次无响应/);
  assert.equal(closed.reconnect, true);
  assert.equal(closed.action, undefined);
  assert.equal(notice({ status: 'connected', agentHeld: true }).action, 'agent');
  assert.equal(notice({ status: 'connecting', authChallenge: { id: 'otp' } }).action, 'auth');
  assert.equal(notice({ status: 'closed', reconnecting: true }).reconnect, undefined);
  assert.equal(notice({ status: 'closed', stopping: true }).reconnect, undefined);
});
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

function fixture(t, request, revokeAgent) {
  const calls = [], feeds = [], changes = [], views = new Map();
  let sequence = 0;
  const manager = create({
    inputQueue,
    revokeAgent,
    onChange: tab => changes.push({ status: tab?.status, opening: Boolean(tab?.opening) }),
    api: async (url, options) => {
      const call = { url, method: options.method, body: options.body && JSON.parse(options.body) };
      calls.push(call);
      const response = request?.(call, options);
      if (response !== undefined) return response;
      return url === '/api/sessions' ? { sessionId: `session-${++sequence}`, session: { status: 'connecting' } } : {};
    },
    createTerminal: (tab, handlers) => {
      const view = { output: '', restores: 0, resets: 0, disposed: false, ...handlers,
        setEnabled(value) { this.enabled = value; }, setVisible(value) { this.visible = value; },
        focus() { this.focused = true; }, size: () => ({ cols: 120, rows: 36 }),
        write(data) { this.output += data; }, reset() { this.resets++; this.output = ''; },
        restore(data) { this.restores++; this.output = data.screen; }, dispose() { this.disposed = true; },
      };
      views.set(tab.tabId, view); return view;
    },
    createEventSource: url => {
      const listeners = new Map();
      const feed = { url, closed: false,
        close() { this.closed = true; }, addEventListener(type, fn) { listeners.set(type, fn); },
        emit(type, payload) { listeners.get(type)({ data: payload && JSON.stringify(payload) }); },
      };
      feeds.push(feed); return feed;
    },
  });
  t.after(() => manager.dispose());
  const open = async id => { const tab = await manager.connect({ id, name: id }); await tick(); return tab; };
  const emit = (tab, type, extra = {}) => feeds.at(-1).emit(type, { sessionId: tab.sessionId, ...extra });
  const ready = tab => emit(tab, 'snapshot', { screen: `${tab.name}> `, seq: 1, cols: 120, rows: 36, status: 'connected' });
  return { manager, calls, feeds, views, changes, open, emit, ready };
}

test('reordering preserves PTYs, active tab, input and neighbor selection when a reordered tab closes', async t => {
  const f = fixture(t), a = await f.open('A'), b = await f.open('B'), c = await f.open('C');
  [a, b, c].forEach(f.ready);
  const calls = f.calls.length;
  f.manager.move(c.tabId, a.tabId);
  assert.deepEqual([...f.manager.tabs.keys()], [c.tabId, a.tabId, b.tabId]);
  assert.equal(f.manager.active, c); assert.equal(f.calls.length, calls);
  c.terminal.onData('echo still-C\r'); await tick();
  assert.equal(f.calls.at(-1).url, `/api/sessions/${c.sessionId}`);
  f.manager.move(c.tabId, b.tabId, true);
  await f.manager.close(c.tabId);
  assert.equal(f.manager.active, b); assert.equal(a.terminal.disposed, false);
});

test('double-click reopen acts only on a closed tab and coalesces repeated requests', async t => {
  const f = fixture(t), a = await f.open('A'); f.ready(a);
  const profile = { id: 'A', name: 'A' }, first = a.sessionId;
  await f.manager.reopen(profile, a.tabId);
  assert.equal(a.sessionId, first);
  f.emit(a, 'status', { status: 'closed' });
  await Promise.all([f.manager.reopen(profile, a.tabId), f.manager.reopen(profile, a.tabId)]);
  assert.notEqual(a.sessionId, first); assert.equal(f.manager.tabs.size, 1);
  assert.equal(f.calls.filter(call => call.url === '/api/sessions').length, 2);
});

test('Agent review locks one tab, keeps other tabs usable, and closing a disconnected tab revokes its grant', async t => {
  const revoked = [], f = fixture(t, undefined, async id => revoked.push(id));
  const a = await f.open('same'), b = await f.open('same'); f.ready(a); f.ready(b);
  const aId = a.sessionId;
  f.manager.setAgentHeld(a.tabId, true);
  assert.equal(a.terminal.enabled, false); assert.equal(b.terminal.enabled, true);
  a.terminal.onData('must-not-send\r'); b.terminal.onData('allowed\r'); await tick();
  assert.deepEqual(f.calls.filter(c => c.body?.data).map(c => c.body.data), ['allowed\r']);
  f.emit(a, 'status', { status: 'closed', reason: 'network lost' });
  assert.equal(a.lastSessionId, aId);
  await f.manager.close(a.tabId);
  assert.deepEqual(revoked, [aId]); assert.equal(b.terminal.enabled, true);
});

test('approved Agent reconnect is adopted in the original tab without a second connection, and a closed-tab result is stopped', async t => {
  const revoked = [], f = fixture(t, undefined, async id => revoked.push(id));
  const tab = await f.open('A'); f.ready(tab); const first = tab.sessionId;
  f.emit(tab, 'status', { status: 'closed' }); await tick();
  await f.manager.adoptConnection(tab.tabId, { sessionId: 'agent-new-session', session: { status: 'connected' } }); await tick();
  f.ready(tab);
  assert.equal(f.manager.tabs.size, 1); assert.equal(tab.sessionId, 'agent-new-session');
  assert.equal(f.calls.filter(c => c.url === '/api/sessions').length, 1);
  await f.manager.close(tab.tabId);
  assert.deepEqual(revoked, [first, 'agent-new-session']);
  await assert.rejects(f.manager.adoptConnection(tab.tabId, { sessionId: 'late-agent-session' }), /原标签已关闭/);
  assert.ok(f.calls.some(c => c.method === 'DELETE' && c.url.endsWith('/late-agent-session')));
});

test('switching tabs preserves terminal state, background output and independent raw input queues', async t => {
  const f = fixture(t);
  const a = await f.open('A'); f.ready(a);
  a.terminal.onData('echo A\r');
  const b = await f.open('B'); f.ready(b);
  b.terminal.onData('echo B\r');
  f.emit(a, 'output', { seq: 2, data: 'A background\r\n' });
  f.emit(b, 'output', { seq: 2, data: 'B output\r\n' });
  f.manager.select(a.tabId); await tick();
  assert.equal(a.terminal.output, 'A> A background\r\n');
  assert.equal(b.terminal.output, 'B> B output\r\n');
  assert.equal(a.terminal.visible, true); assert.equal(b.terminal.visible, false);
  assert.equal(a.terminal.resets, 1); assert.equal(b.terminal.resets, 1);
  assert.deepEqual(f.calls.filter(c => c.body?.data).map(c => [c.url, c.body.data]), [
    [`/api/sessions/${a.sessionId}`, 'echo A\r'], [`/api/sessions/${b.sessionId}`, 'echo B\r'],
  ]);
  assert.equal(f.calls.filter(c => c.method === 'DELETE').length, 0);
  f.manager.select(b.tabId);
  f.manager.select(a.tabId);
  assert.equal(f.calls.filter(c => c.url === '/api/sessions').length, 2);
});

test('closing an inactive or active tab disconnects only that session and selects a neighbor', async t => {
  const f = fixture(t);
  const a = await f.open('A'), b = await f.open('B'), c = await f.open('C');
  [a, b, c].forEach(f.ready);
  const aId = a.sessionId, cId = c.sessionId;
  await f.manager.close(a.tabId);
  assert.equal(f.manager.active, c); assert.equal(a.terminal.disposed, true);
  await f.manager.close(c.tabId);
  assert.equal(f.manager.active, b); assert.equal(b.terminal.enabled, true);
  assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.url), [`/api/sessions/${aId}`, `/api/sessions/${cId}`]);
  assert.equal(b.terminal.disposed, false);
});

test('closing a pending connection cleans up its late response without touching a newer tab', async t => {
  const pending = deferred();
  let pendingOnce = true;
  const f = fixture(t, c => {
    if (c.url === '/api/sessions' && pendingOnce) { pendingOnce = false; return pending.promise; }
  });
  const opening = f.manager.connect({ id: 'A', name: 'A' });
  const closedId = f.manager.active.tabId;
  await f.manager.close(closedId);
  const b = await f.open('A'); f.ready(b);
  pending.resolve({ sessionId: 'late-session' }); await opening;
  assert.equal(f.manager.active, b);
  assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.url), ['/api/sessions/late-session']);
  assert.equal(f.manager.tabs.has(closedId), false);
});

test('many tabs use one event stream and stale snapshots cannot reset a preserved terminal', async t => {
  const f = fixture(t), opened = [];
  for (let i = 0; i < 9; i++) { const tab = await f.open(`tab${i}`); f.ready(tab); opened.push(tab); }
  assert.equal(f.feeds.filter(feed => !feed.closed).length, 1);
  assert.equal(new URL(f.feeds.at(-1).url, 'http://localhost').searchParams.get('ids').split(',').length, 9);
  const a = opened[0];
  f.emit(a, 'output', { seq: 2, data: 'kept' });
  f.emit(a, 'snapshot', { screen: 'incorrect old screen', seq: 2, status: 'connected' });
  assert.equal(a.terminal.output, 'tab0> kept'); assert.equal(a.terminal.restores, 1);
  f.feeds[0].emit('output', { sessionId: a.sessionId, seq: 50, data: 'stale feed' });
  assert.equal(a.terminal.output.includes('stale feed'), false);
  f.feeds.at(-1).emit('error');
  assert.equal(a.terminal.enabled, false);
  assert.equal(presentation(a).label, '连接中断');
  assert.notEqual(presentation(a).dot, 'connected');
  assert.equal(f.manager.hasConnected(a.profileId), false);
  f.emit(a, 'snapshot', { screen: 'recovered', seq: 3, status: 'connected' });
  assert.equal(a.terminal.output, 'recovered'); assert.equal(a.terminal.enabled, true);
  assert.equal(presentation(a).label, '已连接');
});

test('heartbeats keep a quiet terminal usable; a silently stalled stream loses connected state and recovers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = fixture(t), a = await f.open('A'), b = await f.open('B');
  [a, b].forEach(f.ready);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(15_000);
    f.feeds.at(-1).emit('heartbeat', { at: Date.now() });
    await tick();
  }
  assert.equal(a.terminal.enabled, true);
  const oldFeed = f.feeds.at(-1), oldId = a.sessionId;
  t.mock.timers.tick(45_001); await tick();
  assert.equal(oldFeed.closed, true);
  assert.equal(a.terminal.enabled, false);
  assert.equal(presentation(a).label, '连接中断');
  assert.equal(b.transportLost, true);
  assert.equal(a.sessionId, oldId, 'stream recovery must preserve the SSH session');
  f.emit(a, 'snapshot', { screen: 'kept history', seq: 2, status: 'closed', reason: 'server exited' });
  f.ready(b);
  assert.equal(a.sessionId, null);
  assert.equal(a.transportLost, false);
  assert.equal(presentation(a).label, '已断开');
  assert.equal(b.terminal.enabled, true);
});

test('reconnect replaces a stale session in its existing tab once, without replaying input or affecting other tabs', async t => {
  const writing = deferred();
  const f = fixture(t, c => c.body?.data === 'pending' ? writing.promise : undefined);
  const a = await f.open('A'), b = await f.open('A'); [a, b].forEach(f.ready);
  const oldId = a.sessionId, bId = b.sessionId, oldFeed = f.feeds.at(-1);
  a.terminal.onData('pending'); await tick();
  a.terminal.onData('must-not-replay');
  oldFeed.emit('error');
  await Promise.all([f.manager.reconnect({ id: 'A', name: 'A' }, a.tabId), f.manager.reconnect({ id: 'A', name: 'A' }, a.tabId)]);
  await tick(); [a, b].forEach(f.ready);
  writing.resolve({}); await tick();
  oldFeed.emit('status', { sessionId: oldId, status: 'closed' });
  assert.notEqual(a.sessionId, oldId);
  assert.equal(b.sessionId, bId);
  assert.equal(a.terminal.enabled, true);
  assert.equal(b.terminal.enabled, true);
  assert.equal(f.manager.tabs.size, 2);
  assert.equal(f.manager.active, a);
  assert.equal(f.calls.filter(c => c.url === '/api/sessions').length, 3);
  assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.url), [`/api/sessions/${oldId}`]);
  assert.equal(f.calls.some(c => c.body?.data === 'must-not-replay'), false);
});

test('a stalled disconnect times out and releases reconnect controls so retry can succeed', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let stalled = true;
  const f = fixture(t, (c, options) => {
    if (stalled && c.method === 'DELETE') return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  const a = await f.open('A'); f.ready(a);
  const id = a.sessionId;
  const attempt = assert.rejects(f.manager.reconnect({ id: 'A', name: 'A' }, a.tabId), /响应超时/);
  t.mock.timers.tick(10_001); await attempt;
  assert.equal(a.stopping, null);
  assert.equal(a.reconnecting, null);
  assert.equal(a.sessionId, id);
  assert.equal(presentation(a).label, '连接中断');
  assert.equal(f.calls.filter(c => c.url === '/api/sessions').length, 1);
  stalled = false;
  await f.manager.reconnect({ id: 'A', name: 'A' }, a.tabId);
  await tick(); f.ready(a);
  assert.notEqual(a.sessionId, id);
  assert.equal(a.terminal.enabled, true);
});

test('failed startup publishes the released busy state and can be retried in the same tab', async t => {
  let offline = true;
  const f = fixture(t, c => c.url === '/api/sessions' && offline ? Promise.reject(new Error('service unavailable')) : undefined);
  const a = await f.open('A');
  assert.equal(a.opening, null);
  assert.deepEqual(f.changes.at(-1), { status: 'closed', opening: false });
  assert.equal(presentation(a).label, '已断开');
  offline = false;
  await f.manager.reconnect({ id: 'A', name: 'A' }, a.tabId);
  await tick(); f.ready(a);
  assert.equal(f.manager.tabs.size, 1);
  assert.equal(a.terminal.enabled, true);
});

test('authentication replies stay bound to their session and challenge across tab switches', async t => {
  const reply = deferred();
  const f = fixture(t, c => c.url.endsWith('/auth') ? reply.promise : undefined);
  const a = await f.open('A'), b = await f.open('A');
  f.emit(a, 'auth', { challenge: { id: 'A-code', kind: 'challenge' } });
  f.manager.select(a.tabId);
  const submitting = f.manager.authenticate(a, '123456');
  f.manager.select(b.tabId);
  f.emit(b, 'auth', { challenge: { id: 'B-code', kind: 'challenge' } });
  f.emit(a, 'auth', { challenge: { id: 'A-next-code', kind: 'challenge' } });
  reply.resolve({}); await submitting;
  assert.equal(f.manager.active, b);
  assert.equal(a.authChallenge.id, 'A-next-code'); assert.equal(b.authChallenge.id, 'B-code');
  assert.deepEqual(f.calls.find(c => c.url.endsWith('/auth')), { url: `/api/sessions/${a.sessionId}/auth`, method: 'POST', body: { challengeId: 'A-code', data: '123456' } });
});

test('a naturally closed tab keeps its output and reconnects in place without disturbing other sessions', async t => {
  const f = fixture(t);
  const a = await f.open('A'), b = await f.open('A'); [a, b].forEach(f.ready);
  const oldId = a.sessionId, bId = b.sessionId;
  f.emit(a, 'status', { status: 'closed' });
  assert.equal(a.terminal.output, 'A> '); assert.equal(a.terminal.enabled, false);
  const reopened = await f.manager.connect({ id: 'A', name: 'A' }, { tabId: a.tabId });
  await tick(); f.ready(reopened);
  assert.equal(reopened, a); assert.notEqual(a.sessionId, oldId);
  assert.equal(b.sessionId, bId); assert.equal(b.terminal.resets, 1);
});

test('opening the same profile creates independent numbered sessions instead of selecting the existing tab', async t => {
  const f = fixture(t);
  const profile = { id: 'same-profile', name: '同一台机器' };
  const first = await f.manager.connect(profile);
  await tick();
  f.ready(first);
  const second = await f.manager.connect(profile);
  await tick();
  f.ready(second);
  assert.notEqual(first.tabId, second.tabId);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(f.manager.tabs.size, 2);
  assert.equal(f.manager.active, second);
  assert.equal(first.title, '同一台机器 · 1');
  assert.equal(second.title, '同一台机器 · 2');
  assert.notEqual(first.terminal, second.terminal);

  first.terminal.onData('echo FIRST\r');
  second.terminal.onData('echo SECOND\r');
  f.emit(first, 'output', { seq: 2, data: 'FIRST result\r\n' });
  f.emit(second, 'output', { seq: 2, data: 'SECOND result\r\n' });
  f.manager.select(first.tabId);
  await tick();
  assert.equal(first.terminal.visible, true);
  assert.equal(second.terminal.visible, false);
  assert.match(first.terminal.output, /FIRST result/);
  assert.match(second.terminal.output, /SECOND result/);
  assert.deepEqual(f.calls.filter(c => c.url === '/api/sessions').map(c => c.body.profileId), ['same-profile', 'same-profile']);
  assert.deepEqual(f.calls.filter(c => c.body?.data).map(c => [c.url, c.body.data]), [
    [`/api/sessions/${first.sessionId}`, 'echo FIRST\r'], [`/api/sessions/${second.sessionId}`, 'echo SECOND\r'],
  ]);
  const secondId = second.sessionId;
  await f.manager.close(second.tabId);
  assert.equal(f.manager.active, first);
  assert.equal(first.terminal.disposed, false);
  assert.equal(second.terminal.disposed, true);
  assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.url), [`/api/sessions/${secondId}`]);
  const third = await f.manager.connect(profile);
  assert.equal(third.title, '同一台机器 · 3'); // Remaining tabs never get renumbered.
});

test('profile selection preserves the chosen instance and deleting a profile closes all its tabs only', async t => {
  const f = fixture(t);
  const first = await f.open('A'), second = await f.open('A'), other = await f.open('B');
  [first, second, other].forEach(f.ready);
  f.manager.select(first.tabId);
  f.manager.selectProfile('A');
  assert.equal(f.manager.active, first);
  const firstId = first.sessionId, secondId = second.sessionId;
  await f.manager.closeProfile('A');
  assert.equal(f.manager.active, other);
  assert.equal(f.manager.profileTabs('A').length, 0);
  assert.equal(other.terminal.disposed, false);
  assert.deepEqual(f.calls.filter(c => c.method === 'DELETE').map(c => c.url), [`/api/sessions/${firstId}`, `/api/sessions/${secondId}`]);
});

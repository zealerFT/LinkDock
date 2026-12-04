const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const tick = () => new Promise(resolve => setImmediate(resolve));

class Element {
  constructor() { this.children = []; this.nodes = new Map(); this.dataset = {}; this.events = new Map(); this.classList = { toggle() {} }; }
  querySelector(selector) { if (!this.nodes.has(selector)) this.nodes.set(selector, new Element()); return this.nodes.get(selector); }
  appendChild(node) { node.parent = this; this.children.push(node); }
  remove() { this.parent.children = this.parent.children.filter(node => node !== this); }
  addEventListener(name, handler) { this.events.set(name, handler); }
  setAttribute() {}
  removeAttribute() {}
}
function fixture(api, fetch) {
  const root = new Element(), feeds = [], errors = [];
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/transfer-queue.js'), 'utf8'), {
    window, document: { querySelector: selector => root.querySelector(selector), createElement: () => new Element() },
    EventSource: class { constructor(url) { this.url = url; this.listeners = {}; feeds.push(this); } addEventListener(name, handler) { this.listeners[name] = handler; } },
    requestAnimationFrame: fn => setImmediate(fn), crypto, AbortController, fetch, confirm: () => true,
  });
  const queue = window.LinkDockTransferQueue.create({ api, openModal() {}, toast: value => errors.push(value) });
  return { queue, root, feeds, errors, rows: () => root.querySelector('#transferQueueList').children };
}

test('a queued browser file cancels locally while another file uploads; later batches retain their selected session and directory', async () => {
  let release; const pending = new Promise(resolve => { release = resolve; }); const calls = [];
  const f = fixture(async (url, options) => { calls.push({ url, ...options }); return { id: `server-${calls.length}`, ...JSON.parse(options.body), status: 'pending', sent: 0, percent: 0 }; }, async () => { await pending; return { ok: true, json: async () => ({ id: 'server-1', status: 'completed', sent: 1, percent: 100 }) }; });
  f.queue.configure({ maxConcurrent: 1 });
  const target = { sessionId: 'A', name: 'machine-A', directory: '/first' };
  f.queue.enqueue([{ name: 'one', size: 1 }], target); await tick();
  target.sessionId = 'B'; target.directory = '/second';
  f.queue.enqueue([{ name: 'two', size: 2 }], target); await tick();
  assert.equal(f.rows().length, 2); f.rows()[1].querySelector('button').events.get('click')(); await tick();
  assert.match(f.rows()[1].querySelector('.transfer-job-heading span').textContent, /已取消/);
  assert.equal(calls.length, 1); assert.equal(JSON.parse(calls[0].body).sessionId, 'A');
  assert.equal(JSON.parse(calls[0].body).remotePath, '/first'); assert.deepEqual(f.errors, []);
  release(); await tick(); await tick();
  assert.equal(calls.length, 1, 'cancelled file is never created on the server');
  f.queue.enqueue([{ name: 'three', size: 1 }], target); await tick();
  assert.equal(JSON.parse(calls[1].body).sessionId, 'B'); assert.equal(JSON.parse(calls[1].body).remotePath, '/second');
  assert.equal(f.feeds.length, 1, 'all jobs share one progress connection');
});

test('a failed metadata request is visible and does not block the next file; delayed responses cannot regress a completed job', async () => {
  let calls = 0;
  const f = fixture(async () => { if (++calls === 1) throw new Error('目录不存在'); return { id: 'good', status: 'pending' }; }, async () => ({ ok: true, json: async () => ({ id: 'good', status: 'completed', percent: 100, sent: 1 }) }));
  f.queue.configure({ maxConcurrent: 1 });
  f.queue.enqueue([{ name: 'bad', size: 1 }, { name: 'good', size: 1 }], { sessionId: 'A', name: 'A', directory: '/target' });
  await tick(); await tick();
  assert.equal(calls, 2); assert.match(f.rows()[0].querySelector('.transfer-job-detail').textContent, /目录不存在/);
  f.queue.add({ id: 'good', status: 'queued', percent: 0, sent: 0 }); await tick();
  assert.match(f.rows().find(row => row.dataset.jobId === 'good').querySelector('.transfer-job-heading span').textContent, /已完成/);
});

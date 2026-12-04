const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { chat } = require('../src/ai');
const { createParser, readReply } = require('../public/ai-stream');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

const frame = (data, event = 'message') => `event: ${event}\r\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\r\n\r\n`;

async function service(t, handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, body: JSON.parse(raw) });
    handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests };
}

const options = { provider: 'deepseek', model: 'fixture-model', apiKey: 'fixture-stream-key', messages: [{ role: 'user', content: '测试' }] };

test('OpenAI chunks reach the caller before the provider completes the response', { timeout: 4000 }, async t => {
  const first = deferred();
  let upstream;
  const fixture = await service(t, (req, res) => {
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ choices: [{ delta: { reasoning_content: 'private-reasoning' } }] }));
    res.write(frame({ choices: [{ delta: { content: '第一段中文' } }] }));
  });
  const chunks = [];
  const result = chat({ ...options, baseUrl: fixture.baseUrl }, { onDelta: text => { chunks.push(text); first.resolve(); } });
  await first.promise;
  assert.equal(upstream.writableEnded, false);
  assert.deepEqual(chunks, ['第一段中文']);
  assert.equal(fixture.requests[0].body.stream, true);
  upstream.end(frame({ choices: [{ delta: { content: '第二段' }, finish_reason: 'stop' }] }) + frame('[DONE]'));
  assert.equal((await result).text, '第一段中文第二段');
});

test('Claude gateway streams only text blocks and uses the saved model', async t => {
  const fixture = await service(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end([
      { type: 'message_start', message: { content: [] } },
      { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'private' } },
      { type: 'content_block_start', content_block: { type: 'text', text: '开始' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: '回复' } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ].map(value => frame(value, value.type)).join(''));
  });
  const chunks = [];
  const result = await chat({ ...options, baseUrl: fixture.baseUrl + '/claudecode' }, { onDelta: text => chunks.push(text) });
  assert.equal(result.text, '开始回复');
  assert.deepEqual(chunks, ['开始', '回复']);
  assert.equal(fixture.requests[0].body.stream, true);
  assert.equal(fixture.requests[0].body.model, 'fixture-model');
  assert.equal(fixture.requests[0].url, '/v1/claudecode/v1/messages');
});

test('Gemini uses streamGenerateContent with SSE and excludes thought parts', async t => {
  const fixture = await service(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ candidates: [{ content: { parts: [{ thought: true, text: 'private' }, { text: '正文' }] } }] }) + frame({ candidates: [{ finishReason: 'STOP' }] }));
  });
  const chunks = [];
  const result = await chat({ ...options, provider: 'gemini', baseUrl: fixture.baseUrl }, { onDelta: text => chunks.push(text) });
  assert.equal(result.text, '正文');
  assert.deepEqual(chunks, ['正文']);
  assert.equal(fixture.requests[0].url, '/v1/models/fixture-model:streamGenerateContent?alt=sse');
});

test('a gateway returning JSON for a streaming request works without a second request', async t => {
  const fixture = await service(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: '整段回复' } }] }));
  });
  const chunks = [];
  const result = await chat({ ...options, baseUrl: fixture.baseUrl }, { onDelta: text => chunks.push(text) });
  assert.equal(result.text, '整段回复');
  assert.equal(fixture.requests.length, 1);
  assert.equal(chunks.length, 0);
});

test('HTTP and mid-stream errors remain explicit and redact the configured key', async t => {
  let mode = 'http';
  const fixture = await service(t, (req, res) => {
    if (mode === 'http') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid-key' } }));
    } else {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame({ choices: [{ delta: { content: '已收到' } }] }) + frame({ error: { message: `overloaded ${options.apiKey}` } }, 'error'));
    }
  });
  await assert.rejects(chat({ ...options, baseUrl: fixture.baseUrl }, { onDelta: () => {} }), /HTTP 401/);
  mode = 'stream';
  const chunks = [];
  await assert.rejects(chat({ ...options, baseUrl: fixture.baseUrl }, { onDelta: text => chunks.push(text) }), error => {
    assert.match(error.message, /overloaded/);
    assert.equal(error.message.includes(options.apiKey), false);
    return true;
  });
  assert.deepEqual(chunks, ['已收到']);
});

test('an unfinished stream fails while retaining already delivered text', async t => {
  const fixture = await service(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(frame({ choices: [{ delta: { content: '部分内容' } }] }));
  });
  const chunks = [];
  await assert.rejects(chat({ ...options, baseUrl: fixture.baseUrl }, { onDelta: text => chunks.push(text) }), /连接中断/);
  assert.deepEqual(chunks, ['部分内容']);
});

test('cancelling a streaming request terminates its upstream connection', { timeout: 4000 }, async t => {
  const closed = deferred();
  const fixture = await service(t, (req, res) => {
    res.on('close', closed.resolve);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ choices: [{ delta: { content: '第一段' } }] }));
  });
  const controller = new AbortController();
  await assert.rejects(chat({ ...options, baseUrl: fixture.baseUrl }, { signal: controller.signal, onDelta: () => controller.abort() }), { name: 'AbortError' });
  await closed.promise;
});

test('the SSE decoder handles split CRLF, comments and multi-line data', () => {
  const events = [];
  const parser = createParser(value => events.push(value));
  for (const char of ': keepalive\r\nevent: delta\r\ndata: first\r\ndata: second\r\n\r\n') parser.push(char);
  parser.finish();
  assert.deepEqual(events, [{ event: 'delta', data: 'first\nsecond' }]);
});

test('renderer decodes split Chinese bytes and requires a completion event', async () => {
  const encode = new TextEncoder();
  const data = encode.encode(frame({ text: '你好' }, 'delta') + frame({ text: '你好' }, 'done'));
  const stream = new ReadableStream({ start(controller) { for (const byte of data) controller.enqueue(Uint8Array.of(byte)); controller.close(); } });
  const received = [];
  const result = await readReply(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }), text => received.push(text));
  assert.equal(result.text, '你好');
  assert.deepEqual(received, ['你好']);
  await assert.rejects(readReply(new Response(frame({ text: '片段' }, 'delta'), { headers: { 'content-type': 'text/event-stream' } }), () => {}), /连接中断/);
  await assert.rejects(readReply(new Response(frame({ error: '服务忙' }, 'error'), { headers: { 'content-type': 'text/event-stream' } }), () => {}), /服务忙/);
});

test('HTTP route sends waiting, early text, final result and errors through the renderer consumer', { timeout: 5000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'linkdock-ai-stream-'));
  const previousDir = process.env.LINKDOCK_DATA_DIR;
  process.env.LINKDOCK_DATA_DIR = dataDir;
  const { startServer } = require('../src/server');
  const server = startServer({ port: 0 });
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    if (previousDir === undefined) delete process.env.LINKDOCK_DATA_DIR;
    else process.env.LINKDOCK_DATA_DIR = previousDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  let upstream, failing = false;
  const fixture = await service(t, (req, res) => {
    if (failing) { res.writeHead(429); res.end(JSON.stringify({ error: { message: 'quota-test' } })); return; }
    upstream = res;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(frame({ choices: [{ delta: { content: '实时' } }] }));
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = () => fetch(url + '/api/ai/chat', { method: 'POST', headers: { ...server.ownerHeaders, 'content-type': 'application/json' }, body: JSON.stringify({ ...options, baseUrl: fixture.baseUrl, stream: true }) });
  const response = await post();
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const first = deferred();
  const reply = readReply(response, text => { assert.equal(text, '实时'); first.resolve(); });
  await first.promise;
  assert.equal(upstream.writableEnded, false);
  upstream.end(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + frame('[DONE]'));
  assert.equal((await reply).text, '实时');
  failing = true;
  await assert.rejects(readReply(await post(), () => {}), /HTTP 429.*quota-test/);
  assert.equal((await fetch(url + '/ai-stream.js')).status, 200);
});

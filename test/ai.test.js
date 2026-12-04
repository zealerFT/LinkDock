const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const test = require('node:test');
const { chat, providerConfig } = require('../src/ai');
const { buildMessages, selectedText } = require('../public/ai-context');

const key = 'fixture-private-key';
const messages = [{ role: 'system', content: '测试助手' }, { role: 'user', content: '连接测试' }];

async function service(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = { url: req.url, headers: req.headers, body: JSON.parse(body) };
    requests.push(request);
    const response = respond(request);
    res.writeHead(response.status || 200, { 'content-type': typeof response.body === 'string' ? 'text/html' : 'application/json' });
    res.end(typeof response.body === 'string' ? response.body : JSON.stringify(response.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin, requests, ask: (options = {}) => chat({ provider: 'deepseek', apiKey: key, messages, baseUrl: origin + '/v1', ...options }) };
}

test('saved DeepSeek model through a Claude Code gateway uses Messages without changing vendor or key', async t => {
  const fixture = await service(t, () => ({ body: { type: 'message', content: [{ type: 'text', text: '连接测试成功' }], stop_reason: 'end_turn' } }));
  const result = await fixture.ask({ model: 'deepseek-v4-pro-0813', baseUrl: fixture.origin + '/external/direct/claudecode/' });
  assert.equal(result.text, '连接测试成功');
  assert.equal(result.provider, 'deepseek');
  assert.equal(result.protocol, 'claude');
  assert.equal(result.raw, undefined);
  const request = fixture.requests[0];
  assert.equal(request.url, '/external/direct/claudecode/v1/messages');
  assert.equal(request.headers['x-api-key'], key);
  assert.equal(request.headers['anthropic-version'], '2023-06-01');
  assert.equal(request.body.model, 'deepseek-v4-pro-0813');
  assert.equal(request.body.system, '测试助手');
  assert.deepEqual(request.body.messages, [messages[1]]);
  assert.equal(request.body.stream, false);
});

test('protocol can be chosen independently; full endpoint, version and query are preserved', async t => {
  const fixture = await service(t, () => ({ body: { content: [{ type: 'text', text: 'ok' }] } }));
  for (const path of ['/gateway', '/gateway/v1', '/gateway/v1/messages/']) {
    await fixture.ask({ protocol: 'claude', baseUrl: fixture.origin + path + '?route=test', maxTokens: 2048 });
    assert.equal(fixture.requests.at(-1).url, '/gateway/v1/messages?route=test');
    assert.equal(fixture.requests.at(-1).body.max_tokens, 2048);
  }
  assert.equal(providerConfig('deepseek', { baseUrl: 'https://gateway.test/v1/messages' }).style, 'claude');
  assert.equal(providerConfig('claude', { baseUrl: 'https://gateway.test/v1/chat/completions/' }).style, 'openai');
  assert.equal(providerConfig('deepseek', { baseUrl: 'https://gateway.test/claudecode', protocol: 'openai' }).style, 'openai');
  assert.throws(() => providerConfig('deepseek', { protocol: 'unknown' }), /协议/);
});

test('OpenAI compatible gateways support both text and text parts', async t => {
  let content = '正常回复';
  const fixture = await service(t, () => ({ body: { choices: [{ message: { content }, finish_reason: 'stop' }] } }));
  assert.equal((await fixture.ask()).text, '正常回复');
  content = [{ type: 'text', text: '第一段' }, null, { type: 'text', text: '第二段' }];
  assert.equal((await fixture.ask({ baseUrl: fixture.origin + '/v1/chat/completions/?route=test' })).text, '第一段第二段');
  assert.equal(fixture.requests.at(-1).url, '/v1/chat/completions?route=test');
  assert.equal(fixture.requests[0].headers.authorization, `Bearer ${key}`);
  assert.equal(fixture.requests[0].body.stream, false);
});

for (const status of [401, 403, 404, 429, 503]) {
  test(`HTTP ${status} is an actionable failure, never an empty successful reply`, async t => {
    const fixture = await service(t, () => ({ status, body: { error: { message: `gateway-failure ${key}` } } }));
    await assert.rejects(fixture.ask(), error => {
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.match(error.message, /gateway-failure/);
      assert.equal(error.message.includes(key), false);
      return true;
    });
  });
}

test('gateway string errors and HTTP 200 API errors are rejected', async t => {
  let status = 404;
  const fixture = await service(t, () => ({ status, body: { error: 'Not Found' } }));
  await assert.rejects(fixture.ask(), /HTTP 404.*Not Found.*接口协议/);
  status = 200;
  await assert.rejects(fixture.ask(), /HTTP 200.*Not Found/);
});

test('HTML pages do not appear as AI messages or leak the response body', async t => {
  const fixture = await service(t, () => ({ body: '<html>private-debug-data</html>' }));
  await assert.rejects(fixture.ask(), error => {
    assert.match(error.message, /不是 JSON/);
    assert.equal(error.message.includes('private-debug-data'), false);
    return true;
  });
});

test('reasoning-only and empty output report a cause without showing reasoning as the answer', async t => {
  let finish = 'length';
  const fixture = await service(t, () => ({ body: { choices: [{ message: { content: '', reasoning_content: 'hidden-reasoning' }, finish_reason: finish }] } }));
  await assert.rejects(fixture.ask(), error => {
    assert.match(error.message, /输出上限/);
    assert.equal(error.message.includes('hidden-reasoning'), false);
    return true;
  });
  finish = 'stop';
  await assert.rejects(fixture.ask(), /没有返回正文/);
});

test('truncated final text remains readable with a visible warning', async t => {
  const fixture = await service(t, () => ({ body: { choices: [{ message: { content: '部分回复' }, finish_reason: 'length' }] } }));
  const result = await fixture.ask();
  assert.equal(result.text, '部分回复');
  assert.match(result.warning, /不完整/);
});

test('Claude and Gemini text is separated from thinking blocks', async t => {
  const fixture = await service(t, request => ({ body: request.url.includes('generateContent')
    ? { candidates: [{ content: { parts: [{ thought: true, text: 'hidden' }, { text: 'Gemini 正文' }] }, finishReason: 'STOP' }] }
    : { content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Claude 正文' }], stop_reason: 'end_turn' } }));
  assert.equal((await fixture.ask({ protocol: 'claude' })).text, 'Claude 正文');
  assert.equal((await fixture.ask({ provider: 'gemini', model: 'fixture-model', baseUrl: fixture.origin + '/v1beta' })).text, 'Gemini 正文');
  assert.equal(fixture.requests.at(-1).url, '/v1beta/models/fixture-model:generateContent');
  assert.equal(fixture.requests.at(-1).headers['x-goog-api-key'], key);
});

test('a configured HTTP proxy receives the AI request', async t => {
  const fixture = await service(t, () => ({ body: { choices: [{ message: { content: 'proxy-ok' } }] } }));
  const result = await fixture.ask({ baseUrl: 'http://provider.fixture.invalid/v1', proxyUrl: fixture.origin });
  assert.equal(result.text, 'proxy-ok');
  assert.equal(fixture.requests[0].url, 'http://provider.fixture.invalid/v1/chat/completions');
});

test('new prompts occur once; selection requests contain no other terminal output or old conversation', () => {
  const history = [{ role: 'user', content: 'old question' }, { role: 'assistant', content: 'old answer' }];
  const sent = buildMessages(history, 'current question', '\nterminal-context');
  assert.equal(sent.filter(item => item.content.includes('current question')).length, 1);
  assert.equal(sent.at(-1).content, 'current question\nterminal-context');
  assert.equal(history.length, 2);
  const selected = buildMessages(history, 'selected text', 'unrelated terminal secrets', true);
  assert.equal(selected.length, 2);
  assert.equal(selected.at(-1).content, 'selected text');
  assert.equal(JSON.stringify(selected).includes('old question'), false);
  assert.equal(JSON.stringify(selected).includes('unrelated terminal secrets'), false);
});

test('only the selected command substring or a range inside terminal output can be sent', () => {
  const start = {}, end = {}, outside = {};
  const output = { contains: node => [start, end].includes(node) };
  const input = { value: 'kubectl get pods -n prod', selectionStart: 8, selectionEnd: 16 };
  const selection = { isCollapsed: false, rangeCount: 1, getRangeAt: () => ({ startContainer: start, endContainer: end }), toString: () => '  ERROR\nselected log  ' };
  assert.equal(selectedText(input, output, input, selection), 'get pods');
  assert.equal(selectedText(start, output, input, selection), 'ERROR\nselected log');
  assert.equal(selectedText(outside, output, input, selection), '');
  selection.getRangeAt = () => ({ startContainer: start, endContainer: outside });
  assert.equal(selectedText(start, output, input, selection), '');
  input.selectionEnd = input.selectionStart;
  assert.equal(selectedText(input, output, input, selection), '');
});

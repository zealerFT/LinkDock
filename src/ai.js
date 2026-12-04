const { spawn } = require('node:child_process');
const { createParser } = require('../public/ai-stream');

const PROVIDERS = {
  openai: {
    label: 'ChatGPT / OpenAI',
    style: 'openai',
    baseUrl: 'https://api.openai.com/v1/chat/completions',
    model: 'gpt-4o-mini',
  },
  claude: {
    label: 'Claude',
    style: 'claude',
    baseUrl: 'https://api.anthropic.com/v1/messages',
    model: 'claude-3-5-sonnet-latest',
  },
  deepseek: {
    label: 'DeepSeek',
    style: 'openai',
    baseUrl: 'https://api.deepseek.com/chat/completions',
    model: 'deepseek-chat',
  },
  glm: {
    label: 'GLM',
    style: 'openai',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4-flash',
  },
  kimi: {
    label: 'Kimi',
    style: 'openai',
    baseUrl: 'https://api.moonshot.cn/v1/chat/completions',
    model: 'moonshot-v1-8k',
  },
  gemini: {
    label: 'Gemini',
    style: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-2.0-flash',
  },
  custom: {
    label: '自定义 OpenAI 兼容',
    style: 'openai',
    baseUrl: '',
    model: '',
  },
};

function runCurl(args, input, { onChunk, signal } = {}) {
  return new Promise((resolve, reject) => {
    const abortError = () => Object.assign(new Error('AI 请求已取消'), { name: 'AbortError' });
    if (signal?.aborted) return reject(abortError());
    const child = spawn('curl', args, { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let failed;
    const abort = () => { failed = abortError(); child.kill(); };
    signal?.addEventListener('abort', abort, { once: true });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (failed) return;
      try { onChunk?.(chunk); } catch (error) { failed = error; child.kill(); }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('spawn', () => {
      child.stdin.end(input);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', abort);
      if (failed) reject(failed);
      else resolve({ code, stdout, stderr });
    });
  });
}

async function requestJson(url, headers, body, proxyUrl, { onEvent, signal } = {}) {
  const marker = '\nLINKDOCK_HTTP_STATUS:';
  const args = ['--silent', '--show-error', '--no-buffer', '--connect-timeout', '15', '--max-time', '120', '--write-out', `${marker}%{http_code}`, '-X', 'POST'];
  for (const [key, value] of Object.entries(headers || {})) args.push('-H', `${key}: ${value}`);
  if (proxyUrl) args.push('--proxy', proxyUrl);
  args.push('--data-binary', '@-', url);
  const safeMessage = (value) => {
    let message = String(value || '');
    for (const [name, secret] of Object.entries(headers)) {
      if (/authorization|api-key/i.test(name)) message = message.split(String(secret).replace(/^Bearer\s+/i, '')).join('[已隐藏密钥]');
    }
    return message.slice(0, 700);
  };
  let eventCount = 0;
  const parser = onEvent && createParser(frame => {
    eventCount += 1;
    if (frame.data === '[DONE]') return onEvent({ event: 'done', data: null });
    let data;
    try { data = JSON.parse(frame.data); } catch (_) { throw new Error('AI 流式回复格式不正确，请检查网关接口协议'); }
    if (data?.error || frame.event === 'error') throw new Error(`AI 回复中断：${safeMessage(data?.error?.message || data?.error || data?.message || '服务端错误')}`);
    onEvent({ event: frame.event, data });
  });
  const result = await runCurl(args, JSON.stringify(body), { onChunk: chunk => parser?.push(chunk), signal });
  parser?.finish();
  const statusAt = result.stdout.lastIndexOf(marker);
  const status = statusAt < 0 ? 0 : Number(result.stdout.slice(statusAt + marker.length));
  const responseBody = statusAt < 0 ? result.stdout : result.stdout.slice(0, statusAt);
  let parsed;
  try { parsed = JSON.parse(responseBody); } catch (_) {}
  const serviceError = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message;
  if (result.code !== 0) {
    throw new Error(`AI 网络请求失败：${safeMessage(serviceError || result.stderr || `curl ${result.code}`)}`);
  }
  if (status < 200 || status >= 300 || parsed?.error || parsed?.type === 'error') {
    const hints = {
      401: '请检查 API Key。', 403: '请检查 API Key 和模型访问权限。',
      404: '请检查 Base URL、接口协议和模型名称。',
      429: '请检查额度或稍后重试。',
    };
    throw new Error(`AI 服务返回 HTTP ${status || '未知'}：${safeMessage(serviceError || parsed?.message || '请求被拒绝')} ${hints[status] || ''}`.trim());
  }
  if (eventCount) return null;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`AI 服务返回 HTTP ${status}，但内容不是 JSON；请检查 Base URL 和接口协议。`);
  return parsed;
}

function providerConfig(provider, options = {}) {
  const base = PROVIDERS[provider] || PROVIDERS.custom;
  const baseUrl = (options.baseUrl || base.baseUrl).trim();
  const protocol = options.protocol || 'auto';
  if (!['auto', 'openai', 'claude', 'gemini'].includes(protocol)) throw new Error('不支持的 AI 接口协议');
  let style = protocol === 'auto' ? base.style : protocol;
  // A model vendor does not determine a gateway's wire protocol. Claude Code
  // gateways can serve DeepSeek and other models through the Messages API.
  if (protocol === 'auto' && baseUrl) {
    let pathname;
    try { pathname = new URL(baseUrl).pathname.replace(/\/+$/, ''); } catch (_) { throw new Error('AI Base URL 格式不正确'); }
    if (/\/messages$|\/claudecode(?:\/v1)?$/i.test(pathname)) style = 'claude';
    else if (/\/chat\/completions$/i.test(pathname)) style = 'openai';
  }
  return {
    ...base,
    style,
    protocol,
    provider,
    baseUrl,
    model: options.model || base.model,
    proxyUrl: options.proxyUrl || '',
    apiKey: options.apiKey || '',
  };
}

function endpointUrl(config, stream = false) {
  if (!config.baseUrl) throw new Error('请填写 AI Base URL');
  let url;
  try { url = new URL(config.baseUrl); } catch (_) { throw new Error('AI Base URL 格式不正确'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('AI Base URL 必须是 HTTP 或 HTTPS 地址');
  const pathname = url.pathname.replace(/\/+$/, '');
  if (config.style === 'claude') {
    url.pathname = /\/messages$/i.test(pathname) ? pathname : `${pathname}${/\/v1$/i.test(pathname) ? '' : '/v1'}/messages`;
  } else if (config.style === 'gemini') {
    url.pathname = `${pathname}/models/${encodeURIComponent(config.model)}:${stream ? 'streamGenerateContent' : 'generateContent'}`;
    if (stream) url.searchParams.set('alt', 'sse');
  } else {
    url.pathname = /\/chat\/completions$/i.test(pathname) ? pathname : `${pathname}/chat/completions`;
  }
  return url.href;
}

function textContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.filter(part => part && !part.thought && ['text', 'output_text', undefined].includes(part.type))
    .map(part => typeof part.text === 'string' ? part.text : '').join('');
}

function readableReply(config, data, content, stopReason) {
  const text = textContent(content).trim();
  const truncated = ['length', 'max_tokens', 'MAX_TOKENS'].includes(stopReason);
  if (!text) {
    if (truncated) throw new Error('AI 已达到输出上限，但还没有生成正文；请缩短问题或在 AI 设置中提高最大输出 Token。');
    const reason = data?.promptFeedback?.blockReason || data?.choices?.[0]?.message?.refusal || stopReason;
    throw new Error(`AI 服务没有返回正文${reason ? `（${String(reason).slice(0, 180)}）` : ''}；请检查接口协议或模型状态。`);
  }
  return {
    provider: config.provider, model: config.model, protocol: config.style, text,
    ...(truncated ? { warning: '回复达到输出上限，内容可能不完整。' } : {}),
  };
}

async function chat(options = {}, { onDelta, signal } = {}) {
  const config = providerConfig(options.provider || 'deepseek', options);
  const messages = Array.isArray(options.messages) ? options.messages : [];
  if (!messages.length) throw new Error('缺少对话内容');
  if (!config.apiKey) throw new Error('请先填写 API Key');
  const maxTokens = Number(options.maxTokens || 4096);
  if (!Number.isInteger(maxTokens) || maxTokens < 256 || maxTokens > 65536) throw new Error('最大输出 Token 必须是 256–65536 之间的整数');
  const stream = typeof onDelta === 'function';
  const endpoint = endpointUrl(config, stream);
  let headers, body;
  if (config.style === 'claude') {
    const system = messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n');
    const userMessages = messages.filter((item) => item.role !== 'system').map((item) => ({
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: String(item.content),
    }));
    headers = {
      'content-type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    };
    body = {
      model: config.model,
      max_tokens: maxTokens,
      stream,
      ...(system ? { system } : {}),
      messages: userMessages,
    };
  } else if (config.style === 'gemini') {
    const contents = messages.filter((item) => item.role !== 'system').map((item) => ({
      role: item.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(item.content) }],
    }));
    const system = messages.filter((item) => item.role === 'system').map((item) => item.content).join('\n');
    body = {
      contents,
      ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: { temperature: options.temperature ?? 0.2, maxOutputTokens: maxTokens },
    };
    headers = { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey };
  } else {
    headers = { 'content-type': 'application/json', authorization: `Bearer ${config.apiKey}` };
    body = { model: config.model, messages, temperature: options.temperature ?? 0.2, max_tokens: maxTokens, stream };
  }

  let streamedText = '', stopReason, completed = false, diagnostic = {};
  const emit = content => {
    const text = textContent(content);
    if (!text) return;
    streamedText += text;
    onDelta(text);
  };
  const onEvent = ({ event, data }) => {
    if (event === 'done') { completed = true; return; }
    if (completed) return;
    if (config.style === 'claude') {
      if (data.type === 'message_start') emit(data.message?.content);
      if (data.type === 'content_block_start' && data.content_block?.type === 'text') emit(data.content_block.text);
      if (data.type === 'content_block_delta' && data.delta?.type === 'text_delta') emit(data.delta.text);
      if (data.type === 'message_delta') stopReason = data.delta?.stop_reason || stopReason;
      if (data.type === 'message_stop') completed = true;
    } else if (config.style === 'gemini') {
      diagnostic = data;
      emit(data.candidates?.[0]?.content?.parts);
      stopReason = data.candidates?.[0]?.finishReason || stopReason;
      if (stopReason) completed = true;
    } else {
      const choice = data.choices?.[0];
      if (choice?.delta?.refusal) diagnostic = { choices: [{ message: { refusal: choice.delta.refusal } }] };
      emit(choice?.delta?.content || choice?.text);
      stopReason = choice?.finish_reason || stopReason;
      if (stopReason) completed = true;
    }
  };
  const data = await requestJson(endpoint, headers, body, config.proxyUrl, { onEvent: stream ? onEvent : undefined, signal });
  if (!data) {
    if (!completed) throw new Error('AI 回复连接中断，内容可能不完整，请重试');
    return readableReply(config, diagnostic, streamedText, stopReason);
  }
  // Some gateways ignore stream=true and return one JSON response. Keep the
  // same request and render that response; do not submit a second paid request.
  if (config.style === 'claude') return readableReply(config, data, data.content, data.stop_reason);
  if (config.style === 'gemini') return readableReply(config, data, data?.candidates?.[0]?.content?.parts, data?.candidates?.[0]?.finishReason);
  const choice = data?.choices?.[0];
  const text = textContent(choice?.message?.content) || textContent(choice?.text) || textContent(data.output_text);
  return readableReply(config, data, text, choice?.finish_reason);
}

module.exports = { PROVIDERS, chat, providerConfig };

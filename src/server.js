const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { Store } = require('./store');
const { SessionManager } = require('./sessions');
const { uploadFile } = require('./transfers');
const { RemoteFiles } = require('./remote-files');
const { Readable } = require('node:stream');
const { complete } = require('./commands');
const { PROVIDERS, chat } = require('./ai');
const { AuditLog } = require('./audit');
const { MetricsManager } = require('./metrics');
const { AgentAccess } = require('./agent-access');
const { createOwnerAccess, localRequest } = require('./owner-access');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
// Serve only these installed terminal assets; never expose node_modules.
const TERMINAL_ASSETS = {
  '/vendor/xterm.js': require.resolve('@xterm/xterm'),
  '/vendor/xterm.css': path.join(path.dirname(require.resolve('@xterm/xterm/package.json')), 'css/xterm.css'),
  '/vendor/addon-fit.js': require.resolve('@xterm/addon-fit'),
  '/vendor/addon-search.js': require.resolve('@xterm/addon-search'),
};
const store = new Store();
const audit = new AuditLog({ dataDir: store.dataDir });
const metrics = new MetricsManager();
const sessions = new SessionManager({ audit, onClose: id => { metrics.stop(id); remoteFiles.closeSession(id); }, getSshSettings: () => store.getSshSettings() });
const remoteFiles = new RemoteFiles({ sessions, audit, getTransferSettings: () => store.getTransferSettings() });

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function error(res, status, message) {
  json(res, status, { error: String(message) });
}

function readBody(req, limit = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit) {
  const body = await readBody(req, limit);
  if (!body.length) return {};
  try { return JSON.parse(body.toString('utf8')); } catch (_) { throw new Error('请求 JSON 无效'); }
}

function sse(res, event, data) {
  res.write(`event: ${event}\n`);
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

function sendStatic(req, res, pathname) {
  let file = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  file = path.normalize(file);
  if (file.startsWith('..') || path.isAbsolute(file)) return error(res, 400, '路径无效');
  const full = TERMINAL_ASSETS[pathname] || path.join(PUBLIC_DIR, file);
  fs.stat(full, (statError, stat) => {
    if (statError || !stat.isFile()) return error(res, 404, '页面不存在');
    res.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    fs.createReadStream(full).pipe(res);
  });
}

function providerPublicConfig() {
  return Object.fromEntries(Object.entries(PROVIDERS).map(([key, value]) => [key, {
    label: value.label,
    style: value.style,
    baseUrl: value.baseUrl,
    model: value.model,
  }]));
}

async function handleApi(req, res, url, runtime) {
  const pathname = url.pathname;
  const filesMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/files$/);
  if (filesMatch && req.method === 'GET') return json(res, 200, await remoteFiles.list(filesMatch[1], url.searchParams.get('path') || '.'));
  if (filesMatch && req.method === 'POST') return json(res, 200, await remoteFiles.operate(filesMatch[1], await readJson(req, 16384)));
  const fileTerminalMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/files\/terminal$/);
  if (fileTerminalMatch && req.method === 'POST') {
    const body = await readJson(req, 16384);
    return json(res, 200, await remoteFiles.terminal(fileTerminalMatch[1], body.path, { newTerminal: body.newTerminal === true, cols: body.cols, rows: body.rows }));
  }
  if (pathname === '/api/transfers' && req.method === 'POST') return json(res, 201, await remoteFiles.create(await readJson(req, 16384)));
  if (pathname === '/api/transfers' && req.method === 'GET') return json(res, 200, { jobs: remoteFiles.listJobs() });
  if (pathname === '/api/transfers/events' && req.method === 'GET') {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
    res.flushHeaders();
    const unsubscribe = remoteFiles.subscribeAll(job => { if (!res.destroyed) sse(res, 'progress', job); });
    sse(res, 'snapshot', { jobs: remoteFiles.listJobs() });
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, 15000); heartbeat.unref?.();
    res.on('close', () => { clearInterval(heartbeat); unsubscribe(); }); return;
  }
  const transferMatch = pathname.match(/^\/api\/transfers\/([^/]+)(?:\/(content|events))?$/);
  if (transferMatch) {
    const id = transferMatch[1], action = transferMatch[2];
    remoteFiles.get(id);
    if (!action && req.method === 'GET') return json(res, 200, remoteFiles.view(remoteFiles.get(id)));
    if (!action && req.method === 'DELETE') return json(res, 200, remoteFiles.cancel(id));
    if (action === 'content' && req.method === 'POST') {
      req.setTimeout(0);
      const result = await remoteFiles.upload(id, req);
      if (!res.destroyed) return json(res, 200, result);
      return;
    }
    if (action === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      res.flushHeaders();
      const unsubscribe = remoteFiles.subscribe(id, snapshot => { if (!res.destroyed) sse(res, 'progress', snapshot); });
      const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': heartbeat\n\n'); }, 15000);
      heartbeat.unref?.();
      res.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
      return;
    }
  }
  if (pathname === '/api/agent/state' && req.method === 'GET') return json(res, 200, runtime.agent.state());
  if (pathname === '/api/agent/revoke-all' && req.method === 'POST') {
    runtime.agent.revokeAll(); return json(res, 200, { ok: true });
  }
  if (pathname === '/api/agent/grants' && req.method === 'POST') {
    const body = await readJson(req, 8192);
    return json(res, 201, runtime.agent.issue(body.sessionId, body, runtime.port));
  }
  const grantMatch = pathname.match(/^\/api\/agent\/grants\/([^/]+)$/);
  if (grantMatch && req.method === 'DELETE') {
    runtime.agent.revoke(grantMatch[1]); return json(res, 200, { ok: true });
  }
  const grantSessionMatch = pathname.match(/^\/api\/agent\/sessions\/([^/]+)$/);
  if (grantSessionMatch && req.method === 'DELETE') {
    runtime.agent.revokeSession(grantSessionMatch[1]); return json(res, 200, { ok: true });
  }
  const requestMatch = pathname.match(/^\/api\/agent\/requests\/([^/]+)\/(prepare|resolve|release)$/);
  if (requestMatch && req.method === 'POST') {
    if (requestMatch[2] === 'prepare') return json(res, 200, await runtime.agent.prepare(requestMatch[1]));
    if (requestMatch[2] === 'release') {
      const { item } = runtime.agent.pending(requestMatch[1]); runtime.agent.release(item);
      return json(res, 200, { ok: true });
    }
    return json(res, 200, runtime.agent.resolve(requestMatch[1], await readJson(req, 8192)));
  }
  if (pathname === '/api/audit' && req.method === 'GET') {
    return json(res, 200, audit.list(Object.fromEntries(url.searchParams)));
  }
  if (pathname === '/api/audit' && req.method === 'DELETE') {
    audit.clear(url.searchParams.get('profileId') || '');
    return json(res, 200, { ok: true });
  }
  const metricsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/metrics$/);
  if (metricsMatch && req.method === 'GET') {
    const session = sessions.get(metricsMatch[1]);
    if (!session || session.status !== 'connected') return error(res, 409, '连接成功后才能读取机器状态');
    return json(res, 200, await metrics.read(session));
  }
  if (pathname === '/api/ui-preferences' && req.method === 'PUT') {
    return json(res, 200, { ui: store.saveUiPreferences(await readJson(req)) });
  }
  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, name: 'LinkDock', version: '0.1.0', host: runtime.host, port: runtime.port });
  }
  if (req.method === 'GET' && pathname === '/api/profiles') {
    const profiles = store.listProfiles();
    const groups = [...new Set(profiles.map((profile) => profile.group || '未分组'))];
    return json(res, 200, { profiles, groups });
  }
  if (req.method === 'POST' && pathname === '/api/profiles') {
    const body = await readJson(req);
    return json(res, 201, { profile: store.saveProfile(body) });
  }
  const duplicateMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/duplicate$/);
  if (duplicateMatch && req.method === 'POST') return json(res, 201, { profile: store.duplicateProfile(decodeURIComponent(duplicateMatch[1]), await readJson(req)) });
  const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)$/);
  if (profileMatch && req.method === 'PUT') {
    const body = await readJson(req);
    return json(res, 200, { profile: store.saveProfile({ ...body, id: profileMatch[1] }, profileMatch[1]) });
  }
  if (profileMatch && req.method === 'DELETE') {
    store.deleteProfile(profileMatch[1]);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'GET' && pathname === '/api/settings') {
    return json(res, 200, store.getSettings());
  }
  if (req.method === 'PUT' && pathname === '/api/settings') {
    const body = await readJson(req);
    const settings = store.saveSettings(body); remoteFiles.queue.pump();
    return json(res, 200, settings);
  }
  if (req.method === 'GET' && pathname === '/api/ai/providers') {
    return json(res, 200, { providers: providerPublicConfig() });
  }
  if (req.method === 'POST' && pathname === '/api/ai/profiles') {
    return json(res, 201, store.saveAiProfile(await readJson(req)));
  }
  const aiProfileMatch = pathname.match(/^\/api\/ai\/profiles\/([^/]+)$/);
  if (aiProfileMatch && req.method === 'PUT') {
    return json(res, 200, store.saveAiProfile(await readJson(req), decodeURIComponent(aiProfileMatch[1])));
  }
  if (aiProfileMatch && req.method === 'DELETE') {
    return json(res, 200, store.deleteAiProfile(decodeURIComponent(aiProfileMatch[1])));
  }
  if (req.method === 'POST' && pathname === '/api/ai/chat') {
    const body = await readJson(req, 2 * 1024 * 1024);
    const saved = store.getAiSettings(body.profileId || undefined);
    const options = body.profileId ? { ...saved, messages: body.messages } : {
      ...saved,
      ...body,
      apiKey: body.apiKey || saved.apiKey,
    };
    if (body.stream === true) {
      const controller = new AbortController();
      const cancel = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', cancel);
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' });
      res.flushHeaders();
      sse(res, 'waiting', {});
      try {
        const result = await chat(options, {
          signal: controller.signal,
          onDelta: text => { if (!res.destroyed) sse(res, 'delta', { text }); },
        });
        if (!res.destroyed) sse(res, 'done', result);
      } catch (err) {
        if (!res.destroyed) sse(res, 'error', { error: err.message || 'AI 请求失败' });
      } finally {
        res.removeListener('close', cancel);
        res.end();
      }
      return;
    }
    const result = await chat(options);
    return json(res, 200, result);
  }
  if (req.method === 'POST' && pathname === '/api/commands/complete') {
    const body = await readJson(req);
    return json(res, 200, { items: complete(body.query || '', body.kind || 'shell', body.custom || []) });
  }
  if (pathname === '/api/commands/recent' && req.method === 'POST') {
    const body = await readJson(req, 20000), session = sessions.get(body.sessionId);
    const blocked = !session || session.status !== 'connected' || session.authChallenge || session.awaitingSecret
      || session.awaitingAskpass || session.agentHold?.expiresAt > Date.now() || session.journal.hidden || session.journal.edited
      || session.terminal.buffer.active.type === 'alternate' || store.getSettings().ui.recentCommandsEnabled === false;
    return json(res, 200, { items: blocked ? [] : audit.recentCommands({ profileId: session.profile.id, query: body.query || '' }) });
  }
  if (pathname === '/api/commands/recent' && req.method === 'DELETE') {
    audit.clearCommands();
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && pathname === '/api/sessions/test') {
    const body = await readJson(req);
    if (!body.profile || typeof body.profile !== 'object' || Array.isArray(body.profile)) return error(res, 400, '测试连接参数无效');
    const stored = body.profileId ? store.getProfile(body.profileId) : null;
    const profile = { ...(stored || {}), ...body.profile, id: body.profileId || body.profile.id || `test_${Date.now()}` };
    const id = sessions.start(profile, { test: true });
    const session = await sessions.waitForClose(id);
    return json(res, 200, { ok: Boolean(session && session.status === 'closed' && !session.failed), session });
  }
  if (req.method === 'POST' && pathname === '/api/sessions') {
    const body = await readJson(req);
    const profile = store.getProfile(body.profileId);
    if (!profile) return error(res, 404, '连接不存在');
    const id = sessions.start(profile, { cols: body.cols, rows: body.rows });
    return json(res, 201, { sessionId: id, session: sessions.info(id) });
  }
  const eventsMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/events$/);
  if ((eventsMatch || pathname === '/api/sessions/events') && req.method === 'GET') {
    const ids = eventsMatch ? [eventsMatch[1]] : [...new Set((url.searchParams.get('ids') || '').split(',').filter(Boolean))];
    if (eventsMatch && !sessions.get(ids[0])) return error(res, 404, '终端会话不存在');
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    });
    res.write(': linkdock connected\n\n');
    const subscriptions = ids.map(id => {
      if (!sessions.get(id)) {
        sse(res, 'status', { sessionId: id, status: 'closed', reason: '终端会话已结束' });
        return () => {};
      }
      return sessions.subscribe(id, (event) => sse(res, event.type, { ...event, sessionId: id }));
    });
    // Named events let the UI detect a stalled stream; SSE comments are
    // invisible to EventSource listeners and cannot drive a client watchdog.
    const ping = () => sse(res, 'heartbeat', { type: 'heartbeat', at: Date.now() });
    ping();
    const heartbeat = setInterval(ping, 15_000);
    heartbeat.unref();
    req.on('close', () => {
      clearInterval(heartbeat);
      subscriptions.forEach(unsubscribe => unsubscribe());
    });
    return;
  }
  const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
  const resizeMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/resize$/);
  if (resizeMatch && req.method === 'POST') {
    const body = await readJson(req);
    sessions.resize(resizeMatch[1], body.cols, body.rows);
    return json(res, 200, { ok: true });
  }
  const authMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/auth$/);
  if (authMatch && req.method === 'POST') {
    const body = await readJson(req);
    sessions.authenticate(authMatch[1], body.challengeId, body.data);
    return json(res, 200, { ok: true });
  }
  if (sessionMatch && req.method === 'GET') {
    const info = sessions.info(sessionMatch[1]);
    if (!info) return error(res, 404, '终端会话不存在');
    return json(res, 200, info);
  }
  if (sessionMatch && req.method === 'POST') {
    const body = await readJson(req);
    sessions.write(sessionMatch[1], body.data || '');
    return json(res, 200, { ok: true });
  }
  if (sessionMatch && req.method === 'DELETE') {
    sessions.stop(sessionMatch[1]);
    return json(res, 200, { ok: true });
  }
  if (req.method === 'POST' && pathname === '/api/uploads') {
    const body = await readJson(req, 150 * 1024 * 1024);
    const profile = store.getProfile(body.profileId);
    if (!profile) return error(res, 404, '连接不存在');
    if (typeof body.data !== 'string') return error(res, 400, '缺少文件数据');
    const data = Buffer.from(String(body.data), 'base64');
    if (profile.kind === 'shell' && profile.mode !== 'local' && profile.transferProtocol !== 'ftp') {
      if (!body.sessionId) return error(res, 409, '请先连接 SSH，再从当前终端的文件面板上传');
      const session = remoteFiles.session(body.sessionId);
      if (session.profile.id !== profile.id) return error(res, 409, '上传目标与当前 SSH 会话不一致');
      const job = await remoteFiles.create({ sessionId: body.sessionId, fileName: body.fileName, remotePath: body.remotePath || '.', size: data.length, overwrite: body.overwrite === true });
      const result = await remoteFiles.upload(job.id, Readable.from([data]));
      return json(res, result.status === 'completed' ? 200 : 500, { ...result, ok: result.status === 'completed', message: result.status === 'completed' ? `已上传到 ${result.destination}` : result.error });
    }
    const fileName = path.basename(String(body.fileName || ''));
    const result = await remoteFiles.external(profile, { fileName, directory: body.remotePath || '/', destination: path.posix.join(body.remotePath || '/', fileName),
      size: data.length, clientId: typeof body.clientId === 'string' ? body.clientId.slice(0, 100) : '', protocol: profile.kind === 'k8s' ? 'kubectl cp' : 'FTP' },
    signal => uploadFile(profile, data, fileName, body.remotePath || '/', { signal }));
    return json(res, result.status === 'completed' ? 200 : 500, { ...result, ok: result.status === 'completed', message: result.status === 'completed' ? `已上传到 ${result.destination}` : result.error });
  }
  return error(res, 404, 'API 不存在');
}

function startServer(options = {}) {
  const host = options.host || process.env.LINKDOCK_HOST || '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error('LinkDock 仅支持监听 127.0.0.1');
  const configuredPort = options.port ?? Number(process.env.LINKDOCK_PORT || 4318);
  const access = createOwnerAccess();
  const agent = new AgentAccess({ sessions, audit, metrics });
  const runtime = { host, port: configuredPort, agent };
  const server = http.createServer(async (req, res) => {
    try {
      const actualPort = server.address()?.port || runtime.port;
      runtime.port = actualPort;
      if (!localRequest(req, actualPort)) return error(res, 403, '仅接受来自本机 LinkDock 的请求');
      const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-frame-options', 'DENY');
      if (url.pathname === '/auth/start') {
        if (!access.exchange(req, res, url, actualPort)) error(res, 401, '入口已过期，请使用新的一次性登录链接');
        return;
      }
      if (url.pathname === '/agent/call') {
        if (!localRequest(req, actualPort, true)) return error(res, 403, 'Agent 仅接受本机 MCP 桥接调用');
        if (req.method !== 'POST') return error(res, 405, '只支持 POST');
        agent.authenticate(req.headers.authorization);
        const body = await readJson(req, 16_384);
        return json(res, 200, await agent.call(req.headers.authorization, body.name, body.arguments));
      }
      if (url.pathname.startsWith('/api/')) {
        if (!access.authorized(req, actualPort)) return error(res, 401, '需要 LinkDock 本机窗口授权，请重新打开应用');
        await handleApi(req, res, url, runtime);
        return;
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return error(res, 405, '只支持 GET');
      sendStatic(req, res, url.pathname);
    } catch (err) {
      if (!err.statusCode) console.error('[linkdock]', err.message);
      if (!res.headersSent) error(res, err.statusCode || 500, err.message || '服务器错误');
      else res.end();
    }
  });
  server.ownerHeaders = access.headers;
  // Queued upload bodies may wait behind long transfers. The content reader
  // applies its 60-second idle timeout only once the job is admitted.
  server.requestTimeout = 0;
  server.ownerCookie = () => access.cookie(server.address().port);
  server.ownerUrl = () => access.bootstrapUrl(server.address().port);
  server.agent = agent;
  server.on('close', () => agent.dispose());
  server.on('listening', () => {
    runtime.port = server.address().port;
    console.log(`LinkDock running at http://${host}:${runtime.port}`);
    console.log(`Data directory: ${store.dataDir}`);
    if (require.main === module) console.log(`Open once to sign in: ${server.ownerUrl()}`);
  });
  server.listen(configuredPort, host);
  return server;
}

if (require.main === module) {
  const server = startServer();
  process.on('SIGTERM', () => server.close(() => process.exit(0)));
  process.on('SIGINT', () => server.close(() => process.exit(0)));
}

module.exports = { startServer, store, sessions, audit, metrics, remoteFiles };

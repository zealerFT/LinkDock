const crypto = require('node:crypto');

function equal(a, b) {
  const left = Buffer.from(String(a || '')), right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function createOwnerAccess() {
  const secret = crypto.randomBytes(32).toString('base64url');
  let bootstrap = null;
  const cookieName = port => `linkdock_owner_${port}`;
  return {
    headers: Object.freeze({ authorization: `Bearer ${secret}` }),
    cookie(port) { return { name: cookieName(port), value: secret }; },
    bootstrapUrl(port) {
      bootstrap = { key: crypto.randomBytes(32).toString('base64url'), expiresAt: Date.now() + 300_000 };
      return `http://127.0.0.1:${port}/auth/start?key=${bootstrap.key}`;
    },
    exchange(req, res, url, port) {
      if (req.method === 'GET' && this.authorized(req, port)) {
        res.writeHead(303, { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }); res.end(); return true;
      }
      if (req.method !== 'GET' || !bootstrap || bootstrap.expiresAt < Date.now() || !equal(url.searchParams.get('key'), bootstrap.key)) return false;
      bootstrap = null;
      res.writeHead(303, { location: '/', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
        'set-cookie': `${cookieName(port)}=${secret}; Path=/; HttpOnly; SameSite=Strict` });
      res.end();
      return true;
    },
    authorized(req, port) {
      if (equal(req.headers.authorization, `Bearer ${secret}`)) return true;
      const cookie = String(req.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith(`${cookieName(port)}=`));
      return Boolean(cookie && equal(cookie.slice(cookie.indexOf('=') + 1), secret));
    },
  };
}

// Loopback alone is insufficient: a hostile website can still send requests
// to it. Reject rebinding hosts, cross-origin writes and browser Agent calls.
function localRequest(req, port, agent = false) {
  const origin = `http://127.0.0.1:${port}`;
  const peer = req.socket.remoteAddress;
  if (!['127.0.0.1', '::ffff:127.0.0.1'].includes(peer) || req.headers.host !== `127.0.0.1:${port}`) return false;
  if (agent && (req.headers.origin || req.headers['sec-fetch-site'])) return false;
  if (req.headers.origin && req.headers.origin !== origin) return false;
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  return true;
}

module.exports = { createOwnerAccess, localRequest };

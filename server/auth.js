// Optional HTTP Basic auth for the whole app (pages, API, WebSocket).
// Enabled when APP_PASSWORD is set (Railway); local dev without it stays open.
//
// Some browsers (iPhone Safari) don't send Basic credentials on the WebSocket upgrade,
// so a successful Basic login also sets a signed session cookie (HttpOnly, SameSite=Strict,
// 30 days) that the WebSocket — and every other request — accepts too.
import { createHmac, timingSafeEqual } from 'node:crypto';

const USER = process.env.APP_USER ?? 'helsinki';
const PASS = process.env.APP_PASSWORD;
const COOKIE = 'hl_session';
const MAX_AGE_S = 30 * 24 * 3600;
// key derived from the password: changing APP_PASSWORD signs everyone out
const KEY = PASS ? createHmac('sha256', 'helsinki-live-3d/session').update(`${USER}:${PASS}`).digest() : null;

const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const sign = (exp) => createHmac('sha256', KEY).update(String(exp)).digest('base64url');

function basicOk(req) {
  const h = req.headers.authorization ?? '';
  if (!h.startsWith('Basic ')) return false;
  const [u, ...rest] = Buffer.from(h.slice(6), 'base64').toString().split(':');
  return same(u, USER) && same(rest.join(':'), PASS);
}
function cookieOk(req) {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=(\\d+)\\.([\\w-]+)`).exec(req.headers.cookie ?? '');
  if (!m) return false;
  const exp = Number(m[1]);
  return exp > Date.now() / 1000 && same(m[2], sign(exp));
}

export function authorized(req) {
  if (!PASS) return true;
  return cookieOk(req) || basicOk(req);
}

export function basicAuth(req, res, next) {
  if (!PASS) return next();
  if (basicOk(req)) {
    if (!cookieOk(req)) {
      const exp = Math.floor(Date.now() / 1000) + MAX_AGE_S;
      const secure = req.secure || req.headers['x-forwarded-proto'] === 'https';
      res.append('Set-Cookie', `${COOKIE}=${exp}.${sign(exp)}; Path=/; Max-Age=${MAX_AGE_S}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
    }
    return next();
  }
  if (cookieOk(req)) return next();
  res.set('WWW-Authenticate', 'Basic realm="LivEye", charset="UTF-8"').sendStatus(401);
}

export const authEnabled = !!PASS;

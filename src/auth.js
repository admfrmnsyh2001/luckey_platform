'use strict';

const crypto = require('node:crypto');
const {
  normalizePropertyRole,
  isPlatformSession,
  publicSession,
  parseNavJson,
} = require('./permissions');

const PUBLIC_PATHS = new Set([
  '/',
  '/login.html',
  '/superadmin/login',
  '/logo.svg',
  '/favicon.svg',
  '/favicon.ico',
  '/favicon-16.png',
  '/favicon-32.png',
  '/favicon-64.png',
  '/favicon-192.png',
  '/apple-touch-icon.png',
  '/k-logo.png',
  '/luckey-logo.png',
  '/luckey-logo-on-dark.png',
  '/luckey-svt.png',
  '/luckey-svt-on-dark.png',
  '/mstay_logo2.png',
  '/mstay_logo.jpeg',
  '/svt-logo.png',
]);

/** Paths that Midtrans / external services hit without a session cookie. */
const PUBLIC_API_PREFIXES = ['/api/midtrans/notification'];

/** Luckey customer marketplace — auth handled inside customer routes. */
const PUBLIC_PREFIXES = ['/book', '/reception', '/mstay', '/api/customer'];

function digest(value) {
  return crypto.createHash('sha256').update(String(value)).digest();
}

function matches(value, expected) {
  return crypto.timingSafeEqual(digest(value), digest(expected));
}

function scryptHash(password, salt = crypto.randomBytes(16)) {
  const hash = crypto.scryptSync(String(password), salt, 32);
  return `${salt.toString('hex')}:${hash.toString('hex')}`;
}

function scryptVerify(password, stored) {
  const [saltHex, hashHex] = String(stored || '').split(':');
  if (!saltHex || !hashHex) return false;
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, 32);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function isPublicPath(reqPath) {
  if (PUBLIC_PATHS.has(reqPath)) return true;
  if (PUBLIC_API_PREFIXES.some((p) => reqPath === p || reqPath.startsWith(p + '/'))) {
    return true;
  }
  return PUBLIC_PREFIXES.some(
    (p) => reqPath === p || reqPath.startsWith(p + '/')
  );
}

/**
 * Admin auth — dua pintu login (body.mode):
 *   mode=property → hanya operator_users (pengelola properti)
 *   mode=platform → hanya ADMIN_* (admin Luckey)
 * Tanpa mode: coba property dulu, lalu platform (kompatibel).
 */
function createAuth({
  store,
  username = 'admin',
  password = 'admin1234',
} = {}) {
  function login(req, res) {
    const {
      username: suppliedUsername,
      password: suppliedPassword,
      mode,
    } = req.body || {};
    if (
      typeof suppliedUsername !== 'string' ||
      typeof suppliedPassword !== 'string'
    ) {
      return res.status(401).json({ ok: false, error: 'Username atau password salah.' });
    }

    const want = String(mode || '').toLowerCase();
    const tryProperty = want !== 'platform';
    const tryPlatform = want !== 'property';

    if (tryProperty && store) {
      const operatorUser = store.getOperatorUserByUsername(suppliedUsername);
      if (operatorUser && scryptVerify(suppliedPassword, operatorUser.password_hash)) {
        const propertyRole = normalizePropertyRole(operatorUser.role);
        const navOverride = parseNavJson(operatorUser.nav_json);
        return req.session.regenerate((error) => {
          if (error) {
            return res
              .status(500)
              .json({ ok: false, error: 'Gagal membuat sesi login.' });
          }
          req.session.authenticated = true;
          req.session.username = operatorUser.username;
          req.session.scope = 'property';
          req.session.role = 'property';
          req.session.propertyRole = propertyRole;
          req.session.navOverride = navOverride;
          req.session.operatorId = operatorUser.operator_id;
          req.session.operatorName = operatorUser.operator_name;
          req.session.userId = operatorUser.id;
          return res.json({
            ok: true,
            data: publicSession(req.session),
          });
        });
      }
      if (want === 'property') {
        return res
          .status(401)
          .json({ ok: false, error: 'Username atau password salah.' });
      }
    }

    if (tryPlatform) {
      const platformOk =
        matches(suppliedUsername, username) && matches(suppliedPassword, password);
      if (platformOk) {
        return req.session.regenerate((error) => {
          if (error) {
            return res
              .status(500)
              .json({ ok: false, error: 'Gagal membuat sesi login.' });
          }
          req.session.authenticated = true;
          req.session.username = username;
          req.session.scope = 'platform';
          req.session.role = 'platform';
          req.session.propertyRole = null;
          req.session.operatorId = null;
          req.session.operatorName = 'Luckey Platform';
          req.session.userId = null;
          return res.json({
            ok: true,
            data: publicSession(req.session, { platformUsername: username }),
          });
        });
      }
    }

    return res.status(401).json({ ok: false, error: 'Username atau password salah.' });
  }

  function logout(req, res) {
    req.session.destroy(() => {
      res.clearCookie('luckey.sid');
      res.json({ ok: true, data: null });
    });
  }

  function me(req, res) {
    if (!req.session?.authenticated) {
      return res.status(401).json({ ok: false, error: 'Sesi login diperlukan.' });
    }
    return res.json({
      ok: true,
      data: publicSession(req.session, { platformUsername: username }),
    });
  }

  function requireAuth(req, res, next) {
    if (isPublicPath(req.path)) return next();
    if (req.session?.authenticated) return next();
    if (req.path.startsWith('/api/')) {
      return res.status(401).json({ ok: false, error: 'Sesi login diperlukan.' });
    }
    if (req.path === '/superadmin' || req.path.startsWith('/superadmin/')) {
      const nextUrl = encodeURIComponent(req.originalUrl || '/superadmin');
      return res.redirect(`/superadmin/login?next=${nextUrl}`);
    }
    const nextUrl = encodeURIComponent(req.originalUrl || '/admin');
    return res.redirect(`/login.html?next=${nextUrl}`);
  }

  return {
    login,
    logout,
    me,
    requireAuth,
    isPublicPath,
    scryptHash,
    scryptVerify,
    isPlatformSession,
  };
}

module.exports = { createAuth, scryptHash, scryptVerify, secureEqual: matches };

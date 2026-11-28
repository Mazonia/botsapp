/**
 * BotsApp security layer.
 *
 * - An API key is ALWAYS required. If API_KEY is not set in .env, a strong key
 *   is generated once, stored in data/.api_key (git-ignored) and printed at
 *   start-up. (Previously an empty key meant the whole API — send messages,
 *   read chats, log out — was open to anyone who could reach the port.)
 * - Dashboard: sign in with the API key -> HMAC-signed, HttpOnly,
 *   SameSite=Strict session cookie. Cookie-authenticated state-changing
 *   requests must carry `X-Requested-With: XMLHttpRequest` (CSRF guard).
 * - Socket.io: the handshake must carry a valid session cookie or API key and
 *   a same-origin Origin header. (Previously any website could connect with
 *   CORS "*" and receive the WhatsApp login QR code and every message.)
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const SESSION_COOKIE = 'botsapp_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 5 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;

let cachedKey = null;
let sessionSecret = null;
const loginAttempts = new Map();

function resolveApiKey() {
    if (cachedKey) return cachedKey;
    const fromEnv = (config.API_KEY || '').trim();
    if (fromEnv) {
        cachedKey = fromEnv;
        return cachedKey;
    }
    const keyFile = path.join(config.DATA_DIR, '.api_key');
    try {
        const existing = fs.readFileSync(keyFile, 'utf8').trim();
        if (existing.length >= 24) {
            cachedKey = existing;
            return cachedKey;
        }
    } catch (_) { /* first run */ }
    cachedKey = crypto.randomBytes(24).toString('base64url');
    fs.writeFileSync(keyFile, cachedKey + '\n', { encoding: 'utf8', mode: 0o600 });
    console.log('\n=============================================================');
    console.log('  🔐 API_KEY was not set — generated one and saved it to data/.api_key');
    console.log(`     API key: ${cachedKey}`);
    console.log('     Use it to sign in to the dashboard and as the X-Api-Key header.');
    console.log('=============================================================\n');
    return cachedKey;
}

function getSessionSecret() {
    if (!sessionSecret) {
        sessionSecret = crypto.createHash('sha256').update('botsapp-session:' + resolveApiKey()).digest();
    }
    return sessionSecret;
}

function safeEqual(a, b) {
    const ab = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ab.length !== bb.length) {
        crypto.timingSafeEqual(ab, ab); // keep timing uniform
        return false;
    }
    return crypto.timingSafeEqual(ab, bb);
}

function sign(payload) {
    return crypto.createHmac('sha256', getSessionSecret()).update(payload).digest('base64url');
}

function issueSession(now = Date.now()) {
    const payload = `${now + SESSION_TTL_MS}.${crypto.randomBytes(8).toString('hex')}`;
    return `${payload}.${sign(payload)}`;
}

function verifySession(token, now = Date.now()) {
    if (!token || typeof token !== 'string') return false;
    const parts = token.split('.');
    if (parts.length !== 3) return false;
    const payload = `${parts[0]}.${parts[1]}`;
    if (!safeEqual(parts[2], sign(payload))) return false;
    const expires = parseInt(parts[0], 10);
    return Number.isFinite(expires) && expires > now;
}

function parseCookies(header) {
    const out = {};
    String(header || '').split(';').forEach(pair => {
        const idx = pair.indexOf('=');
        if (idx > 0) {
            const k = pair.slice(0, idx).trim();
            try { out[k] = decodeURIComponent(pair.slice(idx + 1).trim()); } catch (_) { out[k] = pair.slice(idx + 1).trim(); }
        }
    });
    return out;
}

function extractApiKey(headers) {
    const h = headers || {};
    if (h['x-api-key']) return String(h['x-api-key']);
    const auth = h['authorization'];
    if (auth && String(auth).startsWith('Bearer ')) return String(auth).slice(7).trim();
    return null;
}

function hasValidApiKey(headers) {
    const provided = extractApiKey(headers);
    return !!provided && safeEqual(provided, resolveApiKey());
}

function hasValidSession(headers) {
    return verifySession(parseCookies((headers || {}).cookie)[SESSION_COOKIE]);
}

function sameOrigin(origin, host) {
    if (!origin) return true; // non-browser clients
    try {
        return new URL(origin).host.toLowerCase() === String(host || '').toLowerCase();
    } catch (_) {
        return false;
    }
}

const PUBLIC_API_PATHS = new Set(['/health', '/auth/login', '/auth/logout', '/auth/status']);

/** Express middleware for everything under /api */
function apiAuth(req, res, next) {
    if (PUBLIC_API_PATHS.has(req.path)) return next();

    if (hasValidApiKey(req.headers)) return next();

    if (hasValidSession(req.headers)) {
        const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        if (mutating) {
            if (req.headers['x-requested-with'] !== 'XMLHttpRequest' ||
                !sameOrigin(req.headers.origin || req.headers.referer, req.headers.host)) {
                return res.status(403).json({ success: false, error: 'Forbidden', message: 'Cross-site request blocked' });
            }
        }
        return next();
    }

    return res.status(401).json({
        success: false,
        error: 'Unauthorized',
        message: 'Sign in to the dashboard, or send "X-Api-Key: <key>" / "Authorization: Bearer <key>".'
    });
}

/** Middleware for non-API protected resources (e.g. /uploads) */
function requireAuth(req, res, next) {
    if (hasValidApiKey(req.headers) || hasValidSession(req.headers)) return next();
    return res.status(401).send('Unauthorized');
}

function loginRateLimited(ip, now = Date.now()) {
    const list = (loginAttempts.get(ip) || []).filter(t => now - t < LOGIN_WINDOW_MS);
    loginAttempts.set(ip, list);
    return list.length >= LOGIN_MAX_ATTEMPTS;
}

function recordFailedLogin(ip, now = Date.now()) {
    const list = loginAttempts.get(ip) || [];
    list.push(now);
    loginAttempts.set(ip, list);
}

function mountAuthRoutes(router) {
    router.post('/auth/login', (req, res) => {
        const ip = req.ip || 'unknown';
        if (req.headers['x-requested-with'] !== 'XMLHttpRequest' ||
            !sameOrigin(req.headers.origin || req.headers.referer, req.headers.host)) {
            return res.status(403).json({ success: false, error: 'Cross-site request blocked' });
        }
        if (loginRateLimited(ip)) {
            return res.status(429).json({ success: false, error: 'Too many attempts — try again in a few minutes' });
        }
        const key = req.body && req.body.apiKey;
        if (!key || !safeEqual(key, resolveApiKey())) {
            recordFailedLogin(ip);
            return res.status(401).json({ success: false, error: 'Invalid API key' });
        }
        loginAttempts.delete(ip);
        res.cookie(SESSION_COOKIE, issueSession(), {
            httpOnly: true,
            sameSite: 'strict',
            secure: req.secure,
            maxAge: SESSION_TTL_MS,
            path: '/'
        });
        return res.json({ success: true });
    });

    router.post('/auth/logout', (req, res) => {
        res.clearCookie(SESSION_COOKIE, { path: '/' });
        res.json({ success: true });
    });

    router.get('/health', (req, res) => {
        res.json({ status: 'ok', time: new Date().toISOString() });
    });

    router.get('/auth/status', (req, res) => {
        res.json({ authenticated: hasValidApiKey(req.headers) || hasValidSession(req.headers) });
    });
}

/** Socket.io allowRequest hook: same-origin + valid session/API key */
function socketAllowRequest(req, callback) {
    const headers = req.headers || {};
    if (!sameOrigin(headers.origin, headers.host)) return callback('Cross-origin socket refused', false);
    if (hasValidSession(headers) || hasValidApiKey(headers)) return callback(null, true);
    return callback('Unauthorized', false);
}

function securityHeaders(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    next();
}

function _resetForTests() {
    cachedKey = null;
    sessionSecret = null;
    loginAttempts.clear();
}

module.exports = {
    SESSION_COOKIE,
    apiAuth,
    requireAuth,
    mountAuthRoutes,
    socketAllowRequest,
    securityHeaders,
    resolveApiKey,
    issueSession,
    verifySession,
    safeEqual,
    sameOrigin,
    parseCookies,
    _resetForTests
};

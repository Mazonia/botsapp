/**
 * BotsApp security layer (multi-user).
 *
 * - Dashboard users sign in with email + password and get an HMAC-signed,
 *   HttpOnly, SameSite=Strict session cookie. The token carries the user's
 *   sessionVersion, so changing a password or disabling a user signs out
 *   every existing session.
 * - Cookie-authenticated state-changing requests must carry
 *   `X-Requested-With: XMLHttpRequest` and a same-origin Origin (CSRF guard).
 * - The dashboard picks a workspace with the `X-Workspace-Id` header; the
 *   user must be a member. Role checks (agent < admin < owner) run per route.
 * - Integrations use a workspace API key (`X-Api-Key` or `Authorization: Bearer`),
 *   which acts with the admin role inside that one workspace only.
 * - Socket.io connections must be same-origin and authenticated, and only join
 *   the room of the workspace they are allowed to see.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const { ROLE_RANK } = require('./accounts/store');

const SESSION_COOKIE = 'botsapp_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function safeEqual(a, b) {
    const ab = Buffer.from(String(a || ''), 'utf8');
    const bb = Buffer.from(String(b || ''), 'utf8');
    if (ab.length !== bb.length) {
        crypto.timingSafeEqual(ab, ab); // keep timing uniform
        return false;
    }
    return crypto.timingSafeEqual(ab, bb);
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

function sameOrigin(origin, host) {
    if (!origin) return true; // non-browser clients
    try {
        return new URL(origin).host.toLowerCase() === String(host || '').toLowerCase();
    } catch (_) {
        return false;
    }
}

function securityHeaders(req, res, next) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    if (req.secure) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
    next();
}

/** Simple in-memory sliding-window limiter. */
function createLimiter(max, windowMs) {
    const hits = new Map();
    return {
        limited(key, now = Date.now()) {
            const list = (hits.get(key) || []).filter(t => now - t < windowMs);
            hits.set(key, list);
            if (hits.size > 10000) hits.clear();
            return list.length >= max;
        },
        hit(key, now = Date.now()) {
            const list = hits.get(key) || [];
            list.push(now);
            hits.set(key, list);
        },
        reset(key) {
            hits.delete(key);
        },
        clear() {
            hits.clear();
        }
    };
}

function loadOrCreateSecret(file) {
    try {
        const existing = fs.readFileSync(file, 'utf8').trim();
        if (existing.length >= 32) return Buffer.from(existing, 'hex');
    } catch (_) { /* first run */ }
    const secret = crypto.randomBytes(32);
    fs.writeFileSync(file, secret.toString('hex') + '\n', { encoding: 'utf8', mode: 0o600 });
    return secret;
}

function sendError(res, status, message, code) {
    return res.status(status).json({ success: false, error: code || message, message });
}

/**
 * @param {{store: import('./accounts/store').AccountStore, dataDir?: string}} deps
 */
function createSecurity({ store, dataDir = config.DATA_DIR }) {
    const secret = loadOrCreateSecret(path.join(dataDir, '.session_secret'));
    const loginFailures = createLimiter(5, 10 * 60 * 1000);   // per IP + email
    const loginPerIp = createLimiter(30, 10 * 60 * 1000);     // per IP, all emails
    const signupPerIp = createLimiter(10, 60 * 60 * 1000);
    let setupCode = null;

    const sign = (payload) => crypto.createHmac('sha256', secret).update(payload).digest('base64url');

    function issueSession(user, now = Date.now()) {
        const payload = `${user.id}.${user.sessionVersion || 1}.${now + SESSION_TTL_MS}.${crypto.randomBytes(8).toString('hex')}`;
        return `${payload}.${sign(payload)}`;
    }

    /** Returns the signed-in user for a session token, or null. */
    function verifySession(token, now = Date.now()) {
        if (!token || typeof token !== 'string') return null;
        const parts = token.split('.');
        if (parts.length !== 5) return null;
        const payload = parts.slice(0, 4).join('.');
        if (!safeEqual(parts[4], sign(payload))) return null;
        const [userId, version, expires] = parts;
        if (!(parseInt(expires, 10) > now)) return null;
        const user = store.getUser(userId);
        if (!user || user.disabled) return null;
        if (String(user.sessionVersion || 1) !== version) return null;
        return user;
    }

    function userFromHeaders(headers) {
        return verifySession(parseCookies((headers || {}).cookie)[SESSION_COOKIE]);
    }

    function setSessionCookie(req, res, user) {
        res.cookie(SESSION_COOKIE, issueSession(user), {
            httpOnly: true,
            sameSite: 'strict',
            secure: req.secure,
            maxAge: SESSION_TTL_MS,
            path: '/'
        });
    }

    function clearSessionCookie(res) {
        res.clearCookie(SESSION_COOKIE, { path: '/' });
    }

    function csrfOk(req) {
        return req.headers['x-requested-with'] === 'XMLHttpRequest' &&
            sameOrigin(req.headers.origin || req.headers.referer, req.headers.host);
    }

    // --------------------------------------------------------------
    // First-run setup code (printed to the console until an admin exists)
    // --------------------------------------------------------------
    function ensureSetupCode() {
        if (store.hasUsers()) {
            setupCode = null;
            return null;
        }
        if (!setupCode) setupCode = crypto.randomBytes(6).toString('hex').toUpperCase();
        return setupCode;
    }

    function checkSetupCode(code) {
        const c = String(code || '').trim();
        if (!c || store.hasUsers()) return false;
        if (setupCode && safeEqual(c.toUpperCase(), setupCode)) return true;
        // Upgraded installs can also use their existing API key
        const ws = store.findWorkspaceByApiKey(c);
        return Boolean(ws && ws.legacy);
    }

    // --------------------------------------------------------------
    // Express middleware
    // --------------------------------------------------------------
    function resolveWorkspace(req, user) {
        const wanted = req.headers['x-workspace-id'];
        if (wanted) {
            const role = store.getRole(String(wanted), user.id);
            if (!role) return { error: true };
            return { workspace: store.getWorkspace(String(wanted)), role };
        }
        const first = store.listWorkspacesForUser(user.id)[0];
        return first ? { workspace: store.getWorkspace(first.id), role: first.role } : { workspace: null, role: null };
    }

    /** Authenticates every /api request that is not public. Sets req.auth. */
    function authenticate(req, res, next) {
        const key = extractApiKey(req.headers);
        if (key) {
            const ws = store.findWorkspaceByApiKey(key);
            if (!ws) return sendError(res, 401, 'Invalid API key', 'Unauthorized');
            req.auth = { type: 'apiKey', user: null, workspace: ws, role: 'admin' };
            return next();
        }

        const user = userFromHeaders(req.headers);
        if (!user) {
            return sendError(res, 401,
                'Sign in to the dashboard, or send "X-Api-Key: <workspace key>" / "Authorization: Bearer <key>".',
                'Unauthorized');
        }
        const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
        if (mutating && !csrfOk(req)) return sendError(res, 403, 'Cross-site request blocked', 'Forbidden');

        // A stale/foreign X-Workspace-Id only blocks workspace routes; account routes (/me, ...) still work
        const resolved = resolveWorkspace(req, user);
        req.auth = {
            type: 'session',
            user,
            workspace: resolved.error ? null : resolved.workspace,
            role: resolved.error ? null : resolved.role,
            workspaceForbidden: Boolean(resolved.error)
        };
        return next();
    }

    function requireUser(req, res, next) {
        if (!req.auth || !req.auth.user) return sendError(res, 403, 'This action needs a signed-in dashboard user, not an API key', 'Forbidden');
        next();
    }

    function requireWorkspace(req, res, next) {
        if (req.auth && req.auth.workspaceForbidden) {
            return sendError(res, 403, 'You are not a member of this workspace', 'WORKSPACE_FORBIDDEN');
        }
        if (!req.auth || !req.auth.workspace) {
            return sendError(res, 409, 'Create or join a workspace first', 'NO_WORKSPACE');
        }
        next();
    }

    function requireRole(minRole) {
        return (req, res, next) => {
            const role = req.auth && req.auth.role;
            if (!role || ROLE_RANK[role] < ROLE_RANK[minRole]) {
                return sendError(res, 403, `This action needs the ${minRole} role in this workspace`, 'Forbidden');
            }
            next();
        };
    }

    function requireInstanceAdmin(req, res, next) {
        if (!req.auth || !req.auth.user || !req.auth.user.isAdmin) {
            return sendError(res, 403, 'Instance admins only', 'Forbidden');
        }
        next();
    }

    /** Protects /uploads/<workspaceId>/<file> */
    function requireUploadAccess(req, res, next) {
        const wsId = String(req.params.workspaceId || '');
        const key = extractApiKey(req.headers);
        if (key) {
            const ws = store.findWorkspaceByApiKey(key);
            if (ws && ws.id === wsId) return next();
            return res.status(401).send('Unauthorized');
        }
        const user = userFromHeaders(req.headers);
        if (user && store.getRole(wsId, user.id)) return next();
        return res.status(401).send('Unauthorized');
    }

    /** Socket.io middleware: same-origin + authenticated + member of the requested workspace. */
    function socketAuth(socket, next) {
        const headers = socket.request.headers || {};
        if (!sameOrigin(headers.origin, headers.host)) return next(new Error('Cross-origin socket refused'));
        const hs = socket.handshake || {};
        const key = extractApiKey(headers) || (hs.auth && hs.auth.apiKey);
        if (key) {
            const ws = store.findWorkspaceByApiKey(key);
            if (!ws) return next(new Error('Unauthorized'));
            socket.data = { userId: null, workspaceId: ws.id, role: 'admin' };
            return next();
        }
        const user = userFromHeaders(headers);
        if (!user) return next(new Error('Unauthorized'));
        const wanted = hs.auth && hs.auth.workspaceId ? String(hs.auth.workspaceId) : null;
        const role = wanted ? store.getRole(wanted, user.id) : null;
        if (!role) return next(new Error('Forbidden'));
        socket.data = { userId: user.id, workspaceId: wanted, role };
        return next();
    }

    function _resetForTests() {
        loginFailures.clear();
        loginPerIp.clear();
        signupPerIp.clear();
    }

    return {
        SESSION_COOKIE,
        issueSession,
        verifySession,
        userFromHeaders,
        setSessionCookie,
        clearSessionCookie,
        csrfOk,
        ensureSetupCode,
        checkSetupCode,
        authenticate,
        requireUser,
        requireWorkspace,
        requireRole,
        requireInstanceAdmin,
        requireUploadAccess,
        socketAuth,
        limiters: { loginFailures, loginPerIp, signupPerIp },
        _resetForTests
    };
}

module.exports = {
    createSecurity,
    SESSION_COOKIE,
    safeEqual,
    sameOrigin,
    parseCookies,
    extractApiKey,
    securityHeaders,
    sendError
};

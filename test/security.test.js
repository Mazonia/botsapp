// Run with: npm test   (uses Node's built-in test runner — no extra dependencies)
process.env.API_KEY = 'test-api-key-0123456789abcdef';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const security = require('../src/security');

let server;
let base;

before(async () => {
    const app = express();
    app.use(express.json());
    app.use(security.securityHeaders);
    const authRouter = express.Router();
    security.mountAuthRoutes(authRouter);
    app.use('/api', authRouter);
    const api = express.Router();
    api.get('/chats', (req, res) => res.json({ ok: true }));
    api.post('/send', (req, res) => res.json({ sent: true }));
    app.use('/api', security.apiAuth, api);
    app.use('/uploads', security.requireAuth, (req, res) => res.send('file'));
    await new Promise(resolve => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

const XRW = { 'X-Requested-With': 'XMLHttpRequest' };

async function login(key = process.env.API_KEY, extraHeaders = {}) {
    return fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...XRW, ...extraHeaders },
        body: JSON.stringify({ apiKey: key })
    });
}

test('API refuses unauthenticated requests (no more open-by-default)', async () => {
    assert.equal((await fetch(`${base}/api/chats`)).status, 401);
    assert.equal((await fetch(`${base}/api/send`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${base}/uploads/x.jpg`)).status, 401);
});

test('API key via header or bearer works', async () => {
    assert.equal((await fetch(`${base}/api/chats`, { headers: { 'X-Api-Key': process.env.API_KEY } })).status, 200);
    assert.equal((await fetch(`${base}/api/chats`, { headers: { Authorization: `Bearer ${process.env.API_KEY}` } })).status, 200);
    assert.equal((await fetch(`${base}/api/chats`, { headers: { 'X-Api-Key': 'wrong' } })).status, 401);
});

test('health and auth status are public', async () => {
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
    const st = await (await fetch(`${base}/api/auth/status`)).json();
    assert.equal(st.authenticated, false);
});

test('dashboard login sets a hardened session cookie that authorizes reads', async () => {
    const res = await login();
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie');
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Strict/i);
    const session = cookie.split(';')[0];
    assert.equal((await fetch(`${base}/api/chats`, { headers: { cookie: session } })).status, 200);
});

test('cookie-authenticated writes require the CSRF header and same origin', async () => {
    const session = (await login()).headers.get('set-cookie').split(';')[0];
    const noHeader = await fetch(`${base}/api/send`, { method: 'POST', headers: { cookie: session } });
    assert.equal(noHeader.status, 403);
    const crossSite = await fetch(`${base}/api/send`, {
        method: 'POST', headers: { cookie: session, ...XRW, Origin: 'https://evil.example' }
    });
    assert.equal(crossSite.status, 403);
    const ok = await fetch(`${base}/api/send`, { method: 'POST', headers: { cookie: session, ...XRW } });
    assert.equal(ok.status, 200);
});

test('login rejects wrong key, cross-site posts, and is rate limited', async () => {
    security._resetForTests();
    assert.equal((await login('nope', { Origin: 'https://evil.example' })).status, 403);
    for (let i = 0; i < 5; i++) assert.equal((await login('nope')).status, 401);
    assert.equal((await login()).status, 429);
    security._resetForTests();
});

test('forged or expired session tokens are rejected', () => {
    const good = security.issueSession();
    assert.equal(security.verifySession(good), true);
    const [exp, nonce, sig] = good.split('.');
    assert.equal(security.verifySession(`${Number(exp) + 999999}.${nonce}.${sig}`), false);
    assert.equal(security.verifySession(security.issueSession(Date.now() - 13 * 3600 * 1000)), false);
    assert.equal(security.verifySession('garbage'), false);
});

test('socket handshake: cross-origin and unauthenticated connections are refused', () => {
    const decide = headers => new Promise(resolve => security.socketAllowRequest({ headers }, (err, ok) => resolve(ok)));
    const session = `${security.SESSION_COOKIE}=${security.issueSession()}`;
    return Promise.all([
        decide({ host: 'localhost:3001', origin: 'https://evil.example', cookie: session }).then(ok => assert.equal(ok, false)),
        decide({ host: 'localhost:3001', origin: 'http://localhost:3001' }).then(ok => assert.equal(ok, false)),
        decide({ host: 'localhost:3001', origin: 'http://localhost:3001', cookie: session }).then(ok => assert.equal(ok, true)),
        decide({ host: 'localhost:3001', 'x-api-key': process.env.API_KEY }).then(ok => assert.equal(ok, true)),
    ]);
});

test('helpers', () => {
    assert.equal(security.safeEqual('abc', 'abc'), true);
    assert.equal(security.safeEqual('abc', 'abcd'), false);
    assert.equal(security.sameOrigin('http://localhost:3001', 'localhost:3001'), true);
    assert.equal(security.sameOrigin('http://localhost:3001.evil.com', 'localhost:3001'), false);
    assert.deepEqual(security.parseCookies('a=1; b=two%20words'), { a: '1', b: 'two words' });
});

test('every source file parses', () => {
    const { execFileSync } = require('node:child_process');
    const path = require('node:path');
    const fs = require('node:fs');
    const files = [];
    (function walk(dir) {
        for (const f of fs.readdirSync(dir)) {
            const p = path.join(dir, f);
            if (fs.statSync(p).isDirectory()) walk(p);
            else if (p.endsWith('.js')) files.push(p);
        }
    })(path.join(__dirname, '..', 'src'));
    files.push(path.join(__dirname, '..', 'public', 'js', 'app.js'));
    for (const f of files) execFileSync(process.execPath, ['--check', f]);
});

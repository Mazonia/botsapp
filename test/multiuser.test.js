// Accounts, workspaces, roles, API keys and tenant isolation, against the real server (no WhatsApp browser).
const { isolate, client, XRW } = require('./helpers');
const dirs = isolate();

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createServer } = require('../src/index');

let app;
let base;
const alice = () => aliceClient; // instance admin, owner of workspace A
let aliceClient, bob, carol;      // bob: agent in A; carol: owner of workspace B
let wsA, wsB;

before(async () => {
    app = createServer({ autoStart: false });
    await app.start();
    base = `http://127.0.0.1:${app.server.address().port}`;
    aliceClient = client(base);
    bob = client(base);
    carol = client(base);
});

after(async () => {
    await app.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
});

test('fresh install: API is closed and asks for first-run setup', async () => {
    const anon = client(base);
    assert.equal((await anon.get('/api/chats')).status, 401);
    assert.equal((await anon.get('/api/health')).status, 200);
    const st = (await anon.get('/api/auth/status')).json;
    assert.equal(st.authenticated, false);
    assert.equal(st.needsSetup, true);
    assert.equal(st.signupOpen, false);
});

test('setup needs the console setup code and only works once', async () => {
    const bad = await alice().post('/api/auth/setup', { setupCode: 'WRONG', name: 'Alice', email: 'alice@example.com', password: 'alice-password-1' });
    assert.equal(bad.status, 401);

    const code = app.security.ensureSetupCode();
    const ok = await alice().post('/api/auth/setup', { setupCode: code, name: 'Alice', email: 'alice@example.com', password: 'alice-password-1' });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.isAdmin, true);
    assert.equal(ok.json.user.passwordHash, undefined, 'password hash never leaves the server');
    assert.match(ok.res.headers.get('set-cookie'), /HttpOnly/i);
    assert.match(ok.res.headers.get('set-cookie'), /SameSite=Strict/i);

    const again = await client(base).post('/api/auth/setup', { setupCode: code, email: 'x@example.com', password: 'whatever-123' });
    assert.equal(again.status, 409);
});

test('auth endpoints reject cross-site requests', async () => {
    const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example', ...XRW },
        body: JSON.stringify({ email: 'alice@example.com', password: 'alice-password-1' })
    });
    assert.equal(res.status, 403);
    const noHeader = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: 'alice@example.com', password: 'alice-password-1' })
    });
    assert.equal(noHeader.status, 403);
});

test('owner creates a workspace; sign-up is invite-only by default', async () => {
    const created = await alice().post('/api/workspaces', { name: 'Shop A' });
    assert.equal(created.status, 200);
    wsA = created.json.workspace.id;
    assert.equal(created.json.workspace.role, 'owner');
    alice().useWorkspace(wsA);

    const closed = await bob.post('/api/auth/signup', { name: 'Bob', email: 'bob@example.com', password: 'bob-password-1' });
    assert.equal(closed.status, 403);
});

test('workspace invite link signs a teammate up as an agent', async () => {
    const inv = await alice().post('/api/workspace/invites', { role: 'agent', email: 'bob@example.com' });
    assert.equal(inv.status, 200);
    const token = new URL(inv.json.link).searchParams.get('invite');

    const info = await client(base).get(`/api/auth/invites/${token}`);
    assert.equal(info.json.workspace_name, 'Shop A');
    assert.equal(info.json.role, 'agent');

    const wrongEmail = await client(base).post('/api/auth/signup', { email: 'mallory@example.com', password: 'mallory-pass-1', inviteToken: token });
    assert.equal(wrongEmail.status, 400);

    const joined = await bob.post('/api/auth/signup', { name: 'Bob', email: 'bob@example.com', password: 'bob-password-1', inviteToken: token });
    assert.equal(joined.status, 200);
    assert.deepEqual(joined.json.workspaces.map(w => [w.id, w.role]), [[wsA, 'agent']]);
    bob.useWorkspace(wsA);

    // Single use
    assert.equal((await client(base).get(`/api/auth/invites/${token}`)).status, 404);
});

test('agents can work the inbox but cannot link phones, see the QR, or change settings', async () => {
    const status = await bob.get('/api/status');
    assert.equal(status.status, 200);
    assert.equal(status.json.workspace_id, wsA);
    assert.equal(status.json.role, 'agent');
    assert.equal(status.json.qr, null);

    for (const [method, url] of [
        ['post', '/api/reset'], ['post', '/api/session/start'], ['get', '/api/qr'],
        ['post', '/api/webhooks'], ['get', '/api/webhooks'], ['post', '/api/queue/clear'],
        ['post', '/api/campaigns'], ['post', '/api/autoresponder'], ['patch', '/api/workspace'],
        ['post', '/api/workspace/api-key'], ['post', '/api/workspace/invites'], ['get', '/api/admin/overview']
    ]) {
        const r = await bob[method](url, method === 'get' ? undefined : {});
        assert.equal(r.status, 403, `${method.toUpperCase()} ${url} should be forbidden for agents`);
    }

    // Allowed for agents
    assert.equal((await bob.get('/api/campaigns')).status, 200);
    assert.equal((await bob.get('/api/autoresponder')).status, 200);
    assert.equal((await bob.get('/api/workspace/members')).status, 200);
    assert.equal((await bob.post('/api/autoresponder/test', { text: 'hello' })).status, 200);
    // Sending is allowed but WhatsApp isn't linked in tests
    assert.equal((await bob.post('/api/send', { phone: '233200000000', message: 'hi' })).status, 503);
});

test('workspaces are isolated from each other', async () => {
    // Carol joins through an instance (sign-up) invite and creates her own workspace
    const signupInvite = await alice().post('/api/admin/invites', {});
    const token = new URL(signupInvite.json.link).searchParams.get('invite');
    const reg = await carol.post('/api/auth/signup', { name: 'Carol', email: 'carol@example.com', password: 'carol-password-1', inviteToken: token });
    assert.equal(reg.status, 200);
    assert.equal(reg.json.workspaces.length, 0);

    const noWs = await carol.get('/api/status');
    assert.equal(noWs.status, 409);
    assert.equal(noWs.json.error, 'NO_WORKSPACE');

    wsB = (await carol.post('/api/workspaces', { name: 'Shop B' })).json.workspace.id;
    carol.useWorkspace(wsB);
    await carol.post('/api/autoresponder', { name: 'B only', keywords: ['price'], responseText: 'B price list' });

    // Carol cannot point her session at workspace A
    carol.useWorkspace(wsA);
    const forbidden = await carol.get('/api/autoresponder');
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.error, 'WORKSPACE_FORBIDDEN');
    carol.useWorkspace(wsB);

    // Data stays in its own workspace
    const rulesA = (await alice().get('/api/autoresponder')).json.rules.map(r => r.name);
    assert.ok(!rulesA.includes('B only'));
    const rulesB = (await carol.get('/api/autoresponder')).json.rules.map(r => r.name);
    assert.ok(rulesB.includes('B only'));

    // Separate data folders on disk
    assert.ok(fs.existsSync(path.join(dirs.data, 'workspaces', wsA)));
    assert.ok(fs.existsSync(path.join(dirs.data, 'workspaces', wsB)));
});

test('workspace API keys: shown once, scoped to one workspace, revocable', async () => {
    const rotated = await carol.post('/api/workspace/api-key');
    assert.equal(rotated.status, 200);
    const key = rotated.json.api_key;
    assert.match(key, /^ba_/);

    const stored = fs.readFileSync(path.join(dirs.data, 'workspaces.json'), 'utf8');
    assert.ok(!stored.includes(key), 'API keys are stored hashed');

    const viaHeader = await fetch(`${base}/api/status`, { headers: { 'X-Api-Key': key } });
    assert.equal(viaHeader.status, 200);
    assert.equal((await viaHeader.json()).workspace_id, wsB);
    const viaBearer = await fetch(`${base}/api/autoresponder`, { headers: { Authorization: `Bearer ${key}` } });
    assert.ok((await viaBearer.json()).rules.some(r => r.name === 'B only'));

    // The key ignores X-Workspace-Id: it can never reach another workspace
    const cross = await fetch(`${base}/api/status`, { headers: { 'X-Api-Key': key, 'X-Workspace-Id': wsA } });
    assert.equal((await cross.json()).workspace_id, wsB);

    // API keys can't manage accounts
    const asKey = await fetch(`${base}/api/workspace/api-key`, { method: 'POST', headers: { 'X-Api-Key': key } });
    assert.equal(asKey.status, 403);

    assert.equal((await fetch(`${base}/api/status`, { headers: { 'X-Api-Key': 'ba_wrong' } })).status, 401);

    const info = await carol.get('/api/workspace');
    assert.equal(info.json.workspace.api_key.last4, key.slice(-4));

    await carol.del('/api/workspace/api-key');
    assert.equal((await fetch(`${base}/api/status`, { headers: { 'X-Api-Key': key } })).status, 401);
});

test('cookie-authenticated writes need the CSRF header and same origin', async () => {
    const noHeader = await fetch(`${base}/api/autoresponder`, {
        method: 'POST', headers: { cookie: carol.cookie, 'X-Workspace-Id': wsB, 'Content-Type': 'application/json' },
        body: JSON.stringify({ keywords: ['x'], responseText: 'y' })
    });
    assert.equal(noHeader.status, 403);
    const crossSite = await fetch(`${base}/api/autoresponder`, {
        method: 'POST', headers: { cookie: carol.cookie, 'X-Workspace-Id': wsB, 'Content-Type': 'application/json', Origin: 'https://evil.example', ...XRW },
        body: JSON.stringify({ keywords: ['x'], responseText: 'y' })
    });
    assert.equal(crossSite.status, 403);
});

test('role management: only owners touch admins; ownership can be transferred', async () => {
    const bobId = (await bob.get('/api/me')).json.user.id;
    // Promote Bob to admin
    assert.equal((await alice().patch(`/api/workspace/members/${bobId}`, { role: 'admin' })).status, 200);
    assert.equal((await bob.get('/api/qr')).status, 200);

    // Bob (admin) cannot demote or remove the owner
    const aliceId = (await alice().get('/api/me')).json.user.id;
    assert.equal((await bob.patch(`/api/workspace/members/${aliceId}`, { role: 'agent' })).status, 403);
    assert.equal((await bob.del(`/api/workspace/members/${aliceId}`)).status, 403);
    // Owner cannot be removed or leave
    assert.equal((await alice().post('/api/workspace/leave')).status, 400);

    // Back to agent
    assert.equal((await alice().patch(`/api/workspace/members/${bobId}`, { role: 'agent' })).status, 200);
    assert.equal((await bob.get('/api/qr')).status, 403);
});

test('uploaded files are only served to members of their workspace', async () => {
    const file = path.join(dirs.uploads, wsA, 'secret.txt');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'workspace A file');
    assert.equal((await fetch(`${base}/uploads/${wsA}/secret.txt`, { headers: { cookie: alice().cookie } })).status, 200);
    assert.equal((await fetch(`${base}/uploads/${wsA}/secret.txt`, { headers: { cookie: carol.cookie } })).status, 401);
    assert.equal((await fetch(`${base}/uploads/${wsA}/secret.txt`)).status, 401);
    assert.equal((await fetch(`${base}/uploads/..%2fdata/users.json`, { headers: { cookie: alice().cookie } })).status, 404);
});

test('login: wrong password is refused and rate limited per account', async () => {
    app.security._resetForTests();
    const c = client(base);
    for (let i = 0; i < 5; i++) {
        assert.equal((await c.post('/api/auth/login', { email: 'carol@example.com', password: 'nope-nope' })).status, 401);
    }
    assert.equal((await c.post('/api/auth/login', { email: 'carol@example.com', password: 'carol-password-1' })).status, 429);
    app.security._resetForTests();
    assert.equal((await c.post('/api/auth/login', { email: 'CAROL@example.com', password: 'carol-password-1' })).status, 200);
});

test('changing a password signs out other sessions', async () => {
    const otherTab = client(base);
    await otherTab.post('/api/auth/login', { email: 'carol@example.com', password: 'carol-password-1' });
    assert.equal((await otherTab.get('/api/me')).status, 200);

    const changed = await carol.post('/api/me/password', { currentPassword: 'carol-password-1', newPassword: 'carol-password-2' });
    assert.equal(changed.status, 200);
    assert.equal((await carol.get('/api/me')).status, 200, 'the session that changed it stays signed in');
    assert.equal((await otherTab.get('/api/me')).status, 401);
});

test('instance admin can disable users, which ends their sessions', async () => {
    const bobId = (await bob.get('/api/me')).json.user.id;
    assert.equal((await alice().patch(`/api/admin/users/${bobId}`, { disabled: true })).status, 200);
    assert.equal((await bob.get('/api/me')).status, 401);
    assert.equal((await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob-password-1' })).status, 401);
    await alice().patch(`/api/admin/users/${bobId}`, { disabled: false });
    assert.equal((await bob.post('/api/auth/login', { email: 'bob@example.com', password: 'bob-password-1' })).status, 200);

    // The last admin cannot lock themselves out
    const aliceId = (await alice().get('/api/me')).json.user.id;
    assert.equal((await alice().patch(`/api/admin/users/${aliceId}`, { disabled: true })).status, 400);
});

test('workspace limits per user are enforced for non-admins', async () => {
    await alice().patch('/api/admin/settings', { maxWorkspacesPerUser: 1 });
    const second = await carol.post('/api/workspaces', { name: 'Shop B2' });
    assert.equal(second.status, 403);
    await alice().patch('/api/admin/settings', { maxWorkspacesPerUser: 2 });
});

test('socket connections must be same-origin, signed in and a member of the workspace', async () => {
    const decide = (headers, auth) => new Promise(resolve => {
        const socket = { request: { headers }, handshake: { auth } };
        app.security.socketAuth(socket, (err) => resolve(err ? false : socket.data));
    });
    const host = new URL(base).host;
    assert.equal(await decide({ host, origin: 'https://evil.example', cookie: carol.cookie }, { workspaceId: wsB }), false);
    assert.equal(await decide({ host, origin: base }, { workspaceId: wsB }), false);
    assert.equal(await decide({ host, origin: base, cookie: carol.cookie }, { workspaceId: wsA }), false);
    const ok = await decide({ host, origin: base, cookie: carol.cookie }, { workspaceId: wsB });
    assert.equal(ok.workspaceId, wsB);
    assert.equal(ok.role, 'owner');
});

test('deleting a workspace needs its name and removes its data', async () => {
    assert.equal((await carol.del('/api/workspace', { confirmName: 'wrong' })).status, 400);
    assert.equal((await carol.del('/api/workspace', { confirmName: 'Shop B' })).status, 200);
    assert.ok(!fs.existsSync(path.join(dirs.data, 'workspaces', wsB)));
    const me = (await carol.get('/api/me')).json;
    assert.equal(me.workspaces.length, 0);
});

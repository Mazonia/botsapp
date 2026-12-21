// Upgrading from the single-user v2: the existing session, data and API key become the "Default" workspace.
const { isolate, client } = require('./helpers');
const LEGACY_KEY = 'legacy-api-key-0123456789abcdef';
const dirs = isolate({ API_KEY: LEGACY_KEY, WEBHOOK_URLS: 'http://127.0.0.1:9/hook, http://127.0.0.1:9/hook', WEBHOOK_SECRET: 'env-secret' });

const fs = require('node:fs');
const path = require('node:path');

// Lay down a v2 install
fs.mkdirSync(dirs.data, { recursive: true });
fs.mkdirSync(path.join(dirs.auth, 'session'), { recursive: true });
fs.writeFileSync(path.join(dirs.data, 'campaigns.json'), JSON.stringify([{ id: 'camp_old', name: 'Old campaign', status: 'running', contacts: [], stats: { total: 0, sent: 0, failed: 0, pending: 0 } }]));
fs.writeFileSync(path.join(dirs.data, 'autoresponder.json'), JSON.stringify([{ id: 'rule_old', name: 'Old rule', enabled: true, triggerType: 'contains', keywords: ['old'], responseText: 'old reply' }]));
fs.writeFileSync(path.join(dirs.data, '.daily_count.json'), JSON.stringify({ date: new Date().toDateString(), count: 7 }));

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('../src/index');

let app, base;

before(async () => {
    app = createServer({ autoStart: false });
    await app.start();
    base = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
    await app.stop();
    fs.rmSync(dirs.root, { recursive: true, force: true });
});

test('existing data moves into the Default workspace', () => {
    const ws = app.store.getWorkspace('ws_default');
    assert.ok(ws, 'Default workspace created');
    assert.equal(ws.legacy, true);
    const wsDir = path.join(dirs.data, 'workspaces', 'ws_default');
    for (const f of ['campaigns.json', 'autoresponder.json', '.daily_count.json']) {
        assert.ok(fs.existsSync(path.join(wsDir, f)), `${f} moved`);
        assert.ok(!fs.existsSync(path.join(dirs.data, f)), `${f} no longer at the old path`);
    }
    // The linked phone stays linked: the Default workspace keeps the original session folder
    const rt = app.manager.get('ws_default');
    assert.equal(rt.whatsapp.sessionDir, path.join(dirs.auth, 'session'));
    assert.equal(rt.shouldAutoStart(), true);
    // State carried over
    assert.equal(rt.queue.getDailySendCount(), 7);
    assert.equal(rt.campaigns.getCampaign('camp_old').status, 'paused', 'a campaign interrupted by the restart is paused, not stuck');
    assert.equal(rt.responder.getRules()[0].name, 'Old rule');
    // Webhooks seeded from WEBHOOK_URLS, de-duplicated, signed with WEBHOOK_SECRET
    assert.deepEqual(rt.webhooks.getWebhooks().map(w => w.url), ['http://127.0.0.1:9/hook']);
    assert.equal(rt.webhooks.getSecret(), 'env-secret');
});

test('the old API_KEY keeps working for existing integrations', async () => {
    const res = await fetch(`${base}/api/status`, { headers: { 'X-Api-Key': LEGACY_KEY } });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).workspace_id, 'ws_default');
    const bearer = await fetch(`${base}/api/anti-ban-status`, { headers: { Authorization: `Bearer ${LEGACY_KEY}` } });
    assert.equal((await bearer.json()).daily_count, 7);
});

test('the old API key works as the setup code, and the first admin owns the Default workspace', async () => {
    const c = client(base);
    const res = await c.post('/api/auth/setup', { setupCode: LEGACY_KEY, name: 'Owner', email: 'owner@example.com', password: 'owner-password-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.workspaces.map(w => [w.id, w.role, w.name]), [['ws_default', 'owner', 'Default']]);
});

test('new workspaces never get the legacy webhooks or secret', () => {
    const owner = app.store.findUserByEmail('owner@example.com');
    const ws = app.store.createWorkspace({ name: 'Fresh', ownerId: owner.id });
    const rt = app.manager.get(ws.id);
    assert.deepEqual(rt.webhooks.getWebhooks(), []);
    assert.notEqual(rt.webhooks.getSecret(), 'env-secret');
    assert.ok(rt.webhooks.getSecret().length >= 32, 'new workspaces sign webhooks by default');
    assert.equal(rt.whatsapp.sessionDir, path.join(dirs.auth, `session-${ws.id}`));
    assert.equal(rt.shouldAutoStart(), false, 'no browser until someone links a phone');
    // New workspaces start with the bot rules switched off
    assert.ok(rt.responder.getRules().every(r => r.enabled === false));
});

// Per-workspace engine: webhooks (persistence, retries, signing), daily limit, URL safety, media sources.
const { isolate } = require('./helpers');
const dirs = isolate({ WEBHOOK_MAX_ATTEMPTS: '2' });

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { AccountStore } = require('../src/accounts/store');
const { WorkspaceManager } = require('../src/workspaces/manager');
const { assertSafeUrl, classify } = require('../src/utils/urlSafety');

const store = new AccountStore(dirs.data);
const manager = new WorkspaceManager(store);
const ws = store.createWorkspace({ name: 'Test' });
const rt = manager.get(ws.id);

after(() => fs.rmSync(dirs.root, { recursive: true, force: true }));

function listen(handler) {
    const server = http.createServer(handler);
    return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

test('the same webhook endpoint cannot be added twice (localhost == 127.0.0.1)', async () => {
    const hook = await rt.webhooks.addWebhook('http://127.0.0.1:8123/webhooks/whatsapp');
    await assert.rejects(rt.webhooks.addWebhook('http://localhost:8123/webhooks/whatsapp'), /already exists/);
    rt.webhooks.removeWebhook(hook.id);
});

test('deleting every webhook sticks across restarts', async () => {
    await rt.webhooks.addWebhook('http://127.0.0.1:8124/a');
    for (const w of [...rt.webhooks.getWebhooks()]) rt.webhooks.removeWebhook(w.id);
    assert.deepEqual(rt.webhooks.loadWebhooks(), []);
});

test('a corrupt webhooks.json is not overwritten with defaults', () => {
    const file = path.join(rt.dir, 'webhooks.json');
    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(rt.webhooks.loadWebhooks(), []);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
    fs.writeFileSync(file, '[]');
});

test('webhook delivery retries on 5xx and the signature matches the exact body', async () => {
    let hits = 0;
    let verified = false;
    const server = await listen((req, res) => {
        hits++;
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            const expected = 'sha256=' + crypto.createHmac('sha256', ws.settings.webhookSecret).update(body).digest('hex');
            verified = req.headers['x-hub-signature-256'] === expected && req.headers['x-botsapp-workspace'] === ws.id;
            res.statusCode = hits === 1 ? 503 : 200;
            res.end('ok');
        });
    });
    try {
        const outcome = await rt.webhooks.sendToUrl(`http://127.0.0.1:${server.address().port}/hook`, { event: 'test', n: 1 }, 'test');
        assert.equal(outcome.success, true);
        assert.equal(hits, 2);
        assert.equal(verified, true);
    } finally {
        server.close();
    }
});

test('webhook delivery does not retry a 4xx rejection', async () => {
    let hits = 0;
    const server = await listen((req, res) => { hits++; req.resume(); res.statusCode = 400; res.end(); });
    try {
        const outcome = await rt.webhooks.sendToUrl(`http://127.0.0.1:${server.address().port}/`, {}, 'test');
        assert.equal(outcome.success, false);
        assert.equal(hits, 1);
    } finally {
        server.close();
    }
});

test('private webhook targets are refused when the instance disallows them', async () => {
    store.updateInstance({ allowPrivateUrls: false });
    try {
        await assert.rejects(rt.webhooks.addWebhook('http://127.0.0.1:9999/hook'), /private network/);
        const outcome = await rt.webhooks.sendToUrl('http://10.0.0.5/hook', {}, 'test');
        assert.equal(outcome.success, false);
        assert.equal(outcome.retryable, false);
    } finally {
        store.updateInstance({ allowPrivateUrls: true });
    }
});

test('URL safety: metadata/link-local always blocked, private ranges optional', async () => {
    assert.equal(classify('169.254.169.254'), 'blocked');
    assert.equal(classify('::ffff:127.0.0.1'), 'private');
    assert.equal(classify('192.168.1.10'), 'private');
    assert.equal(classify('8.8.8.8'), 'public');
    await assert.rejects(assertSafeUrl('http://169.254.169.254/latest/meta-data', { allowPrivate: true }), /metadata/);
    await assert.rejects(assertSafeUrl('http://127.0.0.1:6379/'), /private network/);
    await assert.doesNotReject(assertSafeUrl('http://127.0.0.1:6379/', { allowPrivate: true }));
    await assert.rejects(assertSafeUrl('file:///etc/passwd'), /http or https/);
    await assert.rejects(assertSafeUrl('http://user:pass@example.com/'), /credentials/);
});

test('media sources: API strings are never read as local file paths', async () => {
    const gw = rt.whatsapp;
    gw.isReady = true;
    gw.client = {
        getNumberId: async () => null,
        getChatById: async () => null,
        sendMessage: async () => ({ id: { _serialized: 'msg_1' } })
    };
    try {
        await assert.rejects(gw.sendMediaMessage('233200000000', path.join(dirs.data, 'users.json')), /Invalid media source/);
        await assert.rejects(gw.sendMediaMessage('233200000000', 'C:\\Windows\\win.ini'), /Invalid media source/);
    } finally {
        gw.isReady = false;
        gw.client = null;
    }
});

test('daily send counter is per workspace and survives a restart', () => {
    rt.queue.incrementDailyCount();
    rt.queue.incrementDailyCount();
    const saved = JSON.parse(fs.readFileSync(path.join(rt.dir, '.daily_count.json'), 'utf8'));
    assert.equal(saved.count, 2);

    const Fresh = rt.queue.constructor;
    const restarted = new Fresh(rt);
    assert.equal(restarted.getDailySendCount(), 2);

    const other = manager.get(store.createWorkspace({ name: 'Other' }).id);
    assert.equal(other.queue.getDailySendCount(), 0);
});

test('the daily limit comes from workspace settings', async () => {
    store.updateWorkspaceSettings(ws.id, { dailyLimit: 2 });
    assert.equal(rt.queue.getStats().daily_limit, 2);
    await assert.rejects(rt.queue.enqueue({ taskFn: async () => 'sent' }), /Daily send limit \(2\)/);
});

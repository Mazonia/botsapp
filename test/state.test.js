// Webhook persistence/retries and the persisted daily anti-ban counter.
// Uses an isolated temp DATA_DIR so the real data/ folder is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'botsapp-test-'));
process.env.DATA_DIR = tmpData;
process.env.WEBHOOK_URLS = 'http://127.0.0.1:9/hook, http://127.0.0.1:9/hook';
process.env.WEBHOOK_MAX_ATTEMPTS = '2';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');

after(() => fs.rmSync(tmpData, { recursive: true, force: true }));

test('WEBHOOK_URLS seeds are de-duplicated and nothing is seeded by default', () => {
    const config = require('../src/config');
    assert.deepEqual(config.WEBHOOK_URLS, ['http://127.0.0.1:9/hook']);
    const webhooks = require('../src/webhooks');
    assert.equal(webhooks.getWebhooks().length, 1);
});

test('the same endpoint cannot be added twice (localhost == 127.0.0.1)', () => {
    const webhooks = require('../src/webhooks');
    const hook = webhooks.addWebhook('http://127.0.0.1:8123/webhooks/whatsapp');
    assert.throws(() => webhooks.addWebhook('http://localhost:8123/webhooks/whatsapp'), /already exists/);
    webhooks.removeWebhook(hook.id);
});

test('deleting every webhook sticks across restarts', () => {
    const webhooks = require('../src/webhooks');
    for (const w of [...webhooks.getWebhooks()]) webhooks.removeWebhook(w.id);
    assert.deepEqual(webhooks.loadWebhooks(), []);
});

test('a corrupt webhooks.json is not overwritten with defaults', () => {
    const webhooks = require('../src/webhooks');
    const file = path.join(tmpData, 'webhooks.json');
    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(webhooks.loadWebhooks(), []);
    assert.equal(fs.readFileSync(file, 'utf8'), '{ not json');
});

test('webhook delivery retries on 5xx and stops on success', async () => {
    const webhooks = require('../src/webhooks');
    let hits = 0;
    const server = http.createServer((req, res) => {
        hits++;
        req.resume();
        res.statusCode = hits === 1 ? 503 : 200;
        res.end('ok');
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/hook`;
    try {
        const outcome = await webhooks.sendToUrl(url, { event: 'test' }, null, 'test');
        assert.equal(outcome.success, true);
        assert.equal(hits, 2);
    } finally {
        server.close();
    }
});

test('webhook delivery does not retry a 4xx rejection', async () => {
    const webhooks = require('../src/webhooks');
    let hits = 0;
    const server = http.createServer((req, res) => { hits++; req.resume(); res.statusCode = 400; res.end(); });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    try {
        const outcome = await webhooks.sendToUrl(`http://127.0.0.1:${server.address().port}/`, {}, null, 'test');
        assert.equal(outcome.success, false);
        assert.equal(hits, 1);
    } finally {
        server.close();
    }
});

test('daily send counter survives a restart (cannot bypass WA_DAILY_LIMIT)', () => {
    const queue = require('../src/queue');
    queue.incrementDailyCount();
    queue.incrementDailyCount();
    const saved = JSON.parse(fs.readFileSync(path.join(tmpData, '.daily_count.json'), 'utf8'));
    assert.equal(saved.count, queue.getDailySendCount());

    // Simulate a fresh process
    const Fresh = queue.constructor;
    const restarted = new Fresh();
    assert.equal(restarted.getDailySendCount(), queue.getDailySendCount());
});

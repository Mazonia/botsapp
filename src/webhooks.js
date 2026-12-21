const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');
const { readJson, writeJson } = require('./utils/jsonStore');
const { assertSafeUrl } = require('./utils/urlSafety');

const MAX_HISTORY = 50;

/** Webhook destinations, signing and delivery for one workspace. */
class WebhookManager {
    /** @param {{dir: string, logger: object, emit: Function, settings: Function, legacy: boolean, allowPrivateUrls: Function}} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        this.logger = ctx.logger;
        this.file = path.join(ctx.dir, 'webhooks.json');
        this.deliveryHistory = [];
        this.webhooks = this.loadWebhooks();
    }

    loadWebhooks() {
        let data;
        try {
            data = readJson(this.file, null);
        } catch (err) {
            this.logger.error('Webhooks', 'Failed to read webhooks file:', err.message);
            return []; // never overwrite a file we failed to parse
        }
        // An empty list is a valid choice: deleting every webhook must stick across restarts
        if (Array.isArray(data)) return data;

        // First run: only the upgraded "Default" workspace is seeded from WEBHOOK_URLS
        const seeds = this.ctx.legacy ? config.WEBHOOK_URLS : [];
        const defaults = seeds.map((url, i) => ({
            id: 'wh_' + (i + 1),
            url,
            events: ['all'],
            enabled: true,
            createdAt: new Date().toISOString()
        }));
        this.saveWebhooks(defaults);
        return defaults;
    }

    saveWebhooks(list = this.webhooks) {
        try {
            writeJson(this.file, list);
            this.webhooks = list;
        } catch (err) {
            this.logger.error('Webhooks', 'Failed to save webhooks file:', err.message);
        }
    }

    getWebhooks() {
        return this.webhooks;
    }

    allowPrivate() {
        return this.ctx.allowPrivateUrls ? this.ctx.allowPrivateUrls() : true;
    }

    async addWebhook(url, events = ['all']) {
        const parsed = await assertSafeUrl(url, { allowPrivate: this.allowPrivate() });
        // Same endpoint twice would deliver every event twice
        const sameEndpoint = (u) => {
            try {
                const a = new URL(u);
                const host = (h) => (h === 'localhost' ? '127.0.0.1' : h);
                return a.protocol === parsed.protocol && host(a.hostname) === host(parsed.hostname)
                    && (a.port || '') === (parsed.port || '') && a.pathname === parsed.pathname && a.search === parsed.search;
            } catch (_) {
                return false;
            }
        };
        if (this.webhooks.some(w => sameEndpoint(w.url))) {
            throw new Error('A webhook for this URL already exists');
        }
        const newHook = {
            id: 'wh_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
            url: String(url).trim(),
            events: Array.isArray(events) && events.length ? events.map(String) : ['all'],
            enabled: true,
            createdAt: new Date().toISOString()
        };
        this.saveWebhooks([...this.webhooks, newHook]);
        this.logger.webhook(`Added webhook destination: ${newHook.url}`);
        return newHook;
    }

    removeWebhook(id) {
        this.saveWebhooks(this.webhooks.filter(w => w.id !== id));
        this.logger.webhook(`Removed webhook ${id}`);
    }

    toggleWebhook(id, enabled) {
        const item = this.webhooks.find(w => w.id === id);
        if (item) {
            item.enabled = Boolean(enabled);
            this.saveWebhooks();
        }
        return item;
    }

    getDeliveryHistory() {
        return this.deliveryHistory;
    }

    getSecret() {
        const s = this.ctx.settings ? this.ctx.settings() : null;
        // null = upgraded workspace that keeps using WEBHOOK_SECRET from .env
        if (s && s.webhookSecret) return s.webhookSecret;
        return this.ctx.legacy ? config.WEBHOOK_SECRET : '';
    }

    signPayload(payloadString) {
        const secret = this.getSecret();
        if (!secret) return null;
        return 'sha256=' + crypto.createHmac('sha256', secret).update(payloadString).digest('hex');
    }

    dispatch(event, data) {
        const payloadObj = {
            event,
            workspace_id: this.ctx.id,
            timestamp: new Date().toISOString(),
            ...data
        };

        const activeHooks = this.webhooks.filter(w => w.enabled && (w.events.includes('all') || w.events.includes(event)));
        for (const hook of activeHooks) {
            this.sendToUrl(hook.url, payloadObj, event).catch(() => {});
        }
    }

    /**
     * Delivers one event with retries: network errors, HTTP 429 and 5xx are retried
     * with backoff (1s, 4s, ...) up to WEBHOOK_MAX_ATTEMPTS. 2xx and other 4xx are final.
     */
    async sendToUrl(url, payload, event) {
        // The exact bytes that are signed are the bytes that are sent
        const body = JSON.stringify(payload);
        const signature = this.signPayload(body);
        const maxAttempts = config.WEBHOOK_MAX_ATTEMPTS;
        let outcome;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            outcome = await this.sendOnce(url, body, signature, event, attempt, maxAttempts);
            if (!outcome.retryable || attempt === maxAttempts) return outcome;
            await new Promise(r => setTimeout(r, 1000 * Math.pow(4, attempt - 1)));
        }
        return outcome;
    }

    record(entry) {
        this.deliveryHistory.unshift(entry);
        if (this.deliveryHistory.length > MAX_HISTORY) this.deliveryHistory.pop();
        if (this.ctx.emit) this.ctx.emit('webhook:delivered', entry);
    }

    async sendOnce(url, body, signature, event, attempt = 1, maxAttempts = 1) {
        const startTime = Date.now();
        const headers = {
            'Content-Type': 'application/json',
            'User-Agent': 'BotsApp-Webhook/3.0',
            'X-BotsApp-Workspace': this.ctx.id
        };
        if (signature) headers['X-Hub-Signature-256'] = signature;
        if (attempt > 1) headers['X-BotsApp-Delivery-Attempt'] = String(attempt);

        const base = {
            id: 'del_' + Date.now() + Math.random().toString(36).substring(2, 5),
            url,
            event,
            attempt,
            timestamp: new Date().toISOString()
        };

        try {
            // Re-checked on every delivery: DNS for a hostname can change after it was added
            await assertSafeUrl(url, { allowPrivate: this.allowPrivate() });
            const res = await axios.post(url, body, {
                headers,
                timeout: 8000,
                maxRedirects: 0,
                validateStatus: () => true // Catch all statuses without throwing
            });

            const duration = Date.now() - startTime;
            const success = res.status >= 200 && res.status < 300;
            this.record({ ...base, statusCode: res.status, durationMs: duration, success });

            if (success) {
                this.logger.webhook(`Delivered [${event}] to ${url} (${res.status} in ${duration}ms)`);
                return { success: true, retryable: false };
            }
            const retryable = res.status === 429 || res.status >= 500;
            this.logger.warn('Webhook', `HTTP ${res.status} from ${url} for event [${event}] (attempt ${attempt}/${maxAttempts}${retryable && attempt < maxAttempts ? ', retrying' : ''})`);
            return { success: false, retryable };
        } catch (err) {
            this.record({ ...base, statusCode: 0, durationMs: Date.now() - startTime, success: false, error: err.message });
            this.logger.error('Webhook', `Failed to deliver [${event}] to ${url} (attempt ${attempt}/${maxAttempts}): ${err.message}`);
            const blocked = /not allowed|private network|must use http|Invalid URL/.test(err.message);
            return { success: false, retryable: !blocked };
        }
    }
}

module.exports = WebhookManager;

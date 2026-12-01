const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const axios = require('axios');
const config = require('./config');
const logger = require('./utils/logger');

const webhooksFilePath = path.join(config.DATA_DIR, 'webhooks.json');
const deliveryHistory = [];
const MAX_HISTORY = 50;

class WebhookManager {
    constructor() {
        this.webhooks = this.loadWebhooks();
        this.eventEmitter = null;
    }

    setEventEmitter(emitter) {
        this.eventEmitter = emitter;
    }

    loadWebhooks() {
        try {
            if (fs.existsSync(webhooksFilePath)) {
                const data = JSON.parse(fs.readFileSync(webhooksFilePath, 'utf8'));
                // An empty list is a valid choice: deleting every webhook must stick across restarts
                if (Array.isArray(data)) {
                    return data;
                }
            }
        } catch (err) {
            logger.error('Webhooks', 'Failed to read webhooks file:', err.message);
            return []; // never overwrite a file we failed to parse
        }

        // First run: seed from WEBHOOK_URLS (empty unless configured)
        const defaults = config.WEBHOOK_URLS.map((url, i) => ({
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
            fs.writeFileSync(webhooksFilePath, JSON.stringify(list, null, 2));
            this.webhooks = list;
        } catch (err) {
            logger.error('Webhooks', 'Failed to save webhooks file:', err.message);
        }
    }

    getWebhooks() {
        return this.webhooks;
    }

    addWebhook(url, events = ['all']) {
        let parsed;
        try {
            parsed = new URL(String(url || '').trim());
        } catch (_) {
            throw new Error('Invalid webhook URL');
        }
        if (!['http:', 'https:'].includes(parsed.protocol)) {
            throw new Error('Webhook URL must use http or https');
        }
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
        const id = 'wh_' + Date.now().toString(36);
        const newHook = {
            id,
            url: url.trim(),
            events: Array.isArray(events) ? events : ['all'],
            enabled: true,
            createdAt: new Date().toISOString()
        };
        this.webhooks.push(newHook);
        this.saveWebhooks();
        logger.webhook(`Added webhook destination: ${url}`);
        return newHook;
    }

    removeWebhook(id) {
        this.webhooks = this.webhooks.filter(w => w.id !== id);
        this.saveWebhooks();
        logger.webhook(`Removed webhook ${id}`);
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
        return deliveryHistory;
    }

    signPayload(payloadString) {
        if (!config.WEBHOOK_SECRET) return null;
        return 'sha256=' + crypto.createHmac('sha256', config.WEBHOOK_SECRET)
            .update(payloadString)
            .digest('hex');
    }

    async dispatch(event, data) {
        const payloadObj = {
            event,
            timestamp: new Date().toISOString(),
            ...data
        };

        const payloadStr = JSON.stringify(payloadObj);
        const signature = this.signPayload(payloadStr);

        const activeHooks = this.webhooks.filter(w => {
            if (!w.enabled) return false;
            if (w.events.includes('all') || w.events.includes(event)) return true;
            return false;
        });

        // Fire asynchronous HTTP requests to all endpoints
        for (const hook of activeHooks) {
            this.sendToUrl(hook.url, payloadObj, signature, event);
        }
    }

    /**
     * Delivers one event with retries: network errors, HTTP 429 and 5xx are retried
     * with backoff (1s, 4s, ...) up to WEBHOOK_MAX_ATTEMPTS. 2xx and other 4xx are final.
     */
    async sendToUrl(url, payload, signature, event) {
        const maxAttempts = config.WEBHOOK_MAX_ATTEMPTS;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            const outcome = await this.sendOnce(url, payload, signature, event, attempt, maxAttempts);
            if (!outcome.retryable || attempt === maxAttempts) return outcome;
            await new Promise(r => setTimeout(r, 1000 * Math.pow(4, attempt - 1)));
        }
    }

    async sendOnce(url, payload, signature, event, attempt = 1, maxAttempts = 1) {
        const startTime = Date.now();
        const headers = {
            'Content-Type': 'application/json',
            'User-Agent': 'BotsApp-Webhook/2.0'
        };

        if (signature) {
            headers['X-Hub-Signature-256'] = signature;
        }
        if (attempt > 1) {
            headers['X-BotsApp-Delivery-Attempt'] = String(attempt);
        }

        try {
            const res = await axios.post(url, payload, {
                headers,
                timeout: 8000,
                validateStatus: () => true // Catch all statuses without throwing
            });

            const duration = Date.now() - startTime;
            const logEntry = {
                id: 'del_' + Date.now() + Math.random().toString(36).substring(2, 5),
                url,
                event,
                statusCode: res.status,
                durationMs: duration,
                success: res.status >= 200 && res.status < 300,
                attempt,
                timestamp: new Date().toISOString()
            };

            deliveryHistory.unshift(logEntry);
            if (deliveryHistory.length > MAX_HISTORY) deliveryHistory.pop();

            if (this.eventEmitter) {
                this.eventEmitter('webhook:delivered', logEntry);
            }

            if (res.status >= 200 && res.status < 300) {
                logger.webhook(`Delivered [${event}] to ${url} (${res.status} in ${duration}ms)`);
                return { success: true, retryable: false };
            }
            const retryable = res.status === 429 || res.status >= 500;
            logger.warn('Webhook', `HTTP ${res.status} from ${url} for event [${event}] (attempt ${attempt}/${maxAttempts}${retryable && attempt < maxAttempts ? ', retrying' : ''})`);
            return { success: false, retryable };
        } catch (err) {
            const duration = Date.now() - startTime;
            const logEntry = {
                id: 'del_' + Date.now() + Math.random().toString(36).substring(2, 5),
                url,
                event,
                statusCode: 0,
                durationMs: duration,
                success: false,
                error: err.message,
                attempt,
                timestamp: new Date().toISOString()
            };

            deliveryHistory.unshift(logEntry);
            if (deliveryHistory.length > MAX_HISTORY) deliveryHistory.pop();

            if (this.eventEmitter) {
                this.eventEmitter('webhook:delivered', logEntry);
            }

            logger.error('Webhook', `Failed to deliver [${event}] to ${url} (attempt ${attempt}/${maxAttempts}): ${err.message}`);
            return { success: false, retryable: true };
        }
    }
}

module.exports = new WebhookManager();


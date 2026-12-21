const path = require('path');
const crypto = require('crypto');
const { readJson, writeJson } = require('./utils/jsonStore');
const phoneUtils = require('./utils/phone');

const TRIGGER_TYPES = ['contains', 'exact', 'startsWith', 'regex'];

// Starter rules for a new workspace. They start disabled so linking a number never
// makes it auto-reply to real customers until the team chooses to.
function starterRules() {
    return [
        {
            id: 'rule_welcome',
            name: 'Welcome & Info Trigger',
            enabled: false,
            triggerType: 'contains',
            keywords: ['hello', 'hi', 'hey', 'start', 'info'],
            responseType: 'text',
            responseText: '👋 Hello {name}! Thank you for contacting us.\n\n🤖 This is an automated response.\n\nReply with *HELP* for options.',
            cooldownSeconds: 300,
            createdAt: new Date().toISOString()
        },
        {
            id: 'rule_help',
            name: 'Help Menu',
            enabled: false,
            triggerType: 'exact',
            keywords: ['help', 'menu', 'options'],
            responseType: 'text',
            responseText: '📋 *Menu Options:*\n\n1️⃣ Account Support\n2️⃣ Product & Service Details\n3️⃣ Talk to an Agent\n\nPlease let us know how we can assist you!',
            cooldownSeconds: 60,
            createdAt: new Date().toISOString()
        }
    ];
}

/** Keyword auto-responder for one workspace. */
class AutoResponder {
    /** @param {{dir: string, logger: object, settings: Function, queue: object, whatsapp: object}} ctx */
    constructor(ctx) {
        this.ctx = ctx;
        this.logger = ctx.logger;
        this.file = path.join(ctx.dir, 'autoresponder.json');
        this.contactCooldowns = new Map(); // `${phone}_${ruleId}` -> lastResponseTimestamp
        this.rules = this.loadRules();
    }

    loadRules() {
        try {
            const data = readJson(this.file, null);
            if (Array.isArray(data)) return data;
        } catch (err) {
            this.logger.error('AutoResponder', 'Failed to load rules:', err.message);
            return [];
        }
        const defaults = starterRules();
        this.saveRules(defaults);
        return defaults;
    }

    saveRules(rules = this.rules) {
        try {
            writeJson(this.file, rules);
            this.rules = rules;
        } catch (err) {
            this.logger.error('AutoResponder', 'Failed to save rules:', err.message);
        }
    }

    getRules() {
        return this.rules;
    }

    sanitize(ruleData, base = {}) {
        const keywordsIn = ruleData.keywords !== undefined ? ruleData.keywords : base.keywords;
        const keywords = (Array.isArray(keywordsIn) ? keywordsIn : String(keywordsIn || '').split(','))
            .map(k => String(k).trim().toLowerCase())
            .filter(Boolean)
            .slice(0, 50);
        const triggerType = TRIGGER_TYPES.includes(ruleData.triggerType) ? ruleData.triggerType : (base.triggerType || 'contains');
        if (triggerType === 'regex') {
            try { new RegExp(keywords[0] || ''); } catch (_) { throw new Error('Invalid regular expression'); }
        }
        return {
            name: String(ruleData.name ?? base.name ?? 'Untitled Rule').slice(0, 100),
            enabled: ruleData.enabled !== undefined ? Boolean(ruleData.enabled) : (base.enabled ?? true),
            triggerType,
            keywords,
            responseType: ruleData.responseType === 'media' ? 'media' : (ruleData.responseType || base.responseType || 'text'),
            responseText: String(ruleData.responseText ?? base.responseText ?? '').slice(0, 4096),
            mediaUrl: ruleData.mediaUrl !== undefined ? (ruleData.mediaUrl || null) : (base.mediaUrl || null),
            cooldownSeconds: Math.max(0, parseInt(ruleData.cooldownSeconds ?? base.cooldownSeconds ?? 180, 10) || 0)
        };
    }

    addRule(ruleData) {
        const rule = {
            id: 'rule_' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex'),
            ...this.sanitize(ruleData),
            createdAt: new Date().toISOString()
        };
        this.saveRules([...this.rules, rule]);
        this.logger.info('AutoResponder', `Added rule: ${rule.name}`);
        return rule;
    }

    updateRule(id, updates) {
        const index = this.rules.findIndex(r => r.id === id);
        if (index === -1) return null;
        const next = [...this.rules];
        next[index] = { ...next[index], ...this.sanitize(updates, next[index]), id };
        this.saveRules(next);
        return next[index];
    }

    deleteRule(id) {
        this.saveRules(this.rules.filter(r => r.id !== id));
        this.logger.info('AutoResponder', `Deleted rule: ${id}`);
        return true;
    }

    isEnabled() {
        const s = this.ctx.settings ? this.ctx.settings() : null;
        return !s || s.autoResponderEnabled !== false;
    }

    async handleIncomingMessage(msg) {
        if (!this.isEnabled()) return;
        if (!msg || msg.fromMe) return; // Do not respond to self

        // Skip group messages by default to prevent spamming groups
        if (msg.from && msg.from.endsWith('@g.us')) return;

        const body = (msg.body || '').trim().toLowerCase();
        if (!body) return;

        const senderPhone = phoneUtils.cleanPhoneFromJid(msg.from);

        for (const rule of this.rules) {
            if (!rule.enabled || !this.testMatch(body, rule)) continue;

            const cooldownKey = `${senderPhone}_${rule.id}`;
            const lastTrigger = this.contactCooldowns.get(cooldownKey) || 0;
            const now = Date.now();
            if (now - lastTrigger < (rule.cooldownSeconds || 60) * 1000) {
                this.logger.antiBan(`Auto-responder skipped for ${senderPhone} (cooldown active)`);
                return;
            }
            if (this.contactCooldowns.size > 5000) this.contactCooldowns.clear();
            this.contactCooldowns.set(cooldownKey, now);

            const contact = await msg.getContact().catch(() => null);
            const pushname = contact?.pushname || contact?.name || 'there';
            const formattedResponse = rule.responseText
                .replace(/\{name\}/gi, pushname)
                .replace(/\{phone\}/gi, senderPhone)
                .replace(/\{time\}/gi, new Date().toLocaleTimeString())
                .replace(/\{date\}/gi, new Date().toLocaleDateString());

            this.logger.info('AutoResponder', `Triggered rule [${rule.name}] for ${senderPhone}`);

            const { queue, whatsapp } = this.ctx;
            // Reply to the exact chat id (works for @lid contacts too)
            const replyTo = msg.from;
            queue.enqueue({
                priority: 'normal',
                meta: { to: senderPhone, category: 'autoresponder', rule: rule.name },
                taskFn: async () => {
                    if (rule.responseType === 'media' && rule.mediaUrl) {
                        return whatsapp.sendMediaMessage(replyTo, rule.mediaUrl, 'attachment', null, formattedResponse);
                    }
                    return whatsapp.sendTextMessage(replyTo, formattedResponse);
                }
            }).catch(err => {
                this.logger.error('AutoResponder', 'Failed to send auto-reply:', err.message);
            });
            break; // Handled by first matching rule
        }
    }

    testMatch(text, rule) {
        const { triggerType, keywords } = rule;
        if (!keywords || keywords.length === 0) return false;

        switch (triggerType) {
            case 'exact':
                return keywords.some(k => text === k.toLowerCase());
            case 'startsWith':
                return keywords.some(k => text.startsWith(k.toLowerCase()));
            case 'regex':
                try {
                    return new RegExp(keywords[0], 'i').test(text);
                } catch (_) {
                    return false;
                }
            case 'contains':
            default:
                return keywords.some(k => text.includes(k.toLowerCase()));
        }
    }
}

module.exports = AutoResponder;

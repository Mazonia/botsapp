const { Client, LocalAuth, MessageMedia, Location, Poll } = require('whatsapp-web.js');
const QRCode = require('qrcode');
const axios = require('axios');
const mime = require('mime-types');
const fs = require('fs');
const path = require('path');
const config = require('./config');
const phoneUtils = require('./utils/phone');
const { assertSafeUrl } = require('./utils/urlSafety');

const MAX_MEDIA_BYTES = 50 * 1024 * 1024;

/**
 * One WhatsApp Web session (one Chromium instance) per workspace.
 *
 * States: IDLE (no browser running) -> STARTING -> QR -> AUTHENTICATING -> CONNECTED.
 * A QR code that nobody scans eventually returns the gateway to IDLE so an
 * unlinked workspace doesn't hold a browser open forever.
 */
class WhatsAppGateway {
    /** @param {object} ctx workspace runtime (id, legacy, logger, emit, queue, webhooks, responder) */
    constructor(ctx) {
        this.ctx = ctx;
        this.logger = ctx.logger;
        this.client = null;
        this.state = 'IDLE';
        this.isReady = false;
        this.latestQrRaw = null;
        this.latestQrDataUrl = null;
        this.clientInfo = null;
        this.reconnectTimer = null;
        this.reconnectAttempts = 0;
        this.shuttingDown = false;
        this.lastError = null;
    }

    /** The upgraded workspace keeps the original `.wwebjs_auth/session` folder so its phone stays linked. */
    get clientId() {
        return this.ctx.legacy ? undefined : this.ctx.id;
    }

    get sessionDir() {
        return path.join(config.AUTH_DIR, this.clientId ? `session-${this.clientId}` : 'session');
    }

    hasSavedSession() {
        return fs.existsSync(this.sessionDir);
    }

    emit(event, data) {
        if (this.ctx.emit) this.ctx.emit(event, data);
    }

    dispatch(event, data) {
        if (this.ctx.webhooks) this.ctx.webhooks.dispatch(event, data);
    }

    setState(state) {
        this.state = state;
        this.isReady = state === 'CONNECTED';
        if (state !== 'QR') {
            this.latestQrRaw = null;
            this.latestQrDataUrl = null;
        }
        this.emit('session:status', this.getStatus());
    }

    /** Destroys the current Chromium-backed client (bounded wait) so its profile lock is released. */
    async destroyClient() {
        const old = this.client;
        this.client = null;
        if (!old || typeof old.destroy !== 'function') return;
        try {
            old.removeAllListeners();
        } catch (_) {}
        await Promise.race([
            old.destroy(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('destroy timeout')), 6000))
        ]).catch(err => this.logger.warn('Gateway', `Previous client teardown: ${err.message}`));
    }

    /** Reconnect with backoff (5s, 10s, 20s ... max 5 min). Only one reconnect is ever pending. */
    scheduleReconnect() {
        if (this.shuttingDown || this.reconnectTimer) return;
        const delay = Math.min(5000 * Math.pow(2, this.reconnectAttempts), 5 * 60 * 1000);
        this.reconnectAttempts++;
        this.setState('RECONNECTING');
        this.logger.info('Gateway', `Reconnecting in ${Math.round(delay / 1000)}s (attempt ${this.reconnectAttempts})...`);
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            try {
                await this.destroyClient();
                if (!this.shuttingDown) this.initialize();
            } catch (e) {
                this.logger.error('Gateway', 'Auto-reconnect handler error:', e.message);
                this.scheduleReconnect();
            }
        }, delay);
    }

    /** Stops the browser but keeps the saved session (used for shutdown and "stop" by an admin). */
    async shutdown() {
        this.shuttingDown = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        await this.destroyClient();
        this.setState('IDLE');
    }

    /** Starts the browser if it is not running. Returns false when it was already running. */
    start() {
        if (this.client || this.reconnectTimer) return false;
        this.shuttingDown = false;
        this.reconnectAttempts = 0;
        this.initialize();
        return true;
    }

    initialize() {
        if (this.client) return;
        this.logger.info('Gateway', 'Initializing WhatsApp Client instance...');
        this.lastError = null;

        const puppeteerOptions = {
            headless: config.HEADLESS,
            args: [
                '--no-sandbox',
                '--disable-setuid-sandbox',
                '--disable-dev-shm-usage',
                '--disable-accelerated-2d-canvas',
                '--no-first-run',
                '--no-zombie-tab',
                '--disable-gpu',
                '--disable-extensions'
            ]
        };
        if (config.PUPPETEER_EXECUTABLE_PATH) {
            puppeteerOptions.executablePath = config.PUPPETEER_EXECUTABLE_PATH;
        }

        const authOptions = { dataPath: config.AUTH_DIR };
        if (this.clientId) authOptions.clientId = this.clientId;

        this.client = new Client({
            authStrategy: new LocalAuth(authOptions),
            puppeteer: puppeteerOptions,
            qrMaxRetries: config.QR_MAX_RETRIES
        });

        this.setState('STARTING');
        this.bindEvents(this.client);

        const client = this.client;
        client.initialize().catch(err => {
            if (this.client !== client) return; // a newer client replaced this one
            this.lastError = err.message || String(err);
            this.logger.error('Gateway', 'Initialization error:', this.lastError);
            this.scheduleReconnect();
        });
    }

    bindEvents(client) {
        client.on('qr', async (qr) => {
            this.latestQrRaw = qr;
            try {
                this.latestQrDataUrl = await QRCode.toDataURL(qr, { margin: 2, scale: 8 });
            } catch (err) {
                this.logger.error('Gateway', 'Failed to generate QR Data URL:', err.message);
            }
            this.state = 'QR';
            this.isReady = false;
            this.logger.info('Gateway', 'QR Code generated. Scan with WhatsApp app.');
            this.emit('session:qr', { qr: this.latestQrDataUrl, raw: qr });
            this.emit('session:status', this.getStatus());
            this.dispatch('session:qr', { hasQr: true });
        });

        client.on('authenticated', () => {
            this.logger.info('Gateway', 'WhatsApp session authenticated. Restoring state...');
            this.setState('AUTHENTICATING');
            this.emit('session:authenticated', { message: 'Restoring saved session...' });
        });

        client.on('ready', async () => {
            this.reconnectAttempts = 0;

            const info = { pushname: 'WhatsApp User', phone: null, wid: null, platform: 'WhatsApp Web' };
            try {
                if (client.info) {
                    info.pushname = client.info.pushname || 'WhatsApp User';
                    info.phone = client.info.wid ? phoneUtils.cleanPhoneFromJid(client.info.wid.user) : null;
                    info.wid = client.info.wid?._serialized || null;
                    info.platform = client.info.platform || 'WhatsApp Web';
                }
            } catch (_) {}
            this.clientInfo = info;

            const { queue } = this.ctx;
            if (!queue.hasSessionStart()) queue.recordSessionStart();

            const age = queue.getSessionAgeHours();
            this.logger.success('Gateway', `WhatsApp Gateway is READY! Connected as: ${info.pushname} (+${info.phone || 'unknown'})`);
            this.logger.antiBan(`Session age: ${age >= 999 ? 'Unknown' : age.toFixed(1) + 'h'}. Rate profile: ${queue.getInterMessageDelay().label}`);

            this.setState('CONNECTED');
            this.emit('session:ready', { ready: true, clientInfo: this.clientInfo });
            this.dispatch('session:ready', { clientInfo: this.clientInfo });
        });

        client.on('auth_failure', (msg) => {
            this.logger.error('Gateway', 'Authentication failure:', msg);
            this.lastError = String(msg || 'Authentication failure');
            this.setState('STARTING');
            this.emit('session:auth_failure', { error: msg });
            this.dispatch('session:auth_failure', { error: msg });
        });

        client.on('disconnected', async (reason) => {
            if (this.client !== client) return;
            const why = String(reason || '');
            this.logger.warn('Gateway', `WhatsApp disconnected: ${why}`);
            this.clientInfo = null;
            this.emit('session:disconnected', { reason: why });
            this.dispatch('session:disconnected', { reason: why });

            // Nobody scanned the QR, or the phone unlinked this device: free the browser and wait
            // for someone to click "Link WhatsApp" instead of reconnecting forever.
            if (/max qrcode retries/i.test(why) || why === 'LOGOUT') {
                this.lastError = why === 'LOGOUT' ? 'The phone unlinked this device.' : 'The QR code expired before it was scanned.';
                await this.destroyClient();
                this.setState('IDLE');
                return;
            }
            this.scheduleReconnect();
        });

        client.on('message', async (msg) => {
            try {
                const senderPhone = phoneUtils.cleanPhoneFromJid(msg.from);
                const isGroup = Boolean(msg.from && msg.from.endsWith('@g.us'));

                const messagePayload = {
                    id: msg.id?._serialized || msg.id?.id,
                    from: msg.from,
                    to: msg.to,
                    phone: senderPhone,
                    body: msg.body,
                    type: msg.type,
                    hasMedia: msg.hasMedia,
                    timestamp: msg.timestamp,
                    isGroup,
                    fromMe: msg.fromMe
                };

                this.logger.info('Message', `Incoming ${isGroup ? 'Group' : 'Direct'} message from +${senderPhone}: "${(msg.body || '').substring(0, 40)}"`);

                this.emit('message:received', messagePayload);
                this.dispatch('message:received', messagePayload);

                await this.ctx.responder.handleIncomingMessage(msg);
            } catch (err) {
                this.logger.error('Message', 'Error processing incoming message:', err.message);
            }
        });

        client.on('message_ack', (msg, ack) => {
            try {
                const rawId = msg?.id?.id || null;
                const serializedId = msg?.id?._serialized || null;
                const messageId = serializedId || rawId || (typeof msg?.id === 'string' ? msg.id : null);
                const phone = msg.to ? phoneUtils.cleanPhoneFromJid(msg.to) : null;

                let status = 'sent';
                if (ack === 2) status = 'delivered';
                if (ack === 3 || ack === 4) status = 'read';
                if (ack === -1) status = 'failed';

                this.logger.info('Ack', `ACK Msg: ${messageId}, Phone: ${phone}, Ack: ${ack}, Status: ${status}`);

                const ackPayload = {
                    message_id: messageId,
                    serialized_id: serializedId,
                    raw_id: rawId,
                    phone,
                    ack,
                    status,
                    timestamp: Date.now()
                };

                this.emit('message:ack', ackPayload);
                this.dispatch('message:ack', ackPayload);
            } catch (err) {
                this.logger.error('Ack', 'Error processing message_ack event:', err.message);
            }
        });

        client.on('message_revoke_everyone', (after, before) => {
            const payload = {
                message_id: after?.id?._serialized || after?.id?.id,
                before_body: before?.body || null
            };
            this.emit('message:revoked', payload);
            this.dispatch('message:revoked', payload);
        });
    }

    requireReady() {
        if (!this.isReady || !this.client) {
            throw new Error('WhatsApp is not connected for this workspace. Link a phone from the dashboard first.');
        }
    }

    async resolveTargetJid(recipient) {
        if (!recipient) return '';
        const raw = String(recipient).trim();

        // Already a group or user JID
        if (raw.endsWith('@g.us') || raw.endsWith('@c.us') || raw.endsWith('@s.whatsapp.net') || raw.endsWith('@lid')) {
            return raw.replace('@s.whatsapp.net', '@c.us');
        }

        // WhatsApp username support (e.g. @username or alphanumeric handle)
        if (phoneUtils.isUsername(raw)) {
            const cleanUser = phoneUtils.normalizeUsername(raw);

            try {
                const contacts = await this.client.getContacts().catch(() => []);
                const found = contacts.find(c =>
                    (c.username && c.username.toLowerCase() === cleanUser) ||
                    (c.id && c.id.user && c.id.user.toLowerCase() === cleanUser) ||
                    (c.pushname && c.pushname.toLowerCase() === cleanUser)
                );
                if (found && found.id && found.id._serialized) {
                    return found.id._serialized;
                }
            } catch (_) {}

            if (this.client && this.client.pupPage) {
                try {
                    const resolvedWid = await this.client.pupPage.evaluate(async (uname) => {
                        if (window.Store) {
                            if (window.Store.Contact && window.Store.Contact.models) {
                                const c = window.Store.Contact.models.find(m =>
                                    (m.username && m.username.toLowerCase() === uname) ||
                                    (m.attributes && m.attributes.username && m.attributes.username.toLowerCase() === uname) ||
                                    (m.verifiedName && m.verifiedName.toLowerCase() === uname)
                                );
                                if (c && c.id) return c.id._serialized;
                            }
                            if (window.Store.QueryUsername) {
                                const res = await window.Store.QueryUsername(uname);
                                if (res && res.wid) return res.wid._serialized;
                            }
                            if (window.Store.WapQuery && window.Store.WapQuery.queryUsername) {
                                const res = await window.Store.WapQuery.queryUsername(uname);
                                if (res && res.wid) return res.wid._serialized;
                            }
                        }
                        return null;
                    }, cleanUser).catch(() => null);
                    if (resolvedWid) return resolvedWid;
                } catch (_) {}
            }

            try {
                if (typeof this.client.getNumberId === 'function') {
                    const id = await this.client.getNumberId(cleanUser);
                    if (id && id._serialized) return id._serialized;
                }
            } catch (_) {}

            return `${cleanUser}@c.us`;
        }

        // Standard phone number resolution
        const cleanPhone = phoneUtils.normalizePhoneNumber(raw);
        let targetJid = `${cleanPhone}@c.us`;
        try {
            if (this.client && typeof this.client.getNumberId === 'function') {
                const numberId = await this.client.getNumberId(cleanPhone);
                if (numberId && numberId._serialized) {
                    targetJid = numberId._serialized;
                }
            }
        } catch (_) {}
        return targetJid;
    }

    async emulateTyping(targetJid, durationMs) {
        try {
            const chat = await this.client.getChatById(targetJid).catch(() => null);
            if (chat && typeof chat.sendStateTyping === 'function') {
                await chat.sendStateTyping().catch(() => {});
                await new Promise(r => setTimeout(r, durationMs));
                await chat.clearState().catch(() => {});
                return;
            }
        } catch (_) {}
        await new Promise(r => setTimeout(r, Math.min(durationMs, 5000)));
    }

    async sendTextMessage(to, message, options = {}) {
        this.requireReady();

        const targetJid = await this.resolveTargetJid(to);
        const typingDuration = this.ctx.queue.calculateTypingDuration(message);

        this.logger.antiBan(`Emulating typing for ${(typingDuration / 1000).toFixed(1)}s to ${to}`);
        await this.emulateTyping(targetJid, typingDuration);

        // Only plain, known-safe send options are passed through from API callers
        const safeOptions = {};
        if (options && typeof options === 'object') {
            if (typeof options.linkPreview === 'boolean') safeOptions.linkPreview = options.linkPreview;
            if (typeof options.quotedMessageId === 'string') safeOptions.quotedMessageId = options.quotedMessageId;
        }

        const response = await this.client.sendMessage(targetJid, String(message), safeOptions);
        const messageId = response?.id?._serialized || response?.id?.id || 'sent_' + Date.now();

        return {
            success: true,
            message: 'Message sent successfully',
            message_id: messageId,
            whatsapp_registered: true,
            response: { id: messageId }
        };
    }

    /** Downloads a remote file, re-checking every redirect hop against the URL safety rules. */
    async fetchMedia(rawUrl, filename) {
        const allowPrivate = this.ctx.allowPrivateUrls ? this.ctx.allowPrivateUrls() : true;
        let url = String(rawUrl);
        for (let hop = 0; hop < 4; hop++) {
            await assertSafeUrl(url, { allowPrivate });
            const res = await axios.get(url, {
                responseType: 'arraybuffer',
                maxRedirects: 0,
                timeout: 30000,
                maxContentLength: MAX_MEDIA_BYTES,
                validateStatus: () => true
            });
            if (res.status >= 300 && res.status < 400 && res.headers.location) {
                url = new URL(res.headers.location, url).toString();
                continue;
            }
            if (res.status < 200 || res.status >= 300) throw new Error(`Media download failed with HTTP ${res.status}`);
            const urlName = decodeURIComponent(path.basename(new URL(url).pathname)) || 'attachment';
            const type = String(res.headers['content-type'] || '').split(';')[0].trim()
                || mime.lookup(urlName) || 'application/octet-stream';
            return new MessageMedia(type, Buffer.from(res.data).toString('base64'), filename && filename !== 'attachment' ? filename : urlName);
        }
        throw new Error('Too many redirects while downloading media');
    }

    /**
     * @param {string|{path: string}} mediaSource http(s) URL or data: URL from API callers,
     *        or `{ path }` for a file BotsApp itself saved (uploads). Plain strings are never
     *        treated as local paths, so API callers cannot read files from the server's disk.
     */
    async sendMediaMessage(to, mediaSource, filename = 'attachment', mimetype = null, caption = '', isVoice = false) {
        this.requireReady();

        const targetJid = await this.resolveTargetJid(to);
        let media = null;

        if (mediaSource && typeof mediaSource === 'object' && typeof mediaSource.path === 'string') {
            const data = fs.readFileSync(mediaSource.path).toString('base64');
            media = new MessageMedia(mimetype || mime.lookup(filename) || 'application/octet-stream', data, filename);
        } else if (typeof mediaSource === 'string') {
            if (/^https?:\/\//i.test(mediaSource)) {
                media = await this.fetchMedia(mediaSource, filename);
            } else if (mediaSource.startsWith('data:')) {
                const matches = mediaSource.match(/^data:([A-Za-z0-9.+\/-]+);base64,(.+)$/);
                if (matches) media = new MessageMedia(matches[1], matches[2], filename);
            }
        } else if (Buffer.isBuffer(mediaSource)) {
            media = new MessageMedia(mimetype || 'application/octet-stream', mediaSource.toString('base64'), filename);
        }

        if (!media) {
            throw new Error('Invalid media source. Upload a file, or pass an http(s) URL or a base64 data URL.');
        }
        if (filename && !media.filename) media.filename = filename;

        const sendOptions = { caption: String(caption || '') };
        if (isVoice) sendOptions.sendAudioAsVoice = true;

        await this.emulateTyping(targetJid, 4000);
        const response = await this.client.sendMessage(targetJid, media, sendOptions);
        const messageId = response?.id?._serialized || response?.id?.id || 'sent_' + Date.now();

        return {
            success: true,
            message: 'Media sent successfully',
            message_id: messageId,
            response: { id: messageId }
        };
    }

    async sendLocationMessage(to, latitude, longitude, description = '') {
        this.requireReady();
        const targetJid = await this.resolveTargetJid(to);
        const location = new Location(parseFloat(latitude), parseFloat(longitude), description);
        const response = await this.client.sendMessage(targetJid, location);
        const messageId = response?.id?._serialized || response?.id?.id;
        return { success: true, message: 'Location sent successfully', message_id: messageId };
    }

    async sendPollMessage(to, title, options, allowMultipleAnswers = false) {
        this.requireReady();
        const targetJid = await this.resolveTargetJid(to);
        const poll = new Poll(title, options, { allowMultipleAnswers: Boolean(allowMultipleAnswers) });
        const response = await this.client.sendMessage(targetJid, poll);
        const messageId = response?.id?._serialized || response?.id?.id;
        return { success: true, message: 'Poll sent successfully', message_id: messageId };
    }

    async sendContactMessage(to, contactCard) {
        this.requireReady();
        const targetJid = await this.resolveTargetJid(to);
        const contactJid = await this.resolveTargetJid(contactCard.phone);
        const contact = await this.client.getContactById(contactJid).catch(() => null);

        if (!contact) {
            throw new Error(`Contact not found for phone: ${contactCard.phone}`);
        }

        const response = await this.client.sendMessage(targetJid, contact);
        const messageId = response?.id?._serialized || response?.id?.id;
        return { success: true, message: 'Contact shared successfully', message_id: messageId };
    }

    async reactToMessage(messageId, emoji) {
        this.requireReady();
        const msg = await this.client.getMessageById(messageId).catch(() => null);
        if (!msg) throw new Error('Message not found');
        await msg.react(emoji);
        return { success: true, message: `Reacted with ${emoji}` };
    }

    async deleteMessage(messageId, everyone = true) {
        this.requireReady();
        const msg = await this.client.getMessageById(messageId).catch(() => null);
        if (!msg) throw new Error('Message not found');
        await msg.delete(Boolean(everyone));
        return { success: true, message: 'Message deleted' };
    }

    async checkNumberRegistered(phoneOrUsername) {
        if (!this.isReady) {
            return { success: false, exists: false, message: 'WhatsApp client is not ready.' };
        }

        const raw = String(phoneOrUsername || '').trim();

        // 1. WhatsApp Username Verification
        if (phoneUtils.isUsername(raw)) {
            const cleanUser = phoneUtils.normalizeUsername(raw);
            try {
                let isFound = false;
                let finalJid = null;

                const contacts = await this.client.getContacts().catch(() => []);
                const found = contacts.find(c =>
                    (c.username && c.username.toLowerCase() === cleanUser) ||
                    (c.id && c.id.user && c.id.user.toLowerCase() === cleanUser)
                );
                if (found) {
                    isFound = true;
                    finalJid = found.id?._serialized || `${cleanUser}@c.us`;
                }

                if (!isFound && this.client && this.client.pupPage) {
                    const resolved = await this.client.pupPage.evaluate(async (uname) => {
                        if (window.Store) {
                            if (window.Store.Contact && window.Store.Contact.models) {
                                const c = window.Store.Contact.models.find(m =>
                                    (m.username && m.username.toLowerCase() === uname) ||
                                    (m.attributes && m.attributes.username && m.attributes.username.toLowerCase() === uname)
                                );
                                if (c && c.id) return c.id._serialized;
                            }
                            if (window.Store.QueryUsername) {
                                const res = await window.Store.QueryUsername(uname);
                                if (res && res.wid) return res.wid._serialized;
                            }
                        }
                        return null;
                    }, cleanUser).catch(() => null);

                    if (resolved) {
                        isFound = true;
                        finalJid = resolved;
                    }
                }

                return {
                    success: true,
                    type: 'username',
                    identifier: '@' + cleanUser,
                    username: cleanUser,
                    exists: isFound,
                    jid: finalJid || `${cleanUser}@c.us`,
                    message: isFound
                        ? `Username @${cleanUser} is verified and registered on WhatsApp.`
                        : `Username @${cleanUser} was not found on WhatsApp.`
                };
            } catch (err) {
                return {
                    success: false,
                    type: 'username',
                    username: cleanUser,
                    exists: false,
                    message: 'Failed to verify WhatsApp username: ' + err.message
                };
            }
        }

        // 2. Phone Number Verification
        const clean = phoneUtils.normalizePhoneNumber(raw);
        const jid = `${clean}@c.us`;

        try {
            let isRegistered = false;
            let finalJid = jid;

            if (typeof this.client.getNumberId === 'function') {
                const numberId = await this.client.getNumberId(clean).catch(() => null);
                if (numberId) {
                    isRegistered = true;
                    finalJid = numberId._serialized || jid;
                }
            }

            if (!isRegistered && typeof this.client.isRegisteredUser === 'function') {
                isRegistered = await this.client.isRegisteredUser(jid).catch(() => false);
            }

            if (!isRegistered) {
                const contact = await this.client.getContactById(jid).catch(() => null);
                if (contact && (contact.isWAContact || contact.isUser)) {
                    isRegistered = true;
                }
            }

            return {
                success: true,
                type: 'phone',
                identifier: '+' + clean,
                phone: clean,
                exists: Boolean(isRegistered),
                jid: finalJid,
                message: isRegistered
                    ? `Phone number +${clean} is registered on WhatsApp.`
                    : `Phone number +${clean} is NOT registered on WhatsApp.`
            };
        } catch (err) {
            return {
                success: false,
                type: 'phone',
                phone: clean,
                exists: false,
                message: 'Failed to verify WhatsApp number: ' + err.message
            };
        }
    }

    async getMessageStatus(phone, messageId = null) {
        if (!this.isReady) {
            return { success: false, exists: false, message: 'WhatsApp client is not ready.' };
        }

        const clean = phoneUtils.normalizePhoneNumber(phone);
        const targetJid = `${clean}@c.us`;

        try {
            const chat = await this.client.getChatById(targetJid).catch(() => null);
            if (!chat) {
                return { success: true, exists: true, phone: clean, found_message: false, status: 'sent', ack: 1 };
            }

            const messages = await chat.fetchMessages({ limit: 15 }).catch(() => []);
            let targetMsg = null;

            if (messageId) {
                targetMsg = messages.find(m => m.id && (m.id.id === messageId || m.id._serialized === messageId || (m.id.id && messageId.includes(m.id.id))));
            }

            if (!targetMsg) {
                targetMsg = [...messages].reverse().find(m => m.fromMe === true);
            }

            if (!targetMsg) {
                return { success: true, exists: true, phone: clean, found_message: false, status: 'sent', ack: 1 };
            }

            const ack = typeof targetMsg.ack === 'number' ? targetMsg.ack : 1;
            let status = 'sent';
            if (ack === 2) status = 'delivered';
            if (ack >= 3) status = 'opened';
            if (ack === -1) status = 'failed';

            return {
                success: true,
                exists: true,
                phone: clean,
                found_message: true,
                message_id: targetMsg.id?._serialized || targetMsg.id?.id,
                ack,
                status,
                delivered: ack >= 2,
                read: ack >= 3,
                timestamp: targetMsg.timestamp
            };
        } catch (err) {
            return { success: false, phone: clean, message: 'Error checking status: ' + err.message };
        }
    }

    async syncStatuses(items) {
        if (!this.isReady) return { success: false, message: 'WhatsApp client is not ready.' };
        if (!Array.isArray(items) || items.length === 0) return { success: true, results: [] };

        const results = [];
        for (const item of items.slice(0, 50)) {
            const phone = item.phone;
            if (!phone) continue;

            const status = await this.getMessageStatus(phone, item.message_id);
            results.push({
                id: item.id,
                phone: phoneUtils.normalizePhoneNumber(phone),
                message_id: status.message_id || item.message_id,
                ack: status.ack || 1,
                status: status.status || 'sent',
                delivered: Boolean(status.delivered),
                read: Boolean(status.read)
            });
        }

        return { success: true, results };
    }

    async getChats(limit = 30) {
        this.requireReady();
        const rawChats = await this.client.getChats();
        return rawChats.slice(0, limit).map(c => ({
            id: c.id._serialized,
            name: c.name || c.id.user,
            isGroup: c.isGroup,
            unreadCount: c.unreadCount,
            timestamp: c.timestamp,
            lastMessage: c.lastMessage ? {
                body: c.lastMessage.body,
                type: c.lastMessage.type,
                timestamp: c.lastMessage.timestamp,
                fromMe: c.lastMessage.fromMe
            } : null
        }));
    }

    async getChatMessages(chatId, limit = 40) {
        this.requireReady();
        const chat = await this.client.getChatById(chatId);
        if (!chat) throw new Error('Chat not found');
        const msgs = await chat.fetchMessages({ limit });
        return msgs.map(m => ({
            id: m.id._serialized,
            from: m.from,
            to: m.to,
            fromMe: m.fromMe,
            body: m.body,
            type: m.type,
            hasMedia: m.hasMedia,
            ack: m.ack,
            timestamp: m.timestamp
        }));
    }

    async searchMessages(query, options = {}) {
        this.requireReady();
        const cleanQuery = String(query || '').trim();
        if (!cleanQuery) return [];

        const searchOpts = {
            limit: options.limit ? parseInt(options.limit, 10) : 30,
            page: options.page ? parseInt(options.page, 10) : 1
        };
        if (options.chatId) searchOpts.chatId = options.chatId;

        try {
            const msgs = await this.client.searchMessages(cleanQuery, searchOpts);
            return (msgs || []).map(m => ({
                id: m.id?._serialized || m.id?.id,
                from: m.from,
                to: m.to,
                body: m.body || '',
                type: m.type,
                timestamp: m.timestamp,
                fromMe: Boolean(m.fromMe),
                hasMedia: Boolean(m.hasMedia),
                chatId: m.fromMe ? m.to : m.from
            }));
        } catch (err) {
            this.logger.warn('Search', 'searchMessages error: ' + err.message);
            return [];
        }
    }

    async markChatRead(chatId) {
        this.requireReady();
        const chat = await this.client.getChatById(chatId);
        if (chat && typeof chat.sendSeen === 'function') {
            await chat.sendSeen();
            return { success: true };
        }
        return { success: false };
    }

    async getContacts() {
        this.requireReady();
        const contacts = await this.client.getContacts();
        return contacts
            .filter(c => c.isWAContact && !c.isGroup)
            .map(c => ({
                id: c.id._serialized,
                number: c.number,
                name: c.name || c.pushname || c.number,
                pushname: c.pushname
            }));
    }

    async getGroups() {
        this.requireReady();
        const chats = await this.client.getChats();
        return chats.filter(c => c.isGroup).map(g => ({
            id: g.id._serialized,
            name: g.name,
            participantsCount: g.groupMetadata?.participants?.length || 0,
            desc: g.groupMetadata?.desc || '',
            owner: g.groupMetadata?.owner?._serialized || null
        }));
    }

    async createGroup(title, participants) {
        this.requireReady();
        const participantJids = participants.map(p => phoneUtils.toJid(p));
        return this.client.createGroup(title, participantJids);
    }

    async getGroupInvite(groupId) {
        this.requireReady();
        const chat = await this.client.getChatById(groupId);
        if (!chat || !chat.isGroup) throw new Error('Group not found');
        const code = await chat.getInviteCode();
        return { invite_code: code, invite_url: `https://chat.whatsapp.com/${code}` };
    }

    async requestPairingCode(phoneNumber) {
        if (!this.client || this.state !== 'QR') {
            throw new Error('Click "Link WhatsApp" first and wait for the QR code, then request a pairing code.');
        }
        const cleanPhone = phoneUtils.normalizePhoneNumber(phoneNumber);
        if (typeof this.client.requestPairingCode === 'function') {
            const code = await this.client.requestPairingCode(cleanPhone);
            this.logger.info('Gateway', `Generated pairing code for +${cleanPhone}`);
            return { success: true, pairing_code: code };
        }
        throw new Error('Pairing code linking is not supported by current client version. Use QR scanning.');
    }

    removeSessionFiles() {
        if (!fs.existsSync(this.sessionDir)) return;
        try {
            fs.rmSync(this.sessionDir, { recursive: true, force: true });
            this.logger.info('Gateway', 'Session directory purged.');
        } catch (e) {
            this.logger.warn('Gateway', `Notice clearing auth directory: ${e.message}`);
        }
    }

    /** Unlinks the phone: stops the browser, deletes this workspace's session and starts a fresh QR. */
    async resetSession() {
        this.logger.warn('Gateway', 'Session reset initiated. Purging authentication tokens...');
        this.clientInfo = null;
        this.shuttingDown = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        await this.destroyClient();
        this.removeSessionFiles();
        this.ctx.queue.resetSessionAge();
        this.shuttingDown = false;
        this.setState('IDLE');

        setTimeout(() => {
            if (!this.shuttingDown) this.start();
        }, 1500);

        return {
            success: true,
            message: 'WhatsApp session reset initiated. New QR code will be available in ~5-10 seconds.'
        };
    }

    /** Workspace deleted: stop the browser and delete its WhatsApp session from disk. */
    async destroy() {
        await this.shutdown();
        this.removeSessionFiles();
    }

    getStatus() {
        const queueStats = this.ctx.queue ? this.ctx.queue.getStats() : {};
        const hasQr = this.state === 'QR' && !!this.latestQrDataUrl;
        // `state` keeps the v2 values (CONNECTED / AUTHENTICATING / INITIALIZING) for existing integrations;
        // `session_state` is the detailed state (IDLE, STARTING, QR, AUTHENTICATING, CONNECTED, RECONNECTING).
        const legacyState = this.state === 'CONNECTED' ? 'CONNECTED'
            : this.state === 'AUTHENTICATING' ? 'AUTHENTICATING'
                : this.state === 'IDLE' ? 'IDLE' : 'INITIALIZING';
        let message;
        if (this.state === 'CONNECTED') message = 'WhatsApp client is active and authenticated.';
        else if (this.state === 'AUTHENTICATING') message = 'WhatsApp client is restoring session... Please wait a few seconds.';
        else if (hasQr) message = 'QR code available. Scan with WhatsApp app.';
        else if (this.state === 'IDLE') message = this.lastError || 'No phone linked yet. Click "Link WhatsApp" to show a QR code.';
        else if (this.state === 'RECONNECTING') message = 'Connection lost. Reconnecting...';
        else message = 'Starting WhatsApp engine... a QR code will appear shortly.';

        return {
            online: true,
            success: true,
            workspace_id: this.ctx.id,
            authenticated: this.isReady,
            state: legacyState,
            session_state: this.state,
            idle: this.state === 'IDLE',
            has_saved_session: this.hasSavedSession(),
            hasQr,
            qr: hasQr ? this.latestQrDataUrl : null,
            rawQr: hasQr ? this.latestQrRaw : null,
            client_info: this.clientInfo,
            ...queueStats,
            message
        };
    }
}

module.exports = WhatsAppGateway;

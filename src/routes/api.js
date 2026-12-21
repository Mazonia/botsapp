/**
 * WhatsApp gateway API. Every route runs inside the caller's workspace
 * (req.rt = that workspace's runtime). Paths and response shapes are the same
 * as v2, so existing integrations keep working with their workspace API key.
 *
 * Roles: agents can chat, send and look things up; admins (and API keys) can
 * also link/unlink the phone, run campaigns, edit bot rules, webhooks and the queue.
 */
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const QRCode = require('qrcode');
const csvUtils = require('../utils/csv');
const { ROLE_RANK } = require('../accounts/store');

function createApiRouter({ manager, security }) {
    const router = express.Router();
    const { requireWorkspace, requireRole } = security;
    const admin = requireRole('admin');

    // Bind the workspace runtime for every gateway route
    router.use(requireWorkspace, (req, res, next) => {
        req.rt = manager.get(req.auth.workspace.id);
        if (!req.rt) return res.status(404).json({ success: false, message: 'Workspace not found' });
        next();
    });

    // Uploads go into the workspace's own folder
    const storage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, req.rt.uploadsDir),
        filename: (req, file, cb) => {
            const ext = path.extname(file.originalname || '').replace(/[^.\w]/g, '').slice(0, 10);
            cb(null, `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`);
        }
    });
    const upload = multer({ storage, limits: { fileSize: 50 * 1024 * 1024 } }); // 50MB max

    const isAdminRole = (req) => ROLE_RANK[req.auth.role] >= ROLE_RANK.admin;
    const recipientOf = (body) => body.to || body.phone || body.username || body.recipient;
    const removeUpload = (file) => { if (file) fs.unlink(file.path, () => {}); };

    // ====================================================================
    // 1. SESSION / CONNECTION
    // ====================================================================

    // GET /api/status - Device & gateway health (the QR code is only shown to admins)
    router.get('/status', (req, res) => {
        const status = req.rt.whatsapp.getStatus();
        if (!isAdminRole(req)) {
            status.qr = null;
            status.rawQr = null;
        }
        status.role = req.auth.role;
        res.json(status);
    });

    // GET /api/qr - Latest QR code data URL
    router.get('/qr', admin, (req, res) => {
        const status = req.rt.whatsapp.getStatus();
        res.json({
            online: true,
            success: true,
            authenticated: status.authenticated,
            hasQr: status.hasQr,
            qr: status.qr,
            rawQr: status.rawQr,
            message: status.message
        });
    });

    // GET /api/qr.png - Raw PNG of latest QR code
    router.get('/qr.png', admin, async (req, res) => {
        const status = req.rt.whatsapp.getStatus();
        if (!status.rawQr) {
            return res.status(404).send('QR code not available yet');
        }
        try {
            const buffer = await QRCode.toBuffer(status.rawQr);
            res.type('png').send(buffer);
        } catch (e) {
            res.status(500).send('Error rendering QR PNG: ' + e.message);
        }
    });

    // POST /api/session/start - Start the WhatsApp engine (shows a QR code if no phone is linked)
    router.post('/session/start', admin, (req, res) => {
        const started = req.rt.whatsapp.start();
        res.json({ success: true, started, ...req.rt.whatsapp.getStatus() });
    });

    // POST /api/session/stop - Stop the browser but keep the linked phone
    router.post('/session/stop', admin, async (req, res) => {
        await req.rt.whatsapp.shutdown();
        res.json({ success: true, ...req.rt.whatsapp.getStatus() });
    });

    // POST /api/reset - Unlink the phone and generate a fresh QR
    router.post('/reset', admin, async (req, res) => {
        const result = await req.rt.whatsapp.resetSession();
        res.json(result);
    });

    // POST /api/pairing-code - Link device using a phone pairing code instead of QR
    router.post('/pairing-code', admin, async (req, res) => {
        const { phone } = req.body;
        if (!phone) {
            return res.status(400).json({ success: false, message: 'Phone number is required' });
        }
        try {
            res.json(await req.rt.whatsapp.requestPairingCode(phone));
        } catch (err) {
            res.status(400).json({ success: false, message: err.message });
        }
    });

    // ====================================================================
    // 2. CORE BACKWARD-COMPATIBLE ENDPOINTS
    // ====================================================================

    const handleCheckUser = async (req, res) => {
        const target = req.body.phone || req.body.username || req.body.identifier || req.body.to;
        if (!target) {
            return res.status(400).json({ success: false, exists: false, message: 'Phone or username parameter is required.' });
        }
        res.json(await req.rt.whatsapp.checkNumberRegistered(target));
    };
    router.post('/check-number', handleCheckUser);
    router.post('/check-user', handleCheckUser);

    router.post('/message-status', async (req, res) => {
        const target = req.body.phone || req.body.username || req.body.to;
        if (!target) {
            return res.status(400).json({ success: false, message: 'Phone or username parameter is required.' });
        }
        res.json(await req.rt.whatsapp.getMessageStatus(target, req.body.message_id));
    });

    router.post('/sync-statuses', async (req, res) => {
        res.json(await req.rt.whatsapp.syncStatuses(req.body.items || []));
    });

    router.get('/anti-ban-status', (req, res) => {
        res.json({ success: true, ...req.rt.queue.getStats() });
    });

    // POST /api/send - Send text message (anti-ban queued, supports phone or @username)
    router.post('/send', async (req, res) => {
        const target = recipientOf(req.body);
        const { message, options = {} } = req.body;
        const priority = req.body.priority === 'high' ? 'high' : 'normal';

        if (!target || !message) {
            return res.status(400).json({
                success: false,
                message: 'Recipient (phone or @username) and message are required in request body.'
            });
        }
        const { whatsapp, queue } = req.rt;
        if (!whatsapp.isReady) {
            return res.status(503).json({
                success: false,
                message: 'WhatsApp client is not ready. Please scan QR code first.'
            });
        }

        try {
            const result = await queue.enqueue({
                priority,
                meta: { to: target, messageSnippet: String(message).substring(0, 30) },
                taskFn: () => whatsapp.sendTextMessage(target, message, options)
            });
            res.json({ ...result, daily_count: queue.getDailySendCount(), daily_limit: queue.dailyLimit });
        } catch (err) {
            req.rt.logger.error('API', `Send error to ${target}:`, err.message);
            res.status(500).json({ success: false, message: 'Failed to send WhatsApp message: ' + err.message, error: err.message });
        }
    });

    // ====================================================================
    // 3. RICH MESSAGING
    // ====================================================================

    // POST /api/messages/media - image, video, audio, voice note, or document
    router.post('/messages/media', upload.single('file'), async (req, res) => {
        const target = recipientOf(req.body);
        const { mediaUrl, caption = '', isVoice = false, filename } = req.body;
        const uploadedFile = req.file;

        if (!target) {
            removeUpload(uploadedFile);
            return res.status(400).json({ success: false, message: 'Recipient (phone or @username) is required.' });
        }
        if (!uploadedFile && !mediaUrl) {
            return res.status(400).json({ success: false, message: 'Either file upload or mediaUrl is required.' });
        }

        try {
            // Uploaded files are passed as { path }; mediaUrl must be http(s) or a data: URL
            const mediaSource = uploadedFile ? { path: uploadedFile.path } : String(mediaUrl);
            const finalFilename = filename || (uploadedFile ? uploadedFile.originalname : 'attachment');
            const result = await req.rt.queue.enqueue({
                priority: 'normal',
                meta: { to: target, type: 'media' },
                taskFn: () => req.rt.whatsapp.sendMediaMessage(
                    target, mediaSource, finalFilename,
                    uploadedFile ? uploadedFile.mimetype : null,
                    caption, String(isVoice) === 'true'
                )
            });
            res.json(result);
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        } finally {
            removeUpload(uploadedFile);
        }
    });

    router.post('/messages/location', async (req, res) => {
        const target = recipientOf(req.body);
        const { latitude, longitude, description = '' } = req.body;
        if (!target || !latitude || !longitude) {
            return res.status(400).json({ success: false, message: 'Recipient, latitude and longitude are required.' });
        }
        try {
            res.json(await req.rt.queue.enqueue({
                priority: 'normal',
                meta: { to: target, type: 'location' },
                taskFn: () => req.rt.whatsapp.sendLocationMessage(target, latitude, longitude, description)
            }));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/messages/poll', async (req, res) => {
        const target = recipientOf(req.body);
        const { title, options, allowMultiple = false } = req.body;
        if (!target || !title || !Array.isArray(options) || options.length < 2) {
            return res.status(400).json({ success: false, message: 'Recipient, title and at least 2 options are required.' });
        }
        try {
            res.json(await req.rt.queue.enqueue({
                priority: 'normal',
                meta: { to: target, type: 'poll' },
                taskFn: () => req.rt.whatsapp.sendPollMessage(target, title, options.map(String), allowMultiple)
            }));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/messages/contact', async (req, res) => {
        const target = recipientOf(req.body);
        const { contactPhone } = req.body;
        if (!target || !contactPhone) {
            return res.status(400).json({ success: false, message: 'Recipient and contactPhone are required.' });
        }
        try {
            res.json(await req.rt.queue.enqueue({
                priority: 'normal',
                meta: { to: target, type: 'contact' },
                taskFn: () => req.rt.whatsapp.sendContactMessage(target, { phone: contactPhone })
            }));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/messages/react', async (req, res) => {
        const { messageId, emoji } = req.body;
        if (!messageId || !emoji) {
            return res.status(400).json({ success: false, message: 'messageId and emoji are required.' });
        }
        try {
            res.json(await req.rt.whatsapp.reactToMessage(messageId, emoji));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/messages/delete', async (req, res) => {
        const { messageId, everyone = true } = req.body;
        if (!messageId) {
            return res.status(400).json({ success: false, message: 'messageId is required.' });
        }
        try {
            res.json(await req.rt.whatsapp.deleteMessage(messageId, everyone));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // ====================================================================
    // 4. CHATS & CONVERSATIONS
    // ====================================================================

    router.get('/messages/search', async (req, res) => {
        const query = req.query.query || req.query.q;
        if (!query) {
            return res.status(400).json({ success: false, message: 'Query parameter is required.' });
        }
        try {
            const results = await req.rt.whatsapp.searchMessages(query, {
                chatId: req.query.chatId,
                limit: req.query.limit,
                page: req.query.page
            });
            res.json({ success: true, query, count: results.length, messages: results });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.get('/chats', async (req, res) => {
        try {
            const chats = await req.rt.whatsapp.getChats(Math.min(parseInt(req.query.limit || '40', 10) || 40, 200));
            res.json({ success: true, chats });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.get('/chats/:id/messages', async (req, res) => {
        try {
            const messages = await req.rt.whatsapp.getChatMessages(req.params.id, Math.min(parseInt(req.query.limit || '50', 10) || 50, 500));
            res.json({ success: true, messages });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/chats/:id/messages', upload.single('file'), async (req, res) => {
        const chatId = req.params.id;
        const { message, caption = '' } = req.body;
        const uploadedFile = req.file;

        try {
            if (uploadedFile) {
                return res.json(await req.rt.queue.enqueue({
                    priority: 'normal',
                    meta: { to: chatId, type: 'chat_media' },
                    taskFn: () => req.rt.whatsapp.sendMediaMessage(
                        chatId, { path: uploadedFile.path }, uploadedFile.originalname, uploadedFile.mimetype, caption || message || ''
                    )
                }));
            }
            if (!message) {
                return res.status(400).json({ success: false, message: 'Message text or file attachment is required.' });
            }
            res.json(await req.rt.queue.enqueue({
                priority: 'normal',
                meta: { to: chatId, type: 'chat_text' },
                taskFn: () => req.rt.whatsapp.sendTextMessage(chatId, message)
            }));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        } finally {
            removeUpload(uploadedFile);
        }
    });

    router.post('/chats/:id/read', async (req, res) => {
        try {
            res.json(await req.rt.whatsapp.markChatRead(req.params.id));
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // ====================================================================
    // 5. CONTACTS & NUMBER VALIDATION
    // ====================================================================

    router.get('/contacts', async (req, res) => {
        try {
            res.json({ success: true, contacts: await req.rt.whatsapp.getContacts() });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/contacts/validate-bulk', async (req, res) => {
        const { numbers } = req.body;
        if (!Array.isArray(numbers) || numbers.length === 0) {
            return res.status(400).json({ success: false, message: 'numbers array is required' });
        }
        const results = [];
        for (const num of numbers.slice(0, 150)) {
            const r = await req.rt.whatsapp.checkNumberRegistered(num);
            results.push({ phone: num, exists: r.exists, jid: r.jid || null, message: r.message });
        }
        res.json({
            success: true,
            total: results.length,
            registered: results.filter(r => r.exists).length,
            unregistered: results.filter(r => !r.exists).length,
            results
        });
    });

    router.post('/contacts/validate-csv', upload.single('csvFile'), async (req, res) => {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'CSV file is required.' });
        }
        try {
            const parsed = csvUtils.parseCsv(fs.readFileSync(req.file.path, 'utf8'));
            if (parsed.length === 0) {
                return res.status(400).json({ success: false, message: 'No valid phone numbers found in CSV file.' });
            }
            const results = [];
            for (const item of parsed.slice(0, 200)) {
                const r = await req.rt.whatsapp.checkNumberRegistered(item.phone);
                results.push({ phone: item.phone, name: item.name, exists: r.exists, jid: r.jid || null });
            }
            res.json({
                success: true,
                total: results.length,
                registered: results.filter(r => r.exists).length,
                unregistered: results.filter(r => !r.exists).length,
                results
            });
        } catch (err) {
            res.status(500).json({ success: false, message: 'CSV processing failed: ' + err.message });
        } finally {
            removeUpload(req.file);
        }
    });

    router.post('/contacts/export-csv', (req, res) => {
        const { results } = req.body;
        if (!Array.isArray(results) || results.length === 0) {
            return res.status(400).json({ success: false, message: 'results array is required.' });
        }
        const headers = ['phone', 'name', 'status', 'jid'];
        const rows = results.map(r => ({
            phone: r.phone,
            name: r.name || '',
            status: r.exists ? 'REGISTERED' : 'UNREGISTERED',
            jid: r.jid || ''
        }));
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', 'attachment; filename="whatsapp-validation-results.csv"');
        res.send(csvUtils.generateCsv(headers, rows));
    });

    // ====================================================================
    // 6. GROUPS
    // ====================================================================

    router.get('/groups', async (req, res) => {
        try {
            res.json({ success: true, groups: await req.rt.whatsapp.getGroups() });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.post('/groups/create', admin, async (req, res) => {
        const { title, participants } = req.body;
        if (!title || !Array.isArray(participants) || participants.length === 0) {
            return res.status(400).json({ success: false, message: 'title and participants array required.' });
        }
        try {
            res.json({ success: true, result: await req.rt.whatsapp.createGroup(title, participants) });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    router.get('/groups/:id/invite', async (req, res) => {
        try {
            res.json({ success: true, ...(await req.rt.whatsapp.getGroupInvite(req.params.id)) });
        } catch (err) {
            res.status(500).json({ success: false, message: err.message });
        }
    });

    // ====================================================================
    // 7. BROADCAST CAMPAIGNS (admin)
    // ====================================================================

    router.get('/campaigns', (req, res) => {
        res.json({ success: true, campaigns: req.rt.campaigns.getCampaigns() });
    });

    router.post('/campaigns', admin, (req, res) => {
        const { name, template, contacts: rawContacts, mediaUrl, intervalSeconds } = req.body;
        if (!template || !Array.isArray(rawContacts) || rawContacts.length === 0) {
            return res.status(400).json({ success: false, message: 'template and contacts array are required.' });
        }
        if (mediaUrl && !/^(https?:\/\/|data:)/i.test(String(mediaUrl))) {
            return res.status(400).json({ success: false, message: 'mediaUrl must be an http(s) URL or a data: URL.' });
        }
        const camp = req.rt.campaigns.createCampaign({ name, template, contacts: rawContacts, mediaUrl, intervalSeconds });
        res.json({ success: true, campaign: camp });
    });

    router.post('/campaigns/upload-csv', admin, upload.single('csvFile'), (req, res) => {
        if (!req.file) {
            return res.status(400).json({ success: false, message: 'CSV file is required.' });
        }
        try {
            const parsed = csvUtils.parseCsv(fs.readFileSync(req.file.path, 'utf8'));
            if (parsed.length === 0) {
                return res.status(400).json({ success: false, message: 'No valid phone numbers found in CSV file.' });
            }
            res.json({ success: true, count: parsed.length, preview: parsed.slice(0, 5), contacts: parsed });
        } catch (err) {
            res.status(500).json({ success: false, message: 'Failed to parse CSV: ' + err.message });
        } finally {
            removeUpload(req.file);
        }
    });

    const campaignAction = (fn) => async (req, res) => {
        try {
            res.json({ success: true, campaign: await fn(req.rt.campaigns, req.params.id) });
        } catch (err) {
            res.status(400).json({ success: false, message: err.message });
        }
    };
    router.post('/campaigns/:id/start', admin, campaignAction((c, id) => c.startCampaign(id)));
    router.post('/campaigns/:id/pause', admin, campaignAction((c, id) => c.pauseCampaign(id)));
    router.post('/campaigns/:id/resume', admin, campaignAction((c, id) => c.resumeCampaign(id)));
    router.post('/campaigns/:id/cancel', admin, campaignAction((c, id) => c.cancelCampaign(id)));

    router.delete('/campaigns/:id', admin, (req, res) => {
        req.rt.campaigns.deleteCampaign(req.params.id);
        res.json({ success: true });
    });

    // ====================================================================
    // 8. AUTO-RESPONDER (edit = admin, view/test = everyone)
    // ====================================================================

    router.get('/autoresponder', (req, res) => {
        res.json({ success: true, rules: req.rt.responder.getRules(), enabled: req.rt.responder.isEnabled() });
    });

    router.post('/autoresponder', admin, (req, res) => {
        const { keywords, responseText } = req.body;
        if (!keywords || !responseText) {
            return res.status(400).json({ success: false, message: 'keywords and responseText are required.' });
        }
        try {
            res.json({ success: true, rule: req.rt.responder.addRule(req.body) });
        } catch (err) {
            res.status(400).json({ success: false, message: err.message });
        }
    });

    router.post('/autoresponder/test', (req, res) => {
        const { text } = req.body;
        if (!text) {
            return res.status(400).json({ success: false, message: 'text is required.' });
        }
        const clean = String(text).trim().toLowerCase();
        const matchedRule = req.rt.responder.getRules().find(rule => rule.enabled && req.rt.responder.testMatch(clean, rule)) || null;
        res.json({ success: true, matched: Boolean(matchedRule), rule: matchedRule });
    });

    router.put('/autoresponder/:id', admin, (req, res) => {
        try {
            const updated = req.rt.responder.updateRule(req.params.id, req.body);
            if (!updated) return res.status(404).json({ success: false, message: 'Rule not found' });
            res.json({ success: true, rule: updated });
        } catch (err) {
            res.status(400).json({ success: false, message: err.message });
        }
    });

    router.post('/autoresponder/:id/toggle', admin, (req, res) => {
        const rule = req.rt.responder.getRules().find(r => r.id === req.params.id);
        if (!rule) return res.status(404).json({ success: false, message: 'Rule not found' });
        res.json({ success: true, rule: req.rt.responder.updateRule(req.params.id, { enabled: !rule.enabled }) });
    });

    router.delete('/autoresponder/:id', admin, (req, res) => {
        req.rt.responder.deleteRule(req.params.id);
        res.json({ success: true });
    });

    // ====================================================================
    // 9. WEBHOOKS (admin)
    // ====================================================================

    router.get('/webhooks', admin, (req, res) => {
        res.json({ success: true, webhooks: req.rt.webhooks.getWebhooks() });
    });

    router.post('/webhooks', admin, async (req, res) => {
        const { url, events } = req.body;
        if (!url) return res.status(400).json({ success: false, message: 'url is required' });
        try {
            res.json({ success: true, webhook: await req.rt.webhooks.addWebhook(url, events) });
        } catch (err) {
            res.status(400).json({ success: false, message: err.message });
        }
    });

    router.delete('/webhooks/:id', admin, (req, res) => {
        req.rt.webhooks.removeWebhook(req.params.id);
        res.json({ success: true });
    });

    router.post('/webhooks/:id/toggle', admin, (req, res) => {
        const hook = req.rt.webhooks.getWebhooks().find(w => w.id === req.params.id);
        if (!hook) return res.status(404).json({ success: false, message: 'Webhook not found' });
        res.json({ success: true, webhook: req.rt.webhooks.toggleWebhook(hook.id, !hook.enabled) });
    });

    // POST /api/webhooks/test - Send a signed test ping to a URL
    router.post('/webhooks/test', admin, async (req, res) => {
        const { url } = req.body;
        if (!url) return res.status(400).json({ success: false, message: 'url is required' });
        const outcome = await req.rt.webhooks.sendToUrl(url, {
            event: 'test:ping',
            workspace_id: req.rt.id,
            message: 'BotsApp Webhook Test Event',
            timestamp: new Date().toISOString()
        }, 'test:ping');
        res.json({
            success: Boolean(outcome && outcome.success),
            message: outcome && outcome.success ? 'Test webhook delivered' : 'Test webhook was not accepted. See Recent Webhook Deliveries.'
        });
    });

    router.get('/webhooks/history', admin, (req, res) => {
        res.json({ success: true, history: req.rt.webhooks.getDeliveryHistory() });
    });

    // ====================================================================
    // 10. LOGS & QUEUE CONTROLS
    // ====================================================================

    router.get('/logs', (req, res) => {
        res.json({ success: true, logs: req.rt.logger.getMemoryLogs() });
    });

    router.post('/queue/clear', admin, (req, res) => {
        res.json({ success: true, cleared_count: req.rt.queue.clear() });
    });

    router.post('/queue/pause', admin, (req, res) => {
        req.rt.queue.pause();
        res.json({ success: true, is_paused: true });
    });

    router.post('/queue/resume', admin, (req, res) => {
        req.rt.queue.resume();
        res.json({ success: true, is_paused: false });
    });

    return router;
}

module.exports = createApiRouter;

const fs = require('fs');
const path = require('path');
const config = require('../config');
const rootLogger = require('../utils/logger');
const SendQueue = require('../queue');
const WebhookManager = require('../webhooks');
const AutoResponder = require('../responder');
const CampaignManager = require('../campaigns');
const WhatsAppGateway = require('../whatsapp');

/**
 * Everything that belongs to one workspace: its WhatsApp session, send queue,
 * webhooks, auto-responder, campaigns, logs, data folder and uploads folder.
 * Modules reach each other through this object, never through globals.
 */
class WorkspaceRuntime {
    /**
     * @param {object} workspace record from the AccountStore
     * @param {{store: object, emit: Function}} deps emit(workspaceId, event, payload)
     */
    constructor(workspace, { store, emit }) {
        this.id = workspace.id;
        this.legacy = Boolean(workspace.legacy);
        this.store = store;
        this.dir = path.join(config.WORKSPACES_DIR, this.id);
        this.uploadsDir = path.join(config.UPLOADS_DIR, this.id);
        fs.mkdirSync(this.dir, { recursive: true });
        fs.mkdirSync(this.uploadsDir, { recursive: true });

        this.emit = (event, payload) => {
            if (emit) emit(this.id, event, payload);
        };
        this.logger = rootLogger.child(`ws:${this.id}`, this.emit);

        this.queue = new SendQueue(this);
        this.webhooks = new WebhookManager(this);
        this.responder = new AutoResponder(this);
        this.whatsapp = new WhatsAppGateway(this);
        this.campaigns = new CampaignManager(this);
    }

    settings() {
        const ws = this.store.getWorkspace(this.id);
        return ws ? ws.settings : {};
    }

    allowPrivateUrls() {
        // The upgraded single-tenant workspace always keeps its local integrations working
        return this.legacy || this.store.getInstance().allowPrivateUrls;
    }

    /** Should the browser start when the server boots? */
    shouldAutoStart() {
        return this.legacy || this.whatsapp.hasSavedSession();
    }

    async stop() {
        this.campaigns.stop();
        await this.whatsapp.shutdown();
    }

    /** Deletes everything on disk for this workspace. */
    async destroy() {
        this.campaigns.stop();
        this.queue.stop();
        await this.whatsapp.destroy();
        for (const dir of [this.dir, this.uploadsDir]) {
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
        }
    }
}

module.exports = WorkspaceRuntime;

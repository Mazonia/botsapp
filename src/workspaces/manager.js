const fs = require('fs');
const path = require('path');
const config = require('../config');
const logger = require('../utils/logger');
const WorkspaceRuntime = require('./runtime');
const { LEGACY_WORKSPACE_ID } = require('../accounts/store');

/** Owns one WorkspaceRuntime per workspace and starts/stops their browsers. */
class WorkspaceManager {
    constructor(store) {
        this.store = store;
        this.runtimes = new Map();
        this.emitter = null;
        this.bootTimers = [];
    }

    /** emit(workspaceId, event, payload) — wired to Socket.io rooms in index.js */
    setEmitter(fn) {
        this.emitter = fn;
    }

    /** Returns the runtime for a workspace, creating it on first use. */
    get(workspaceId) {
        if (this.runtimes.has(workspaceId)) return this.runtimes.get(workspaceId);
        const ws = this.store.getWorkspace(workspaceId);
        if (!ws) return null;
        const rt = new WorkspaceRuntime(ws, {
            store: this.store,
            emit: (id, event, payload) => { if (this.emitter) this.emitter(id, event, payload); }
        });
        this.runtimes.set(workspaceId, rt);
        return rt;
    }

    /**
     * Starts the browsers of workspaces that have a linked phone, a few seconds apart
     * so a server with many workspaces doesn't launch every Chromium at once.
     */
    startAll({ staggerMs = 4000 } = {}) {
        let delay = 0;
        for (const ws of this.store.listWorkspaces()) {
            const rt = this.get(ws.id);
            if (!rt.shouldAutoStart()) continue;
            const timer = setTimeout(() => rt.whatsapp.start(), delay);
            this.bootTimers.push(timer);
            delay += staggerMs;
        }
    }

    async remove(workspaceId) {
        const rt = this.get(workspaceId);
        if (rt) await rt.destroy();
        this.runtimes.delete(workspaceId);
        this.store.deleteWorkspace(workspaceId);
    }

    async stopAll() {
        this.bootTimers.forEach(clearTimeout);
        await Promise.all([...this.runtimes.values()].map(rt => rt.stop().catch(() => {})));
    }

    runningCount() {
        return [...this.runtimes.values()].filter(rt => rt.whatsapp.client).length;
    }

    summary(workspaceId) {
        const rt = this.runtimes.get(workspaceId);
        if (!rt) return { session_state: 'IDLE', phone: null };
        const st = rt.whatsapp;
        return {
            session_state: st.state,
            phone: st.clientInfo ? st.clientInfo.phone : null,
            daily_count: rt.queue.getDailySendCount()
        };
    }
}

/**
 * Upgrade path from the single-tenant v2: if this server already has state
 * (a linked phone, webhooks, campaigns, an API key), move it into a "Default"
 * workspace so nothing is lost. The first admin account becomes its owner.
 */
function migrateLegacyInstall(store) {
    if (store.listWorkspaces().length > 0) return null;

    const dataFile = (f) => path.join(config.DATA_DIR, f);
    const legacyKeyFile = dataFile('.api_key');
    const indicators = [
        Boolean(config.API_KEY),
        fs.existsSync(legacyKeyFile),
        fs.existsSync(path.join(config.AUTH_DIR, 'session')),
        ...['webhooks.json', 'campaigns.json', '.daily_count.json', '.session_start'].map(f => fs.existsSync(dataFile(f)))
    ];
    if (!indicators.some(Boolean)) return null;

    const ws = store.createWorkspace({ id: LEGACY_WORKSPACE_ID, name: 'Default', legacy: true });
    const dest = path.join(config.WORKSPACES_DIR, ws.id);
    fs.mkdirSync(dest, { recursive: true });
    for (const f of ['webhooks.json', 'campaigns.json', 'autoresponder.json', '.daily_count.json', '.session_start']) {
        const from = dataFile(f);
        if (fs.existsSync(from)) {
            try {
                fs.renameSync(from, path.join(dest, f));
            } catch (err) {
                logger.warn('Migration', `Could not move ${f}: ${err.message}`);
            }
        }
    }

    // The key that was generated into data/.api_key keeps working (env API_KEY is honoured separately)
    if (!config.API_KEY && fs.existsSync(legacyKeyFile)) {
        try {
            const key = fs.readFileSync(legacyKeyFile, 'utf8').trim();
            if (key.length >= 24) store.importApiKey(ws.id, key);
        } catch (_) {}
    }

    logger.success('Migration', 'Moved the existing WhatsApp session and data into the "Default" workspace.');
    return ws;
}

module.exports = { WorkspaceManager, migrateLegacyInstall };

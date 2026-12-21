const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const path = require('path');
const config = require('./config');
const logger = require('./utils/logger');
const { AccountStore } = require('./accounts/store');
const { WorkspaceManager, migrateLegacyInstall } = require('./workspaces/manager');
const { createSecurity, securityHeaders } = require('./security');
const { createAccountRouters, accountErrorHandler } = require('./routes/account');
const createApiRouter = require('./routes/api');

/**
 * Builds the app without listening, so tests can run it on a random port.
 * @param {{autoStart?: boolean}} options autoStart=false skips launching WhatsApp browsers
 */
function createServer({ autoStart = true } = {}) {
    const store = new AccountStore(config.DATA_DIR);
    migrateLegacyInstall(store);

    const manager = new WorkspaceManager(store);
    const security = createSecurity({ store });

    const app = express();
    const server = http.createServer(app);
    if (config.TRUST_PROXY !== false) app.set('trust proxy', config.TRUST_PROXY);

    // Same-origin, authenticated sockets only; each socket joins the room of one workspace
    const io = new Server(server, { maxHttpBufferSize: 1e6 });
    io.use(security.socketAuth);
    const room = (workspaceId) => `ws:${workspaceId}`;
    manager.setEmitter((workspaceId, event, payload) => {
        // The QR code links a phone to the workspace, so agents never receive it
        if (event === 'session:qr' || event === 'session:status') {
            io.in(room(workspaceId)).fetchSockets().then(sockets => {
                for (const s of sockets) {
                    if (s.data.role !== 'agent') s.emit(event, payload);
                    else if (event === 'session:status') s.emit(event, { ...payload, qr: null, rawQr: null });
                }
            }).catch(() => {});
            return;
        }
        io.to(room(workspaceId)).emit(event, payload);
    });

    io.on('connection', (socket) => {
        const { workspaceId, role } = socket.data;
        socket.join(room(workspaceId));
        if (socket.data.userId) socket.join(`user:${socket.data.userId}`);

        const rt = manager.get(workspaceId);
        if (!rt) return socket.disconnect(true);
        const status = rt.whatsapp.getStatus();
        if (role === 'agent') { status.qr = null; status.rawQr = null; }
        socket.emit('session:status', status);
        socket.emit('queue:update', rt.queue.getStats());
        socket.emit('logs:batch', rt.logger.getMemoryLogs().slice(0, 50));
    });

    /** Disconnect live dashboards after someone loses access (removed, disabled, role changed, workspace deleted). */
    async function revoke(userId, workspaceId = null) {
        const sockets = await io.in(`user:${userId}`).fetchSockets();
        for (const s of sockets) {
            if (!workspaceId || s.data.workspaceId === workspaceId) {
                s.emit('access:changed', { workspaceId });
                s.disconnect(true);
            }
        }
    }

    const { publicRouter, userRouter, adminRouter } = createAccountRouters({
        store, manager, security, hooks: { revoke: (u, w) => { revoke(u, w).catch(() => {}); } }
    });

    // Global middleware
    app.disable('x-powered-by');
    app.use(securityHeaders);
    // API-key clients may call from anywhere; cookies are never usable cross-origin (no credentials)
    app.use('/api', cors({ credentials: false }));
    app.use(express.json({ limit: '50mb' }));
    app.use(express.urlencoded({ extended: true, limit: '50mb' }));

    // Static frontend dashboard
    app.use(express.static(path.join(__dirname, '../public'), { index: 'index.html' }));
    app.use('/uploads/:workspaceId',
        (req, res, next) => (/^ws_[a-z0-9]+$/i.test(req.params.workspaceId) ? next() : res.status(404).send('Not found')),
        security.requireUploadAccess,
        (req, res, next) => express.static(path.join(config.UPLOADS_DIR, req.params.workspaceId))(req, res, next));

    // AI / LLM discovery endpoint
    app.get('/llms.txt', (req, res) => {
        res.type('text/plain').sendFile(path.join(__dirname, '../llms.txt'));
    });

    // API: public auth routes, then everything else requires a session or workspace API key
    app.use('/api', publicRouter);
    app.use('/api', security.authenticate);
    app.use('/api', userRouter);
    app.use('/api/admin', adminRouter);
    app.use('/api', createApiRouter({ manager, security }));
    app.use('/api', (req, res) => res.status(404).json({ success: false, message: 'Not found' }));
    app.use(accountErrorHandler);

    // Catch-all route to serve the dashboard SPA
    app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api') || req.path.startsWith('/uploads')) return next();
        res.sendFile(path.join(__dirname, '../public/index.html'));
    });

    function start() {
        return new Promise((resolve) => {
            server.listen(config.PORT, config.HOST, () => {
                const setupCode = security.ensureSetupCode();
                console.log('\n=============================================================');
                console.log('  🚀 BotsApp WhatsApp Gateway v3.0 (multi-user)');
                console.log(`  🌐 Dashboard: http://localhost:${config.PORT}`);
                console.log(`  🔗 API:       http://localhost:${config.PORT}/api/status`);
                console.log(`  👥 Workspaces: ${store.listWorkspaces().length}   Users: ${store.listUsers().length}`);
                if (setupCode) {
                    console.log('-------------------------------------------------------------');
                    console.log('  🔑 First-run setup: open the dashboard and create the admin');
                    console.log(`     account with this setup code: ${setupCode}`);
                    if (store.listWorkspaces().some(w => w.legacy)) {
                        console.log('     (your existing API key also works as the setup code)');
                    }
                }
                console.log('=============================================================\n');

                logger.info('System', `BotsApp server listening on http://${config.HOST}:${config.PORT}`);
                if (autoStart) manager.startAll();
                resolve(server);
            });
        });
    }

    let shuttingDown = false;
    async function stop() {
        if (shuttingDown) return;
        shuttingDown = true;
        io.close();
        server.close();
        await manager.stopAll();
    }

    return { app, server, io, store, manager, security, start, stop };
}

module.exports = { createServer };

if (require.main === module) {
    // Crash protection guards
    process.on('uncaughtException', (err) => {
        logger.error('CRASH_GUARD', 'Uncaught Exception:', err.stack || err.message || err);
    });
    process.on('unhandledRejection', (reason) => {
        logger.error('CRASH_GUARD', 'Unhandled Rejection:', reason && (reason.stack || reason.message || reason));
    });

    const instance = createServer();
    instance.start();

    // Graceful shutdown: Ctrl+C, `docker stop`, PM2 restarts. Closing Chromium cleanly
    // keeps the saved WhatsApp sessions from being corrupted mid-write.
    async function gracefulShutdown(signal) {
        logger.warn('System', `${signal} received. Shutting down gracefully...`);
        const forceExit = setTimeout(() => process.exit(1), 20000);
        forceExit.unref();
        try {
            await instance.stop();
        } catch (err) {
            logger.error('System', 'Shutdown error:', err.message || err);
        }
        process.exit(0);
    }
    ['SIGINT', 'SIGTERM'].forEach(sig => process.on(sig, () => gracefulShutdown(sig)));
}

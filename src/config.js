const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Directories can be redirected (Docker volumes, tests) with env vars
const root = path.resolve(__dirname, '..');
const dataDir = path.resolve(process.env.DATA_DIR || path.join(root, 'data'));
const uploadsDir = path.resolve(process.env.UPLOADS_DIR || path.join(root, 'uploads'));
const logsDir = path.resolve(process.env.LOGS_DIR || path.join(root, 'logs'));
const authDir = path.resolve(process.env.AUTH_DIR || path.join(root, '.wwebjs_auth'));
const workspacesDir = path.join(dataDir, 'workspaces');

[dataDir, uploadsDir, logsDir, authDir, workspacesDir].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

const bool = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    return !['false', '0', 'no', 'off'].includes(String(value).trim().toLowerCase());
};

const int = (value, fallback, min = 0) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.max(min, n) : fallback;
};

// "true" -> trust one proxy hop, a number -> that many hops, anything else is passed to Express as-is
function parseTrustProxy(value) {
    if (value === undefined || value === '') return false;
    const v = String(value).trim().toLowerCase();
    if (v === 'true') return 1;
    if (v === 'false') return false;
    if (/^\d+$/.test(v)) return parseInt(v, 10);
    return value;
}

module.exports = {
    PORT: int(process.env.PORT, 3001, 0),
    // Default to localhost only; set HOST=0.0.0.0 to expose on the LAN / behind a reverse proxy
    HOST: process.env.HOST || '127.0.0.1',
    // Set when BotsApp runs behind Caddy / Nginx / Cloudflare Tunnel so client IPs and HTTPS are detected
    TRUST_PROXY: parseTrustProxy(process.env.TRUST_PROXY),
    // Public address used in invite links, e.g. https://wa.example.com (defaults to the address in the browser)
    PUBLIC_URL: (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '') || null,

    // Legacy single-tenant API key. Still accepted for the "Default" workspace created on upgrade.
    API_KEY: (process.env.API_KEY || '').trim() || null,

    // Multi-user defaults (can be changed later by an instance admin in the dashboard)
    ALLOW_SIGNUP: bool(process.env.ALLOW_SIGNUP, false),
    MAX_WORKSPACES_PER_USER: int(process.env.MAX_WORKSPACES_PER_USER, 2, 0),
    // Webhooks / media URLs that point at localhost or private networks (e.g. your own Laravel app).
    // Turn off when strangers can sign up, so they cannot probe your internal network.
    ALLOW_PRIVATE_URLS: bool(process.env.ALLOW_PRIVATE_URLS, true),

    // Webhooks
    // Seed destinations for the Default (upgraded) workspace only, used when it has no webhooks.json yet.
    WEBHOOK_URLS: [...new Set((process.env.WEBHOOK_URLS || '')
        .split(',').map(u => u.trim()).filter(Boolean))],
    WEBHOOK_MAX_ATTEMPTS: int(process.env.WEBHOOK_MAX_ATTEMPTS, 3, 1),
    WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || '',

    // Anti-ban & rate limiting (per workspace; DAILY_SEND_LIMIT is the default for new workspaces)
    DAILY_SEND_LIMIT: int(process.env.WA_DAILY_LIMIT, 120, 1),
    ANTI_BAN_SPEED_MULTIPLIER: parseFloat(process.env.ANTI_BAN_SPEED_MULTIPLIER || '1.0') || 1.0,
    WARMUP_PROTECTION: bool(process.env.WARMUP_PROTECTION, true),

    // Auto responder default for new workspaces
    AUTO_RESPONDER_ENABLED: bool(process.env.AUTO_RESPONDER_ENABLED, true),

    // Puppeteer
    HEADLESS: bool(process.env.HEADLESS, true),
    PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || null,
    // A QR code nobody scans is refreshed this many times, then the browser is closed to free memory
    QR_MAX_RETRIES: int(process.env.QR_MAX_RETRIES, 6, 1),

    // Paths
    ROOT_DIR: root,
    DATA_DIR: dataDir,
    WORKSPACES_DIR: workspacesDir,
    UPLOADS_DIR: uploadsDir,
    LOGS_DIR: logsDir,
    AUTH_DIR: authDir
};

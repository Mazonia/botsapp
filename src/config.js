const path = require('path');
const fs = require('fs');
require('dotenv').config();

// Ensure data, uploads, and logs directories exist
// DATA_DIR lets Docker volumes / tests point state somewhere else
const dataDir = path.resolve(process.env.DATA_DIR || path.join(__dirname, '../data'));
const uploadsDir = path.resolve(__dirname, '../uploads');
const logsDir = path.resolve(__dirname, '../logs');
const authDir = path.resolve(__dirname, '../.wwebjs_auth');

[dataDir, uploadsDir, logsDir, authDir].forEach(dir => {
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
});

module.exports = {
    PORT: parseInt(process.env.PORT || '3001', 10),
    // Default to localhost only; set HOST=0.0.0.0 to expose on the LAN (API key still required)
    HOST: process.env.HOST || '127.0.0.1',
    API_KEY: process.env.API_KEY || null,
    
    // Webhooks
    // Seed webhook destinations used only when data/webhooks.json does not exist yet.
    // Empty by default: nothing is sent anywhere until you add a webhook.
    WEBHOOK_URLS: [...new Set((process.env.WEBHOOK_URLS || '')
        .split(',').map(u => u.trim()).filter(Boolean))],
    WEBHOOK_MAX_ATTEMPTS: Math.max(1, parseInt(process.env.WEBHOOK_MAX_ATTEMPTS || '3', 10) || 3),
    WEBHOOK_SECRET: process.env.WEBHOOK_SECRET || '',
    
    // Anti-ban & rate limiting
    DAILY_SEND_LIMIT: parseInt(process.env.WA_DAILY_LIMIT || '120', 10),
    ANTI_BAN_SPEED_MULTIPLIER: parseFloat(process.env.ANTI_BAN_SPEED_MULTIPLIER || '1.0'),
    WARMUP_PROTECTION: process.env.WARMUP_PROTECTION !== 'false',
    
    // Auto responder
    AUTO_RESPONDER_ENABLED: process.env.AUTO_RESPONDER_ENABLED !== 'false',
    
    // Puppeteer
    HEADLESS: process.env.HEADLESS !== 'false',
    PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || null,
    
    // Paths
    DATA_DIR: dataDir,
    UPLOADS_DIR: uploadsDir,
    LOGS_DIR: logsDir,
    AUTH_DIR: authDir,
    SESSION_START_FILE: path.join(dataDir, '.session_start'),
    DAILY_COUNT_FILE: path.join(dataDir, '.daily_count.json')
};


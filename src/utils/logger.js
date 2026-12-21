const fs = require('fs');
const path = require('path');
const config = require('../config');

const logFilePath = path.join(config.LOGS_DIR, 'botsapp.log');
let logStream = null;
function stream() {
    if (!logStream) {
        logStream = fs.createWriteStream(logFilePath, { flags: 'a' });
        logStream.on('error', () => {}); // a missing logs dir must never crash the gateway
    }
    return logStream;
}

const MAX_MEMORY_LOGS = 200;
const COLORS = { info: 36, success: 32, warn: 33, error: 31, 'anti-ban': 35, webhook: 34 };

function write(level, category, message, meta, scope) {
    const timestamp = new Date().toISOString();
    const metaStr = meta ? ' ' + (typeof meta === 'object' ? JSON.stringify(meta) : String(meta)) : '';
    const scopeStr = scope ? `[${scope}] ` : '';
    const fullText = `[${timestamp}] [${level.toUpperCase()}] ${scopeStr}[${category}] ${message}${metaStr}`;
    try { stream().write(fullText + '\n'); } catch (_) {}
    const out = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
    out(`\x1b[${COLORS[level] || 0}m%s\x1b[0m`, fullText);
    return { id: Date.now() + Math.random().toString(36).substring(2, 7), timestamp, level, category, message, meta };
}

/**
 * Builds a logger. The root logger writes to console + file only.
 * Workspace loggers (`logger.child(id, emit)`) also keep their own in-memory
 * buffer and stream entries to that workspace's dashboard, so one tenant never
 * sees another tenant's activity.
 */
function createLogger(scope = null, emit = null) {
    const memoryLogs = [];
    const log = (level, category, message, meta) => {
        const item = write(level, category, message, meta, scope);
        if (scope) {
            memoryLogs.unshift(item);
            if (memoryLogs.length > MAX_MEMORY_LOGS) memoryLogs.pop();
            if (emit) {
                try { emit('log:new', item); } catch (_) {}
            }
        }
        return item;
    };
    return {
        getMemoryLogs: () => memoryLogs,
        clearLogs: () => { memoryLogs.length = 0; },
        info: (category, message, meta) => log('info', category, message, meta),
        success: (category, message, meta) => log('success', category, message, meta),
        warn: (category, message, meta) => log('warn', category, message, meta),
        error: (category, message, meta) => log('error', category, message, meta),
        antiBan: (message, meta) => log('anti-ban', 'AntiBan', message, meta),
        webhook: (message, meta) => log('webhook', 'Webhook', message, meta),
        child: (childScope, childEmit) => createLogger(childScope, childEmit)
    };
}

module.exports = createLogger();

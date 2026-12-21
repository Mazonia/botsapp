const fs = require('fs');
const path = require('path');

/**
 * Reads a JSON file. Returns `fallback` when the file does not exist.
 * Throws when the file exists but cannot be parsed, so callers never
 * silently overwrite a corrupt file with defaults.
 */
function readJson(file, fallback) {
    let raw;
    try {
        raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
        if (err.code === 'ENOENT') return fallback;
        throw err;
    }
    return JSON.parse(raw);
}

/** Writes JSON atomically (temp file + rename) so a crash never leaves half a file behind. */
function writeJson(file, data, { mode } = {}) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
    fs.renameSync(tmp, file);
}

module.exports = { readJson, writeJson };

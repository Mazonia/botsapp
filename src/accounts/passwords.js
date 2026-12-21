// Password hashing with Node's built-in scrypt (no native dependencies to install)
const crypto = require('crypto');

const N = 16384, R = 8, P = 1, KEYLEN = 64;
const MIN_LENGTH = 8;

function scrypt(password, salt, n = N, r = R, p = P) {
    return new Promise((resolve, reject) => {
        crypto.scrypt(String(password), salt, KEYLEN, { N: n, r, p, maxmem: 64 * 1024 * 1024 }, (err, key) => {
            if (err) reject(err); else resolve(key);
        });
    });
}

async function hashPassword(password) {
    const salt = crypto.randomBytes(16);
    const key = await scrypt(password, salt);
    return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`;
}

async function verifyPassword(password, stored) {
    try {
        const [scheme, n, r, p, salt, hash] = String(stored || '').split('$');
        if (scheme !== 'scrypt') return false;
        const expected = Buffer.from(hash, 'base64');
        const actual = await scrypt(password, Buffer.from(salt, 'base64'), +n, +r, +p);
        return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    } catch (_) {
        return false;
    }
}

function validatePassword(password) {
    const p = String(password || '');
    if (p.length < MIN_LENGTH) return `Password must be at least ${MIN_LENGTH} characters`;
    if (p.length > 200) return 'Password is too long';
    return null;
}

module.exports = { hashPassword, verifyPassword, validatePassword, MIN_LENGTH };

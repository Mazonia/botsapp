// Low-level security helpers and a syntax check of every source file.
const { isolate } = require('./helpers');
const dirs = isolate();

const fs = require('node:fs');
const path = require('node:path');
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const security = require('../src/security');
const { AccountStore } = require('../src/accounts/store');
const { hashPassword, verifyPassword } = require('../src/accounts/passwords');

after(() => fs.rmSync(dirs.root, { recursive: true, force: true }));

test('helpers', () => {
    assert.equal(security.safeEqual('abc', 'abc'), true);
    assert.equal(security.safeEqual('abc', 'abcd'), false);
    assert.equal(security.sameOrigin('http://localhost:3001', 'localhost:3001'), true);
    assert.equal(security.sameOrigin('http://localhost:3001.evil.com', 'localhost:3001'), false);
    assert.deepEqual(security.parseCookies('a=1; b=two%20words'), { a: '1', b: 'two words' });
    assert.equal(security.extractApiKey({ authorization: 'Bearer abc' }), 'abc');
    assert.equal(security.extractApiKey({ 'x-api-key': 'xyz' }), 'xyz');
});

test('passwords are salted scrypt hashes', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    assert.notEqual(a, b);
    assert.equal(await verifyPassword('correct horse', a), true);
    assert.equal(await verifyPassword('wrong horse', a), false);
    assert.equal(await verifyPassword('anything', 'garbage'), false);
});

test('forged, expired or outdated session tokens are rejected', async () => {
    const store = new AccountStore(dirs.data);
    const sec = security.createSecurity({ store, dataDir: dirs.data });
    const user = await store.createUser({ email: 'u@example.com', password: 'password-123' });

    const good = sec.issueSession(user);
    assert.equal(sec.verifySession(good).id, user.id);

    const parts = good.split('.');
    parts[2] = String(Number(parts[2]) + 999999); // extend expiry without re-signing
    assert.equal(sec.verifySession(parts.join('.')), null);
    assert.equal(sec.verifySession(sec.issueSession(user, Date.now() - 8 * 24 * 3600 * 1000)), null);
    assert.equal(sec.verifySession('garbage'), null);

    await store.setPassword(user.id, 'password-456'); // bumps sessionVersion
    assert.equal(sec.verifySession(good), null);
});

test('every source file parses', () => {
    const { execFileSync } = require('node:child_process');
    const files = [];
    (function walk(dir) {
        for (const f of fs.readdirSync(dir)) {
            const p = path.join(dir, f);
            if (fs.statSync(p).isDirectory()) walk(p);
            else if (p.endsWith('.js')) files.push(p);
        }
    })(path.join(__dirname, '..', 'src'));
    files.push(path.join(__dirname, '..', 'public', 'js', 'app.js'));
    for (const f of files) execFileSync(process.execPath, ['--check', f]);
});

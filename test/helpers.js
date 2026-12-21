// Shared test setup: every test file runs in its own process with throwaway folders,
// so the real data/, uploads/ and WhatsApp session are never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');

function isolate(extraEnv = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'botsapp-test-'));
    const dirs = {
        root,
        data: path.join(root, 'data'),
        uploads: path.join(root, 'uploads'),
        logs: path.join(root, 'logs'),
        auth: path.join(root, 'auth')
    };
    Object.assign(process.env, {
        DATA_DIR: dirs.data,
        UPLOADS_DIR: dirs.uploads,
        LOGS_DIR: dirs.logs,
        AUTH_DIR: dirs.auth,
        PORT: '0',
        HOST: '127.0.0.1',
        API_KEY: '',
        WEBHOOK_URLS: '',
        ALLOW_SIGNUP: 'false'
    }, extraEnv);
    return dirs;
}

const XRW = { 'X-Requested-With': 'XMLHttpRequest' };

/** Tiny fetch client that keeps one session cookie, like a browser tab. */
function client(base) {
    let cookie = null;
    let workspace = null;
    const call = async (method, url, body, headers = {}) => {
        const h = { ...XRW, ...headers };
        if (cookie) h.cookie = cookie;
        if (workspace) h['X-Workspace-Id'] = workspace;
        if (body !== undefined) h['Content-Type'] = 'application/json';
        const res = await fetch(base + url, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
        const setCookie = res.headers.get('set-cookie');
        if (setCookie) cookie = setCookie.split(';')[0];
        let json = null;
        try { json = await res.clone().json(); } catch (_) {}
        return { status: res.status, json, res };
    };
    return {
        get: (u, h) => call('GET', u, undefined, h),
        post: (u, b = {}, h) => call('POST', u, b, h),
        patch: (u, b = {}, h) => call('PATCH', u, b, h),
        del: (u, b, h) => call('DELETE', u, b, h),
        useWorkspace: (id) => { workspace = id; },
        get cookie() { return cookie; },
        set cookie(v) { cookie = v; }
    };
}

module.exports = { isolate, client, XRW };

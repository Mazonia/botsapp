/**
 * Accounts, workspaces, memberships, invites and instance settings.
 *
 * Stored as JSON files in DATA_DIR (users.json, workspaces.json, invites.json,
 * instance.json) so a self-hosted install needs no database server.
 * Secrets are never stored in clear text: passwords use scrypt, API keys and
 * invite tokens are stored as SHA-256 hashes and shown to the user only once.
 */
const crypto = require('crypto');
const path = require('path');
const config = require('../config');
const { readJson, writeJson } = require('../utils/jsonStore');
const { hashPassword, verifyPassword, validatePassword } = require('./passwords');

const ROLES = ['agent', 'admin', 'owner'];
const ROLE_RANK = { agent: 1, admin: 2, owner: 3 };
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const LEGACY_WORKSPACE_ID = 'ws_default';

const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const newId = (prefix) => `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
const now = () => new Date().toISOString();

class AccountError extends Error {
    constructor(message, status = 400) {
        super(message);
        this.status = status;
    }
}

function cleanName(value, fallback, max = 60) {
    const s = String(value || '').replace(/\s+/g, ' ').trim().slice(0, max);
    return s || fallback;
}

function normalizeEmail(email) {
    return String(email || '').trim().toLowerCase();
}

class AccountStore {
    constructor(dataDir = config.DATA_DIR) {
        this.files = {
            users: path.join(dataDir, 'users.json'),
            workspaces: path.join(dataDir, 'workspaces.json'),
            invites: path.join(dataDir, 'invites.json'),
            instance: path.join(dataDir, 'instance.json')
        };
        // A corrupt accounts file must stop the server rather than be replaced with an empty one
        this.users = readJson(this.files.users, []);
        this.workspaces = readJson(this.files.workspaces, []);
        this.invites = readJson(this.files.invites, []);
        this.instance = readJson(this.files.instance, {});
        this._dummyHash = null;
    }

    save(name) {
        writeJson(this.files[name], this[name], { mode: 0o600 });
    }

    // ------------------------------------------------------------------
    // Instance settings
    // ------------------------------------------------------------------
    getInstance() {
        return {
            allowSignup: this.instance.allowSignup ?? config.ALLOW_SIGNUP,
            maxWorkspacesPerUser: this.instance.maxWorkspacesPerUser ?? config.MAX_WORKSPACES_PER_USER,
            allowPrivateUrls: this.instance.allowPrivateUrls ?? config.ALLOW_PRIVATE_URLS
        };
    }

    updateInstance(patch = {}) {
        if (patch.allowSignup !== undefined) this.instance.allowSignup = Boolean(patch.allowSignup);
        if (patch.allowPrivateUrls !== undefined) this.instance.allowPrivateUrls = Boolean(patch.allowPrivateUrls);
        if (patch.maxWorkspacesPerUser !== undefined) {
            const n = parseInt(patch.maxWorkspacesPerUser, 10);
            if (!Number.isFinite(n) || n < 0 || n > 100) throw new AccountError('maxWorkspacesPerUser must be between 0 and 100');
            this.instance.maxWorkspacesPerUser = n;
        }
        this.save('instance');
        return this.getInstance();
    }

    // ------------------------------------------------------------------
    // Users
    // ------------------------------------------------------------------
    hasUsers() {
        return this.users.length > 0;
    }

    listUsers() {
        return this.users;
    }

    getUser(id) {
        return this.users.find(u => u.id === id) || null;
    }

    findUserByEmail(email) {
        const e = normalizeEmail(email);
        return this.users.find(u => u.email === e) || null;
    }

    publicUser(user) {
        if (!user) return null;
        const { passwordHash, sessionVersion, ...rest } = user;
        return rest;
    }

    async createUser({ email, name, password, isAdmin = false }) {
        const e = normalizeEmail(email);
        if (!EMAIL_RE.test(e) || e.length > 254) throw new AccountError('Enter a valid email address');
        if (this.findUserByEmail(e)) throw new AccountError('An account with this email already exists', 409);
        const pwError = validatePassword(password);
        if (pwError) throw new AccountError(pwError);

        const user = {
            id: newId('usr'),
            email: e,
            name: cleanName(name, e.split('@')[0]),
            passwordHash: await hashPassword(password),
            isAdmin: Boolean(isAdmin),
            disabled: false,
            sessionVersion: 1,
            createdAt: now(),
            lastLoginAt: null
        };
        this.users.push(user);
        this.save('users');
        return user;
    }

    /** Returns the user for valid credentials, else null. Takes the same time whether or not the email exists. */
    async verifyCredentials(email, password) {
        const user = this.findUserByEmail(email);
        if (!user) {
            if (!this._dummyHash) this._dummyHash = await hashPassword('dummy-password-for-timing');
            await verifyPassword(password, this._dummyHash);
            return null;
        }
        const ok = await verifyPassword(password, user.passwordHash);
        if (!ok || user.disabled) return null;
        user.lastLoginAt = now();
        this.save('users');
        return user;
    }

    async setPassword(userId, password) {
        const user = this.getUser(userId);
        if (!user) throw new AccountError('User not found', 404);
        const pwError = validatePassword(password);
        if (pwError) throw new AccountError(pwError);
        user.passwordHash = await hashPassword(password);
        user.sessionVersion = (user.sessionVersion || 1) + 1; // signs out every other session
        this.save('users');
        return user;
    }

    updateUser(userId, patch = {}) {
        const user = this.getUser(userId);
        if (!user) throw new AccountError('User not found', 404);
        if (patch.name !== undefined) user.name = cleanName(patch.name, user.name);
        if (patch.isAdmin !== undefined) {
            if (!patch.isAdmin && user.isAdmin && this.users.filter(u => u.isAdmin && !u.disabled).length <= 1) {
                throw new AccountError('There must be at least one instance admin');
            }
            user.isAdmin = Boolean(patch.isAdmin);
        }
        if (patch.disabled !== undefined) {
            if (patch.disabled && user.isAdmin && this.users.filter(u => u.isAdmin && !u.disabled).length <= 1) {
                throw new AccountError('You cannot disable the last instance admin');
            }
            user.disabled = Boolean(patch.disabled);
            if (user.disabled) user.sessionVersion = (user.sessionVersion || 1) + 1;
        }
        this.save('users');
        return user;
    }

    /**
     * Deletes a user. Workspaces they owned pass to the next most senior member;
     * workspaces with no other members are returned so the caller can shut them down.
     */
    deleteUser(userId) {
        const user = this.getUser(userId);
        if (!user) throw new AccountError('User not found', 404);
        if (user.isAdmin && this.users.filter(u => u.isAdmin && !u.disabled).length <= 1) {
            throw new AccountError('You cannot delete the last instance admin');
        }
        const orphaned = [];
        for (const ws of this.workspaces) {
            const member = ws.members.find(m => m.userId === userId);
            if (!member) continue;
            ws.members = ws.members.filter(m => m.userId !== userId);
            if (member.role === 'owner') {
                const successor = [...ws.members].sort((a, b) => ROLE_RANK[b.role] - ROLE_RANK[a.role])[0];
                if (successor) successor.role = 'owner';
                else orphaned.push(ws.id);
            }
        }
        this.users = this.users.filter(u => u.id !== userId);
        this.invites = this.invites.filter(i => i.createdBy !== userId);
        this.save('users');
        this.save('workspaces');
        this.save('invites');
        return { orphanedWorkspaceIds: orphaned };
    }

    // ------------------------------------------------------------------
    // Workspaces & members
    // ------------------------------------------------------------------
    defaultSettings(legacy) {
        return {
            dailyLimit: config.DAILY_SEND_LIMIT,
            autoResponderEnabled: config.AUTO_RESPONDER_ENABLED,
            // null = use WEBHOOK_SECRET from .env (upgraded installs); new workspaces sign by default
            webhookSecret: legacy ? null : crypto.randomBytes(24).toString('hex')
        };
    }

    listWorkspaces() {
        return this.workspaces;
    }

    getWorkspace(id) {
        return this.workspaces.find(w => w.id === id) || null;
    }

    listWorkspacesForUser(userId) {
        return this.workspaces
            .map(ws => ({ ws, member: ws.members.find(m => m.userId === userId) }))
            .filter(x => x.member)
            .map(x => ({ ...x.ws, role: x.member.role }));
    }

    countOwnedBy(userId) {
        return this.workspaces.filter(ws => ws.members.some(m => m.userId === userId && m.role === 'owner')).length;
    }

    getRole(workspaceId, userId) {
        const ws = this.getWorkspace(workspaceId);
        const m = ws && ws.members.find(x => x.userId === userId);
        return m ? m.role : null;
    }

    createWorkspace({ name, ownerId = null, id = null, legacy = false }) {
        if (ownerId && !this.getUser(ownerId)) throw new AccountError('Owner not found', 404);
        const ws = {
            id: id || newId('ws'),
            name: cleanName(name, 'My Workspace'),
            legacy: Boolean(legacy),
            createdAt: now(),
            createdBy: ownerId,
            members: ownerId ? [{ userId: ownerId, role: 'owner', addedAt: now() }] : [],
            apiKey: null,
            settings: this.defaultSettings(legacy)
        };
        if (this.getWorkspace(ws.id)) throw new AccountError('Workspace already exists', 409);
        this.workspaces.push(ws);
        this.save('workspaces');
        return ws;
    }

    updateWorkspace(id, patch = {}) {
        const ws = this.getWorkspace(id);
        if (!ws) throw new AccountError('Workspace not found', 404);
        if (patch.name !== undefined) ws.name = cleanName(patch.name, ws.name);
        this.save('workspaces');
        return ws;
    }

    updateWorkspaceSettings(id, patch = {}) {
        const ws = this.getWorkspace(id);
        if (!ws) throw new AccountError('Workspace not found', 404);
        if (patch.dailyLimit !== undefined) {
            const n = parseInt(patch.dailyLimit, 10);
            if (!Number.isFinite(n) || n < 1 || n > 100000) throw new AccountError('Daily limit must be between 1 and 100000');
            ws.settings.dailyLimit = n;
        }
        if (patch.autoResponderEnabled !== undefined) ws.settings.autoResponderEnabled = Boolean(patch.autoResponderEnabled);
        if (patch.regenerateWebhookSecret) ws.settings.webhookSecret = crypto.randomBytes(24).toString('hex');
        this.save('workspaces');
        return ws;
    }

    deleteWorkspace(id) {
        this.workspaces = this.workspaces.filter(w => w.id !== id);
        this.invites = this.invites.filter(i => i.workspaceId !== id);
        this.save('workspaces');
        this.save('invites');
    }

    addMember(workspaceId, userId, role) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws) throw new AccountError('Workspace not found', 404);
        if (!ROLES.includes(role) || role === 'owner') throw new AccountError('Invalid role');
        const existing = ws.members.find(m => m.userId === userId);
        if (existing) return existing; // joining twice keeps the current role
        const member = { userId, role, addedAt: now() };
        ws.members.push(member);
        this.save('workspaces');
        return member;
    }

    /** Changes a member's role. Making someone owner transfers ownership (the old owner becomes admin). */
    setMemberRole(workspaceId, userId, role) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws) throw new AccountError('Workspace not found', 404);
        if (!ROLES.includes(role)) throw new AccountError('Invalid role');
        const member = ws.members.find(m => m.userId === userId);
        if (!member) throw new AccountError('Member not found', 404);
        if (member.role === 'owner' && role !== 'owner') {
            throw new AccountError('Transfer ownership to another member first');
        }
        if (role === 'owner') {
            ws.members.forEach(m => { if (m.role === 'owner') m.role = 'admin'; });
        }
        member.role = role;
        this.save('workspaces');
        return member;
    }

    removeMember(workspaceId, userId) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws) throw new AccountError('Workspace not found', 404);
        const member = ws.members.find(m => m.userId === userId);
        if (!member) throw new AccountError('Member not found', 404);
        if (member.role === 'owner') throw new AccountError('The owner cannot be removed. Transfer ownership or delete the workspace.');
        ws.members = ws.members.filter(m => m.userId !== userId);
        this.save('workspaces');
    }

    // ------------------------------------------------------------------
    // Workspace API keys (stored hashed, shown once)
    // ------------------------------------------------------------------
    rotateApiKey(workspaceId) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws) throw new AccountError('Workspace not found', 404);
        const raw = 'ba_' + crypto.randomBytes(24).toString('base64url');
        ws.apiKey = { hash: sha256(raw), prefix: raw.slice(0, 6), last4: raw.slice(-4), createdAt: now() };
        this.save('workspaces');
        return raw;
    }

    /** Imports an existing key (upgrade path: data/.api_key) without changing it. */
    importApiKey(workspaceId, raw) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws || !raw) return;
        ws.apiKey = { hash: sha256(raw), prefix: raw.slice(0, 4), last4: raw.slice(-4), createdAt: now() };
        this.save('workspaces');
    }

    revokeApiKey(workspaceId) {
        const ws = this.getWorkspace(workspaceId);
        if (!ws) throw new AccountError('Workspace not found', 404);
        ws.apiKey = null;
        this.save('workspaces');
    }

    findWorkspaceByApiKey(raw) {
        const key = String(raw || '').trim();
        if (!key) return null;
        const hash = sha256(key);
        const ws = this.workspaces.find(w => w.apiKey && w.apiKey.hash === hash);
        if (ws) return ws;
        // API_KEY from .env keeps working for the workspace created when upgrading from v2.0
        if (config.API_KEY && hash === sha256(config.API_KEY)) {
            return this.workspaces.find(w => w.legacy) || null;
        }
        return null;
    }

    // ------------------------------------------------------------------
    // Invites (workspace invites, or instance invites that let someone sign up)
    // ------------------------------------------------------------------
    createInvite({ workspaceId = null, role = 'agent', email = null, createdBy, ttlHours = 168 }) {
        if (workspaceId && !this.getWorkspace(workspaceId)) throw new AccountError('Workspace not found', 404);
        if (workspaceId && (!ROLES.includes(role) || role === 'owner')) throw new AccountError('Invite role must be admin or agent');
        const e = email ? normalizeEmail(email) : null;
        if (e && !EMAIL_RE.test(e)) throw new AccountError('Enter a valid email address');
        const hours = Math.min(Math.max(parseInt(ttlHours, 10) || 168, 1), 24 * 30);
        const token = crypto.randomBytes(24).toString('base64url');
        const invite = {
            id: newId('inv'),
            tokenHash: sha256(token),
            workspaceId,
            role: workspaceId ? role : null,
            email: e,
            createdBy,
            createdAt: now(),
            expiresAt: new Date(Date.now() + hours * 3600 * 1000).toISOString()
        };
        this.pruneInvites();
        this.invites.push(invite);
        this.save('invites');
        return { invite, token };
    }

    pruneInvites() {
        const before = this.invites.length;
        this.invites = this.invites.filter(i => new Date(i.expiresAt).getTime() > Date.now());
        return before !== this.invites.length;
    }

    getInviteByToken(token) {
        if (!token) return null;
        const hash = sha256(token);
        const invite = this.invites.find(i => i.tokenHash === hash);
        if (!invite || new Date(invite.expiresAt).getTime() <= Date.now()) return null;
        if (invite.workspaceId && !this.getWorkspace(invite.workspaceId)) return null;
        return invite;
    }

    listInvites(workspaceId) {
        if (this.pruneInvites()) this.save('invites');
        return this.invites.filter(i => i.workspaceId === workspaceId);
    }

    revokeInvite(id, workspaceId) {
        const before = this.invites.length;
        this.invites = this.invites.filter(i => !(i.id === id && i.workspaceId === workspaceId));
        if (before === this.invites.length) throw new AccountError('Invite not found', 404);
        this.save('invites');
    }

    consumeInvite(id) {
        this.invites = this.invites.filter(i => i.id !== id);
        this.save('invites');
    }

    publicInvite(invite) {
        if (!invite) return null;
        const { tokenHash, ...rest } = invite;
        return rest;
    }
}

module.exports = {
    AccountStore,
    AccountError,
    ROLES,
    ROLE_RANK,
    LEGACY_WORKSPACE_ID,
    normalizeEmail,
    sha256
};

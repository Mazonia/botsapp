/**
 * Accounts & teams: sign-in, first-run setup, sign-up, invites, profile,
 * workspaces, members, API keys and the instance admin panel.
 */
const express = require('express');
const crypto = require('crypto');
const config = require('../config');
const logger = require('../utils/logger');
const { AccountError, ROLE_RANK } = require('../accounts/store');
const { sendError } = require('../security');

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function clientIp(req) {
    return req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
}

function baseUrl(req) {
    return config.PUBLIC_URL || `${req.protocol}://${req.get('host')}`;
}

/**
 * @param {{store, manager, security, hooks: {revoke: Function}}} deps
 *   hooks.revoke(userId, workspaceId|null) disconnects live sockets after access is removed
 */
function createAccountRouters({ store, manager, security, hooks = {} }) {
    const revoke = (userId, workspaceId = null) => {
        try { if (hooks.revoke) hooks.revoke(userId, workspaceId); } catch (_) {}
    };

    const signupOpen = () => store.getInstance().allowSignup;

    function workspaceSummary(ws, role) {
        return {
            id: ws.id,
            name: ws.name,
            role,
            legacy: Boolean(ws.legacy),
            created_at: ws.createdAt,
            ...manager.summary(ws.id)
        };
    }

    function mePayload(user) {
        const workspaces = store.listWorkspacesForUser(user.id).map(ws => workspaceSummary(ws, ws.role));
        const instance = store.getInstance();
        const owned = store.countOwnedBy(user.id);
        return {
            success: true,
            user: store.publicUser(user),
            workspaces,
            can_create_workspace: user.isAdmin || owned < instance.maxWorkspacesPerUser,
            max_workspaces: instance.maxWorkspacesPerUser
        };
    }

    // ==================================================================
    // PUBLIC: no session needed
    // ==================================================================
    const publicRouter = express.Router();

    publicRouter.get('/health', (req, res) => {
        res.json({ status: 'ok', time: new Date().toISOString() });
    });

    publicRouter.get('/auth/status', (req, res) => {
        const user = security.userFromHeaders(req.headers);
        res.json({
            authenticated: Boolean(user),
            needsSetup: !store.hasUsers(),
            signupOpen: signupOpen(),
            user: user ? store.publicUser(user) : null
        });
    });

    // Only same-origin pages may call the auth endpoints (stops login CSRF)
    const sameOriginOnly = (req, res, next) => {
        if (!security.csrfOk(req)) return sendError(res, 403, 'Cross-site request blocked', 'Forbidden');
        next();
    };

    publicRouter.post('/auth/setup', sameOriginOnly, wrap(async (req, res) => {
        const ip = clientIp(req);
        if (store.hasUsers()) return sendError(res, 409, 'Setup is already complete. Sign in instead.');
        if (security.limiters.loginPerIp.limited(ip)) return sendError(res, 429, 'Too many attempts. Try again in a few minutes.');
        const { setupCode, name, email, password } = req.body || {};
        if (!security.checkSetupCode(setupCode)) {
            security.limiters.loginPerIp.hit(ip);
            return sendError(res, 401, 'Wrong setup code. It is printed in the server console (or use your existing API key).');
        }
        const user = await store.createUser({ email, name, password, isAdmin: true });
        // The first admin owns workspaces that came from the single-user version
        for (const ws of store.listWorkspaces()) {
            if (!ws.members.some(m => m.role === 'owner')) {
                ws.members.push({ userId: user.id, role: 'owner', addedAt: new Date().toISOString() });
            }
        }
        store.save('workspaces');
        security.ensureSetupCode(); // clears it
        logger.success('Accounts', `Instance admin created: ${user.email}`);
        security.setSessionCookie(req, res, user);
        res.json(mePayload(user));
    }));

    publicRouter.get('/auth/invites/:token', (req, res) => {
        const invite = store.getInviteByToken(req.params.token);
        if (!invite) return res.status(404).json({ success: false, valid: false, message: 'This invite link is invalid or has expired.' });
        const ws = invite.workspaceId ? store.getWorkspace(invite.workspaceId) : null;
        const inviter = store.getUser(invite.createdBy);
        res.json({
            success: true,
            valid: true,
            kind: ws ? 'workspace' : 'signup',
            workspace_name: ws ? ws.name : null,
            role: invite.role,
            email: invite.email,
            invited_by: inviter ? inviter.name : null,
            expires_at: invite.expiresAt
        });
    });

    publicRouter.post('/auth/signup', sameOriginOnly, wrap(async (req, res) => {
        const ip = clientIp(req);
        if (!store.hasUsers()) return sendError(res, 409, 'Finish the first-run setup first.');
        if (security.limiters.signupPerIp.limited(ip)) return sendError(res, 429, 'Too many sign-ups from this address. Try again later.');
        const { name, email, password, inviteToken } = req.body || {};
        const invite = inviteToken ? store.getInviteByToken(inviteToken) : null;
        if (inviteToken && !invite) return sendError(res, 400, 'This invite link is invalid or has expired.');
        if (!invite && !signupOpen()) return sendError(res, 403, 'Sign-up is invite-only on this server. Ask an admin for an invite link.');
        if (invite && invite.email && invite.email !== String(email || '').trim().toLowerCase()) {
            return sendError(res, 400, `This invite is for ${invite.email}.`);
        }

        security.limiters.signupPerIp.hit(ip);
        const user = await store.createUser({ email, name, password });
        if (invite) {
            if (invite.workspaceId) store.addMember(invite.workspaceId, user.id, invite.role);
            store.consumeInvite(invite.id);
        }
        logger.info('Accounts', `New user signed up: ${user.email}${invite ? ' (invite)' : ''}`);
        security.setSessionCookie(req, res, user);
        res.json(mePayload(user));
    }));

    publicRouter.post('/auth/login', sameOriginOnly, wrap(async (req, res) => {
        const ip = clientIp(req);
        const { email, password } = req.body || {};
        if (!email || !password) {
            return sendError(res, 400, 'Enter your email and password.');
        }
        const failKey = `${ip}|${String(email).trim().toLowerCase()}`;
        if (security.limiters.loginFailures.limited(failKey) || security.limiters.loginPerIp.limited(ip)) {
            return sendError(res, 429, 'Too many attempts. Try again in a few minutes.');
        }
        const user = await store.verifyCredentials(email, password);
        if (!user) {
            security.limiters.loginFailures.hit(failKey);
            security.limiters.loginPerIp.hit(ip);
            return sendError(res, 401, 'Wrong email or password');
        }
        security.limiters.loginFailures.reset(failKey);
        security.setSessionCookie(req, res, user);
        res.json(mePayload(user));
    }));

    publicRouter.post('/auth/logout', (req, res) => {
        security.clearSessionCookie(res);
        res.json({ success: true });
    });

    // ==================================================================
    // SIGNED-IN USER (session) — mounted after security.authenticate
    // ==================================================================
    const userRouter = express.Router();
    const { requireUser, requireWorkspace, requireRole, requireInstanceAdmin } = security;

    userRouter.post('/auth/invites/:token/accept', requireUser, (req, res) => {
        const invite = store.getInviteByToken(req.params.token);
        if (!invite) return sendError(res, 404, 'This invite link is invalid or has expired.');
        const user = req.auth.user;
        if (invite.email && invite.email !== user.email) return sendError(res, 403, `This invite is for ${invite.email}.`);
        if (invite.workspaceId) store.addMember(invite.workspaceId, user.id, invite.role);
        store.consumeInvite(invite.id);
        res.json({ ...mePayload(user), joined_workspace_id: invite.workspaceId });
    });

    userRouter.get('/me', requireUser, (req, res) => {
        res.json(mePayload(req.auth.user));
    });

    userRouter.patch('/me', requireUser, (req, res) => {
        const user = store.updateUser(req.auth.user.id, { name: req.body && req.body.name });
        res.json(mePayload(user));
    });

    userRouter.post('/me/password', requireUser, wrap(async (req, res) => {
        const { currentPassword, newPassword } = req.body || {};
        const ok = await store.verifyCredentials(req.auth.user.email, currentPassword);
        if (!ok) return sendError(res, 400, 'Current password is wrong');
        const user = await store.setPassword(req.auth.user.id, newPassword);
        security.setSessionCookie(req, res, user); // other sessions are signed out
        res.json({ success: true, message: 'Password changed. Other devices have been signed out.' });
    }));

    // ---------------- Workspaces ----------------
    userRouter.get('/workspaces', requireUser, (req, res) => {
        res.json(mePayload(req.auth.user));
    });

    userRouter.post('/workspaces', requireUser, (req, res) => {
        const user = req.auth.user;
        const { maxWorkspacesPerUser } = store.getInstance();
        if (!user.isAdmin && store.countOwnedBy(user.id) >= maxWorkspacesPerUser) {
            return sendError(res, 403, maxWorkspacesPerUser === 0
                ? 'Creating workspaces is disabled on this server. Ask an admin to invite you to one.'
                : `You can own at most ${maxWorkspacesPerUser} workspace(s) on this server.`);
        }
        const ws = store.createWorkspace({ name: req.body && req.body.name, ownerId: user.id });
        manager.get(ws.id);
        logger.info('Accounts', `${user.email} created workspace "${ws.name}" (${ws.id})`);
        res.json({ success: true, workspace: workspaceSummary(ws, 'owner') });
    });

    userRouter.get('/workspace', requireWorkspace, (req, res) => {
        const ws = req.auth.workspace;
        const role = req.auth.role;
        const isAdmin = ROLE_RANK[role] >= ROLE_RANK.admin;
        res.json({
            success: true,
            workspace: {
                ...workspaceSummary(ws, role),
                settings: {
                    dailyLimit: ws.settings.dailyLimit,
                    autoResponderEnabled: ws.settings.autoResponderEnabled !== false,
                    ...(isAdmin ? {
                        webhookSecret: ws.settings.webhookSecret || (ws.legacy ? (config.WEBHOOK_SECRET || null) : null),
                        webhookSecretFromEnv: Boolean(ws.legacy && !ws.settings.webhookSecret)
                    } : {})
                },
                api_key: isAdmin && ws.apiKey ? { prefix: ws.apiKey.prefix, last4: ws.apiKey.last4, created_at: ws.apiKey.createdAt } : null,
                env_api_key_active: Boolean(isAdmin && ws.legacy && config.API_KEY)
            }
        });
    });

    userRouter.patch('/workspace', requireWorkspace, requireRole('admin'), (req, res) => {
        const ws = req.auth.workspace;
        const body = req.body || {};
        if (body.name !== undefined) store.updateWorkspace(ws.id, { name: body.name });
        store.updateWorkspaceSettings(ws.id, body);
        const rt = manager.get(ws.id);
        if (rt) rt.queue.emitQueueChange(); // daily limit may have changed
        res.json({ success: true });
    });

    userRouter.delete('/workspace', requireUser, requireWorkspace, requireRole('owner'), wrap(async (req, res) => {
        const ws = req.auth.workspace;
        if (String((req.body && req.body.confirmName) || '').trim() !== ws.name) {
            return sendError(res, 400, 'Type the workspace name to confirm deletion');
        }
        const memberIds = ws.members.map(m => m.userId);
        await manager.remove(ws.id);
        memberIds.forEach(id => revoke(id, ws.id));
        logger.warn('Accounts', `${req.auth.user.email} deleted workspace "${ws.name}" (${ws.id})`);
        res.json({ success: true });
    }));

    userRouter.post('/workspace/leave', requireUser, requireWorkspace, (req, res) => {
        const ws = req.auth.workspace;
        if (req.auth.role === 'owner') return sendError(res, 400, 'Owners cannot leave. Transfer ownership or delete the workspace.');
        store.removeMember(ws.id, req.auth.user.id);
        revoke(req.auth.user.id, ws.id);
        res.json({ success: true });
    });

    // ---------------- API key ----------------
    userRouter.post('/workspace/api-key', requireUser, requireWorkspace, requireRole('admin'), (req, res) => {
        const key = store.rotateApiKey(req.auth.workspace.id);
        logger.info('Accounts', `${req.auth.user.email} generated a new API key for ${req.auth.workspace.id}`);
        res.json({ success: true, api_key: key, message: 'Copy this key now. It will not be shown again.' });
    });

    userRouter.delete('/workspace/api-key', requireUser, requireWorkspace, requireRole('admin'), (req, res) => {
        store.revokeApiKey(req.auth.workspace.id);
        res.json({ success: true });
    });

    // ---------------- Members ----------------
    userRouter.get('/workspace/members', requireWorkspace, (req, res) => {
        const members = req.auth.workspace.members.map(m => {
            const u = store.getUser(m.userId);
            return {
                user_id: m.userId,
                name: u ? u.name : '(deleted user)',
                email: u ? u.email : null,
                role: m.role,
                added_at: m.addedAt,
                disabled: Boolean(u && u.disabled)
            };
        }).sort((a, b) => ROLE_RANK[b.role] - ROLE_RANK[a.role]);
        res.json({ success: true, members });
    });

    /** Owners can change anyone; admins can only manage agents and other admins below owner. */
    function assertCanManage(req, targetUserId, newRole) {
        const actorRole = req.auth.role;
        const targetRole = store.getRole(req.auth.workspace.id, targetUserId);
        if (!targetRole) throw new AccountError('Member not found', 404);
        if (req.auth.user && targetUserId === req.auth.user.id) throw new AccountError('You cannot change your own role here');
        if (actorRole === 'owner') return;
        if (targetRole === 'owner' || newRole === 'owner') throw new AccountError('Only the owner can do that', 403);
        if (targetRole === 'admin') throw new AccountError('Only the owner can change or remove admins', 403);
    }

    userRouter.patch('/workspace/members/:userId', requireUser, requireWorkspace, requireRole('admin'), (req, res) => {
        const role = String((req.body && req.body.role) || '');
        assertCanManage(req, req.params.userId, role);
        store.setMemberRole(req.auth.workspace.id, req.params.userId, role);
        revoke(req.params.userId, req.auth.workspace.id); // their open dashboard reconnects with the new role
        if (role === 'owner') revoke(req.auth.user.id, req.auth.workspace.id);
        res.json({ success: true });
    });

    userRouter.delete('/workspace/members/:userId', requireUser, requireWorkspace, requireRole('admin'), (req, res) => {
        assertCanManage(req, req.params.userId, null);
        store.removeMember(req.auth.workspace.id, req.params.userId);
        revoke(req.params.userId, req.auth.workspace.id);
        res.json({ success: true });
    });

    // ---------------- Invites ----------------
    userRouter.get('/workspace/invites', requireWorkspace, requireRole('admin'), (req, res) => {
        const invites = store.listInvites(req.auth.workspace.id).map(i => {
            const by = store.getUser(i.createdBy);
            return { ...store.publicInvite(i), created_by_name: by ? by.name : null };
        });
        res.json({ success: true, invites });
    });

    userRouter.post('/workspace/invites', requireUser, requireWorkspace, requireRole('admin'), (req, res) => {
        const { email, role = 'agent', ttlHours } = req.body || {};
        if (role === 'admin' && req.auth.role !== 'owner' && req.auth.role !== 'admin') {
            return sendError(res, 403, 'Only admins can invite admins');
        }
        const { invite, token } = store.createInvite({
            workspaceId: req.auth.workspace.id,
            role,
            email: email || null,
            createdBy: req.auth.user.id,
            ttlHours
        });
        res.json({
            success: true,
            invite: store.publicInvite(invite),
            link: `${baseUrl(req)}/login.html?invite=${encodeURIComponent(token)}`,
            message: 'Share this link with your teammate. It works once and is shown only now.'
        });
    });

    userRouter.delete('/workspace/invites/:id', requireWorkspace, requireRole('admin'), (req, res) => {
        store.revokeInvite(req.params.id, req.auth.workspace.id);
        res.json({ success: true });
    });

    // ==================================================================
    // INSTANCE ADMIN
    // ==================================================================
    const adminRouter = express.Router();
    adminRouter.use(requireUser, requireInstanceAdmin);

    adminRouter.get('/overview', (req, res) => {
        const users = store.listUsers().map(u => ({
            ...store.publicUser(u),
            workspace_count: store.listWorkspacesForUser(u.id).length
        }));
        const workspaces = store.listWorkspaces().map(ws => {
            const owner = ws.members.find(m => m.role === 'owner');
            const ownerUser = owner ? store.getUser(owner.userId) : null;
            return {
                id: ws.id,
                name: ws.name,
                legacy: Boolean(ws.legacy),
                created_at: ws.createdAt,
                owner_email: ownerUser ? ownerUser.email : null,
                member_count: ws.members.length,
                ...manager.summary(ws.id)
            };
        });
        res.json({
            success: true,
            settings: store.getInstance(),
            users,
            workspaces,
            running_browsers: manager.runningCount()
        });
    });

    adminRouter.patch('/settings', (req, res) => {
        const settings = store.updateInstance(req.body || {});
        logger.info('Admin', `${req.auth.user.email} updated instance settings: ${JSON.stringify(settings)}`);
        res.json({ success: true, settings });
    });

    adminRouter.post('/invites', (req, res) => {
        const { invite, token } = store.createInvite({
            workspaceId: null,
            email: (req.body && req.body.email) || null,
            createdBy: req.auth.user.id,
            ttlHours: req.body && req.body.ttlHours
        });
        res.json({
            success: true,
            invite: store.publicInvite(invite),
            link: `${baseUrl(req)}/login.html?invite=${encodeURIComponent(token)}`
        });
    });

    adminRouter.patch('/users/:id', (req, res) => {
        if (req.params.id === req.auth.user.id && (req.body.disabled || req.body.isAdmin === false)) {
            return sendError(res, 400, 'You cannot disable or demote yourself');
        }
        const patch = {};
        if (req.body.isAdmin !== undefined) patch.isAdmin = req.body.isAdmin;
        if (req.body.disabled !== undefined) patch.disabled = req.body.disabled;
        const user = store.updateUser(req.params.id, patch);
        if (user.disabled) revoke(user.id, null);
        res.json({ success: true, user: store.publicUser(user) });
    });

    adminRouter.post('/users/:id/reset-password', wrap(async (req, res) => {
        const temp = crypto.randomBytes(9).toString('base64url');
        const user = await store.setPassword(req.params.id, temp);
        revoke(user.id, null);
        res.json({ success: true, temporary_password: temp, message: `Give this temporary password to ${user.email}. They should change it after signing in.` });
    }));

    adminRouter.delete('/users/:id', wrap(async (req, res) => {
        if (req.params.id === req.auth.user.id) return sendError(res, 400, 'You cannot delete yourself');
        const { orphanedWorkspaceIds } = store.deleteUser(req.params.id);
        for (const id of orphanedWorkspaceIds) await manager.remove(id);
        revoke(req.params.id, null);
        res.json({ success: true, deleted_workspaces: orphanedWorkspaceIds });
    }));

    adminRouter.post('/workspaces/:id/stop', wrap(async (req, res) => {
        const rt = store.getWorkspace(req.params.id) && manager.get(req.params.id);
        if (!rt) return sendError(res, 404, 'Workspace not found');
        await rt.stop();
        res.json({ success: true });
    }));

    adminRouter.delete('/workspaces/:id', wrap(async (req, res) => {
        const ws = store.getWorkspace(req.params.id);
        if (!ws) return sendError(res, 404, 'Workspace not found');
        const memberIds = ws.members.map(m => m.userId);
        await manager.remove(ws.id);
        memberIds.forEach(id => revoke(id, ws.id));
        res.json({ success: true });
    }));

    return { publicRouter, userRouter, adminRouter };
}

/** Turns AccountErrors (and anything else) into JSON responses. */
function accountErrorHandler(err, req, res, next) {
    if (res.headersSent) return next(err);
    if (err instanceof AccountError) return sendError(res, err.status, err.message);
    if (err && err.type === 'entity.parse.failed') return sendError(res, 400, 'Invalid JSON body');
    if (err && err.code === 'LIMIT_FILE_SIZE') return sendError(res, 413, 'File is too large (max 50 MB)');
    logger.error('API', `${req.method} ${req.originalUrl} failed:`, err && (err.stack || err.message));
    return sendError(res, 500, 'Internal server error');
}

module.exports = { createAccountRouters, accountErrorHandler };

// BotsApp Dashboard Frontend Application v2.0
let socket = null;
let currentTab = 'dashboard';
let currentFormat = 'text';
let activeChatId = null;
let uploadedCampContacts = [];
let lastValidationResults = [];
let selectedChatAttachment = null;

// Search & Filter State
let rawChatsList = [];
let currentChatFilter = 'all'; // 'all', 'unread', 'direct', 'group'
let chatSearchQuery = '';
let inChatSearchResults = [];
let currentInChatMatchIndex = -1;
let rawCampaignsList = [];
let rawRulesList = [];

// ===================================================================
// 1. THEME MANAGEMENT (LIGHT / DARK)
// ===================================================================
function initTheme() {
    const savedTheme = localStorage.getItem('botsapp-theme') || 'dark';
    if (savedTheme === 'light') {
        document.documentElement.classList.remove('dark');
    } else {
        document.documentElement.classList.add('dark');
    }
}

function toggleTheme() {
    const isDark = document.documentElement.classList.contains('dark');
    if (isDark) {
        document.documentElement.classList.remove('dark');
        localStorage.setItem('botsapp-theme', 'light');
    } else {
        document.documentElement.classList.add('dark');
        localStorage.setItem('botsapp-theme', 'dark');
    }
    if (window.lucide) lucide.createIcons();
}

initTheme();

// ===================================================================
// 2. SOCKET.IO REAL-TIME SUBSCRIPTION
// ===================================================================
// Signed-in user, their workspaces, and the workspace this tab is working in
let ME = null;            // { user, workspaces, can_create_workspace }
let ACTIVE_WS = null;     // workspace id
let ROLE = null;          // 'owner' | 'admin' | 'agent' in ACTIVE_WS
let statusTimer = null;
const WS_STORAGE_KEY = 'botsapp-ws';

function storageGet(key) { try { return localStorage.getItem(key); } catch (_) { return null; } }
function storageSet(key, value) { try { value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value); } catch (_) {} }

// Authenticated fetch: CSRF header + active workspace on every call, bounce to sign-in when the session ends
(function installSecureFetch() {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async function (url, options = {}) {
        const opts = Object.assign({ credentials: 'same-origin' }, options);
        const extra = { 'X-Requested-With': 'XMLHttpRequest' };
        if (ACTIVE_WS && String(url).startsWith('/api/')) extra['X-Workspace-Id'] = ACTIVE_WS;
        opts.headers = Object.assign(extra, options.headers || {});
        const res = await nativeFetch(url, opts);
        if (res.status === 401 && !String(url).includes('/api/auth/')) {
            window.location.href = '/login.html';
        } else if (res.status === 403 && ACTIVE_WS) {
            // Removed from this workspace (or it was deleted) while the tab was open
            const body = await res.clone().json().catch(() => ({}));
            if (body.error === 'WORKSPACE_FORBIDDEN') {
                storageSet(WS_STORAGE_KEY, null);
                window.location.reload();
            }
        }
        return res;
    };
})();

async function logout() {
    try { await fetch('/api/auth/logout', { method: 'POST' }); } catch (e) { /* ignore */ }
    window.location.href = '/login.html';
}

/** JSON helper for the account/team endpoints. Throws with the server's message on failure. */
async function api(method, url, body) {
    const opts = { method, headers: {} };
    if (body !== undefined) {
        opts.headers['Content-Type'] = 'application/json';
        opts.body = JSON.stringify(body);
    }
    const res = await fetch(url, opts);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.message || data.error || `Request failed (${res.status})`);
    return data;
}

async function loadMe() {
    ME = await api('GET', '/api/me');
    return ME;
}

/** Encodes a value as a JS string literal that is safe inside an HTML on*="" attribute. */
function jsArg(value) {
    return escapeHtml(JSON.stringify(String(value == null ? '' : value)));
}

function applyRole() {
    document.body.dataset.role = ROLE || 'agent';
    document.body.dataset.instanceAdmin = ME && ME.user.isAdmin ? 'true' : 'false';
    const u = ME ? ME.user : null;
    if (u) {
        const initials = (u.name || u.email || '?').split(/\s+/).map(p => p.charAt(0)).join('').slice(0, 2).toUpperCase();
        document.getElementById('userInitials').textContent = initials || '?';
        document.getElementById('userMenuName').textContent = u.name || '';
        document.getElementById('userMenuEmail').textContent = u.email || '';
        const ws = ME.workspaces.find(w => w.id === ACTIVE_WS);
        document.getElementById('userMenuRole').textContent =
            (ws ? `${ROLE} in ${ws.name}` : '') + (u.isAdmin ? ' · server admin' : '');
    }
}

function renderWorkspaceSwitcher() {
    const sel = document.getElementById('wsSwitcher');
    if (!sel || !ME) return;
    const options = ME.workspaces.map(w =>
        `<option value="${escapeHtml(w.id)}" ${w.id === ACTIVE_WS ? 'selected' : ''}>${escapeHtml(w.name)}${w.role !== 'owner' ? ` (${escapeHtml(w.role)})` : ''}</option>`
    );
    if (ME.can_create_workspace) options.push('<option value="__new">+ New workspace…</option>');
    sel.innerHTML = options.join('');
}

function handleWorkspaceSwitch(value) {
    if (value === '__new') {
        renderWorkspaceSwitcher(); // put the selection back
        openCreateWorkspaceModal();
        return;
    }
    if (value && value !== ACTIVE_WS) {
        storageSet(WS_STORAGE_KEY, value);
        window.location.reload(); // fresh socket room and state for the other workspace
    }
}

function fillDocsOrigin() {
    document.querySelectorAll('.js-origin').forEach(el => { el.textContent = window.location.origin; });
}

async function boot() {
    try {
        const st = await (await fetch('/api/auth/status')).json();
        if (!st.authenticated) {
            window.location.href = '/login.html';
            return;
        }
        await loadMe();
    } catch (e) {
        appendLog('error', 'System', 'Could not load your account: ' + e.message);
        return;
    }

    fillDocsOrigin();
    if (!ME.workspaces.length) {
        ROLE = null;
        applyRole();
        showOnboarding();
        return;
    }

    const saved = storageGet(WS_STORAGE_KEY);
    const active = ME.workspaces.find(w => w.id === saved) || ME.workspaces[0];
    ACTIVE_WS = active.id;
    ROLE = active.role;
    storageSet(WS_STORAGE_KEY, ACTIVE_WS);
    applyRole();
    renderWorkspaceSwitcher();

    socket = io({ auth: { workspaceId: ACTIVE_WS } });
    setupSocketListeners();

    fetchStatus();
    statusTimer = setInterval(fetchStatus, 5000);
    if (window.lucide) lucide.createIcons();
}

function showOnboarding() {
    const overlay = document.getElementById('onboardingOverlay');
    overlay.classList.remove('hidden');
    if (!ME.can_create_workspace) {
        document.getElementById('onboardingForm').classList.add('hidden');
        document.getElementById('onboardingBlocked').classList.remove('hidden');
    } else {
        document.getElementById('onboardingName').focus();
    }
    if (window.lucide) lucide.createIcons();
}

async function handleOnboardingCreate(e) {
    e.preventDefault();
    const name = document.getElementById('onboardingName').value.trim();
    try {
        const data = await api('POST', '/api/workspaces', { name });
        storageSet(WS_STORAGE_KEY, data.workspace.id);
        window.location.reload();
    } catch (err) {
        alert(err.message);
    }
}

function setupSocketListeners() {
    socket.on('connect', () => {
        appendLog('success', 'WebSocket', 'Connected to BotsApp live stream');
    });

    socket.on('connect_error', (err) => {
        if (/Unauthorized/.test(err.message)) window.location.href = '/login.html';
        else if (/Forbidden/.test(err.message)) { storageSet(WS_STORAGE_KEY, null); window.location.reload(); }
    });

    // Role changed, removed from the workspace, or the workspace was deleted
    socket.on('access:changed', () => window.location.reload());

    socket.on('session:status', (status) => renderStatus(status));

    socket.on('session:qr', (data) => {
        if (data.qr) updateQrDisplay(data.qr);
    });

    socket.on('session:ready', () => {
        appendLog('success', 'Gateway', 'WhatsApp client is authenticated and ready!');
        fetchStatus();
    });

    socket.on('session:disconnected', (data) => {
        appendLog('warn', 'Gateway', 'WhatsApp disconnected: ' + (data.reason || ''));
        fetchStatus();
    });

    socket.on('queue:update', (stats) => updateQueueStats(stats));

    socket.on('log:new', (logItem) => appendLog(logItem.level, logItem.category, logItem.message));

    socket.on('logs:batch', (logs) => {
        logs.reverse().forEach(l => appendLog(l.level, l.category, l.message));
    });

    socket.on('message:received', (msg) => {
        appendLog('info', 'Incoming', `From: ${msg.phone} - "${(msg.body || '').substring(0, 30)}"`);
        if (activeChatId && (activeChatId.includes(msg.phone) || msg.from === activeChatId)) {
            appendChatMessage({
                fromMe: false,
                body: msg.body,
                timestamp: msg.timestamp || Math.floor(Date.now() / 1000)
            });
        }
        if (currentTab === 'chat') refreshChats();
    });

    socket.on('message:ack', (ack) => {
        appendLog('info', 'Ack', `Message ${ack.message_id} -> ${ack.status}`);
        if (currentTab === 'chat' && activeChatId) {
            const checkElem = document.getElementById('ack-' + ack.message_id);
            if (checkElem) {
                if (ack.status === 'delivered') checkElem.textContent = '✓✓';
                if (ack.status === 'read') {
                    checkElem.textContent = '✓✓';
                    checkElem.className = 'text-sky-500 font-bold';
                }
            }
        }
    });

    socket.on('campaign:update', () => {
        if (currentTab === 'campaigns') fetchCampaigns();
    });
}

// ===================================================================
// 3. TAB NAVIGATION
// ===================================================================
function switchTab(tabName) {
    currentTab = tabName;
    document.querySelectorAll('.tab-content').forEach(el => el.classList.add('hidden'));
    document.querySelectorAll('.nav-btn').forEach(el => {
        el.classList.remove('bg-slate-200/80', 'dark:bg-white/10', 'text-slate-900', 'dark:text-white');
    });

    const activeSection = document.getElementById(`tab-${tabName}`);
    const activeNav = document.getElementById(`nav-${tabName}`);

    if (activeSection) activeSection.classList.remove('hidden');
    if (activeNav) activeNav.classList.add('bg-slate-200/80', 'dark:bg-white/10', 'text-slate-900', 'dark:text-white');

    if (tabName === 'chat') refreshChats();
    if (tabName === 'campaigns') fetchCampaigns();
    if (tabName === 'autoresponder') fetchRules();
    if (tabName === 'webhooks') { fetchWebhooks(); fetchWebhookHistory(); }
    if (tabName === 'workspace') loadWorkspaceTab();
    if (tabName === 'admin') loadAdminTab();

    if (window.lucide) lucide.createIcons();
}

// ===================================================================
// 4. STATUS & CONNECTION RENDERING
// ===================================================================
async function fetchStatus() {
    if (!ACTIVE_WS) return;
    try {
        const res = await fetch('/api/status');
        const data = await res.json();
        renderStatus(data);
    } catch (err) {
        console.error('Fetch status error:', err);
    }
}

function renderStatus(status) {
    const topBadge = document.getElementById('topStatusBadge');
    const topText = document.getElementById('topStatusText');
    const kpiState = document.getElementById('kpiState');
    const kpiUser = document.getElementById('kpiUser');
    const dashConnectedBox = document.getElementById('dashConnectedBox');
    const dashQrBox = document.getElementById('dashQrBox');
    const dashQrImg = document.getElementById('dashQrImg');
    const dashQrLoading = document.getElementById('dashQrLoading');
    const dashLoadingText = document.getElementById('dashLoadingText');
    const dashIdleBox = document.getElementById('dashIdleBox');
    dashIdleBox.classList.add('hidden');

    if (status.session_state === 'IDLE') {
        topBadge.className = 'hidden lg:flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-slate-500/10 text-slate-600 dark:text-slate-300 border border-slate-500/20';
        topText.textContent = 'Not linked';
        kpiState.textContent = 'No phone linked';
        kpiState.className = 'text-lg font-bold text-slate-600 dark:text-slate-300 mt-2';
        kpiUser.textContent = ROLE === 'agent' ? 'Waiting for an admin' : 'Click "Link WhatsApp"';
        document.getElementById('dashIdleText').textContent = ROLE === 'agent'
            ? 'No phone is linked to this workspace yet.'
            : (status.message || '');
        dashConnectedBox.classList.add('hidden');
        dashQrBox.classList.add('hidden');
        dashIdleBox.classList.remove('hidden');
        updateQueueStats(status);
        if (window.lucide) lucide.createIcons();
        return;
    }

    if (status.authenticated) {
        topBadge.className = 'hidden lg:flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20';
        topText.textContent = 'Active & Connected';
        kpiState.textContent = 'Connected';
        kpiState.className = 'text-lg font-bold text-emerald-600 dark:text-emerald-400 mt-2';

        const name = status.client_info?.pushname || 'WhatsApp User';
        const phone = status.client_info?.phone ? `+${status.client_info.phone}` : 'Active session';
        kpiUser.textContent = `${name} (${phone})`;

        document.getElementById('connectedDeviceDetail').textContent = `Connected as ${name} (${phone})`;
        dashConnectedBox.classList.remove('hidden');
        dashQrBox.classList.add('hidden');
    } else if (status.hasQr && !status.qr) {
        // Agents don't get the QR code itself
        topBadge.className = 'hidden lg:flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20';
        topText.textContent = 'Waiting for QR scan';
        kpiState.textContent = 'Waiting for QR Scan';
        kpiState.className = 'text-lg font-bold text-amber-600 dark:text-amber-400 mt-2';
        kpiUser.textContent = 'An admin is linking the phone';
        dashConnectedBox.classList.add('hidden');
        dashQrBox.classList.remove('hidden');
        dashQrImg.classList.add('hidden');
        dashQrLoading.classList.remove('hidden');
        if (dashLoadingText) dashLoadingText.textContent = 'An admin is linking the phone...';
    } else if (status.hasQr && status.qr) {
        topBadge.className = 'hidden lg:flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20';
        topText.textContent = 'Scan QR Code';
        kpiState.textContent = 'Waiting for QR Scan';
        kpiState.className = 'text-lg font-bold text-amber-600 dark:text-amber-400 mt-2';
        kpiUser.textContent = 'Point phone camera at QR';

        dashConnectedBox.classList.add('hidden');
        dashQrBox.classList.remove('hidden');
        dashQrImg.src = status.qr;
        dashQrImg.classList.remove('hidden');
        dashQrLoading.classList.add('hidden');
    } else {
        topBadge.className = 'hidden lg:flex items-center gap-2 px-3.5 py-1.5 rounded-full text-xs font-semibold bg-blue-500/10 text-blue-600 dark:text-blue-400 border border-blue-500/20';
        topText.textContent = 'Initializing...';
        kpiState.textContent = 'Initializing...';
        kpiState.className = 'text-lg font-bold text-blue-600 dark:text-blue-400 mt-2';
        kpiUser.textContent = status.message || 'Starting Chromium';

        dashConnectedBox.classList.add('hidden');
        dashQrBox.classList.remove('hidden');
        dashQrImg.classList.add('hidden');
        dashQrLoading.classList.remove('hidden');
        if (dashLoadingText) dashLoadingText.textContent = status.message || 'Generating QR code...';
    }

    updateQueueStats(status);
}

function updateQrDisplay(qrDataUrl) {
    const dashConnectedBox = document.getElementById('dashConnectedBox');
    const dashQrBox = document.getElementById('dashQrBox');
    const dashQrImg = document.getElementById('dashQrImg');
    const dashQrLoading = document.getElementById('dashQrLoading');

    dashConnectedBox.classList.add('hidden');
    document.getElementById('dashIdleBox').classList.add('hidden');
    dashQrBox.classList.remove('hidden');
    dashQrImg.src = qrDataUrl;
    dashQrImg.classList.remove('hidden');
    dashQrLoading.classList.add('hidden');
}

function updateQueueStats(stats) {
    if (!stats) return;

    const kpiDaily = document.getElementById('kpiDaily');
    const kpiQueue = document.getElementById('kpiQueue');
    const kpiQueueState = document.getElementById('kpiQueueState');
    const kpiProfile = document.getElementById('kpiProfile');
    const kpiAge = document.getElementById('kpiAge');
    const sidebarQueueCount = document.getElementById('sidebarQueueCount');
    const sidebarDailyCount = document.getElementById('sidebarDailyCount');
    const sidebarProgressBar = document.getElementById('sidebarProgressBar');

    if (kpiDaily) kpiDaily.textContent = `${stats.daily_count || 0} / ${stats.daily_limit || 120}`;
    if (sidebarDailyCount) sidebarDailyCount.textContent = `${stats.daily_count || 0} / ${stats.daily_limit || 120}`;
    if (sidebarQueueCount) sidebarQueueCount.textContent = `${stats.queue_size || 0} pending`;
    if (kpiQueue) kpiQueue.textContent = `${stats.queue_size || 0} in queue`;

    if (kpiQueueState) {
        if (stats.is_paused) {
            kpiQueueState.textContent = 'Queue Paused';
            kpiQueueState.className = 'text-xs text-amber-500 mt-1';
        } else if (stats.is_processing) {
            kpiQueueState.textContent = 'Processing with anti-ban delay...';
            kpiQueueState.className = 'text-xs text-emerald-500 mt-1 animate-pulse';
        } else {
            kpiQueueState.textContent = 'Ready for requests';
            kpiQueueState.className = 'text-xs text-slate-500 mt-1';
        }
    }

    if (sidebarProgressBar && stats.daily_limit) {
        const percent = Math.min(100, Math.round(((stats.daily_count || 0) / stats.daily_limit) * 100));
        sidebarProgressBar.style.width = percent + '%';
    }

    if (stats.delay_profile && kpiProfile) {
        kpiProfile.textContent = stats.delay_profile.label || 'Active';
    }
    if (kpiAge && stats.session_age_hours !== undefined) {
        kpiAge.textContent = stats.session_age_hours !== null ? `Session Age: ${stats.session_age_hours}h` : 'Session: Established';
    }
}

function appendLog(level, category, message) {
    const consoleBox = document.getElementById('liveConsole');
    if (!consoleBox) return;

    const time = new Date().toLocaleTimeString();
    const item = document.createElement('div');
    item.className = 'flex items-start gap-2 py-0.5';

    let colorClass = 'text-slate-300';
    if (level === 'error') colorClass = 'text-rose-400 font-bold';
    if (level === 'warn') colorClass = 'text-amber-400';
    if (level === 'success') colorClass = 'text-emerald-400 font-semibold';
    if (level === 'anti-ban') colorClass = 'text-purple-300';
    if (level === 'webhook') colorClass = 'text-sky-300';

    item.innerHTML = `<span class="text-slate-500 shrink-0">[${time}]</span> <span class="font-bold shrink-0">[${category}]</span> <span class="${colorClass}">${escapeHtml(message)}</span>`;
    consoleBox.appendChild(item);
    consoleBox.scrollTop = consoleBox.scrollHeight;
}

function clearLogDisplay() {
    const consoleBox = document.getElementById('liveConsole');
    if (consoleBox) consoleBox.innerHTML = '';
}

// Quick Test Form Handler
async function handleQuickSend(e) {
    e.preventDefault();
    const phone = document.getElementById('quickPhone').value;
    const message = document.getElementById('quickMessage').value;
    const alertBox = document.getElementById('quickSendAlert');
    const btn = document.getElementById('btnQuickSend');

    btn.disabled = true;
    btn.innerHTML = 'Enqueuing...';
    alertBox.className = 'mt-3 p-3 rounded-xl text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-200 dark:border-white/10';
    alertBox.textContent = 'Enqueuing into Anti-Ban Send Queue...';
    alertBox.classList.remove('hidden');

    try {
        const res = await fetch('/api/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, message, priority: 'high' })
        });
        const data = await res.json();

        if (data.success) {
            alertBox.className = 'mt-3 p-3 rounded-xl text-xs bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 font-semibold';
            alertBox.textContent = `✓ Message sent! (ID: ${data.message_id || 'sent'}). Total today: ${data.daily_count || 1}`;
        } else {
            alertBox.className = 'mt-3 p-3 rounded-xl text-xs bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20 font-semibold';
            alertBox.textContent = `✗ ${data.message || 'Failed to send'}`;
        }
    } catch (err) {
        alertBox.className = 'mt-3 p-3 rounded-xl text-xs bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20 font-semibold';
        alertBox.textContent = `✗ Error: ${err.message}`;
    } finally {
        btn.disabled = false;
        btn.innerHTML = '<i data-lucide="send" class="w-3.5 h-3.5"></i> Send Test';
        if (window.lucide) lucide.createIcons();
    }
}

// Queue Controls
async function pauseQueue() { await fetch('/api/queue/pause', { method: 'POST' }); }
async function resumeQueue() { await fetch('/api/queue/resume', { method: 'POST' }); }
async function clearQueue() {
    if (confirm('Clear all pending messages in queue?')) {
        await fetch('/api/queue/clear', { method: 'POST' });
    }
}

async function startSession() {
    const btn = document.getElementById('btnStartSession');
    if (btn) btn.disabled = true;
    try {
        const data = await api('POST', '/api/session/start');
        renderStatus(data);
    } catch (e) {
        alert('Could not start WhatsApp: ' + e.message);
    } finally {
        if (btn) btn.disabled = false;
    }
}

async function triggerResetSession() {
    if (!confirm('Unlink the phone from this workspace? You will need to scan a new QR code to link it again.')) return;
    try {
        const res = await fetch('/api/reset', { method: 'POST' });
        const data = await res.json();
        alert(data.message || 'Reset initiated.');
        fetchStatus();
    } catch (e) {
        alert('Reset error: ' + e.message);
    }
}

// ===================================================================
// 5. MULTI-FORMAT COMPOSER & MEDIA UPLOADS
// ===================================================================
function setComposerFormat(fmt) {
    currentFormat = fmt;
    document.querySelectorAll('.format-btn').forEach(b => {
        b.className = 'format-btn px-3 py-1.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white';
    });
    const activeBtn = document.getElementById(`btn-format-${fmt}`);
    if (activeBtn) activeBtn.className = 'format-btn px-3 py-1.5 rounded-xl text-xs font-semibold bg-emerald-600 text-white';

    const fieldText = document.getElementById('field-text');
    const fieldMedia = document.getElementById('field-media');
    const fieldPoll = document.getElementById('field-poll');
    const fieldLocation = document.getElementById('field-location');

    fieldText.classList.add('hidden');
    fieldMedia.classList.add('hidden');
    fieldPoll.classList.add('hidden');
    fieldLocation.classList.add('hidden');

    if (fmt === 'text') fieldText.classList.remove('hidden');
    if (fmt === 'image' || fmt === 'document' || fmt === 'audio') fieldMedia.classList.remove('hidden');
    if (fmt === 'poll') fieldPoll.classList.remove('hidden');
    if (fmt === 'location') fieldLocation.classList.remove('hidden');
}

function updatePreviewPhone(val) {
    if (!val) {
        document.getElementById('previewRecipient').textContent = '+233 XXXXXXXX';
        return;
    }
    const trimmed = String(val).trim();
    if (trimmed.startsWith('@')) {
        document.getElementById('previewRecipient').textContent = trimmed;
    } else if (/[a-zA-Z]/.test(trimmed) && !trimmed.includes('@g.us')) {
        document.getElementById('previewRecipient').textContent = '@' + trimmed;
    } else {
        const clean = trimmed.replace(/\D/g, '');
        document.getElementById('previewRecipient').textContent = clean ? '+' + clean : trimmed;
    }
}

function updatePreviewText(val) {
    document.getElementById('previewBubbleText').textContent = val || 'Type a message to see how it renders live on WhatsApp...';
}

function insertSyntax(before, after) {
    const area = document.getElementById('composerText');
    const start = area.selectionStart;
    const end = area.selectionEnd;
    const sel = area.value.substring(start, end);
    area.value = area.value.substring(0, start) + before + sel + after + area.value.substring(end);
    updatePreviewText(area.value);
}

function handleMediaFileSelected(input) {
    const file = input.files[0];
    if (!file) return;

    document.getElementById('mediaFileName').textContent = file.name;
    document.getElementById('mediaFileSize').textContent = `(${(file.size / (1024 * 1024)).toFixed(2)} MB)`;
    document.getElementById('mediaFilePreview').classList.remove('hidden');
    if (window.lucide) lucide.createIcons();
}

function clearMediaFile() {
    document.getElementById('composerFile').value = '';
    document.getElementById('mediaFilePreview').classList.add('hidden');
}

async function handleSendComposer(e) {
    e.preventDefault();
    const phone = document.getElementById('composerPhone').value;
    const priority = document.getElementById('composerPriority').value || 'normal';
    const btn = document.getElementById('btnComposerSend');
    btn.disabled = true;

    try {
        if (currentFormat === 'text') {
            const message = document.getElementById('composerText').value;
            await fetch('/api/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, message, priority })
            });
        } else if (currentFormat === 'image' || currentFormat === 'document' || currentFormat === 'audio') {
            const formData = new FormData();
            formData.append('phone', phone);
            formData.append('caption', document.getElementById('composerCaption').value);
            formData.append('isVoice', currentFormat === 'audio');

            const file = document.getElementById('composerFile').files[0];
            const mediaUrl = document.getElementById('composerMediaUrl').value;

            if (file) formData.append('file', file);
            if (mediaUrl) formData.append('mediaUrl', mediaUrl);

            await fetch('/api/messages/media', { method: 'POST', body: formData });
        } else if (currentFormat === 'poll') {
            const title = document.getElementById('composerPollQuestion').value;
            const options = document.getElementById('composerPollOptions').value.split('\n').filter(Boolean);
            const allowMultiple = document.getElementById('composerPollMulti').checked;

            await fetch('/api/messages/poll', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, title, options, allowMultiple })
            });
        } else if (currentFormat === 'location') {
            const latitude = document.getElementById('composerLat').value;
            const longitude = document.getElementById('composerLng').value;
            const description = document.getElementById('composerLocDesc').value;

            await fetch('/api/messages/location', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, latitude, longitude, description })
            });
        }

        alert('Message submitted to send queue successfully!');
    } catch (err) {
        alert('Failed to send: ' + err.message);
    } finally {
        btn.disabled = false;
    }
}

// ===================================================================
// 6. BROADCAST CAMPAIGNS (CSV UPLOAD & VARIABLE REPLACEMENT)
// ===================================================================
function openNewCampaignModal() {
    uploadedCampContacts = [];
    document.getElementById('campCsvSelectedName').textContent = '';
    document.getElementById('campParsedPreview').classList.add('hidden');
    document.getElementById('campModalNumbers').value = '';
    document.getElementById('campaignModal').classList.remove('hidden');
    setContactInputMode('csv');
}

function closeCampaignModal() {
    document.getElementById('campaignModal').classList.add('hidden');
}

function setContactInputMode(mode) {
    const btnCsv = document.getElementById('btn-mode-csv');
    const btnManual = document.getElementById('btn-mode-manual');
    const csvArea = document.getElementById('campCsvArea');
    const manualArea = document.getElementById('campManualArea');

    if (mode === 'csv') {
        btnCsv.className = 'px-2.5 py-1 rounded-lg text-[10px] font-bold bg-emerald-600 text-white';
        btnManual.className = 'px-2.5 py-1 rounded-lg text-[10px] font-bold text-slate-500 hover:text-slate-800 dark:hover:text-white';
        csvArea.classList.remove('hidden');
        manualArea.classList.add('hidden');
    } else {
        btnManual.className = 'px-2.5 py-1 rounded-lg text-[10px] font-bold bg-emerald-600 text-white';
        btnCsv.className = 'px-2.5 py-1 rounded-lg text-[10px] font-bold text-slate-500 hover:text-slate-800 dark:hover:text-white';
        csvArea.classList.add('hidden');
        manualArea.classList.remove('hidden');
    }
}

async function handleCampCsvUpload(input) {
    const file = input.files[0];
    if (!file) return;

    document.getElementById('campCsvSelectedName').textContent = `Uploading ${file.name}...`;

    const formData = new FormData();
    formData.append('csvFile', file);

    try {
        const res = await fetch('/api/campaigns/upload-csv', {
            method: 'POST',
            body: formData
        });
        const data = await res.json();

        if (data.success && data.contacts) {
            uploadedCampContacts = data.contacts;
            document.getElementById('campCsvSelectedName').textContent = `✓ Loaded ${data.count} contacts from ${file.name}`;
            
            const previewBox = document.getElementById('campParsedPreview');
            previewBox.classList.remove('hidden');
            previewBox.innerHTML = `
                <div class="font-bold">✓ Parsed ${data.count} recipients ready for broadcast.</div>
                <div class="text-[10px] opacity-80 mt-1">Sample: ${escapeHtml(data.preview.map(p => `${p.name} (+${p.phone})`).join(', '))}</div>
            `;
        } else {
            alert('Failed to parse CSV: ' + (data.message || 'No contacts found'));
        }
    } catch (err) {
        alert('CSV upload error: ' + err.message);
    }
}

function downloadSampleCsv(e) {
    e.preventDefault();
    const csvContent = "phone,name,course\n233241234567,Kofi Mensah,Full Stack Web Dev\n233501234567,Ama Serwaa,Data Science\n0241112233,Kwame Osei,Mobile App Dev\n";
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.setAttribute('download', 'botsapp-contacts-sample.csv');
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
}

async function handleCreateCampaign(e) {
    e.preventDefault();
    const name = document.getElementById('campModalName').value;
    const template = document.getElementById('campModalTemplate').value;
    const intervalSeconds = document.getElementById('campModalInterval').value;
    let contacts = uploadedCampContacts;

    if (contacts.length === 0) {
        const rawNumbers = document.getElementById('campModalNumbers').value;
        if (!rawNumbers.trim()) {
            return alert('Please upload a CSV file or enter phone numbers.');
        }
        contacts = rawNumbers.split(/[\n,;]+/).map(n => ({ phone: n.trim(), name: 'Learner' })).filter(c => c.phone);
    }

    try {
        const res = await fetch('/api/campaigns', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, template, contacts, intervalSeconds })
        });
        const data = await res.json();
        if (data.success) {
            closeCampaignModal();
            fetchCampaigns();
        } else {
            alert('Failed to create campaign: ' + data.message);
        }
    } catch (err) {
        alert('Error: ' + err.message);
    }
}

async function fetchCampaigns() {
    const tbody = document.getElementById('campaignsTableBody');
    try {
        const res = await fetch('/api/campaigns');
        const data = await res.json();
        rawCampaignsList = data.campaigns || [];
        const badge = document.getElementById('campCountBadge');
        if (badge) badge.textContent = rawCampaignsList.length;

        if (rawCampaignsList.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="p-6 text-center text-slate-400">No campaigns found. Click "New Campaign" to create one.</td></tr>';
            return;
        }

        renderCampaignRows(rawCampaignsList);
    } catch (e) {
        tbody.innerHTML = `<tr><td colspan="6" class="p-6 text-center text-rose-500">${e.message}</td></tr>`;
    }
}

function filterCampaigns(query) {
    const q = String(query || '').toLowerCase().trim();
    const tbody = document.getElementById('campaignsTableBody');
    if (!tbody) return;

    const filtered = rawCampaignsList.filter(c => 
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.status || '').toLowerCase().includes(q) ||
        String(c.template || '').toLowerCase().includes(q)
    );

    const badge = document.getElementById('campCountBadge');
    if (badge) badge.textContent = filtered.length;

    if (filtered.length === 0) {
        tbody.innerHTML = '<tr><td colspan="6" class="p-6 text-center text-slate-400">No campaigns match your filter.</td></tr>';
        return;
    }

    renderCampaignRows(filtered);
}

function renderCampaignRows(campaigns) {
    const tbody = document.getElementById('campaignsTableBody');
    if (!tbody) return;

    tbody.innerHTML = campaigns.map(c => `
        <tr class="hover:bg-slate-100/50 dark:hover:bg-white/[0.02] transition">
            <td class="p-4 font-bold text-slate-900 dark:text-white">${escapeHtml(c.name)}</td>
            <td class="p-4">
                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${
                    c.status === 'completed' ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400' :
                    c.status === 'running' ? 'bg-blue-500/20 text-blue-600 dark:text-blue-400 animate-pulse' :
                    c.status === 'paused' ? 'bg-amber-500/20 text-amber-600 dark:text-amber-400' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                }">${c.status.toUpperCase()}</span>
            </td>
            <td class="p-4">${c.stats.sent} / ${c.stats.total}</td>
            <td class="p-4">${c.intervalSeconds}s</td>
            <td class="p-4 text-slate-500">${new Date(c.createdAt).toLocaleDateString()}</td>
            <td class="p-4 text-right space-x-2">
                ${c.status === 'draft' || c.status === 'paused' ? `<button data-min-role="admin" onclick="startCampaign(${jsArg(c.id)})" class="text-emerald-600 dark:text-emerald-400 font-bold hover:underline">Start</button>` : ''}
                ${c.status === 'running' ? `<button data-min-role="admin" onclick="pauseCampaign(${jsArg(c.id)})" class="text-amber-600 dark:text-amber-400 font-bold hover:underline">Pause</button>` : ''}
                <button data-min-role="admin" onclick="deleteCampaign(${jsArg(c.id)})" class="text-rose-500 hover:underline">Delete</button>
            </td>
        </tr>
    `).join('');
}

async function startCampaign(id) { await fetch(`/api/campaigns/${id}/start`, { method: 'POST' }); fetchCampaigns(); }
async function pauseCampaign(id) { await fetch(`/api/campaigns/${id}/pause`, { method: 'POST' }); fetchCampaigns(); }
async function deleteCampaign(id) { if (confirm('Delete campaign?')) { await fetch(`/api/campaigns/${id}`, { method: 'DELETE' }); fetchCampaigns(); } }

// ===================================================================
// 7. NUMBER CHECK & BULK CSV VALIDATION
// ===================================================================
async function runSingleCheck() {
    const phone = document.getElementById('singleCheckInput').value;
    const resBox = document.getElementById('singleCheckResult');
    if (!phone) return alert('Enter phone number or @username');

    resBox.textContent = 'Verifying WhatsApp registration...';
    resBox.className = 'p-3 rounded-xl text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
    resBox.classList.remove('hidden');

    try {
        const res = await fetch('/api/check-number', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone })
        });
        const data = await res.json();
        const idLabel = data.type === 'username' ? 'Username' : 'Number';
        if (data.exists) {
            resBox.className = 'p-3 rounded-xl text-xs bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 font-bold';
            resBox.textContent = `✓ ${idLabel} ${data.identifier || phone} is REGISTERED on WhatsApp (${data.jid})`;
        } else {
            resBox.className = 'p-3 rounded-xl text-xs bg-rose-500/10 text-rose-700 dark:text-rose-400 border border-rose-500/20 font-bold';
            resBox.textContent = `✗ ${idLabel} ${phone} is NOT found on WhatsApp.`;
        }
    } catch (e) {
        resBox.textContent = 'Error: ' + e.message;
    }
}

async function handleValidatorCsv(input) {
    const file = input.files[0];
    if (!file) return;

    document.getElementById('validatorCsvName').textContent = `Validating ${file.name}...`;
    const resBox = document.getElementById('bulkCheckResult');
    resBox.className = 'p-3 rounded-xl text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
    resBox.textContent = `Uploading and verifying ${file.name}...`;
    resBox.classList.remove('hidden');

    const formData = new FormData();
    formData.append('csvFile', file);

    try {
        const res = await fetch('/api/contacts/validate-csv', { method: 'POST', body: formData });
        const data = await res.json();

        if (data.success) {
            lastValidationResults = data.results;
            document.getElementById('btnExportCsv').classList.remove('hidden');
            resBox.className = 'p-3 rounded-xl text-xs bg-purple-500/10 text-purple-700 dark:text-purple-300 border border-purple-500/20';
            resBox.innerHTML = `
                <div class="font-bold text-slate-900 dark:text-white mb-1">CSV Validation Complete</div>
                <div>Total Processed: <b>${data.total}</b> | <span class="text-emerald-600 dark:text-emerald-400 font-bold">Registered: ${data.registered}</span> | <span class="text-rose-600 dark:text-rose-400 font-bold">Unregistered: ${data.unregistered}</span></div>
            `;
        } else {
            resBox.textContent = 'Validation error: ' + (data.message || 'Failed to process file');
        }
    } catch (err) {
        resBox.textContent = 'Error: ' + err.message;
    }
}

async function runBulkCheck() {
    const raw = document.getElementById('bulkCheckInput').value;
    const resBox = document.getElementById('bulkCheckResult');
    const numbers = raw.split(/[\n,;]+/).map(n => n.trim()).filter(Boolean);
    if (numbers.length === 0) return alert('Please enter phone numbers or @usernames');

    resBox.textContent = `Validating ${numbers.length} contacts (phones / @usernames)...`;
    resBox.className = 'p-3 rounded-xl text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
    resBox.classList.remove('hidden');

    try {
        const res = await fetch('/api/contacts/validate-bulk', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ numbers })
        });
        const data = await res.json();
        lastValidationResults = data.results;
        document.getElementById('btnExportCsv').classList.remove('hidden');
        resBox.className = 'p-3 rounded-xl text-xs bg-purple-500/10 text-purple-700 dark:text-purple-300 border border-purple-500/20';
        resBox.innerHTML = `
            <div class="font-bold text-slate-900 dark:text-white mb-1">Validation Complete</div>
            <div>Total: ${data.total} | <span class="text-emerald-600 dark:text-emerald-400 font-bold">Registered: ${data.registered}</span> | <span class="text-rose-600 dark:text-rose-400 font-bold">Unregistered: ${data.unregistered}</span></div>
        `;
    } catch (e) {
        resBox.textContent = 'Error: ' + e.message;
    }
}

async function exportValidationCsv() {
    if (lastValidationResults.length === 0) return alert('No validation results to export');

    try {
        const res = await fetch('/api/contacts/export-csv', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ results: lastValidationResults })
        });
        const blob = await res.blob();
        const link = document.createElement('a');
        link.href = URL.createObjectURL(blob);
        link.setAttribute('download', 'whatsapp-validation-results.csv');
        document.body.appendChild(link);
        link.click();
        document.body.removeChild(link);
    } catch (e) {
        alert('Export error: ' + e.message);
    }
}

// ===================================================================
// 8. AUTO-RESPONDER & TRIGGER SIMULATOR
// ===================================================================
async function fetchRules() {
    const grid = document.getElementById('rulesListGrid');
    try {
        const res = await fetch('/api/autoresponder');
        const data = await res.json();
        rawRulesList = data.rules || [];
        const badge = document.getElementById('rulesCountBadge');
        if (badge) badge.textContent = rawRulesList.length;

        if (rawRulesList.length === 0) {
            grid.innerHTML = '<div class="col-span-2 text-center text-slate-400 py-8">No auto-responder rules configured.</div>';
            return;
        }

        renderRuleCards(rawRulesList);
    } catch (e) {
        grid.innerHTML = `<div class="col-span-2 text-center text-rose-500 py-8">${e.message}</div>`;
    }
}

function filterRules(query) {
    const q = String(query || '').toLowerCase().trim();
    const grid = document.getElementById('rulesListGrid');
    if (!grid) return;

    const filtered = rawRulesList.filter(r => 
        String(r.name || '').toLowerCase().includes(q) ||
        String(r.triggerType || '').toLowerCase().includes(q) ||
        (Array.isArray(r.keywords) ? r.keywords.join(', ') : '').toLowerCase().includes(q) ||
        String(r.responseText || '').toLowerCase().includes(q)
    );

    const badge = document.getElementById('rulesCountBadge');
    if (badge) badge.textContent = filtered.length;

    if (filtered.length === 0) {
        grid.innerHTML = '<div class="col-span-2 text-center text-slate-400 py-8">No auto-responder rules match your search.</div>';
        return;
    }

    renderRuleCards(filtered);
}

function renderRuleCards(rules) {
    const grid = document.getElementById('rulesListGrid');
    if (!grid) return;

    grid.innerHTML = rules.map(r => `
        <div class="glass-panel p-5 rounded-3xl space-y-3">
            <div class="flex items-center justify-between">
                <h4 class="text-xs font-bold text-slate-900 dark:text-white">${escapeHtml(r.name)}</h4>
                <button onclick="toggleRule(${jsArg(r.id)})" ${ROLE === 'agent' ? 'disabled' : ''} data-tooltip="${ROLE === 'agent' ? 'Only admins can change rules' : 'Click to toggle rule on/off'}" class="px-2 py-0.5 rounded-full text-[10px] font-bold ${r.enabled ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400' : 'bg-slate-200 dark:bg-slate-800 text-slate-500'}">
                    ${r.enabled ? 'Active' : 'Disabled'}
                </button>
            </div>
            <div class="text-[11px] text-slate-500 dark:text-slate-400">
                Triggers on: <span class="font-bold text-amber-600 dark:text-amber-400">${escapeHtml((r.keywords || []).join(', '))}</span> (${escapeHtml(r.triggerType)})
            </div>
            <div class="p-3 bg-slate-100 dark:bg-slate-950/60 rounded-xl text-xs text-slate-700 dark:text-slate-300 whitespace-pre-wrap font-mono">
                ${escapeHtml(r.responseText)}
            </div>
            <div class="flex items-center justify-between pt-1 text-[11px]">
                <span class="text-slate-400">Cooldown: ${r.cooldownSeconds || 60}s</span>
                <button data-min-role="admin" onclick="deleteRule(${jsArg(r.id)})" class="text-rose-500 hover:underline">Delete Rule</button>
            </div>
        </div>
    `).join('');
}

async function runTriggerSimulation() {
    const text = document.getElementById('simTestInput').value;
    const resBox = document.getElementById('simTestResult');
    if (!text.trim()) return alert('Type a phrase to test');

    resBox.textContent = 'Testing triggers...';
    resBox.className = 'p-3 rounded-xl text-xs bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300';
    resBox.classList.remove('hidden');

    try {
        const res = await fetch('/api/autoresponder/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text })
        });
        const data = await res.json();

        if (data.matched && data.rule) {
            resBox.className = 'p-3 rounded-xl text-xs bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20';
            resBox.innerHTML = `
                <div class="font-bold">✓ Matches Rule: "${escapeHtml(data.rule.name)}"</div>
                <div class="text-[11px] mt-1">Bot would reply: <i>"${escapeHtml(data.rule.responseText)}"</i></div>
            `;
        } else {
            resBox.className = 'p-3 rounded-xl text-xs bg-amber-500/10 text-amber-700 dark:text-amber-400 border border-amber-500/20 font-semibold';
            resBox.textContent = 'No active auto-responder rule matches this phrase.';
        }
    } catch (e) {
        resBox.textContent = 'Simulation error: ' + e.message;
    }
}

function insertRuleTag(tag) {
    const area = document.getElementById('ruleModalResponse');
    area.value += ' ' + tag;
}

function openNewRuleModal() { document.getElementById('ruleModal').classList.remove('hidden'); }
function closeRuleModal() { document.getElementById('ruleModal').classList.add('hidden'); }

async function handleCreateRule(e) {
    e.preventDefault();
    const name = document.getElementById('ruleModalName').value;
    const triggerType = document.getElementById('ruleModalTrigger').value;
    const cooldownSeconds = document.getElementById('ruleModalCooldown').value;
    const rawKeywords = document.getElementById('ruleModalKeywords').value;
    const responseText = document.getElementById('ruleModalResponse').value;

    const keywords = rawKeywords.split(',').map(k => k.trim()).filter(Boolean);

    try {
        await fetch('/api/autoresponder', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name, triggerType, cooldownSeconds, keywords, responseText })
        });
        closeRuleModal();
        fetchRules();
    } catch (e) {
        alert('Error: ' + e.message);
    }
}

async function toggleRule(id) {
    await fetch(`/api/autoresponder/${id}/toggle`, { method: 'POST' });
    fetchRules();
}

async function deleteRule(id) {
    if (confirm('Delete rule?')) {
        await fetch(`/api/autoresponder/${id}`, { method: 'DELETE' });
        fetchRules();
    }
}

// ===================================================================
// 9. LIVE CHAT & CONVERSATION SEARCH / FILTERS
// ===================================================================
async function refreshChats() {
    const container = document.getElementById('chatListContainer');
    try {
        const res = await fetch('/api/chats');
        const data = await res.json();
        rawChatsList = data.chats || [];
        renderFilteredChats();
    } catch (e) {
        container.innerHTML = '<div class="p-4 text-xs text-center text-rose-500">Failed to load chats</div>';
    }
}

function handleChatSearch(val) {
    chatSearchQuery = String(val || '').toLowerCase().trim();
    renderFilteredChats();
}

function setChatFilter(filter) {
    currentChatFilter = filter;
    ['all', 'unread', 'direct', 'group'].forEach(f => {
        const btn = document.getElementById(`chat-filter-${f}`);
        if (!btn) return;
        if (f === filter) {
            btn.className = 'chat-chip px-2.5 py-0.5 rounded-full font-bold bg-emerald-600 text-white';
        } else {
            btn.className = 'chat-chip px-2.5 py-0.5 rounded-full font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white bg-slate-200/80 dark:bg-white/5';
        }
    });
    renderFilteredChats();
}

function renderFilteredChats() {
    const container = document.getElementById('chatListContainer');
    if (!container) return;

    if (!rawChatsList || rawChatsList.length === 0) {
        container.innerHTML = '<div class="p-4 text-xs text-center text-slate-400">No active chats found.</div>';
        return;
    }

    let filtered = rawChatsList.slice();

    // 1. Filter by category
    if (currentChatFilter === 'unread') {
        filtered = filtered.filter(c => c.unreadCount > 0);
    } else if (currentChatFilter === 'direct') {
        filtered = filtered.filter(c => !c.isGroup);
    } else if (currentChatFilter === 'group') {
        filtered = filtered.filter(c => c.isGroup);
    }

    // 2. Filter by search query
    if (chatSearchQuery) {
        filtered = filtered.filter(c => {
            const name = String(c.name || '').toLowerCase();
            const id = String(c.id || '').toLowerCase();
            const lastMsg = String(c.lastMessage?.body || '').toLowerCase();
            return name.includes(chatSearchQuery) || id.includes(chatSearchQuery) || lastMsg.includes(chatSearchQuery);
        });
    }

    if (filtered.length === 0) {
        container.innerHTML = `
            <div class="p-6 text-xs text-center text-slate-400 space-y-2">
                <i data-lucide="filter" class="w-5 h-5 mx-auto text-slate-400"></i>
                <p>No chats match the search or filter.</p>
                ${chatSearchQuery ? `<p class="text-[10px] text-slate-500">Query: "${escapeHtml(chatSearchQuery)}"</p>` : ''}
                <button onclick="setChatFilter('all'); document.getElementById('chatSearchInput').value=''; handleChatSearch('');" class="text-emerald-500 text-xs font-bold hover:underline">Reset filters</button>
            </div>
        `;
        if (window.lucide) lucide.createIcons();
        return;
    }

    container.innerHTML = filtered.map(chat => `
        <div onclick="selectChat(${jsArg(chat.id)}, ${jsArg(chat.name)})" class="p-3 hover:bg-slate-100 dark:hover:bg-white/5 cursor-pointer transition flex items-center gap-3 ${activeChatId === chat.id ? 'bg-slate-200/80 dark:bg-white/10' : ''}">
            <div class="w-10 h-10 rounded-full ${chat.isGroup ? 'bg-purple-500/20 text-purple-600 dark:text-purple-400' : 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400'} flex items-center justify-center font-bold text-sm shrink-0">
                ${chat.isGroup ? '👥' : escapeHtml(chat.name ? String(chat.name).charAt(0).toUpperCase() : '?')}
            </div>
            <div class="flex-1 min-w-0">
                <div class="flex items-center justify-between">
                    <h4 class="text-xs font-bold text-slate-900 dark:text-white truncate">${highlightMatch(escapeHtml(chat.name), chatSearchQuery)}</h4>
                    <span class="text-[10px] text-slate-400 shrink-0 ml-1">${formatTime(chat.timestamp)}</span>
                </div>
                <p class="text-[11px] text-slate-500 dark:text-slate-400 truncate mt-0.5">${highlightMatch(escapeHtml(chat.lastMessage?.body || (chat.isGroup ? 'Group conversation' : 'No messages')), chatSearchQuery)}</p>
            </div>
            ${chat.unreadCount > 0 ? `<span class="px-2 py-0.5 rounded-full bg-emerald-500 text-white text-[10px] font-bold shrink-0">${chat.unreadCount}</span>` : ''}
        </div>
    `).join('');

    if (window.lucide) lucide.createIcons();
}

async function selectChat(id, name) {
    activeChatId = id;
    closeInChatSearch();
    document.getElementById('activeChatTitle').textContent = name;
    document.getElementById('activeChatSubtitle').textContent = id;
    document.getElementById('activeChatAvatar').textContent = name.charAt(0).toUpperCase();

    renderFilteredChats(); // Refresh highlight on active chat item

    const thread = document.getElementById('chatThread');
    thread.innerHTML = '<div class="m-auto text-xs text-slate-400">Loading messages...</div>';

    try {
        const res = await fetch(`/api/chats/${encodeURIComponent(id)}/messages?limit=50`);
        const data = await res.json();
        thread.innerHTML = '';

        if (data.messages && data.messages.length > 0) {
            data.messages.forEach(m => appendChatMessage(m));
        } else {
            thread.innerHTML = '<div class="m-auto text-xs text-slate-400">No messages in this chat.</div>';
        }

        fetch(`/api/chats/${encodeURIComponent(id)}/read`, { method: 'POST' }).catch(() => {});
    } catch (e) {
        thread.innerHTML = `<div class="m-auto text-xs text-rose-500">Failed to load: ${e.message}</div>`;
    }
}

// -------------------------------------------------------------------
// IN-CHAT MESSAGE SEARCH
// -------------------------------------------------------------------
function toggleInChatSearch() {
    const bar = document.getElementById('inChatSearchWrapper');
    if (bar.classList.contains('hidden')) {
        bar.classList.remove('hidden');
        const input = document.getElementById('inChatSearchInput');
        input.focus();
        if (input.value) searchInActiveChat(input.value);
    } else {
        closeInChatSearch();
    }
}

function closeInChatSearch() {
    const bar = document.getElementById('inChatSearchWrapper');
    if (bar) bar.classList.add('hidden');
    const input = document.getElementById('inChatSearchInput');
    if (input) input.value = '';
    const counter = document.getElementById('inChatSearchCount');
    if (counter) counter.classList.add('hidden');
    clearInChatHighlights();
}

function clearInChatHighlights() {
    inChatSearchResults = [];
    currentInChatMatchIndex = -1;
    const thread = document.getElementById('chatThread');
    if (!thread) return;
    const marks = thread.querySelectorAll('mark.chat-search-highlight');
    marks.forEach(mark => {
        const parent = mark.parentNode;
        if (parent) {
            parent.replaceChild(document.createTextNode(mark.textContent), mark);
            parent.normalize();
        }
    });
}

function searchInActiveChat(query) {
    clearInChatHighlights();
    const clean = String(query || '').trim();
    const counter = document.getElementById('inChatSearchCount');
    if (!clean) {
        if (counter) counter.classList.add('hidden');
        return;
    }

    const thread = document.getElementById('chatThread');
    if (!thread) return;

    const messageBodies = thread.querySelectorAll('.whitespace-pre-wrap');
    const lowerQuery = clean.toLowerCase();

    messageBodies.forEach(bodyElem => {
        const text = bodyElem.textContent;
        const lowerText = text.toLowerCase();
        if (lowerText.includes(lowerQuery)) {
            inChatSearchResults.push(bodyElem);
            const regex = new RegExp(`(${escapeRegex(clean)})`, 'gi');
            bodyElem.innerHTML = escapeHtml(text).replace(regex, '<mark class="chat-search-highlight bg-amber-400 text-slate-900 px-1 rounded font-bold shadow-sm">$1</mark>');
        }
    });

    if (inChatSearchResults.length > 0) {
        currentInChatMatchIndex = 0;
        inChatSearchResults[0].scrollIntoView({ behavior: 'smooth', block: 'center' });
        if (counter) {
            counter.textContent = `1/${inChatSearchResults.length}`;
            counter.classList.remove('hidden');
        }
    } else {
        if (counter) {
            counter.textContent = '0/0';
            counter.classList.remove('hidden');
        }
    }
}

function navigateChatSearch(dir) {
    if (inChatSearchResults.length === 0) return;
    currentInChatMatchIndex = (currentInChatMatchIndex + dir + inChatSearchResults.length) % inChatSearchResults.length;
    inChatSearchResults[currentInChatMatchIndex].scrollIntoView({ behavior: 'smooth', block: 'center' });
    const counter = document.getElementById('inChatSearchCount');
    if (counter) {
        counter.textContent = `${currentInChatMatchIndex + 1}/${inChatSearchResults.length}`;
    }
}

// -------------------------------------------------------------------
// GLOBAL WHATSAPP MESSAGE SEARCH MODAL
// -------------------------------------------------------------------
function openGlobalMsgSearchModal() {
    const modal = document.getElementById('searchModal');
    if (modal) {
        modal.classList.remove('hidden');
        document.getElementById('globalMsgSearchInput').focus();
    }
}

function closeGlobalMsgSearchModal() {
    const modal = document.getElementById('searchModal');
    if (modal) modal.classList.add('hidden');
}

async function handleGlobalMsgSearch(e) {
    e.preventDefault();
    const query = document.getElementById('globalMsgSearchInput').value.trim();
    const resultsContainer = document.getElementById('globalSearchResults');
    if (!query) return;

    resultsContainer.innerHTML = '<div class="p-8 text-center text-xs text-slate-400 flex items-center justify-center gap-2"><div class="w-4 h-4 border-2 border-purple-500 border-t-transparent rounded-full animate-spin"></div> Searching messages across WhatsApp...</div>';

    try {
        const res = await fetch(`/api/messages/search?query=${encodeURIComponent(query)}&limit=40`);
        const data = await res.json();

        if (!data.success || !data.messages || data.messages.length === 0) {
            resultsContainer.innerHTML = `<div class="p-8 text-center text-xs text-slate-400">No messages found matching "${escapeHtml(query)}".</div>`;
            return;
        }

        resultsContainer.innerHTML = `
            <div class="text-[11px] text-slate-500 dark:text-slate-400 pb-2 px-1">Found <b>${data.messages.length}</b> messages matching "${escapeHtml(query)}":</div>
            <div class="space-y-2">
                ${data.messages.map(m => {
                    const recipientOrSender = m.fromMe ? (m.to || 'Sent') : (m.from || 'Received');
                    const snippet = highlightMatch(escapeHtml(m.body || '[Media Attachment]'), query);
                    const chatId = m.chatId || (m.fromMe ? m.to : m.from);
                    return `
                        <div class="p-3 bg-white dark:bg-slate-900 border border-slate-200 dark:border-white/10 rounded-2xl flex items-center justify-between gap-3 hover:border-purple-500/50 transition">
                            <div class="min-w-0 flex-1">
                                <div class="flex items-center gap-2 mb-1">
                                    <span class="text-xs font-bold text-slate-900 dark:text-white truncate">${escapeHtml(recipientOrSender)}</span>
                                    <span class="text-[9px] px-1.5 py-0.5 rounded ${m.fromMe ? 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400' : 'bg-blue-500/10 text-blue-600 dark:text-blue-400'} font-bold">
                                        ${m.fromMe ? 'Outbound' : 'Inbound'}
                                    </span>
                                    <span class="text-[10px] text-slate-400 ml-auto shrink-0">${formatTime(m.timestamp)}</span>
                                </div>
                                <p class="text-xs text-slate-600 dark:text-slate-300 break-words line-clamp-2">${snippet}</p>
                            </div>
                            <button onclick="jumpToChatFromSearch(${jsArg(chatId)})" class="px-3 py-1.5 bg-purple-600/10 hover:bg-purple-600 text-purple-600 hover:text-white dark:text-purple-300 rounded-xl text-xs font-bold transition shrink-0">
                                Open Chat
                            </button>
                        </div>
                    `;
                }).join('')}
            </div>
        `;
    } catch (err) {
        resultsContainer.innerHTML = `<div class="p-8 text-center text-xs text-rose-500">Search error: ${escapeHtml(err.message)}</div>`;
    }
}

function jumpToChatFromSearch(chatId) {
    closeGlobalMsgSearchModal();
    switchTab('chat');
    const existing = rawChatsList.find(c => c.id === chatId);
    const chatName = existing ? existing.name : chatId;
    selectChat(chatId, chatName);
}

function highlightMatch(text, query) {
    if (!query) return text;
    const regex = new RegExp(`(${escapeRegex(query)})`, 'gi');
    return String(text).replace(regex, '<mark class="bg-amber-400/40 text-slate-900 dark:text-amber-200 px-0.5 rounded font-bold">$1</mark>');
}

function escapeRegex(string) {
    return String(string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appendChatMessage(m) {
    const thread = document.getElementById('chatThread');
    if (!thread) return;

    const div = document.createElement('div');
    div.className = m.fromMe 
        ? 'bubble-sent max-w-[75%] ml-auto p-3 rounded-2xl text-xs space-y-1 shadow' 
        : 'bubble-received max-w-[75%] mr-auto p-3 rounded-2xl text-xs space-y-1 shadow';

    let ackText = '';
    if (m.fromMe) {
        ackText = '✓';
        if (m.ack === 2) ackText = '✓✓';
        if (m.ack >= 3) ackText = '<span class="text-sky-300 font-bold">✓✓</span>';
    }

    div.innerHTML = `
        <div class="whitespace-pre-wrap break-words">${escapeHtml(m.body || '[Media attachment]')}</div>
        <div class="flex items-center justify-end gap-1 text-[9px] opacity-70">
            <span>${formatTime(m.timestamp)}</span>
            <span id="ack-${m.id || ''}">${ackText}</span>
        </div>
    `;
    thread.appendChild(div);
    thread.scrollTop = thread.scrollHeight;
}

function handleChatFileAttach(input) {
    const file = input.files[0];
    const badge = document.getElementById('chatAttachBadge');
    if (file) {
        selectedChatAttachment = file;
        badge.textContent = `📎 ${file.name}`;
        badge.classList.remove('hidden');
    } else {
        selectedChatAttachment = null;
        badge.classList.add('hidden');
    }
}

async function handleSendReply(e) {
    e.preventDefault();
    if (!activeChatId) return alert('Select a chat first');
    const input = document.getElementById('chatReplyInput');
    const text = input.value.trim();

    if (!text && !selectedChatAttachment) return;

    appendChatMessage({ fromMe: true, body: text || `[File: ${selectedChatAttachment?.name}]`, timestamp: Math.floor(Date.now() / 1000) });
    input.value = '';

    const badge = document.getElementById('chatAttachBadge');
    badge.classList.add('hidden');

    try {
        if (selectedChatAttachment) {
            const formData = new FormData();
            formData.append('file', selectedChatAttachment);
            formData.append('message', text);
            await fetch(`/api/chats/${encodeURIComponent(activeChatId)}/messages`, { method: 'POST', body: formData });
            selectedChatAttachment = null;
            document.getElementById('chatAttachInput').value = '';
        } else {
            await fetch('/api/send', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone: activeChatId, message: text })
            });
        }
    } catch (err) {
        console.error('Send error:', err);
    }
}

// ===================================================================
// 10. WEBHOOKS
// ===================================================================
async function fetchWebhooks() {
    const container = document.getElementById('webhooksListContainer');
    try {
        const res = await fetch('/api/webhooks');
        const data = await res.json();
        if (!data.webhooks || data.webhooks.length === 0) {
            container.innerHTML = '<div class="text-xs text-slate-400 p-3">No webhook destinations configured.</div>';
            return;
        }

        container.innerHTML = data.webhooks.map(w => `
            <div class="p-3 bg-slate-100 dark:bg-slate-950/60 rounded-2xl border border-slate-200 dark:border-white/5 flex items-center justify-between text-xs">
                <div class="min-w-0 pr-2">
                    <p class="font-mono text-slate-800 dark:text-slate-200 truncate">${escapeHtml(w.url)}</p>
                    <p class="text-[10px] text-slate-400 mt-0.5">Events: ${escapeHtml((w.events || []).join(', '))}${w.enabled === false ? ' · <span class="text-amber-500 font-bold">paused</span>' : ''}</p>
                </div>
                <div class="flex items-center gap-2 shrink-0">
                    <button onclick="testWebhook(${jsArg(w.url)})" data-tooltip="Send signed test ping" class="px-2.5 py-1 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-[10px] font-bold">Ping</button>
                    <button onclick="toggleWebhook(${jsArg(w.id)})" data-tooltip="${w.enabled === false ? 'Resume deliveries' : 'Pause deliveries'}" class="px-2.5 py-1 bg-slate-200 dark:bg-slate-800 hover:bg-slate-300 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-[10px] font-bold">${w.enabled === false ? 'Resume' : 'Pause'}</button>
                    <button onclick="deleteWebhook(${jsArg(w.id)})" data-tooltip="Remove webhook" aria-label="Remove webhook" class="text-rose-500 hover:underline text-[11px]">&times;</button>
                </div>
            </div>
        `).join('');
    } catch (e) {
        container.innerHTML = `<div class="text-xs text-rose-500 p-3">${e.message}</div>`;
    }
}

async function testWebhook(url) {
    const res = await fetch('/api/webhooks/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url })
    });
    const d = await res.json();
    alert(d.message || 'Dispatched');
    fetchWebhookHistory();
}

async function deleteWebhook(id) {
    await fetch(`/api/webhooks/${id}`, { method: 'DELETE' });
    fetchWebhooks();
}

function openNewWebhookModal() { document.getElementById('webhookModal').classList.remove('hidden'); }
function closeWebhookModal() { document.getElementById('webhookModal').classList.add('hidden'); }

async function handleCreateWebhook(e) {
    e.preventDefault();
    const url = document.getElementById('webhookModalUrl').value;
    await fetch('/api/webhooks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, events: ['all'] })
    });
    closeWebhookModal();
    fetchWebhooks();
}

async function fetchWebhookHistory() {
    const container = document.getElementById('webhookHistoryContainer');
    try {
        const res = await fetch('/api/webhooks/history');
        const data = await res.json();
        if (!data.history || data.history.length === 0) {
            container.innerHTML = '<div class="text-slate-400 p-4 text-center">No webhook delivery logs yet.</div>';
            return;
        }

        container.innerHTML = data.history.map(h => `
            <div class="py-2 flex items-center justify-between text-[11px]">
                <div class="min-w-0 pr-2">
                    <span class="font-bold ${h.success ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-500'}">[${h.statusCode || 'ERR'}]</span>
                    <span class="text-slate-700 dark:text-slate-300">${escapeHtml(h.event)} &rarr; ${escapeHtml(h.url)}</span>${h.error ? `<div class="text-[10px] text-rose-400 truncate">${escapeHtml(h.error)}</div>` : ''}
                </div>
                <div class="text-slate-400 shrink-0">${h.durationMs}ms</div>
            </div>
        `).join('');
    } catch (e) {}
}

// ===================================================================
// 11. PAIRING CODE MODAL
// ===================================================================
function openPairingModal() { document.getElementById('pairingModal').classList.remove('hidden'); }
function closePairingModal() { document.getElementById('pairingModal').classList.add('hidden'); }

async function requestPairingCode() {
    const phone = document.getElementById('pairingPhoneInput').value;
    const display = document.getElementById('pairingCodeDisplay');
    if (!phone) return alert('Please enter phone number');

    display.textContent = 'Requesting code...';
    display.classList.remove('hidden');

    try {
        const res = await fetch('/api/pairing-code', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone })
        });
        const data = await res.json();
        if (data.success && data.pairing_code) {
            display.textContent = data.pairing_code;
        } else {
            display.textContent = data.message || 'Pairing code unavailable. Use QR scanning.';
        }
    } catch (e) {
        display.textContent = 'Error: ' + e.message;
    }
}

// ===================================================================
// 12. CODE SNIPPET SWITCHER
// ===================================================================
function switchCodeLang(lang) {
    document.querySelectorAll('.code-box').forEach(b => b.classList.add('hidden'));
    const box = document.getElementById(`code-${lang}`);
    if (box) box.classList.remove('hidden');

    ['curl', 'php', 'js', 'python'].forEach(l => {
        const btn = document.getElementById(`btn-lang-${l}`);
        if (btn) btn.className = l === lang ? 'text-xs font-bold text-emerald-600 dark:text-emerald-400' : 'text-xs font-bold text-slate-500 hover:text-slate-900 dark:hover:text-white';
    });
}

function escapeHtml(str) {
    if (!str) return '';
    return String(str).replace(/[&<>"']/g, m => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    })[m]);
}

function formatTime(timestamp) {
    if (!timestamp) return '';
    const date = new Date(timestamp * 1000 > 1000000000000 ? timestamp : timestamp * 1000);
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

async function toggleWebhook(id) {
    await fetch(`/api/webhooks/${encodeURIComponent(id)}/toggle`, { method: 'POST' });
    fetchWebhooks();
}

// ===================================================================
// 13. MODALS, USER MENU & PROFILE
// ===================================================================
function openModal(id) { document.getElementById(id).classList.remove('hidden'); }
function closeModal(id) { document.getElementById(id).classList.add('hidden'); }

function toggleUserMenu(e) {
    e.stopPropagation();
    const menu = document.getElementById('userMenu');
    const open = menu.classList.toggle('hidden') === false;
    document.getElementById('userMenuBtn').setAttribute('aria-expanded', String(open));
}
document.addEventListener('click', (e) => {
    const menu = document.getElementById('userMenu');
    if (menu && !menu.classList.contains('hidden') && !menu.contains(e.target)) {
        menu.classList.add('hidden');
        document.getElementById('userMenuBtn').setAttribute('aria-expanded', 'false');
    }
});
document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    ['secretModal', 'profileModal', 'inviteModal', 'createWorkspaceModal'].forEach(closeModal);
    document.getElementById('userMenu').classList.add('hidden');
});

/** Shows a value that the server will never show again (API key, invite link, temporary password). */
function showSecret(title, text, value) {
    document.getElementById('secretModalTitle').textContent = title;
    document.getElementById('secretModalText').textContent = text;
    const input = document.getElementById('secretModalValue');
    input.value = value;
    document.getElementById('secretCopyBtn').textContent = 'Copy';
    openModal('secretModal');
    input.focus();
    input.select();
}

async function copySecret() {
    const input = document.getElementById('secretModalValue');
    try {
        await navigator.clipboard.writeText(input.value);
    } catch (_) {
        input.select();
        document.execCommand('copy');
    }
    document.getElementById('secretCopyBtn').textContent = 'Copied ✓';
}

function openProfileModal() {
    document.getElementById('userMenu').classList.add('hidden');
    document.getElementById('profileName').value = ME ? ME.user.name : '';
    document.getElementById('pwCurrent').value = '';
    document.getElementById('pwNew').value = '';
    document.getElementById('pwResult').textContent = '';
    openModal('profileModal');
}

async function saveProfileName(e) {
    e.preventDefault();
    try {
        ME = await api('PATCH', '/api/me', { name: document.getElementById('profileName').value });
        applyRole();
        closeModal('profileModal');
    } catch (err) {
        alert(err.message);
    }
}

async function changePassword(e) {
    e.preventDefault();
    const out = document.getElementById('pwResult');
    try {
        const data = await api('POST', '/api/me/password', {
            currentPassword: document.getElementById('pwCurrent').value,
            newPassword: document.getElementById('pwNew').value
        });
        out.className = 'text-[11px] text-emerald-600 dark:text-emerald-400';
        out.textContent = data.message;
        document.getElementById('pwCurrent').value = '';
        document.getElementById('pwNew').value = '';
    } catch (err) {
        out.className = 'text-[11px] text-rose-500';
        out.textContent = err.message;
    }
}

function openCreateWorkspaceModal() {
    document.getElementById('userMenu').classList.add('hidden');
    if (ME && !ME.can_create_workspace) {
        alert(ME.max_workspaces === 0
            ? 'Creating workspaces is turned off on this server.'
            : `You already own the maximum of ${ME.max_workspaces} workspace(s) on this server.`);
        return;
    }
    document.getElementById('newWorkspaceName').value = '';
    document.getElementById('createWorkspaceError').textContent = '';
    openModal('createWorkspaceModal');
    document.getElementById('newWorkspaceName').focus();
}

async function handleCreateWorkspace(e) {
    e.preventDefault();
    try {
        const data = await api('POST', '/api/workspaces', { name: document.getElementById('newWorkspaceName').value });
        storageSet(WS_STORAGE_KEY, data.workspace.id);
        window.location.reload();
    } catch (err) {
        document.getElementById('createWorkspaceError').textContent = err.message;
    }
}

// ===================================================================
// 14. TEAM & WORKSPACE SETTINGS
// ===================================================================
const ROLE_RANK = { agent: 1, admin: 2, owner: 3 };
let workspaceInfo = null;

async function loadWorkspaceTab() {
    try {
        const [info, members] = await Promise.all([api('GET', '/api/workspace'), api('GET', '/api/workspace/members')]);
        workspaceInfo = info.workspace;
        renderWorkspaceSettings(workspaceInfo);
        renderMembers(members.members);
        if (ROLE_RANK[ROLE] >= ROLE_RANK.admin) loadInvites();
    } catch (e) {
        document.getElementById('membersTableBody').innerHTML = `<tr><td colspan="3" class="py-4 text-rose-500">${escapeHtml(e.message)}</td></tr>`;
    }
    if (window.lucide) lucide.createIcons();
}

function renderWorkspaceSettings(ws) {
    const canEdit = ROLE_RANK[ROLE] >= ROLE_RANK.admin;
    document.getElementById('wsSettingName').value = ws.name;
    document.getElementById('wsSettingLimit').value = ws.settings.dailyLimit;
    document.getElementById('wsSettingResponder').checked = ws.settings.autoResponderEnabled;
    document.querySelectorAll('.ws-setting').forEach(el => { el.disabled = !canEdit; });
    document.getElementById('btnLeaveWorkspace').classList.toggle('hidden', ROLE === 'owner');

    const keyBox = document.getElementById('apiKeyStatus');
    const rotateBtn = document.getElementById('btnRotateKey');
    const revokeBtn = document.getElementById('btnRevokeKey');
    if (ws.api_key) {
        keyBox.textContent = `${ws.api_key.prefix}••••••••••••${ws.api_key.last4}  (created ${new Date(ws.api_key.created_at).toLocaleDateString()})`;
        rotateBtn.textContent = 'Replace key';
        revokeBtn.classList.remove('hidden');
    } else {
        keyBox.textContent = 'No API key yet';
        rotateBtn.textContent = 'Create API key';
        revokeBtn.classList.add('hidden');
    }
    if (ws.env_api_key_active) {
        keyBox.textContent += '\nAPI_KEY from .env also works for this workspace.';
        keyBox.classList.add('whitespace-pre-line');
    }

    const secretField = document.getElementById('webhookSecretField');
    secretField.value = ws.settings.webhookSecret || '';
    secretField.type = 'password';
    document.getElementById('webhookSecretNote').textContent = ws.settings.webhookSecretFromEnv
        ? (ws.settings.webhookSecret ? 'Using WEBHOOK_SECRET from .env. Click "New" to use a workspace secret instead.' : 'No secret set: webhooks are not signed. Click "New" to create one.')
        : '';
}

function renderMembers(members) {
    const myId = ME.user.id;
    const body = document.getElementById('membersTableBody');
    body.innerHTML = members.map(m => {
        const isMe = m.user_id === myId;
        const canManage = !isMe && m.role !== 'owner' && (ROLE === 'owner' || (ROLE === 'admin' && m.role === 'agent'));
        const roleOptions = ['agent', 'admin'].concat(ROLE === 'owner' ? ['owner'] : [])
            .map(r => `<option value="${r}" ${r === m.role ? 'selected' : ''}>${r === 'owner' ? 'owner (transfer)' : r}</option>`).join('');
        return `
            <tr>
                <td class="py-2.5 pr-3">
                    <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(m.name)}${isMe ? ' <span class="text-[10px] text-slate-400">(you)</span>' : ''}${m.disabled ? ' <span class="text-[10px] text-rose-500">(disabled)</span>' : ''}</div>
                    <div class="text-[11px] text-slate-500">${escapeHtml(m.email || '')}</div>
                </td>
                <td class="py-2.5 pr-3">
                    ${canManage
                        ? `<select onchange="changeMemberRole(${jsArg(m.user_id)}, this.value)" class="px-2 py-1 text-xs bg-white dark:bg-slate-900 border border-slate-300 dark:border-white/10 rounded-lg">${roleOptions}</select>`
                        : `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${m.role === 'owner' ? 'bg-emerald-500/20 text-emerald-600 dark:text-emerald-400' : m.role === 'admin' ? 'bg-sky-500/20 text-sky-600 dark:text-sky-400' : 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300'}">${escapeHtml(m.role)}</span>`}
                </td>
                <td class="py-2.5 text-right">
                    ${canManage ? `<button onclick="removeMember(${jsArg(m.user_id)}, ${jsArg(m.name)})" class="text-rose-500 hover:underline">Remove</button>` : ''}
                </td>
            </tr>`;
    }).join('');
}

async function changeMemberRole(userId, role) {
    if (role === 'owner' && !confirm('Transfer ownership? You will become an admin of this workspace.')) {
        return loadWorkspaceTab();
    }
    try {
        await api('PATCH', `/api/workspace/members/${encodeURIComponent(userId)}`, { role });
        if (role === 'owner') return window.location.reload();
    } catch (e) {
        alert(e.message);
    }
    loadWorkspaceTab();
}

async function removeMember(userId, name) {
    if (!confirm(`Remove ${name} from this workspace?`)) return;
    try {
        await api('DELETE', `/api/workspace/members/${encodeURIComponent(userId)}`);
    } catch (e) {
        alert(e.message);
    }
    loadWorkspaceTab();
}

async function loadInvites() {
    const box = document.getElementById('invitesList');
    try {
        const { invites } = await api('GET', '/api/workspace/invites');
        box.innerHTML = invites.length ? invites.map(i => `
            <div class="p-2.5 rounded-xl bg-slate-100 dark:bg-slate-950/60 flex items-center justify-between gap-2">
                <div class="min-w-0">
                    <span class="font-semibold text-slate-800 dark:text-slate-200">${escapeHtml(i.email || 'Anyone with the link')}</span>
                    <span class="text-[10px] text-slate-500"> · ${escapeHtml(i.role)} · expires ${new Date(i.expiresAt).toLocaleDateString()}</span>
                </div>
                <button onclick="revokeInvite(${jsArg(i.id)})" class="text-rose-500 hover:underline shrink-0">Revoke</button>
            </div>`).join('') : '<p class="text-slate-400">No pending invites.</p>';
    } catch (e) {
        box.innerHTML = `<p class="text-rose-500">${escapeHtml(e.message)}</p>`;
    }
}

function openInviteModal() {
    document.getElementById('inviteEmail').value = '';
    document.getElementById('inviteRole').value = 'agent';
    openModal('inviteModal');
}

async function handleCreateInvite(e) {
    e.preventDefault();
    try {
        const data = await api('POST', '/api/workspace/invites', {
            email: document.getElementById('inviteEmail').value.trim() || null,
            role: document.getElementById('inviteRole').value
        });
        closeModal('inviteModal');
        showSecret('Invite link created', data.message, data.link);
        loadInvites();
    } catch (err) {
        alert(err.message);
    }
}

async function revokeInvite(id) {
    try { await api('DELETE', `/api/workspace/invites/${encodeURIComponent(id)}`); } catch (e) { alert(e.message); }
    loadInvites();
}

async function saveWorkspaceSettings(e) {
    e.preventDefault();
    const saved = document.getElementById('wsSettingsSaved');
    try {
        await api('PATCH', '/api/workspace', {
            name: document.getElementById('wsSettingName').value,
            dailyLimit: document.getElementById('wsSettingLimit').value,
            autoResponderEnabled: document.getElementById('wsSettingResponder').checked
        });
        saved.textContent = 'Saved ✓';
        setTimeout(() => { saved.textContent = ''; }, 2500);
        await loadMe();
        renderWorkspaceSwitcher();
        applyRole();
    } catch (err) {
        alert(err.message);
    }
}

async function rotateApiKey() {
    const hasKey = workspaceInfo && workspaceInfo.api_key;
    if (hasKey && !confirm('Replace the API key? Apps using the current key will stop working until you update them.')) return;
    try {
        const data = await api('POST', '/api/workspace/api-key');
        showSecret('Your new API key', data.message + ' Send it as the X-Api-Key header.', data.api_key);
        loadWorkspaceTab();
    } catch (e) {
        alert(e.message);
    }
}

async function revokeApiKey() {
    if (!confirm('Revoke the API key? Apps using it will stop working immediately.')) return;
    try { await api('DELETE', '/api/workspace/api-key'); } catch (e) { alert(e.message); }
    loadWorkspaceTab();
}

function toggleSecretVisibility() {
    const f = document.getElementById('webhookSecretField');
    f.type = f.type === 'password' ? 'text' : 'password';
}

async function regenerateWebhookSecret() {
    if (!confirm('Create a new webhook secret? Your receiving servers must be updated to verify with the new secret.')) return;
    try {
        await api('PATCH', '/api/workspace', { regenerateWebhookSecret: true });
        await loadWorkspaceTab();
        document.getElementById('webhookSecretField').type = 'text';
    } catch (e) {
        alert(e.message);
    }
}

async function leaveWorkspace() {
    if (!confirm('Leave this workspace? You will need a new invite to come back.')) return;
    try {
        await api('POST', '/api/workspace/leave');
        storageSet(WS_STORAGE_KEY, null);
        window.location.reload();
    } catch (e) {
        alert(e.message);
    }
}

async function deleteWorkspace() {
    const name = workspaceInfo ? workspaceInfo.name : '';
    const typed = prompt(`This unlinks the phone and permanently deletes everything in "${name}".\n\nType the workspace name to confirm:`);
    if (typed === null) return;
    try {
        await api('DELETE', '/api/workspace', { confirmName: typed.trim() });
        storageSet(WS_STORAGE_KEY, null);
        window.location.reload();
    } catch (e) {
        alert(e.message);
    }
}

// ===================================================================
// 15. SERVER ADMIN
// ===================================================================
async function loadAdminTab() {
    try {
        const data = await api('GET', '/api/admin/overview');
        const s = data.settings;
        document.getElementById('instAllowSignup').checked = s.allowSignup;
        document.getElementById('instAllowPrivate').checked = s.allowPrivateUrls;
        document.getElementById('instMaxWs').value = s.maxWorkspacesPerUser;
        document.getElementById('instSettingsWarning').classList.toggle('hidden', !(s.allowSignup && s.allowPrivateUrls));
        document.getElementById('adminUserCount').textContent = data.users.length;
        document.getElementById('adminWsCount').textContent = data.workspaces.length;
        document.getElementById('adminBrowserCount').textContent = data.running_browsers;
        renderAdminUsers(data.users);
        renderAdminWorkspaces(data.workspaces);
    } catch (e) {
        document.getElementById('adminUsersBody').innerHTML = `<tr><td colspan="5" class="p-4 text-rose-500">${escapeHtml(e.message)}</td></tr>`;
    }
}

function renderAdminUsers(users) {
    const myId = ME.user.id;
    document.getElementById('adminUsersBody').innerHTML = users.map(u => {
        const isMe = u.id === myId;
        return `
            <tr>
                <td class="p-3">
                    <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(u.name)} ${u.isAdmin ? '<span class="text-[10px] px-1.5 py-0.5 rounded bg-rose-500/15 text-rose-600 dark:text-rose-400">admin</span>' : ''}</div>
                    <div class="text-[11px] text-slate-500">${escapeHtml(u.email)}</div>
                </td>
                <td class="p-3">${u.workspace_count}</td>
                <td class="p-3 text-slate-500">${u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : 'never'}</td>
                <td class="p-3">${u.disabled ? '<span class="text-rose-500 font-bold">disabled</span>' : '<span class="text-emerald-600 dark:text-emerald-400">active</span>'}</td>
                <td class="p-3 text-right space-x-2 whitespace-nowrap">
                    ${isMe ? '<span class="text-slate-400">you</span>' : `
                        <button onclick="adminToggleAdmin(${jsArg(u.id)}, ${u.isAdmin ? 'false' : 'true'})" class="text-sky-600 dark:text-sky-400 hover:underline">${u.isAdmin ? 'Remove admin' : 'Make admin'}</button>
                        <button onclick="adminResetPassword(${jsArg(u.id)}, ${jsArg(u.email)})" class="text-amber-600 dark:text-amber-400 hover:underline">Reset password</button>
                        <button onclick="adminToggleDisabled(${jsArg(u.id)}, ${u.disabled ? 'false' : 'true'})" class="text-slate-600 dark:text-slate-300 hover:underline">${u.disabled ? 'Enable' : 'Disable'}</button>
                        <button onclick="adminDeleteUser(${jsArg(u.id)}, ${jsArg(u.email)})" class="text-rose-500 hover:underline">Delete</button>`}
                </td>
            </tr>`;
    }).join('');
}

function renderAdminWorkspaces(list) {
    document.getElementById('adminWsBody').innerHTML = list.map(w => `
        <tr>
            <td class="p-3">
                <div class="font-bold text-slate-900 dark:text-white">${escapeHtml(w.name)} ${w.legacy ? '<span class="text-[10px] text-slate-400">(upgraded)</span>' : ''}</div>
                <div class="text-[10px] font-mono text-slate-400">${escapeHtml(w.id)}</div>
            </td>
            <td class="p-3">${escapeHtml(w.owner_email || '—')}</td>
            <td class="p-3">${w.member_count}</td>
            <td class="p-3">${escapeHtml(w.session_state)}${w.phone ? ` · +${escapeHtml(w.phone)}` : ''}</td>
            <td class="p-3 text-right space-x-2 whitespace-nowrap">
                ${w.session_state !== 'IDLE' ? `<button onclick="adminStopWorkspace(${jsArg(w.id)})" class="text-amber-600 dark:text-amber-400 hover:underline">Stop browser</button>` : ''}
                <button onclick="adminDeleteWorkspace(${jsArg(w.id)}, ${jsArg(w.name)})" class="text-rose-500 hover:underline">Delete</button>
            </td>
        </tr>`).join('') || '<tr><td colspan="5" class="p-4 text-center text-slate-400">No workspaces yet.</td></tr>';
}

async function saveInstanceSettings(e) {
    e.preventDefault();
    try {
        await api('PATCH', '/api/admin/settings', {
            allowSignup: document.getElementById('instAllowSignup').checked,
            allowPrivateUrls: document.getElementById('instAllowPrivate').checked,
            maxWorkspacesPerUser: document.getElementById('instMaxWs').value
        });
        loadAdminTab();
    } catch (err) {
        alert(err.message);
    }
}

async function createSignupInvite() {
    const email = prompt('Email of the person to invite (optional, leave blank for anyone with the link):', '');
    if (email === null) return;
    try {
        const data = await api('POST', '/api/admin/invites', { email: email.trim() || null });
        showSecret('Sign-up invite link', 'Send this link to the new user. They can create an account and their own workspace. It works once and expires in 7 days.', data.link);
    } catch (e) {
        alert(e.message);
    }
}

async function adminToggleAdmin(id, makeAdmin) {
    try { await api('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, { isAdmin: makeAdmin }); } catch (e) { alert(e.message); }
    loadAdminTab();
}

async function adminToggleDisabled(id, disable) {
    if (disable && !confirm('Disable this user? They are signed out immediately.')) return;
    try { await api('PATCH', `/api/admin/users/${encodeURIComponent(id)}`, { disabled: disable }); } catch (e) { alert(e.message); }
    loadAdminTab();
}

async function adminResetPassword(id, email) {
    if (!confirm(`Reset the password of ${email}? They are signed out everywhere.`)) return;
    try {
        const data = await api('POST', `/api/admin/users/${encodeURIComponent(id)}/reset-password`);
        showSecret('Temporary password', data.message, data.temporary_password);
    } catch (e) {
        alert(e.message);
    }
}

async function adminDeleteUser(id, email) {
    if (!confirm(`Delete ${email}? Workspaces they own pass to their most senior teammate; workspaces with no other members are deleted.`)) return;
    try {
        const data = await api('DELETE', `/api/admin/users/${encodeURIComponent(id)}`);
        if (data.deleted_workspaces && data.deleted_workspaces.length) {
            alert(`Also deleted ${data.deleted_workspaces.length} workspace(s) that had no other members.`);
        }
    } catch (e) {
        alert(e.message);
    }
    loadAdminTab();
}

async function adminStopWorkspace(id) {
    try { await api('POST', `/api/admin/workspaces/${encodeURIComponent(id)}/stop`); } catch (e) { alert(e.message); }
    loadAdminTab();
}

async function adminDeleteWorkspace(id, name) {
    const typed = prompt(`Permanently delete workspace "${name}" and unlink its phone?\n\nType the workspace name to confirm:`);
    if (typed === null) return;
    if (typed.trim() !== name) return alert('Name did not match. Nothing was deleted.');
    try {
        await api('DELETE', `/api/admin/workspaces/${encodeURIComponent(id)}`);
        if (id === ACTIVE_WS) { storageSet(WS_STORAGE_KEY, null); return window.location.reload(); }
    } catch (e) {
        alert(e.message);
    }
    loadAdminTab();
}

// Initial bootstrap
boot();

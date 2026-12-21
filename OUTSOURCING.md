# BotsApp - Contractor and Outsourcing Handover Guide

Welcome to the **BotsApp** project! This repository contains a standalone, enterprise-grade WhatsApp Gateway, API service, and automation platform extracted from GeekByte LMS into an independent microservice.

This document serves as the complete technical onboarding guide for outsourced developers, agencies, and contractors.

---

## 1. About the Project

### Origin and Purpose
BotsApp was created to decouple WhatsApp automation logic from the main monolithic application. By creating an autonomous Node.js service with standard HTTP REST endpoints, Webhooks, and WebSocket streaming, any external developer or platform can build on top of BotsApp without touching core proprietary databases or business logic.

### Core Capabilities
- Unofficial WhatsApp Web Gateway via Puppeteer automation.
- Dual identifier support: sends to both traditional phone numbers and WhatsApp @username handles.
- Multi-format message delivery: text, images, videos, audio/voice notes, documents, location pins, and polls.
- Intelligent Anti-Ban 2.0 queue with human typing delays and daily volume caps.
- Broadcast campaign manager with drag-and-drop CSV upload and variable replacements.
- Phone number verification tool (single checks and bulk validation).
- Automated keyword reply bots and webhook forwarders.
- Real-time web dashboard with dual theme (Light and Dark) support.

---

## 2. Architecture and Tech Stack

BotsApp is built with modern, battle-tested technologies designed for 24/7 reliability:

- **Runtime:** Node.js (v18+ or v20+ recommended)
- **WhatsApp Engine:** `whatsapp-web.js` v1.34+ (Puppeteer / Chromium headless automation with session persistence via `LocalAuth`)
- **API Server:** Express.js with JSON/Multipart parsing, rate limiting, and CORS
- **Real-Time Layer:** Socket.io (WebSocket event stream for live dashboard, QR code updates, and ACK receipts)
- **Frontend Dashboard:** Vanilla JavaScript + Tailwind CSS + Lucide Icons + Custom CSS (zero heavy frontend build steps required)
- **SDKs:** Standalone PHP/Laravel Client (`sdk/BotsAppClient.php`)

```
botsapp/
├── src/
│   ├── index.js              # Express + Socket.io server (createServer), workspace socket rooms
│   ├── config.js             # Environment Configuration and Directory Setup
│   ├── security.js           # Sessions, workspace API keys, roles, CSRF and socket auth
│   ├── accounts/
│   │   ├── store.js          # Users, workspaces, members, invites, instance settings (JSON files)
│   │   └── passwords.js      # scrypt password hashing
│   ├── workspaces/
│   │   ├── runtime.js        # Everything one workspace owns (gateway, queue, webhooks, bot, campaigns)
│   │   └── manager.js        # Starts/stops workspaces, upgrade path from the single-user v2
│   ├── whatsapp.js           # WhatsApp Web.js client wrapper (one per workspace)
│   ├── queue.js              # Anti-Ban 2.0 Send Queue (one per workspace)
│   ├── webhooks.js           # Webhook dispatcher and HMAC signing (one per workspace)
│   ├── responder.js          # Keyword auto-responder (one per workspace)
│   ├── campaigns.js          # Bulk broadcast campaigns (one per workspace)
│   ├── routes/
│   │   ├── account.js        # Sign-in, setup, sign-up, invites, team, API keys, server admin
│   │   └── api.js            # Gateway REST API, scoped to the caller's workspace
│   └── utils/
│       ├── logger.js         # Console/file logger + per-workspace live stream buffer
│       ├── urlSafety.js      # Blocks metadata/private-network URLs for webhooks and media
│       ├── jsonStore.js      # Atomic JSON file writes
│       └── phone.js          # Phone Normalization and JID Resolution
├── public/                   # Single Page App Dashboard
│   ├── index.html            # Dashboard UI (workspace switcher, team & admin tabs)
│   ├── login.html            # Sign in, first-run setup, sign-up and invite acceptance
│   ├── css/custom.css        # Light / Dark styling and role-based visibility
│   └── js/app.js             # Dashboard Controller, CSV Parsers, and Socket Handlers
├── sdk/
│   └── BotsAppClient.php     # Drop-in Laravel / PHP Service
├── docs/
│   ├── openapi.json          # OpenAPI 3.0 / Swagger Schema
│   └── postman.json          # Postman Collection v2.1
├── data/                     # users.json, workspaces.json, invites.json + data/workspaces/<id>/ per workspace
├── uploads/                  # uploads/<workspace id>/ temporary media files
└── logs/                     # Persistent rotating log files
```

---

## 3. Security Standards

When developing or maintaining BotsApp, all contributors must adhere to these security requirements:

### Authentication and Authorization
- **Dashboard users** sign in with email and password (scrypt hashes, signed HttpOnly cookies). The browser picks a workspace with the `X-Workspace-Id` header; membership is checked on every request.
- **Integrations** use a workspace API key in `X-Api-Key` or `Authorization: Bearer <key>`. A key only reaches its own workspace and acts with the admin role there. Keys are stored hashed.
- **Roles:** guard new routes with `security.requireRole('admin')` (or `'owner'`). Agents may only chat, send and look things up.
- **Never use module-level state for workspace data.** Everything a workspace owns hangs off its `WorkspaceRuntime` (`req.rt` inside `routes/api.js`), so tenants stay isolated.
- `/api/health` and `/api/auth/status` are public for monitoring and the sign-in page.

### Webhook Signatures
- Every workspace has its own signing secret (Team & Settings). Dispatched webhooks include `X-Hub-Signature-256` and `X-BotsApp-Workspace` headers.
- Receiving systems should compute `hash_hmac('sha256', $rawBody, $secret)` to authenticate the payload.

### Outgoing URLs
- Webhook and media URLs go through `utils/urlSafety.js`. Never pass user input to `fs` or to `MessageMedia.fromFilePath`; uploaded files are passed internally as `{ path }`.

### Credential Protection
- WhatsApp authentication tokens stored in `.wwebjs_auth/` contain active session cookies (one folder per workspace).
- Never commit `.wwebjs_auth/`, `.env`, or anything in `data/` to any public or private git repository.
- Uploaded files are deleted after they are sent.

### Input Sanitization
- All telephone parameters must pass through `phoneUtils.normalizePhoneNumber()` to ensure digits conform to the E.164 standard.
- File uploads are capped at 50MB to prevent denial of service.

---

## 4. Getting Started (Local Development)

### Prerequisites
- Node.js (v18, v20, or v22)
- Git
- Chrome / Chromium (managed by Puppeteer or configured via `PUPPETEER_EXECUTABLE_PATH`)

### Quick Setup

```bash
# 1. Clone repository
git clone https://github.com/Mazonia/botsapp.git
cd botsapp

# 2. Copy environment file
cp .env.example .env

# 3. Install dependencies
npm install

# 4. Start the server
npm start
```

### Windows Launchers
- Double-click `start.bat`
- Or execute PowerShell launcher: `./start.ps1`
- Or run in background: `node start_detached.js`

### Accessing the Dashboard and API
- **Web Dashboard:** `http://localhost:3001` (first start: create the admin with the setup code printed in the console)
- **Health Check:** `http://localhost:3001/api/health`
- **Workspace Status:** `http://localhost:3001/api/status` (needs a workspace API key or a dashboard session)
- **QR Code Stream:** `http://localhost:3001/api/qr.png` (admins / API keys only)
- **Tests:** `npm test` boots the server in throwaway folders without launching WhatsApp.

---

## 5. Anti-Ban 2.0 Protection System

WhatsApp accounts can be flagged if automated systems send messages simultaneously or too rapidly. BotsApp includes an anti-ban engine (`src/queue.js`):

1. **Serialized Queue:** All outgoing messages are queued and executed one-by-one.
2. **Session Warmup Delay:**
   - Brand New Session (< 1 hour): 45s to 90s delay between messages.
   - Day 1 Warmup (< 24 hours): 20s to 40s delay.
   - Days 2 to 3 (< 72 hours): 12s to 25s delay.
   - Fully Warmed (> 72 hours): 6s to 15s delay.
3. **Humanized Typing Simulation:**
   - Calculates typing time proportional to character count (~35 to 55 chars/sec).
   - Triggers `chat.sendStateTyping()` on the recipient's phone before sending.
4. **Daily Send Guard:**
   - Configurable daily limit (default 120 messages/day).
   - Auto-resets at midnight.
   - Rejects excess sends with `429 Too Many Requests` to prevent carrier blocks.

---

## 6. Webhooks Architecture

BotsApp can dispatch events to multiple HTTP endpoints simultaneously (including Laravel, CRM, Zapier, Make, etc.):

### Dispatched Events:
- `message:received`: Incoming WhatsApp message from a user or group.
- `message:ack`: Delivery receipts (`ack: 1` = sent, `ack: 2` = delivered, `ack: 3` = read/blue tick, `ack: -1` = failed).
- `session:ready`: WhatsApp client successfully authenticated.
- `session:disconnected`: WhatsApp connection dropped.
- `session:qr`: New QR code generated for linking.

---

## 7. Laravel Drop-in Integration

GeekByte LMS or any Laravel application can connect to BotsApp in 2 minutes:

1. Copy `sdk/BotsAppClient.php` into your Laravel app: `app/Services/BotsAppClient.php`.
2. In `config/services.php` / `.env`, set the BotsApp URL and the workspace API key from **Team & Settings** (`services.whatsapp.bot_url` and `services.whatsapp.api_key`):
   ```env
   WHATSAPP_BOT_URL=http://127.0.0.1:3001
   WHATSAPP_API_KEY=ba_your_workspace_key
   ```
3. Use anywhere in Laravel:
   ```php
   use App\Services\BotsAppClient;

   $client = new BotsAppClient();
   $res = $client->sendMessage('0241234567', 'Hello from Laravel!');
   ```

---

## 8. Tasks Available for Outsourcing / Roadmap

When assigning tasks to contractors or new team members, here are the recommended areas of enhancement:

1. **Email Delivery (optional):**
   - Send invite links and password resets by SMTP when configured (today they are copy-paste links).
2. **AI LLM Integration Hook:**
   - Integrate OpenAI or Google Gemini into `src/responder.js` for intelligent conversational auto-replies.
3. **Message Scheduling:**
   - Add scheduled send timestamp to queue items (e.g. send at 8:00 AM tomorrow).
4. **Cloud Storage Provider for Media:**
   - Support uploading media directly to AWS S3, Cloudinary, or DigitalOcean Spaces instead of local disk.

---

## 9. License

This project is licensed under the [MIT License](LICENSE).
Copyright (c) 2026 Mazonia.

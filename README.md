# BotsApp

A self-hosted WhatsApp gateway and REST API. Install it once on your own computer or server, link one or more WhatsApp numbers, and let your website, CRM or backend send and receive messages through simple JSON calls. Your team signs in on the web to answer chats, run campaigns and set up auto-replies.

## In short

- Who it is for: businesses and developers who want WhatsApp in their own systems without per-conversation fees.
- What you need: Node.js 20 or newer, and a computer or server that stays on.
- What it costs: nothing to run on your own machine; a server only if you want it online all the time.
- Where your data goes: nowhere else. Chats, numbers and accounts stay on your install.

## Quick start

```bash
git clone https://github.com/Mazonia/botsapp.git
cd botsapp
npm install
cp .env.example .env
npm start
```

Open http://localhost:3001, enter the setup code printed in the terminal, create the admin account, then link a WhatsApp number by scanning the QR code. Full steps are in [Quickstart](#quickstart).

## Contents

- [About BotsApp](#about-botsapp)
- [Multi-user workspaces and teams](#multi-user-workspaces-and-teams)
- [Key features](#key-features)
- [Security](#security)
- [Quickstart](#quickstart)
- [Putting BotsApp on the web](#putting-botsapp-on-the-web-self-hosting)
- [Upgrading from v2](#upgrading-from-v2-single-user)
- [Tests](#tests)
- [API reference](#api-reference-overview)
- [FAQ](#frequently-asked-questions-faq)

## About BotsApp

BotsApp connects applications, web platforms and CRMs directly to WhatsApp without per-conversation SaaS pricing. It bridges HTTP REST endpoints and webhooks with WhatsApp Web through an isolated Chromium engine.

### Why BotsApp Was Created
- Independence: Any backend (Laravel, Django, Express, FastAPI, Go, Spring, or Rails) can talk to WhatsApp through simple JSON requests.
- Teams on the web: Owners, admins and agents share one dashboard in the browser, with roles that decide who can link phones, run campaigns or only answer chats.
- Many numbers, one install: Run several WhatsApp numbers (shops, branches, clients) from one BotsApp server, fully isolated from each other.
- Outsource-Friendly: OpenAPI/Swagger specs, a Postman collection and documentation let contractors build on it without access to your main codebase.
- Self-Hosted Privacy: 100% self-hosted. Your customer data, phone numbers and chat logs never pass through third-party servers, and there is no hosting bill unless you choose a paid server.
- Modern Identifier Support: Works with international phone numbers and WhatsApp @username handles.

---

## Multi-User Workspaces and Teams

| Concept | What it means |
| :--- | :--- |
| **User** | A person who signs in with email and password. |
| **Workspace** | One WhatsApp number plus everything that belongs to it: inbox, send queue and daily limit, campaigns, auto-responder rules, webhooks, logs, uploads and API key. Workspaces never see each other's data. |
| **Owner** | Created the workspace. Can do everything, including deleting it or transferring ownership. |
| **Admin** | Links/unlinks the phone, runs campaigns, edits bot rules and webhooks, manages the API key and invites teammates. |
| **Agent** | Uses the live inbox, sends messages and checks numbers. Cannot see the QR code or change settings. |
| **Server admin** | The person who installed BotsApp (and anyone they promote). Manages users, sign-up and server limits in the **Server Admin** tab. |

How people join:
1. First start: BotsApp prints a one-time **setup code** in the console. Open the dashboard and create the server admin account with it.
2. Teammates: in **Team & Settings**, click **Invite**, pick a role and send the link (WhatsApp, email, anything). They create an account and land in your workspace. No email server is needed.
3. New customers or departments: a server admin creates a **Sign-up invite link** in **Server Admin**. The new user creates an account and their own workspace. Or turn on **Open sign-up** to let anyone who can reach the server register.

Each linked number runs its own headless Chrome (roughly 300-500 MB of RAM). The server admin decides how many workspaces each user may own. A workspace without a linked phone uses no browser at all, and an unscanned QR code closes its browser after a few minutes.

---

## Key Features

- Phone Numbers and WhatsApp @Usernames Support:
  - Full support for traditional international E.164 phone numbers (e.g. `+233...`, `024...`).
  - Native support for WhatsApp's username system (`@username` handles) across all API endpoints, the broadcasting engine, CSV parser and validation tools.
- Multi-Format Messaging:
  - Formatted text with markdown support (*bold*, _italic_, ~strike~, ```code```).
  - Rich media attachments: images (JPEG, PNG, WebP), videos (MP4), audio, WhatsApp voice notes (PTT), and documents/PDFs.
  - Interactive WhatsApp polls, GPS location pins, contact cards, emoji reactions and message revoking.
- Anti-Ban 2.0 Protection (per workspace):
  - Serialized FIFO send queue ensuring zero concurrent flood requests.
  - Progressive session warmup delays tailored to session age.
  - Dynamic human typing speed simulation (`chat.sendStateTyping()`).
  - Daily send limit per workspace with automatic midnight resets. The counter is saved to disk, so restarting the server does not reset it.
- Web Dashboard:
  - Email/password sign-in, workspace switcher, team management and invite links.
  - Light and Dark mode, tooltips, and a layout that works on phones.
  - Real-time QR code display and phone pairing code support.
  - Two-column live chat inbox with message history and quick replies.
  - Multi-format message studio with live mobile phone preview mockup.
  - Broadcast campaigns with CSV upload, variable replacement (`{{name}}`) and pacing.
  - Number validation with single checks and bulk CSV batch validation.
  - Rule-based keyword auto-responder chatbot with cooldown protection.
  - Real-time event log over WebSockets (only shows events of your workspace).
- Full-Text Message Search and Filtering:
  - In-chat search with match highlighting, conversation filter chips, and global message search (`GET /api/messages/search`).
- Universal Webhooks Engine:
  - Dispatches inbound messages, delivery receipts (sent, delivered, read) and session lifecycle events.
  - HMAC SHA-256 signing. Every new workspace gets its own signing secret.
  - Automatic retries with backoff for network errors, HTTP 429 and 5xx (`WEBHOOK_MAX_ATTEMPTS`, default 3). Retries carry an `X-BotsApp-Delivery-Attempt` header.
  - Backward compatible with existing GeekByte LMS webhooks.
- Developer Tools and SDKs:
  - Drop-in Laravel / PHP Client (`sdk/BotsAppClient.php`).
  - OpenAPI 3.0 specification (`docs/openapi.json`) and Postman Collection v2.1 (`docs/postman.json`).
  - Docker Compose (with optional automatic HTTPS), PM2, and Windows one-click launchers.

---

## Security

### 1. Accounts and Sessions
- Passwords are hashed with scrypt. Sessions are signed, `HttpOnly`, `SameSite=Strict` cookies that expire after 7 days.
- Changing a password, or an admin disabling a user or resetting their password, signs out every session of that user.
- Login attempts are rate limited per account and per IP address.
- State-changing dashboard calls need `X-Requested-With` and a same-origin `Origin`, which blocks CSRF from other websites.

### 2. Workspace Isolation
- Every API request, live socket and uploaded file is scoped to one workspace. A user must be a member, and the role is checked on each action.
- Workspace API keys only reach the workspace that created them. They are stored as SHA-256 hashes and shown once. Invite tokens are stored hashed and work once.
- The live socket only accepts same-origin, signed-in connections and only streams events of the workspace you are viewing. Agents never receive the QR code.
- Uploaded media under `/uploads/<workspace>/` is only served to members of that workspace.

### 3. Outgoing Requests
- Webhook and media URLs must be `http(s)`. Cloud-metadata / link-local addresses (`169.254.x.x`) are always refused, and every redirect is checked.
- Allow private-network URLs (Server Admin) controls whether workspaces may call `localhost` or LAN addresses. It is on by default so local integrations keep working. Turn it off if strangers can sign up.
- API callers can no longer make the server read local files: media comes from an upload, an `http(s)` URL or a `data:` URL.

### 4. WhatsApp Session Credential Protection
- Session data for each workspace lives in its own folder under `.wwebjs_auth/` (git-ignored, never baked into the Docker image).

### 5. Webhook Integrity (HMAC SHA-256 Signatures)
- BotsApp calculates an HMAC SHA-256 hash of the exact JSON body and attaches it as:
  ```
  X-Hub-Signature-256: sha256=<hex_digest>
  X-BotsApp-Workspace: <workspace id>
  ```
- Find or regenerate the secret in **Team & Settings**.

### 6. Anti-Ban and Abuse Prevention
- The anti-flood queue prevents parallel message blasts that trigger WhatsApp security blocks.
- Daily send limits per workspace stop runaway loops.
- Session warmup profiles apply conservative delays (45s to 90s) for newly linked numbers.

### 7. Vulnerability Reporting
If you discover a security vulnerability in BotsApp, please open a private security advisory or contact the maintainer directly.

---

## Quickstart

### 1. Installation

```bash
git clone https://github.com/Mazonia/botsapp.git
cd botsapp
npm install
cp .env.example .env
```

> **Chromium on npm 11+:** if `npm install` warns that puppeteer's install script was skipped, run `npx puppeteer browsers install chrome`, or point `PUPPETEER_EXECUTABLE_PATH` at an installed Chrome/Edge.

### 2. Run

```bash
npm start
```

On Windows you can also run `start.bat` / `start.ps1`, or `node start_detached.js` to run it in the background.

### 3. Create the admin account

The console prints:

```
🔑 First-run setup: open the dashboard and create the admin
   account with this setup code: 3F9A1C27B04E
```

Open **http://localhost:3001**, enter the setup code, your name, email and a password. Then create your first workspace, click **Link WhatsApp** and scan the QR code with WhatsApp (*Settings  Linked devices*).

### 4. Invite your team and connect your apps

- Team & Settings  Invite creates a link for a teammate.
- Team & Settings  API Key creates the key your website or CRM sends as `X-Api-Key`.

`Ctrl+C` (or `SIGTERM`) shuts down gracefully: every Chromium is closed cleanly so saved WhatsApp sessions are not corrupted. If WhatsApp disconnects, BotsApp reconnects with backoff (5s  10s  …  5 min).

### Settings

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `HOST` / `PORT` | `127.0.0.1` / `3001` | Bind address. Use `0.0.0.0` behind a reverse proxy, tunnel or Docker |
| `TRUST_PROXY` | *(empty)* | Set to `1` behind Caddy / Nginx / Cloudflare Tunnel so HTTPS and client IPs are detected |
| `PUBLIC_URL` | *(browser address)* | Address used in invite links, e.g. `https://wa.example.com` |
| `ALLOW_SIGNUP` | `false` | Initial value of **Open sign-up** (changeable in Server Admin) |
| `MAX_WORKSPACES_PER_USER` | `2` | Initial workspace limit per user (changeable in Server Admin) |
| `ALLOW_PRIVATE_URLS` | `true` | Initial value of **Allow private-network URLs** (changeable in Server Admin) |
| `WA_DAILY_LIMIT` | `120` | Default daily limit for new workspaces (each workspace can change its own) |
| `WARMUP_PROTECTION` | `true` | Slower pacing for newly linked numbers |
| `QR_MAX_RETRIES` | `6` | QR refreshes before an unscanned QR closes its browser |
| `API_KEY`, `WEBHOOK_URLS`, `WEBHOOK_SECRET` | *(empty)* | Only used for the Default workspace when upgrading from v2 |
| `DATA_DIR` | `./data` | Where accounts, workspaces and counters are stored |

---

## Putting BotsApp on the Web (Self-Hosting)

BotsApp needs a machine that stays on with Node.js (or Docker) and Chrome. It cannot run on serverless hosts like Vercel or Netlify. Pick whichever option fits:

### Option A: Your own computer + Cloudflare Tunnel (free)
Good for small teams. Keep BotsApp running on a PC or mini server at home/office and get a public HTTPS address without opening router ports.

```bash
# 1. In .env: HOST=127.0.0.1 and TRUST_PROXY=1, then
npm start
# 2. Install cloudflared (https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/)
cloudflared tunnel --url http://localhost:3001
```

`cloudflared` prints an `https://….trycloudflare.com` address your team can open. Quick tunnels get a new address on every start. For a fixed address on your own domain, create a named tunnel in the free Cloudflare Zero Trust dashboard. The computer must stay on for WhatsApp messages and webhooks to flow.

### Option B: A VPS with Docker and automatic HTTPS
Any Linux VPS with 1-2 GB RAM per few linked numbers (Hetzner, DigitalOcean, Contabo, Oracle Cloud's free tier, etc.).

```bash
git clone https://github.com/Mazonia/botsapp.git && cd botsapp
cp .env.example .env
# Point a DNS A record (e.g. wa.example.com) at the server, open ports 80 and 443, then in .env:
#   DOMAIN=wa.example.com
#   PUBLIC_URL=https://wa.example.com
docker compose --profile https up -d --build
docker compose logs -f botsapp     # shows the setup code on first start
```

Caddy gets and renews a free Let's Encrypt certificate automatically. Without `--profile https`, BotsApp only listens on `127.0.0.1:3001` of the server. The container runs as a non-root user, has a health check on `/api/health`, and stops gracefully on `docker stop`. Sessions, data, logs and uploads live in named volumes.

### Option C: Your existing reverse proxy
Forward to `http://127.0.0.1:3001`, keep the original `Host` header, allow WebSocket upgrades, and set `TRUST_PROXY=1`. Nginx example:

```nginx
location / {
    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 50m;
}
```

### Before opening sign-up to the public
- Keep **Open sign-up** off and use invite links unless you really want strangers to register.
- If sign-up is open, turn off **Allow private-network URLs** and keep the per-user workspace limit low, since every linked number uses server RAM.
- Back up the `data/` folder (accounts and workspaces) and `.wwebjs_auth/` (linked phones).

---

## Upgrading from v2 (single user)

Nothing is lost and existing integrations keep working:

- On first start of v3, your linked phone, campaigns, auto-responder rules, webhooks and daily counter move into a workspace named **Default**. Its phone stays linked.
- The `API_KEY` from `.env` (or the key in `data/.api_key`) keeps working for the Default workspace, so GeekByte LMS and the PHP SDK need no change. `WEBHOOK_SECRET` keeps signing its webhooks.
- The console prints a setup code. Your existing API key also works as the setup code. The admin account you create becomes the owner of the Default workspace.
- The dashboard login changed from "paste the API key" to email and password.

---

## Tests

```bash
npm test
```

The suite boots the real server (without launching WhatsApp) and covers setup, sign-in, invites, roles, tenant isolation, API keys, CSRF and socket hardening, uploads access, the v2 upgrade path, webhook signing/retries, URL safety and the per-workspace daily limit. It runs on Node 22 and 24 in GitHub Actions, together with a Docker build.

## API Reference Overview

Every request needs a **workspace API key** as `X-Api-Key: <key>` or `Authorization: Bearer <key>`. The key decides which workspace (and WhatsApp number) the request uses. Create one in **Team & Settings**.

```bash
curl -X POST https://wa.example.com/api/send \
  -H "Content-Type: application/json" \
  -H "X-Api-Key: ba_your_workspace_key" \
  -d '{"phone": "233241234567", "message": "Hello from BotsApp!"}'
```

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/api/status` | Device health, queue and anti-ban stats (`session_state`: IDLE, STARTING, QR, AUTHENTICATING, CONNECTED, RECONNECTING) |
| `POST` | `/api/session/start` | Start the WhatsApp engine (shows a QR if no phone is linked) |
| `POST` | `/api/session/stop` | Stop the engine but keep the phone linked |
| `GET` | `/api/qr` | Latest QR code Data URL |
| `GET` | `/api/qr.png` | Raw PNG stream of QR code |
| `POST` | `/api/send` | Send text message (Anti-ban queued) |
| `POST` | `/api/messages/media` | Send image, video, audio, or document (upload, `http(s)` URL or `data:` URL) |
| `POST` | `/api/messages/poll` | Send interactive WhatsApp poll |
| `POST` | `/api/messages/location` | Send location coordinates |
| `POST` | `/api/check-number` | Check if number is registered on WhatsApp |
| `POST` | `/api/contacts/validate-bulk` | Bulk validate a list of phone numbers |
| `POST` | `/api/campaigns/upload-csv` | Upload and parse CSV contact lists |
| `POST` | `/api/message-status` | Get live delivery and read status (ACK) |
| `POST` | `/api/reset` | Unlink the phone and generate a fresh QR |
| `GET` | `/api/chats` | List active conversations |
| `GET` | `/api/messages/search` | Search text across all messages |
| `GET` | `/api/campaigns` | List broadcast campaigns |
| `GET` | `/api/webhooks` | List webhook endpoints |

See [`OUTSOURCING.md`](./OUTSOURCING.md) for full developer documentation.

---

## Frequently Asked Questions (FAQ)

### What makes BotsApp different from Meta Cloud API or Twilio?
BotsApp connects through WhatsApp Web headless automation, so you do not pay per-conversation fees, do not need Facebook Business verification, and keep full ownership of your contact lists and chat logs.

### Do I have to pay for hosting?
No. You can run BotsApp on a computer you already own and share it on the web for free with Cloudflare Tunnel (see *Putting BotsApp on the Web*). A VPS is only needed if you want it online 24/7 without keeping your own machine on.

### How many WhatsApp numbers can one server run?
One per workspace. Each linked number uses a headless Chrome of roughly 300-500 MB RAM, so a 4 GB server comfortably runs several. Server admins set how many workspaces each user may own.

### How does BotsApp prevent WhatsApp accounts from getting banned?
Each workspace has its own Anti-Ban 2.0 queue: serialized sending with human typing states, progressive warmup delays for new sessions, and a daily send limit.

### Does BotsApp support WhatsApp usernames (@username)?
Yes. BotsApp resolves both international phone numbers and WhatsApp usernames across all endpoints, CSV broadcasts and verification tools.

### Can I search messages across all WhatsApp chats?
Yes. `GET /api/messages/search?query=...` searches all messages of the workspace, and the dashboard includes in-chat search with highlighting.

---

## License

This project is open-sourced software licensed under the [MIT License](LICENSE).
Copyright (c) 2026 Mazonia.

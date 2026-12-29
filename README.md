# WhatsApp Ad Bot (Baileys) — Web Dashboard

A Node.js web dashboard built around `@whiskeysockets/baileys` for managing WhatsApp group ads, presence monitoring, custom Excel/CSV contact campaigns, warm leads, and opt-outs.

## Features

- **Dashboard:** Live KPIs, **Mode A** & **Mode B** ON/OFF toggles, active ad preview, recent logs, quick connect/stop.
- **Connect:** QR code scan or 8-digit pairing code login with smart QR timeout (`maxQrCount`).
- **Ad Composer:** Formatting toolbar (`*bold*`, `_italic_`, `~strike~`, `` `code` ``), image upload (`1080×1080` recommended, max 10 MB), optional **Hyperlink / URL**, optional **Opt-Out Footer** toggle (`_Reply STOP to unsubscribe_`), and live WhatsApp bubble preview. *(Multi-template rotation & time-based scheduler are built in and temporarily delinked behind `FEATURE_FLAGS` in `bot.js`.)*
- **Groups (Mode A):** Per-group toggles, daily cap, jitter, batch threshold, inter-group delay, optional delete-previous-ad & auto-pin (admin groups).
- **Presence Tracker (Mode B):** Pre-loads group members (`@s.whatsapp.net` & `@lid`), live online/offline detection, real-time DM throttle queue (`dmSendGapSeconds` & `dmMaxBatchSize`), free WhatsApp Business profile lookup, CSV export.
- **Custom Contacts:** Upload `.xlsx` / `.xls` / `.csv` contacts with dedicated **Add Contacts**, **Presence**, **Leads**, and **Opt-Out** views, batch threshold & per-DM interval.
- **Leads & Opt-Out:** Keyword-based warm-lead inbox with optional auto-reply, plus automatic `STOP` opt-out tracking.
- **Security Hardening:** Localhost default binding (`127.0.0.1`), optional HTTP Basic Auth (`DASHBOARD_PASS`), CSP & security headers, same-origin CSRF checks, `uploads/` path-traversal protection, CSV formula neutralization, and config key whitelist.

## Requirements

- **Node.js `>= 22.18.0`** (tested on Node `24.24.0 LTS`)

## Local Setup

```bash
npm install
npm start
```

Open **http://127.0.0.1:3000** in your browser.

For the original standalone CLI script:

```bash
npm run bot
node index.js --pair 919999999999
```

## Hosting Note (Why Not Vercel?)

**Vercel is serverless (stateless, short-lived functions)** and cannot run a persistent Baileys WhatsApp WebSocket, long-running timers, Socket.IO, or writable disk storage (`wa-auth/`, `presence.json`, `uploads/`).

Instead, deploy this repository to an **always-on Node.js host with persistent disk**:
- **Railway**
- **Render** (Web Service + Persistent Disk)
- **Fly.io**
- **VPS** (DigitalOcean, Hetzner, Oracle Cloud Free Tier, etc.)

### Environment Variables (for Public Deployment)

Copy `.env.example` to `.env` (never commit `.env`) and configure:

```env
PORT=3000
HOST=0.0.0.0
DASHBOARD_USER=admin
DASHBOARD_PASS=choose-a-strong-password
PUBLIC_ORIGIN=https://your-domain.com
```

> **Always set `DASHBOARD_PASS`** before exposing this app on a public URL.

## Files Ignored from Git

Sensitive/runtime files are excluded via `.gitignore`: `wa-auth/`, `uploads/`, `config.json`, `state.json`, `presence.json`, `leads.json`, `optouts.json`, `custom-contacts.json`, `.env`, and `node_modules/`.

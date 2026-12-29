// ============================================================
// WhatsApp Ad Poster Bot — single-file version (Baileys)
// 1) Two modes:
//    a) Group posting: posts your ad into every group on a timer
//    b) Presence targeting: detects when a member goes online
//       and sends them a DM (cooldown per user, respects active hours)
// 2) No admin permission needed — bot joins as a normal member.
//
// Run:   npm install @whiskeysockets/baileys @hapi/boom pino
//        node index.js                      -> scan QR (spare number)
//        node index.js --pair 919999999999  -> pairing code login
// ============================================================

const { default: makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const fs = require('fs');

const CONFIG = {
  // --- Ad content ---
  adText: '\u{1F525} *BIG SALE* \u{1F525}\nGet 50% off on all products!\n\u{1F449} Call now: 9876543210',
  adImagePath: null, // e.g. './ad.jpg' for an image ad

  // --- Mode A: group posting ---
  postToGroups: true,
  groupIntervalMinutes: 60,
  jitterSeconds: 45,        // random delay before each post
  dailyCapPerGroup: 20,
  activeHours: { start: 8, end: 22 },
  skipWeekend: false,

  // --- Mode B: presence targeting (DM users when they come online) ---
  trackPresence: true,
  dmCooldownMinutes: 120,               // min gap between DMs to same user
  presencePollMinutes: 5,               // full sweep of group members every N min
  presenceSubscribeBatch: 25,           // users per presenceSubscribe call
  maxDMsPerDay: 200,                    // global daily cap
};

const AUTH_DIR = './wa-auth';
const STATE_FILE = './state.json';        // { [groupJid]: postsToday, dmSentToday, date }
const PRESENCE_FILE = './presence.json';  // { [userId]: { lastSeen, wasOnline, lastDM } }

const loadJSON = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
const saveJSON = (f, s) => fs.writeFileSync(f, JSON.stringify(s, null, 2));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const randInt = (n) => Math.floor(Math.random() * n);
const today = () => new Date().toISOString().slice(0, 10);

// ---------- shared helpers ----------
function withinActiveHours() {
  const h = new Date().getHours();
  if (h < CONFIG.activeHours.start || h >= CONFIG.activeHours.end) return false;
  if (CONFIG.skipWeekend && [0, 6].includes(new Date().getDay())) return false;
  return true;
}

function buildAdMessage() {
  return CONFIG.adImagePath
    ? { image: { buffer: fs.readFileSync(CONFIG.adImagePath) }, caption: CONFIG.adText }
    : { text: CONFIG.adText };
}

async function sendAd(sock, jid, label) {
  await sock.sendMessage(jid, buildAdMessage());
  console.log(`[sent -> ${label}] ${jid}`);
}

// ---------- state ----------
const state = loadJSON(STATE_FILE);
let presence = loadJSON(PRESENCE_FILE);

function bumpCounter(key) {
  if (state.date !== today()) { state.date = today(); state.counters = {}; }
  state.counters = state.counters || {};
  state.counters[key] = (state.counters[key] || 0) + 1;
  saveJSON(STATE_FILE, state);
  return state.counters[key];
}
const getCount = (key) =>
  state.date === today() && state.counters && state.counters[key] ? state.counters[key] : 0;

// ---------- main ----------
async function main() {
  const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: authState,
    logger: pino({ level: 'silent' }),
    printQRInTerminal: true,
    browser: ['Ubuntu', 'Chrome', '20.0.0.4'], // desktop-like UA lowers ban risk
  });

  sock.ev.on('creds.update', saveCreds);

  // Pairing-code login for headless servers
  const pairArg = process.argv.indexOf('--pair');
  if (pairArg !== -1 && !sock.authState.creds.registered) {
    await sleep(3000);
    const code = await sock.requestPairingCode(process.argv[pairArg + 1].split(',')[0]);
    console.log('Pairing code:', code);
  }

  // Reconnect / logout handling
  sock.ev.on('connection.update', async (u) => {
    const { connection, lastDisconnect } = u;
    if (connection === 'open') console.log('[connected] bot is live');
    if (connection === 'close') {
      const err = lastDisconnect?.error;
      const loggedOut =
        err?.output?.statusCode === 401 ||
        (err instanceof Boom && err.output.payload.message?.includes('logged out'));
      if (loggedOut) { console.log('[logged out] re-scan QR'); return main(); }
      console.log('[reconnecting] retry in 5s');
      await sleep(5000);
      return main();
    }
  });

  // ---------- Mode B: real-time presence events ----------
  // Baileys fires this whenever a tracked user's status changes.
  sock.ev.on('presence.update', async (data) => {
    if (!CONFIG.trackPresence || !CONFIG.postToGroups) {} // (presence works even without group posting)
    for (const [userId, p] of Object.entries(data.presences || {})) {
      if (!userId.endsWith('@s.whatsapp.net') || userId === sock.user?.id) continue;
      const nowOnline = p.lastKnownPresence === 'available' || p.lastKnownPresence === 'composing';
      const wasOnline = presence[userId]?.wasOnline || false;

      if (CONFIG.trackPresence && !wasOnline && nowOnline && CONFIG.dmCooldownMinutes !== null) {
        const lastDM = presence[userId]?.lastDM || 0;
        const ok =
          withinActiveHours() &&
          Date.now() - lastDM > CONFIG.dmCooldownMinutes * 60 * 1000 &&
          getCount('dmSentToday') < CONFIG.maxDMsPerDay;
        if (ok) {
          try {
            await sendAd(sock, userId, 'DM online user');
            bumpCounter('dmSentToday');
            presence[userId].lastDM = Date.now();
            saveJSON(PRESENCE_FILE, presence);
          } catch (e) { console.error('[DM failed]', userId, e.message); }
        }
      }

      presence[userId] = {
        lastSeen: p.lastSeen || Date.now(),
        wasOnline: nowOnline,
        lastDM: presence[userId]?.lastDM || 0,
      };
      saveJSON(PRESENCE_FILE, presence);
    }
  });

  // ---------- on connect: groups + timers ----------
  let groupJids = [];
  sock.ev.on('connection.update', async (u) => {
    if (u.connection !== 'open') return;

    try {
      groupJids = Object.keys(await sock.groupFetchAllParticipating());
      console.log(`[groups] in ${groupJids.length} groups`);
    } catch (e) { console.error('[group fetch failed]', e.message); return; }

    // Mode A: scheduled group posting (staggered starts)
    if (CONFIG.postToGroups) {
      groupJids.forEach((jid, i) => {
        setTimeout(() => {
          setInterval(async () => {
            if (!withinActiveHours()) return;
            if (getCount(jid) >= CONFIG.dailyCapPerGroup) return;
            await sleep(randInt(CONFIG.jitterSeconds) * 1000);
            try {
              await sendAd(sock, jid, 'group');
              bumpCounter(jid);
              console.log(`  (${getCount(jid)}/${CONFIG.dailyCapPerGroup} today)`);
            } catch (e) { console.error('[post failed]', jid, e.message); }
          }, CONFIG.groupIntervalMinutes * 60 * 1000);
        }, i * 15000);
      });
      console.log(`[mode A] group posting ON — every ${CONFIG.groupIntervalMinutes} min`);
    }

    // Mode B: periodic presence sweep (subscribe so events actually fire)
    if (CONFIG.trackPresence) {
      setInterval(async () => {
        for (const jid of groupJids) {
          try {
            const meta = await sock.groupMetadata(jid);
            const members = meta.participants
              .map((p) => p.id)
              .filter((id) => id.endsWith('@s.whatsapp.net'));
            for (let i = 0; i < members.length; i += CONFIG.presenceSubscribeBatch) {
              await sock.presenceSubscribe(members.slice(i, i + CONFIG.presenceSubscribeBatch));
              await sleep(1000); // polite rate limit
            }
          } catch (e) { console.error('[presence sweep failed]', jid, e.message); }
        }
        console.log(`[mode B] presence sweep done for ${groupJids.length} groups`);
      }, CONFIG.presencePollMinutes * 60 * 1000);
      console.log(`[mode B] presence tracking ON — sweep every ${CONFIG.presencePollMinutes} min`);
    }
  });
}

main().catch(console.error);
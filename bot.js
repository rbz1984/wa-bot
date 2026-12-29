const EventEmitter = require('events');
const fs = require('fs');
const path = require('path');
const pino = require('pino');
const QRCode = require('qrcode');
const { Boom } = require('@hapi/boom');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');

const ROOT_DIR = __dirname;
const AUTH_DIR = path.join(ROOT_DIR, 'wa-auth');
const CONFIG_FILE = path.join(ROOT_DIR, 'config.json');
const STATE_FILE = path.join(ROOT_DIR, 'state.json');
const PRESENCE_FILE = path.join(ROOT_DIR, 'presence.json');
const LEADS_FILE = path.join(ROOT_DIR, 'leads.json');
const OPTOUTS_FILE = path.join(ROOT_DIR, 'optouts.json');
const CUSTOM_CONTACTS_FILE = path.join(ROOT_DIR, 'custom-contacts.json');
const UPLOADS_DIR = path.join(ROOT_DIR, 'uploads');

// Temporarily delinked features (set to true to re-enable later)
const FEATURE_FLAGS = {
  enableScheduler: false,
  enableMultiTemplates: false,
};

const DEFAULT_TEMPLATE = {
  id: 'tpl-default',
  name: 'Main Sale Ad',
  text: '🔥 *BIG SALE* 🔥\nGet 50% off on all products!\n👉 Call now: 9876543210',
  imagePath: null,
  linkUrl: '',
  enabled: true,
};

const DEFAULT_CONFIG = {
  // Legacy single-ad fields (kept in sync with active template for compatibility)
  adText: DEFAULT_TEMPLATE.text,
  adImagePath: null,

  // Multiple ad templates & rotation
  adTemplates: [DEFAULT_TEMPLATE],
  rotateAds: false,
  rotateMode: 'round-robin', // round-robin | random

  // Specific ad + group time-based schedules
  schedules: [], // [{ id, name, enabled, templateId, groupIds: [], time: '10:00', days: [0..6], lastRunAt }]

  // Mode A: group posting
  postToGroups: true,
  groupIntervalMinutes: 60,
  jitterSeconds: 45,
  dailyCapPerGroup: 20,
  activeHours: { start: 8, end: 22 },
  skipWeekend: false,
  disabledGroups: [],

  // Group post enhancements
  deletePreviousAd: false,
  autoPinAds: false,
  pinDurationSeconds: 86400, // 86400 (24h) | 604800 (7d) | 2592000 (30d)
  groupMaxBatchSize: 5,      // max groups per manual batch run (ideal: 3-10)
  groupSendGapSeconds: 15,   // gap between each group post (ideal: 15-45 sec)

  // Mode B: presence targeting
  trackPresence: true,
  autoDMOnOnline: true,
  dmCooldownMinutes: 120,
  presencePollMinutes: 5,
  presenceSubscribeBatch: 25,
  maxDMsPerDay: 200,
  dmSendGapSeconds: 25,      // min gap between any 2 Mode B DMs (ideal: 20-60 sec)
  dmMaxBatchSize: 20,        // max queued Mode B DMs per burst (ideal: 10-25)

  // Custom contacts batching
  customBatchSize: 20,       // max custom contacts per batch send (ideal: 10-25)
  customSendGapSeconds: 25,  // gap between each custom DM (ideal: 20-60 sec)

  // Leads & Auto-Reply
  leadKeywords: 'price, details, interested, buy, info, offer, cost, rate',
  autoReplyEnabled: false,
  autoReplyText: 'Hi! Thanks for your interest 😊 Please let us know what you need and we will get back to you shortly.',
  autoReplyCooldownMinutes: 60,

  // Opt-out keywords & optional footer in ad creative
  optOutKeywords: 'stop, unsubscribe, remove, optout, opt out',
  includeOptOutFooter: false,
  optOutFooterText: '_Reply STOP to unsubscribe_',

  // Smart QR timeout
  maxQrCount: 5,
};

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function loadJSON(filePath, fallback = {}) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJSON(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randInt = (n) => Math.floor(Math.random() * Math.max(1, n));
const today = () => new Date().toISOString().slice(0, 10);

const ALLOWED_CONFIG_KEYS = new Set([
  'adText',
  'adImagePath',
  'adTemplates',
  'rotateAds',
  'rotateMode',
  'schedules',
  'postToGroups',
  'groupIntervalMinutes',
  'jitterSeconds',
  'dailyCapPerGroup',
  'activeHours',
  'skipWeekend',
  'disabledGroups',
  'deletePreviousAd',
  'autoPinAds',
  'pinDurationSeconds',
  'groupMaxBatchSize',
  'groupSendGapSeconds',
  'trackPresence',
  'autoDMOnOnline',
  'dmCooldownMinutes',
  'presencePollMinutes',
  'presenceSubscribeBatch',
  'maxDMsPerDay',
  'dmSendGapSeconds',
  'dmMaxBatchSize',
  'customBatchSize',
  'customSendGapSeconds',
  'leadKeywords',
  'autoReplyEnabled',
  'autoReplyText',
  'autoReplyCooldownMinutes',
  'optOutKeywords',
  'includeOptOutFooter',
  'optOutFooterText',
  'maxQrCount',
]);

function resolveUploadPath(relPath) {
  if (!relPath || typeof relPath !== 'string') return null;
  const trimmed = relPath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return null;
  // Normalize separators and ensure it strictly resolves inside UPLOADS_DIR
  const normalized = trimmed.replace(/\\/g, '/');
  if (!normalized.startsWith('uploads/')) return null;
  const baseName = path.basename(normalized);
  if (!baseName || baseName === '.' || baseName === '..') return null;
  const resolved = path.resolve(UPLOADS_DIR, baseName);
  if (!resolved.startsWith(path.resolve(UPLOADS_DIR) + path.sep)) return null;
  return resolved;
}

function sanitizeLinkUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol === 'http:' || u.protocol === 'https:') {
      return u.href;
    }
  } catch {}
  return '';
}

function formatTemplateCaption(tpl, { includeOptOutFooter = false, optOutFooterText = '' } = {}) {
  let out = String(tpl?.text || '').trim();
  const link = sanitizeLinkUrl(tpl?.linkUrl);
  if (link && !out.includes(link)) {
    out = out ? `${out}\n\n${link}` : link;
  }
  const footer = String(optOutFooterText || '').trim();
  if (includeOptOutFooter && footer && !out.toLowerCase().includes(footer.toLowerCase())) {
    out = out ? `${out}\n\n${footer}` : footer;
  }
  return out;
}

function sanitizeImagePath(relPath) {
  const resolved = resolveUploadPath(relPath);
  if (!resolved) return null;
  return `uploads/${path.basename(resolved)}`;
}

function csvEscape(value) {
  let str = String(value ?? '');
  // Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) return '';
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ''
  ).trim();
}

function parseKeywords(raw) {
  return String(raw || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

class WhatsAppBotManager extends EventEmitter {
  constructor() {
    super();
    ensureDir(UPLOADS_DIR);

    const savedConfig = loadJSON(CONFIG_FILE, {});
    const initialTemplates =
      Array.isArray(savedConfig.adTemplates) && savedConfig.adTemplates.length
        ? savedConfig.adTemplates
        : [
            {
              id: 'tpl-default',
              name: 'Main Sale Ad',
              text: savedConfig.adText ?? DEFAULT_TEMPLATE.text,
              imagePath: savedConfig.adImagePath ?? null,
              enabled: true,
            },
          ];

    this.config = {
      ...DEFAULT_CONFIG,
      ...savedConfig,
      adTemplates: initialTemplates,
      activeHours: {
        ...DEFAULT_CONFIG.activeHours,
        ...(savedConfig.activeHours || {}),
      },
      disabledGroups: Array.isArray(savedConfig.disabledGroups)
        ? savedConfig.disabledGroups
        : [],
    };
    saveJSON(CONFIG_FILE, this.config);

    const loadedState = loadJSON(STATE_FILE, { date: today(), counters: {}, lastAdKeys: {} });
    this.state = {
      date: loadedState.date || today(),
      counters: loadedState.counters || {},
      lastAdKeys: loadedState.lastAdKeys || {},
    };
    this.presence = loadJSON(PRESENCE_FILE, {});
    // Never show stale "Online" users from a previous run before connecting
    this.resetOnlineStates({ persist: true, emit: false });
    this.leads = loadJSON(LEADS_FILE, []);
    if (!Array.isArray(this.leads)) this.leads = [];
    this.optOuts = loadJSON(OPTOUTS_FILE, {});
    this.customContacts = loadJSON(CUSTOM_CONTACTS_FILE, []);
    if (!Array.isArray(this.customContacts)) this.customContacts = [];
    this.autoReplyHistory = {};
    this.dmQueue = [];
    this.dmQueueRunning = false;
    this.lastDmSentGlobalAt = 0; // { [userId]: timestamp }

    this.groups = [];
    this.groupNameById = {};
    this.memberGroups = {};
    this.logs = [];
    this.maxLogs = 250;

    this.sock = null;
    this.status = 'disconnected'; // disconnected | connecting | qr | qr_expired | connected | logged_out
    this.user = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.qrCount = 0;
    this.shouldReconnect = false;
    this.reconnectTimer = null;
    this.groupTimers = [];
    this.presenceTimer = null;
    this.scheduleTimer = null;
    this.isSweeping = false;
    this.isFetchingProfiles = false;
    this.lastSweepAt = null;
    this.presenceEventsReceived = 0;
    this.isStarting = false;
    this.rotateIndex = 0;
  }

  log(level, message, meta = null) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      message,
      meta,
    };
    this.logs.push(entry);
    if (this.logs.length > this.maxLogs) this.logs.shift();
    console.log(`[${level.toUpperCase()}] ${message}`);
    this.emit('log', entry);
  }

  setStatus(status) {
    this.status = status;
    this.emit('status', this.getStatusPayload());
  }

  getStatusPayload() {
    return {
      status: this.status,
      user: this.user,
      qrDataUrl: this.qrDataUrl,
      pairingCode: this.pairingCode,
      qrCount: this.qrCount,
      maxQrCount: this.config.maxQrCount,
      lastSweepAt: this.lastSweepAt,
      isSweeping: this.isSweeping,
      isFetchingProfiles: this.isFetchingProfiles,
      presenceEventsReceived: this.presenceEventsReceived,
      withinActiveHours: this.withinActiveHours(),
      hasAuth: fs.existsSync(path.join(AUTH_DIR, 'creds.json')),
    };
  }

  getStats() {
    this.ensureTodayState();
    const counters = this.state.counters || {};
    const groupPostsToday = Object.entries(counters)
      .filter(([key]) => key.endsWith('@g.us'))
      .reduce((sum, [, val]) => sum + val, 0);
    const presenceEntries = Object.values(this.presence);
    const onlineCount = presenceEntries.filter((p) => p.wasOnline).length;
    const namedCount = presenceEntries.filter((p) => p.displayName || p.businessName).length;
    const newLeadsCount = this.leads.filter((l) => l.status === 'new').length;
    const customList = this.getCustomContactsList();
    const customOnlineCount = customList.filter((c) => c.wasOnline).length;
    const customJidSet = new Set(customList.map((c) => c.jid));
    const customLeadsCount = this.leads.filter((l) => customJidSet.has(l.userId) && l.status === 'new').length;
    const customOptOutsCount = customList.filter((c) => c.optedOut).length;

    return {
      date: this.state.date,
      groupsCount: this.groups.length,
      enabledGroupsCount: this.groups.filter((g) => g.enabled).length,
      groupPostsToday,
      dmSentToday: counters.dmSentToday || 0,
      maxDMsPerDay: this.config.maxDMsPerDay,
      trackedUsersCount: presenceEntries.length,
      onlineCount,
      namedCount,
      leadsCount: this.leads.length,
      newLeadsCount,
      optOutsCount: Object.keys(this.optOuts).length,
      customContactsCount: customList.length,
      customEnabledCount: customList.filter((c) => c.enabled).length,
      customOnlineCount,
      customLeadsCount,
      customOptOutsCount,
      counters,
    };
  }

  isTrackableJid(jid) {
    if (!jid || typeof jid !== 'string') return false;
    if (!jid.endsWith('@s.whatsapp.net') && !jid.endsWith('@lid')) return false;
    const selfPn = this.sock?.user?.id?.split(':')[0]?.split('@')[0];
    const selfLid = this.sock?.user?.lid?.split(':')[0]?.split('@')[0];
    const raw = jid.split(':')[0].split('@')[0];
    if (selfPn && raw === selfPn && jid.endsWith('@s.whatsapp.net')) return false;
    if (selfLid && raw === selfLid && jid.endsWith('@lid')) return false;
    return true;
  }

  normalizeParticipant(p) {
    if (!p) return null;
    if (typeof p === 'string') {
      if (!this.isTrackableJid(p)) return null;
      return { userId: p, displayName: null };
    }
    const candidates = [p.phoneNumber, p.jid, p.id].filter(Boolean);
    const pnJid = candidates.find((c) => typeof c === 'string' && c.endsWith('@s.whatsapp.net'));
    const userId = pnJid || (typeof p.id === 'string' ? p.id : null);
    if (!this.isTrackableJid(userId)) return null;
    return {
      userId,
      displayName: p.notify || p.name || p.verifiedName || null,
    };
  }

  formatMemberLabel(userId) {
    if (!userId) return 'Unknown';
    const raw = userId.split('@')[0];
    const name = this.presence[userId]?.displayName || this.presence[userId]?.businessName;
    const idLabel = userId.endsWith('@lid') ? `LID ${raw}` : `+${raw}`;
    return name ? `${name} (${idLabel})` : idLabel;
  }

  isOptedOut(userId) {
    if (!userId) return false;
    if (this.optOuts[userId]) return true;
    const raw = userId.split('@')[0];
    return Boolean(this.optOuts[`${raw}@s.whatsapp.net`] || this.optOuts[raw]);
  }

  getOptOutList() {
    return Object.entries(this.optOuts)
      .map(([userId, data]) => ({
        userId,
        phone: data.phone || userId.split('@')[0],
        reason: data.reason || 'manual',
        timestamp: data.timestamp || null,
      }))
      .sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
  }

  addOptOut(input, reason = 'manual') {
    const raw = String(input || '').trim();
    if (!raw) throw new Error('Phone number or JID is required.');
    const userId = raw.includes('@') ? raw : `${raw.replace(/\D/g, '')}@s.whatsapp.net`;
    const phone = userId.split('@')[0];
    if (!phone) throw new Error('Invalid phone number.');

    this.optOuts[userId] = {
      phone,
      reason,
      timestamp: new Date().toISOString(),
    };
    saveJSON(OPTOUTS_FILE, this.optOuts);
    this.emit('optOuts', this.getOptOutList());
    this.emit('presence', this.getPresenceList());
    this.emit('stats', this.getStats());
    this.log('warn', `Added +${phone} to Opt-Out list (${reason}).`);
    return this.optOuts[userId];
  }

  removeOptOut(userId) {
    if (this.optOuts[userId]) {
      delete this.optOuts[userId];
      saveJSON(OPTOUTS_FILE, this.optOuts);
      this.emit('optOuts', this.getOptOutList());
      this.emit('presence', this.getPresenceList());
      this.emit('stats', this.getStats());
      this.log('info', `Removed ${userId} from Opt-Out list.`);
    }
  }

  getPresenceList() {
    const cooldownMs = this.config.dmCooldownMinutes * 60 * 1000;
    const now = Date.now();
    return Object.entries(this.presence)
      .map(([userId, data]) => {
        const lastDM = data.lastDM || 0;
        const remainingMs = lastDM ? Math.max(0, cooldownMs - (now - lastDM)) : 0;
        const groupIds = Array.isArray(data.groups)
          ? data.groups
          : (this.memberGroups[userId] || []);
        const groups = groupIds
          .map((id) => ({ id, subject: this.groupNameById[id] || id }))
          .sort((a, b) => a.subject.localeCompare(b.subject));

        return {
          userId,
          phone: userId.split('@')[0],
          isLid: userId.endsWith('@lid'),
          displayName: data.displayName || null,
          businessName: data.businessName || null,
          businessCategory: data.businessCategory || null,
          businessDescription: data.businessDescription || null,
          businessWebsite: data.businessWebsite || null,
          businessEmail: data.businessEmail || null,
          lastSeen: data.lastSeen || null,
          lastOnlineAt: data.lastOnlineAt || null,
          wasOnline: Boolean(data.wasOnline),
          everSeen: Boolean(data.everSeen || data.lastSeen),
          presenceState: data.presenceState || (data.wasOnline ? 'available' : 'unavailable'),
          lastDM: lastDM || null,
          onCooldown: remainingMs > 0,
          cooldownRemainingMin: Math.ceil(remainingMs / 60000),
          optedOut: this.isOptedOut(userId),
          groups,
        };
      })
      .sort((a, b) => {
        if (a.wasOnline !== b.wasOnline) return a.wasOnline ? -1 : 1;
        if (a.everSeen !== b.everSeen) return a.everSeen ? -1 : 1;
        return (b.lastSeen || 0) - (a.lastSeen || 0);
      });
  }

  exportPresenceCSV({ groupId = 'all', status = 'all' } = {}) {
    const rows = this.getPresenceList().filter((p) => {
      if (groupId && groupId !== 'all' && !(p.groups || []).some((g) => g.id === groupId)) {
        return false;
      }
      if (status === 'online' && !p.wasOnline) return false;
      if (status === 'offline' && p.wasOnline) return false;
      return true;
    });

    const header = [
      'Phone/ID',
      'JID',
      'Type',
      'WhatsApp Name',
      'Business Name',
      'Business Category',
      'Business Website',
      'Business Email',
      'Status',
      'Groups',
      'Last Seen',
      'Last DM Sent',
      'Opted Out',
    ];

    const lines = [header.join(',')];
    for (const p of rows) {
      const statusText = p.wasOnline ? 'Online' : p.everSeen ? 'Offline' : 'Waiting';
      const groupsText = (p.groups || []).map((g) => g.subject).join(' | ');
      lines.push(
        [
          p.isLid ? `LID ${p.phone}` : `+${p.phone}`,
          p.userId,
          p.isLid ? 'LID' : 'Phone',
          p.displayName || '',
          p.businessName || '',
          p.businessCategory || '',
          p.businessWebsite || '',
          p.businessEmail || '',
          statusText,
          groupsText,
          p.lastSeen ? new Date(p.lastSeen).toISOString() : '',
          p.lastDM ? new Date(p.lastDM).toISOString() : '',
          p.optedOut ? 'Yes' : 'No',
        ]
          .map(csvEscape)
          .join(',')
      );
    }
    return lines.join('\r\n');
  }

  registerGroupMembers(groupId, groupSubject, participants = []) {
    if (!groupId || !Array.isArray(participants)) return 0;
    if (groupSubject) this.groupNameById[groupId] = groupSubject;
    let added = 0;

    for (const p of participants) {
      const info = this.normalizeParticipant(p);
      if (!info) continue;
      const { userId, displayName } = info;

      const existingGroups = new Set(this.memberGroups[userId] || []);
      existingGroups.add(groupId);
      this.memberGroups[userId] = Array.from(existingGroups);

      if (!this.presence[userId]) {
        this.presence[userId] = {
          displayName,
          businessName: null,
          lastSeen: null,
          lastOnlineAt: null,
          wasOnline: false,
          everSeen: false,
          presenceState: 'waiting',
          lastDM: 0,
          groups: this.memberGroups[userId],
        };
        added += 1;
      } else {
        const merged = new Set([...(this.presence[userId].groups || []), groupId]);
        this.presence[userId].groups = Array.from(merged);
        if (displayName && !this.presence[userId].displayName) {
          this.presence[userId].displayName = displayName;
        }
      }
    }
    return added;
  }

  applyContacts(contacts = []) {
    let updated = 0;
    for (const c of contacts) {
      const id = c?.id;
      if (!this.isTrackableJid(id)) continue;
      const name = c.verifiedName || c.name || c.notify || null;
      if (!name) continue;
      if (!this.presence[id]) {
        this.presence[id] = {
          displayName: name,
          businessName: c.verifiedName || null,
          lastSeen: null,
          lastOnlineAt: null,
          wasOnline: false,
          everSeen: false,
          presenceState: 'waiting',
          lastDM: 0,
          groups: this.memberGroups[id] || [],
        };
        updated += 1;
      } else {
        if (!this.presence[id].displayName || c.verifiedName) {
          this.presence[id].displayName = name;
          updated += 1;
        }
        if (c.verifiedName && !this.presence[id].businessName) {
          this.presence[id].businessName = c.verifiedName;
        }
      }
    }
    if (updated > 0) {
      saveJSON(PRESENCE_FILE, this.presence);
      this.emit('presence', this.getPresenceList());
      this.emit('stats', this.getStats());
      this.log('info', `Synced names for ${updated} contact(s) from WhatsApp.`);
    }
  }

  async fetchBusinessProfiles({ limit = 50, groupId = 'all' } = {}) {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    if (this.isFetchingProfiles) {
      throw new Error('Business profile lookup is already running.');
    }
    this.isFetchingProfiles = true;
    this.emit('status', this.getStatusPayload());

    let checked = 0;
    let found = 0;
    try {
      const targets = Object.entries(this.presence)
        .filter(([userId, data]) => {
          if (!userId.endsWith('@s.whatsapp.net')) return false;
          if (data.businessCheckedAt) return false;
          if (groupId && groupId !== 'all') {
            const gids = data.groups || this.memberGroups[userId] || [];
            if (!gids.includes(groupId)) return false;
          }
          return true;
        })
        .slice(0, Math.max(1, Math.min(200, Number(limit) || 50)));

      for (const [userId] of targets) {
        if (this.status !== 'connected' || !this.sock) break;
        checked += 1;
        try {
          const profile = await this.sock.getBusinessProfile(userId);
          this.presence[userId].businessCheckedAt = Date.now();
          if (profile) {
            const website = Array.isArray(profile.website)
              ? profile.website[0] || null
              : profile.website || null;
            this.presence[userId].businessName =
              this.presence[userId].businessName ||
              profile.category ||
              this.presence[userId].displayName ||
              null;
            this.presence[userId].businessCategory = profile.category || null;
            this.presence[userId].businessDescription = profile.description || null;
            this.presence[userId].businessWebsite = website;
            this.presence[userId].businessEmail = profile.email || null;
            found += 1;
          }
        } catch {
          this.presence[userId].businessCheckedAt = Date.now();
        }
        await sleep(350);
      }

      saveJSON(PRESENCE_FILE, this.presence);
      this.emit('presence', this.getPresenceList());
      this.emit('stats', this.getStats());
      this.log(
        'success',
        `Business profile scan done: checked ${checked}, found ${found} WhatsApp Business profile(s).`
      );
      return { checked, found };
    } finally {
      this.isFetchingProfiles = false;
      this.emit('status', this.getStatusPayload());
    }
  }

  getCustomContactsList() {
    this.ensureTodayState();
    return (this.customContacts || []).map((c) => {
      const p = this.presence[c.jid] || {};
      return {
        ...c,
        displayName: c.name || p.displayName || p.businessName || '',
        wasOnline: Boolean(p.wasOnline),
        everSeen: Boolean(p.everSeen || p.lastSeen),
        presenceState: p.presenceState || (p.wasOnline ? 'available' : 'waiting'),
        lastSeen: p.lastSeen || null,
        lastDM: p.lastDM || null,
        optedOut: this.isOptedOut(c.jid),
        sentToday: this.getCount(`custom:${c.jid}`),
      };
    });
  }

  saveCustomContacts() {
    saveJSON(CUSTOM_CONTACTS_FILE, this.customContacts);
    this.emit('customContacts', this.getCustomContactsList());
    this.emit('stats', this.getStats());
  }

  addCustomContact({ name = '', phone = '' }) {
    const digits = String(phone || '').replace(/\D/g, '');
    if (!digits || digits.length < 8 || digits.length > 16) {
      throw new Error('Enter a valid phone number with country code (8–16 digits).');
    }
    const jid = `${digits}@s.whatsapp.net`;
    const existing = this.customContacts.find((c) => c.jid === jid);
    if (existing) {
      if (name && !existing.name) {
        existing.name = String(name).trim().slice(0, 80);
        this.saveCustomContacts();
      }
      return { contact: existing, duplicate: true };
    }
    const contact = {
      id: `cc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: String(name || '').trim().slice(0, 80),
      phone: digits,
      jid,
      enabled: true,
      lastSentAt: null,
      addedAt: new Date().toISOString(),
    };
    this.customContacts.push(contact);
    if (!this.presence[jid]) {
      this.presence[jid] = {
        displayName: contact.name || null,
        businessName: null,
        lastSeen: null,
        lastOnlineAt: null,
        wasOnline: false,
        everSeen: false,
        presenceState: 'waiting',
        lastDM: 0,
        groups: [],
      };
      saveJSON(PRESENCE_FILE, this.presence);
    }
    this.saveCustomContacts();
    this.emit('presence', this.getPresenceList());
    return { contact, duplicate: false };
  }

  importCustomContactsFromRows(rows = []) {
    let added = 0;
    let skipped = 0;
    const phoneKeyRegex = /^(phone|mobile|number|whatsapp|wa|contact|tel|cell)/i;
    const nameKeyRegex = /^(name|full\s*name|contact\s*name|first\s*name|customer|user)/i;

    for (const row of rows) {
      let rawPhone = '';
      let rawName = '';
      if (Array.isArray(row)) {
        // Detect which column looks like a phone number
        const c0 = String(row[0] ?? '').trim();
        const c1 = String(row[1] ?? '').trim();
        if (c0.replace(/\D/g, '').length >= 8) {
          rawPhone = c0;
          rawName = c1;
        } else {
          rawName = c0;
          rawPhone = c1;
        }
      } else if (row && typeof row === 'object') {
        const entries = Object.entries(row);
        const phoneEntry = entries.find(([k]) => phoneKeyRegex.test(k.trim()));
        const nameEntry = entries.find(([k]) => nameKeyRegex.test(k.trim()));
        rawPhone = phoneEntry ? phoneEntry[1] : '';
        rawName = nameEntry ? nameEntry[1] : '';
        if (!rawPhone) {
          const fallback = entries.find(([, v]) => String(v ?? '').replace(/\D/g, '').length >= 8);
          if (fallback) rawPhone = fallback[1];
        }
      }

      const digits = String(rawPhone ?? '').replace(/\D/g, '');
      if (!digits || digits.length < 8 || digits.length > 16) {
        skipped += 1;
        continue;
      }
      try {
        const res = this.addCustomContact({ name: String(rawName ?? ''), phone: digits });
        if (res.duplicate) skipped += 1;
        else added += 1;
      } catch {
        skipped += 1;
      }
    }
    this.log('success', `Custom contacts import complete: ${added} added, ${skipped} skipped/duplicate.`);
    return { added, skipped, total: this.customContacts.length };
  }

  toggleCustomContact(id, enabled) {
    const c = this.customContacts.find((x) => x.id === id);
    if (!c) throw new Error('Contact not found.');
    c.enabled = Boolean(enabled);
    this.saveCustomContacts();
  }

  toggleAllCustomContacts(enabled) {
    const flag = Boolean(enabled);
    for (const c of this.customContacts) c.enabled = flag;
    this.saveCustomContacts();
    this.log('info', `${flag ? 'Selected' : 'Deselected'} all custom contacts.`);
  }

  deleteCustomContact(id) {
    this.customContacts = this.customContacts.filter((x) => x.id !== id);
    this.saveCustomContacts();
  }

  clearCustomContacts() {
    this.customContacts = [];
    this.saveCustomContacts();
    this.log('info', 'Cleared all custom contacts.');
  }

  async sendAdToCustomContact(id) {
    if (this.status !== 'connected') throw new Error('WhatsApp is not connected.');
    const c = this.customContacts.find((x) => x.id === id);
    if (!c) throw new Error('Contact not found.');
    if (this.isOptedOut(c.jid)) {
      throw new Error(`+${c.phone} is on the Opt-Out list.`);
    }
    await this.sendAd(c.jid, `custom contact +${c.phone}`, { isGroup: false });
    c.lastSentAt = new Date().toISOString();
    this.bumpCounter(`custom:${c.jid}`);
    this.bumpCounter('dmSentToday');
    if (this.presence[c.jid]) {
      this.presence[c.jid].lastDM = Date.now();
      saveJSON(PRESENCE_FILE, this.presence);
    }
    this.saveCustomContacts();
    return { id: c.id, sentToday: this.getCount(`custom:${c.jid}`) };
  }

  async sendAdToSelectedCustomContacts() {
    if (this.status !== 'connected') throw new Error('WhatsApp is not connected.');
    const eligible = this.customContacts.filter((c) => c.enabled && !this.isOptedOut(c.jid));
    if (!eligible.length) throw new Error('No enabled non-opted-out custom contacts selected.');

    const batchLimit = Math.max(1, Number(this.config.customBatchSize) || 20);
    const gapMs = Math.max(1, Number(this.config.customSendGapSeconds) || 25) * 1000;
    const targets = eligible.slice(0, batchLimit);
    if (eligible.length > targets.length) {
      this.log(
        'info',
        `Custom batch threshold applied: sending to ${targets.length} of ${eligible.length} selected contact(s) (${Math.round(gapMs / 1000)}s gap).`
      );
    }

    let sent = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const c = targets[i];
      if (this.getCount('dmSentToday') >= this.config.maxDMsPerDay) {
        this.log('warn', `Daily DM cap (${this.config.maxDMsPerDay}) reached; stopping custom send.`);
        break;
      }
      try {
        await this.sendAdToCustomContact(c.id);
        sent += 1;
      } catch (e) {
        failed += 1;
        this.log('error', `Custom send failed for +${c.phone}: ${e.message}`);
      }
      if (i < targets.length - 1) {
        await sleep(gapMs);
      }
    }
    return { sent, failed, total: targets.length, eligibleTotal: eligible.length };
  }

  enqueueModeBDm(userId, label) {
    if (this.isOptedOut(userId)) return;
    if (this.dmQueue.some((item) => item.userId === userId)) return;
    const maxQueue = Math.max(1, Number(this.config.dmMaxBatchSize) || 20);
    if (this.dmQueue.length >= maxQueue) {
      this.log('warn', `Mode B DM batch queue full (${maxQueue}); skipping ${label} for now.`);
      return;
    }
    this.dmQueue.push({ userId, label });
    this.processDmQueue();
  }

  async processDmQueue() {
    if (this.dmQueueRunning) return;
    this.dmQueueRunning = true;
    try {
      while (this.dmQueue.length > 0 && this.status === 'connected') {
        const { userId, label } = this.dmQueue.shift();
        if (this.isOptedOut(userId)) continue;
        if (!this.withinActiveHours()) continue;
        if (this.getCount('dmSentToday') >= this.config.maxDMsPerDay) {
          this.dmQueue = [];
          this.log('warn', `Mode B daily DM cap (${this.config.maxDMsPerDay}) reached; queue cleared.`);
          break;
        }
        const gapMs = Math.max(1, Number(this.config.dmSendGapSeconds) || 25) * 1000;
        const elapsed = Date.now() - this.lastDmSentGlobalAt;
        if (this.lastDmSentGlobalAt && elapsed < gapMs) {
          await sleep(gapMs - elapsed);
        }
        if (this.status !== 'connected') break;
        try {
          await this.sendAd(userId, 'DM online user', { isGroup: false });
          this.lastDmSentGlobalAt = Date.now();
          this.bumpCounter('dmSentToday');
          if (this.presence[userId]) {
            this.presence[userId].lastDM = Date.now();
            saveJSON(PRESENCE_FILE, this.presence);
          }
        } catch (e) {
          this.log('error', `DM failed for ${label}: ${e.message}`);
        }
      }
    } finally {
      this.dmQueueRunning = false;
    }
  }

  async runCustomPresenceSweep() {
    if (this.status !== 'connected' || !this.sock) {
      throw new Error('WhatsApp is not connected.');
    }
    if (this.isSweeping) throw new Error('A presence sweep is already running.');
    this.isSweeping = true;
    this.emit('status', this.getStatusPayload());
    let subscribed = 0;
    try {
      try {
        await this.sock.sendPresenceUpdate('available');
      } catch {}
      const batchSize = Math.max(1, Number(this.config.presenceSubscribeBatch) || 25);
      for (let i = 0; i < this.customContacts.length; i += 1) {
        if (this.status !== 'connected' || !this.sock) break;
        try {
          await this.sock.presenceSubscribe(this.customContacts[i].jid);
          subscribed += 1;
        } catch {}
        if ((i + 1) % batchSize === 0) await sleep(1000);
      }
      this.log('success', `Custom contacts presence sweep done (${subscribed} subscription(s)).`);
      this.emit('customContacts', this.getCustomContactsList());
      return { subscribed };
    } finally {
      this.isSweeping = false;
      this.emit('status', this.getStatusPayload());
    }
  }

  exportCustomPresenceCSV({ status = 'all' } = {}) {
    const rows = this.getCustomContactsList().filter((c) => {
      if (status === 'online' && !c.wasOnline) return false;
      if (status === 'offline' && c.wasOnline) return false;
      return true;
    });
    const header = ['Name', 'Phone', 'JID', 'Status', 'Last Seen', 'Last Sent', 'Sent Today', 'Opted Out'];
    const lines = [header.join(',')];
    for (const c of rows) {
      const statusText = c.wasOnline ? 'Online' : c.everSeen ? 'Offline' : 'Waiting';
      lines.push(
        [
          c.displayName || '',
          `+${c.phone}`,
          c.jid,
          statusText,
          c.lastSeen ? new Date(c.lastSeen).toISOString() : '',
          c.lastSentAt || '',
          c.sentToday || 0,
          c.optedOut ? 'Yes' : 'No',
        ]
          .map(csvEscape)
          .join(',')
      );
    }
    return lines.join('\r\n');
  }

  getSnapshot() {
    return {
      ...this.getStatusPayload(),
      featureFlags: FEATURE_FLAGS,
      config: this.config,
      stats: this.getStats(),
      groups: this.groups,
      presence: this.getPresenceList(),
      customContacts: this.getCustomContactsList(),
      leads: this.leads,
      optOuts: this.getOptOutList(),
      logs: this.logs,
    };
  }

  ensureTodayState() {
    if (this.state.date !== today()) {
      this.state.date = today();
      this.state.counters = {};
      saveJSON(STATE_FILE, this.state);
    }
  }

  bumpCounter(key) {
    this.ensureTodayState();
    this.state.counters = this.state.counters || {};
    this.state.counters[key] = (this.state.counters[key] || 0) + 1;
    saveJSON(STATE_FILE, this.state);
    this.emit('stats', this.getStats());
    return this.state.counters[key];
  }

  getCount(key) {
    this.ensureTodayState();
    return this.state.counters && this.state.counters[key] ? this.state.counters[key] : 0;
  }

  resetDailyCounters() {
    this.state = {
      date: today(),
      counters: {},
      lastAdKeys: this.state.lastAdKeys || {},
    };
    saveJSON(STATE_FILE, this.state);
    this.groups = this.groups.map((g) => ({ ...g, postsToday: 0 }));
    this.emit('stats', this.getStats());
    this.emit('groups', this.groups);
    this.log('info', 'Daily post and DM counters reset.');
  }

  withinActiveHours() {
    const now = new Date();
    const h = now.getHours();
    const start = Number(this.config.activeHours?.start ?? 0);
    const end = Number(this.config.activeHours?.end ?? 24);
    if (h < start || h >= end) return false;
    if (this.config.skipWeekend && [0, 6].includes(now.getDay())) return false;
    return true;
  }

  pickAdTemplate() {
    const templates = (this.config.adTemplates || []).filter(
      (t) => t && t.enabled !== false && (String(t.text || '').trim() || t.imagePath)
    );
    if (!templates.length) {
      return {
        id: 'tpl-legacy',
        name: 'Default',
        text: this.config.adText || '',
        imagePath: this.config.adImagePath || null,
      };
    }
    if (!FEATURE_FLAGS.enableMultiTemplates || !this.config.rotateAds || templates.length === 1) {
      return templates[0];
    }
    if (this.config.rotateMode === 'random') {
      return templates[randInt(templates.length)];
    }
    const chosen = templates[this.rotateIndex % templates.length];
    this.rotateIndex += 1;
    return chosen;
  }

  buildAdMessage(template = null) {
    const tpl = template || this.pickAdTemplate();
    const text = formatTemplateCaption(tpl, {
      includeOptOutFooter: Boolean(this.config.includeOptOutFooter),
      optOutFooterText: this.config.optOutFooterText,
    });
    if (tpl.imagePath) {
      const resolved = resolveUploadPath(tpl.imagePath);
      if (resolved && fs.existsSync(resolved)) {
        return {
          message: { image: fs.readFileSync(resolved), caption: text },
          templateName: tpl.name || 'Template',
        };
      }
      this.log('warn', `Ad image invalid or not found (${tpl.imagePath}); sending text only.`);
    }
    return {
      message: { text },
      templateName: tpl.name || 'Template',
    };
  }

  async sendAd(jid, label, { isGroup = false, templateId = null } = {}) {
    if (!this.sock || this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    if (!isGroup && this.isOptedOut(jid)) {
      this.log('info', `Skipped DM to opted-out user ${jid}`);
      return null;
    }

    // Delete previous ad in group if enabled
    if (isGroup && this.config.deletePreviousAd && this.state.lastAdKeys?.[jid]) {
      try {
        await this.sock.sendMessage(jid, { delete: this.state.lastAdKeys[jid] });
        this.log('info', `Deleted previous ad in ${label}`);
      } catch (e) {
        this.log('warn', `Could not delete previous ad in ${label}: ${e.message}`);
      }
    }

    const specificTpl =
      templateId && templateId !== 'rotate'
        ? (this.config.adTemplates || []).find((t) => t.id === templateId) || null
        : null;
    const { message, templateName } = this.buildAdMessage(specificTpl);
    const sent = await this.sock.sendMessage(jid, message);
    this.log('success', `Ad "${templateName}" sent to ${label} (${jid})`);

    if (isGroup && sent?.key) {
      this.state.lastAdKeys = this.state.lastAdKeys || {};
      this.state.lastAdKeys[jid] = sent.key;
      saveJSON(STATE_FILE, this.state);

      // Auto-pin if enabled (requires admin or group allowing members to pin)
      if (this.config.autoPinAds) {
        try {
          const duration = Number(this.config.pinDurationSeconds) || 86400;
          await this.sock.sendMessage(jid, {
            pin: sent.key,
            type: 1,
            time: duration,
          });
          this.log('success', `Pinned ad in ${label}`);
        } catch (e) {
          this.log('warn', `Could not pin ad in ${label} (admin required?): ${e.message}`);
        }
      }
    }

    return sent;
  }

  // Ad template CRUD
  addTemplate({ name, text, imagePath = null, linkUrl = '', enabled = true }) {
    const id = `tpl-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const tpl = {
      id,
      name: String(name || 'New Ad Template').trim(),
      text: String(text || ''),
      imagePath: sanitizeImagePath(imagePath),
      linkUrl: sanitizeLinkUrl(linkUrl),
      enabled: Boolean(enabled),
    };
    this.config.adTemplates = [...(this.config.adTemplates || []), tpl];
    this.syncPrimaryAdFields();
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('success', `Added ad template "${tpl.name}".`);
    return tpl;
  }

  updateTemplate(id, partial) {
    const list = this.config.adTemplates || [];
    const idx = list.findIndex((t) => t.id === id);
    if (idx === -1) throw new Error('Template not found.');
    const oldImg = list[idx].imagePath;
    const nextImg =
      partial.imagePath !== undefined
        ? sanitizeImagePath(partial.imagePath)
        : oldImg;
    if (oldImg && oldImg !== nextImg) {
      this.safeDeleteFile(oldImg);
    }
    let nextLinkUrl = list[idx].linkUrl || '';
    if (partial.linkUrl !== undefined) {
      const rawLink = String(partial.linkUrl || '').trim();
      if (rawLink && !sanitizeLinkUrl(rawLink)) {
        throw new Error('Link URL must start with http:// or https://');
      }
      nextLinkUrl = sanitizeLinkUrl(rawLink);
    }
    list[idx] = {
      ...list[idx],
      ...(partial.name !== undefined ? { name: String(partial.name).trim() } : {}),
      ...(partial.text !== undefined ? { text: String(partial.text) } : {}),
      ...(partial.enabled !== undefined ? { enabled: Boolean(partial.enabled) } : {}),
      linkUrl: nextLinkUrl,
      imagePath: nextImg,
    };
    this.config.adTemplates = list;
    this.syncPrimaryAdFields();
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('success', `Updated ad template "${list[idx].name}".`);
    return list[idx];
  }

  deleteTemplate(id) {
    const list = this.config.adTemplates || [];
    if (list.length <= 1) {
      throw new Error('You must keep at least one ad template.');
    }
    const target = list.find((t) => t.id === id);
    if (!target) throw new Error('Template not found.');
    if (target.imagePath && target.imagePath.startsWith('uploads/')) {
      this.safeDeleteFile(target.imagePath);
    }
    this.config.adTemplates = list.filter((t) => t.id !== id);
    this.syncPrimaryAdFields();
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('info', `Deleted ad template "${target.name}".`);
  }

  syncPrimaryAdFields() {
    const first = (this.config.adTemplates || [])[0];
    if (first) {
      this.config.adText = first.text;
      this.config.adImagePath = first.imagePath;
    }
  }

  safeDeleteFile(relPath) {
    try {
      const full = resolveUploadPath(relPath);
      if (full && fs.existsSync(full)) fs.unlinkSync(full);
    } catch {}
  }

  // Leads management
  updateLeadStatus(id, status) {
    const allowed = ['new', 'contacted', 'closed'];
    if (!allowed.includes(status)) throw new Error('Invalid lead status.');
    const lead = this.leads.find((l) => l.id === id);
    if (!lead) throw new Error('Lead not found.');
    lead.status = status;
    saveJSON(LEADS_FILE, this.leads);
    this.emit('leads', this.leads);
    this.emit('stats', this.getStats());
    return lead;
  }

  deleteLead(id) {
    this.leads = this.leads.filter((l) => l.id !== id);
    saveJSON(LEADS_FILE, this.leads);
    this.emit('leads', this.leads);
    this.emit('stats', this.getStats());
  }

  clearLeads() {
    this.leads = [];
    saveJSON(LEADS_FILE, this.leads);
    this.emit('leads', this.leads);
    this.emit('stats', this.getStats());
    this.log('info', 'Cleared all saved leads.');
  }

  clearTimers() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const handle of this.groupTimers) {
      clearTimeout(handle);
      clearInterval(handle);
    }
    this.groupTimers = [];
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  sanitizeSchedule(input, existing = null) {
    const timeStr = String(input?.time ?? existing?.time ?? '10:00').trim();
    const validTime = /^\d{2}:\d{2}$/.test(timeStr) ? timeStr : '10:00';
    const [hh, mm] = validTime.split(':').map(Number);
    const clampedTime = `${String(Math.min(23, Math.max(0, hh || 0))).padStart(2, '0')}:${String(Math.min(59, Math.max(0, mm || 0))).padStart(2, '0')}`;

    const rawDays = Array.isArray(input?.days) ? input.days : (existing?.days ?? [0, 1, 2, 3, 4, 5, 6]);
    const days = Array.from(new Set(rawDays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))).sort();

    const rawGroups = Array.isArray(input?.groupIds) ? input.groupIds : (existing?.groupIds ?? []);
    const groupIds = Array.from(new Set(rawGroups.filter((g) => typeof g === 'string' && g.endsWith('@g.us'))));

    return {
      id: existing?.id || `sch-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: String(input?.name ?? existing?.name ?? 'Scheduled Ad').trim() || 'Scheduled Ad',
      enabled: input?.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      templateId: String(input?.templateId ?? existing?.templateId ?? 'rotate'),
      groupIds,
      time: clampedTime,
      days: days.length ? days : [0, 1, 2, 3, 4, 5, 6],
      lastRunAt: existing?.lastRunAt || null,
    };
  }

  addSchedule(input) {
    const sch = this.sanitizeSchedule(input);
    if (!sch.groupIds.length) throw new Error('Select at least one target group.');
    this.config.schedules = [...(this.config.schedules || []), sch];
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('success', `Created schedule "${sch.name}" at ${sch.time}.`);
    return sch;
  }

  updateSchedule(id, partial) {
    const list = this.config.schedules || [];
    const idx = list.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error('Schedule not found.');
    const updated = this.sanitizeSchedule(partial, list[idx]);
    if (!updated.groupIds.length) throw new Error('Select at least one target group.');
    list[idx] = updated;
    this.config.schedules = list;
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('success', `Updated schedule "${updated.name}".`);
    return updated;
  }

  deleteSchedule(id) {
    const list = this.config.schedules || [];
    const target = list.find((s) => s.id === id);
    if (!target) throw new Error('Schedule not found.');
    this.config.schedules = list.filter((s) => s.id !== id);
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('info', `Deleted schedule "${target.name}".`);
  }

  async executeSchedule(sch, { manual = false } = {}) {
    if (this.status !== 'connected') {
      if (manual) throw new Error('WhatsApp is not connected.');
      return { sent: 0, failed: 0 };
    }
    let sent = 0;
    let failed = 0;
    for (const jid of sch.groupIds || []) {
      if (this.status !== 'connected') break;
      if (!manual && this.getCount(jid) >= this.config.dailyCapPerGroup) {
        this.log('info', `Schedule "${sch.name}" skipped ${jid} (daily cap reached).`);
        continue;
      }
      const group = this.groups.find((g) => g.id === jid);
      const label = group ? `group "${group.subject}"` : jid;
      try {
        await this.sendAd(jid, label, { isGroup: true, templateId: sch.templateId });
        const count = this.bumpCounter(jid);
        this.updateGroupPostCount(jid, count);
        sent += 1;
        await sleep(1500);
      } catch (e) {
        failed += 1;
        this.log('error', `Schedule "${sch.name}" failed for ${label}: ${e.message}`);
      }
    }
    // Update lastRunAt
    const list = this.config.schedules || [];
    const idx = list.findIndex((s) => s.id === sch.id);
    if (idx !== -1) {
      list[idx].lastRunAt = new Date().toISOString();
      this.config.schedules = list;
      saveJSON(CONFIG_FILE, this.config);
      this.emit('config', this.config);
    }
    this.log('success', `Schedule "${sch.name}" finished: sent to ${sent} group(s)${failed ? `, ${failed} failed` : ''}.`);
    return { sent, failed };
  }

  async runScheduleNow(id) {
    const sch = (this.config.schedules || []).find((s) => s.id === id);
    if (!sch) throw new Error('Schedule not found.');
    return this.executeSchedule(sch, { manual: true });
  }

  checkDueSchedules() {
    if (this.status !== 'connected') return;
    const now = new Date();
    const day = now.getDay();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const currentTime = `${hh}:${mm}`;
    const runKey = `${today()} ${currentTime}`;

    this.state.lastScheduleRun = this.state.lastScheduleRun || {};
    for (const sch of this.config.schedules || []) {
      if (!sch || !sch.enabled) continue;
      if (sch.time !== currentTime) continue;
      if (!Array.isArray(sch.days) || !sch.days.includes(day)) continue;
      if (this.state.lastScheduleRun[sch.id] === runKey) continue;

      this.state.lastScheduleRun[sch.id] = runKey;
      saveJSON(STATE_FILE, this.state);
      this.executeSchedule(sch, { manual: false }).catch((e) => {
        this.log('error', `Schedule execution error ("${sch.name}"): ${e.message}`);
      });
    }
  }

  async start({ pairPhone = null } = {}) {
    if (this.isStarting) {
      this.log('warn', 'Connection is already starting...');
      return;
    }
    this.isStarting = true;
    this.shouldReconnect = true;
    this.clearTimers();
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.qrCount = 0;
    this.setStatus('connecting');
    this.log('info', 'Starting WhatsApp connection...');

    try {
      ensureDir(AUTH_DIR);
      const { state: authState, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
      const { version } = await fetchLatestBaileysVersion();

      const sock = makeWASocket({
        version,
        auth: authState,
        logger: pino({ level: 'silent' }),
        printQRInTerminal: false,
        markOnlineOnConnect: true,
        browser: ['Ubuntu', 'Chrome', '20.0.0.4'],
      });

      this.sock = sock;
      sock.ev.on('creds.update', saveCreds);
      sock.ev.on('contacts.upsert', (contacts) => this.applyContacts(contacts));
      sock.ev.on('contacts.update', (updates) => this.applyContacts(updates));

      if (pairPhone && !sock.authState.creds.registered) {
        const cleaned = String(pairPhone).replace(/\D/g, '');
        if (cleaned) {
          setTimeout(async () => {
            try {
              if (this.sock !== sock || sock.authState.creds.registered) return;
              const code = await sock.requestPairingCode(cleaned);
              this.pairingCode = code;
              this.log('success', `Pairing code generated for ${cleaned}: ${code}`);
              this.emit('status', this.getStatusPayload());
            } catch (e) {
              this.log('error', `Failed to generate pairing code: ${e.message}`);
            }
          }, 3000);
        }
      }

      sock.ev.on('connection.update', async (update) => {
        if (this.sock !== sock) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          const maxQr = Math.max(1, Number(this.config.maxQrCount) || 5);
          this.qrCount += 1;
          if (this.qrCount > maxQr) {
            this.shouldReconnect = false;
            this.qrDataUrl = null;
            this.log(
              'warn',
              `QR code expired after ${maxQr} attempts. Stopping auto-retry. Click "Generate QR / Start" to try again.`
            );
            try {
              sock.end(new Error('QR expired'));
            } catch {}
            this.sock = null;
            this.setStatus('qr_expired');
            return;
          }
          try {
            this.qrDataUrl = await QRCode.toDataURL(qr, { width: 280, margin: 2 });
            this.setStatus('qr');
            this.log('info', `QR code ready (${this.qrCount}/${maxQr}). Scan it with WhatsApp.`);
          } catch (e) {
            this.log('error', `Failed to render QR code: ${e.message}`);
          }
        }

        if (connection === 'open') {
          this.qrDataUrl = null;
          this.pairingCode = null;
          this.qrCount = 0;
          this.user = sock.user
            ? {
                id: sock.user.id,
                name: sock.user.name || 'WhatsApp Bot',
                phone: sock.user.id.split(':')[0].split('@')[0],
              }
            : null;
          this.setStatus('connected');
          this.log(
            'success',
            `Connected as ${this.user?.name || 'WhatsApp'} (${this.user?.phone || ''})`
          );
          try {
            await sock.sendPresenceUpdate('available');
          } catch {}
          await this.refreshGroups();
          this.scheduleJobs();
        }

        if (connection === 'close') {
          this.clearTimers();
          if (this.status === 'qr_expired') return;
          const err = lastDisconnect?.error;
          const statusCode = err?.output?.statusCode;
          const loggedOut =
            statusCode === 401 ||
            (err instanceof Boom && err.output?.payload?.message?.includes('logged out'));

          if (loggedOut) {
            this.user = null;
            this.qrDataUrl = null;
            this.pairingCode = null;
            this.clearPresenceData();
            this.groups = [];
            this.emit('groups', this.groups);
            this.setStatus('logged_out');
            this.log('warn', 'Logged out from WhatsApp. Presence cache and groups reset to 0. Please scan a new QR code or use pairing code.');
            return;
          }

          // Smart QR timeout: do not keep looping if never registered and QR already shown
          const isRegistered = Boolean(sock.authState?.creds?.registered);
          if (!isRegistered && this.qrCount >= (Number(this.config.maxQrCount) || 5)) {
            this.shouldReconnect = false;
            this.qrDataUrl = null;
            this.resetOnlineStates({ persist: true, emit: true });
            this.setStatus('qr_expired');
            this.log('warn', 'QR login timed out. Click "Generate QR / Start" to retry.');
            return;
          }

          this.resetOnlineStates({ persist: true, emit: true });
          this.setStatus('disconnected');
          if (this.shouldReconnect) {
            this.log('warn', 'Connection closed. Reconnecting in 5 seconds...');
            this.reconnectTimer = setTimeout(() => {
              this.start().catch((e) => this.log('error', `Reconnect failed: ${e.message}`));
            }, 5000);
          } else {
            this.log('info', 'Bot disconnected.');
          }
        }
      });

      // Handle incoming messages: online activity + names + Opt-Out (STOP) + Warm Leads & Auto-Reply
      sock.ev.on('messages.upsert', async ({ messages }) => {
        let presenceChanged = false;
        const optOutWords = parseKeywords(this.config.optOutKeywords);
        const leadWords = parseKeywords(this.config.leadKeywords);

        for (const msg of messages || []) {
          if (!msg?.key || msg.key.fromMe) continue;
          const sender = msg.key.participant || msg.key.remoteJid;
          if (!this.isTrackableJid(sender)) continue;

          const remoteJid = msg.key.remoteJid || '';
          const isGroup = remoteJid.endsWith('@g.us');
          const groupId = isGroup ? remoteJid : null;
          const nowMs = Date.now();
          const text = extractMessageText(msg);
          const textLower = text.toLowerCase();

          const prev = this.presence[sender] || {
            displayName: msg.pushName || null,
            lastSeen: null,
            lastOnlineAt: null,
            wasOnline: false,
            everSeen: false,
            lastDM: 0,
            groups: this.memberGroups[sender] || [],
          };
          const wasOnline = Boolean(prev.wasOnline);
          const mergedGroups = new Set([...(prev.groups || []), ...(groupId ? [groupId] : [])]);

          this.presence[sender] = {
            ...prev,
            displayName: prev.displayName || msg.pushName || null,
            lastSeen: nowMs,
            lastOnlineAt: nowMs,
            wasOnline: true,
            everSeen: true,
            presenceState: 'available',
            groups: Array.from(mergedGroups),
          };
          presenceChanged = true;

          if (!wasOnline) {
            const label = this.formatMemberLabel(sender);
            const gName = groupId ? (this.groupNameById[groupId] || groupId) : 'DM';
            this.log('success', `Member ${label} is ACTIVE (sent message in ${gName})`);
            this.emit('memberOnline', {
              userId: sender,
              phone: label,
              isLid: sender.endsWith('@lid'),
              groups: groupId ? [gName] : [],
              timestamp: new Date(nowMs).toISOString(),
            });
          }

          if (!text) continue;

          // 1) Opt-Out detection (exact match or phrase in DMs, exact word in groups)
          const isOptOutMatch = optOutWords.some((w) =>
            isGroup ? textLower === w : textLower === w || textLower.startsWith(`${w} `)
          );
          if (isOptOutMatch && !this.isOptedOut(sender)) {
            this.addOptOut(sender, `replied "${text.slice(0, 30)}"`);
            if (!isGroup) {
              try {
                await sock.sendMessage(sender, {
                  text: 'You have been unsubscribed from future messages. Reply anytime if you need help.',
                });
              } catch {}
            }
            continue;
          }

          // 2) Warm Lead detection & optional Auto-Reply
          if (!this.isOptedOut(sender) && leadWords.length) {
            const matched = leadWords.find((kw) => textLower.includes(kw));
            if (matched) {
              const lead = {
                id: `lead-${nowMs}-${Math.random().toString(36).slice(2, 6)}`,
                userId: sender,
                phone: sender.split('@')[0],
                isLid: sender.endsWith('@lid'),
                displayName: this.presence[sender].displayName || msg.pushName || null,
                groupId,
                groupSubject: groupId ? (this.groupNameById[groupId] || groupId) : 'Direct Message',
                message: text.slice(0, 300),
                matchedKeyword: matched,
                timestamp: new Date(nowMs).toISOString(),
                status: 'new',
              };
              this.leads.unshift(lead);
              if (this.leads.length > 500) this.leads.length = 500;
              saveJSON(LEADS_FILE, this.leads);
              this.emit('leads', this.leads);
              this.emit('stats', this.getStats());
              this.log(
                'success',
                `New warm lead from ${this.formatMemberLabel(sender)} (matched "${matched}")`
              );

              if (this.config.autoReplyEnabled && this.config.autoReplyText?.trim()) {
                const lastReply = this.autoReplyHistory[sender] || 0;
                const cooldownMs = Math.max(1, Number(this.config.autoReplyCooldownMinutes) || 60) * 60 * 1000;
                if (nowMs - lastReply > cooldownMs) {
                  try {
                    const replyTarget = isGroup ? sender : remoteJid;
                    await sock.sendMessage(replyTarget, { text: this.config.autoReplyText });
                    this.autoReplyHistory[sender] = nowMs;
                    this.log('info', `Auto-replied to warm lead ${this.formatMemberLabel(sender)}`);
                  } catch (e) {
                    this.log('error', `Auto-reply failed for ${sender}: ${e.message}`);
                  }
                }
              }
            }
          }
        }

        if (presenceChanged) {
          saveJSON(PRESENCE_FILE, this.presence);
          this.emit('presence', this.getPresenceList());
          this.emit('stats', this.getStats());
        }
      });

      sock.ev.on('presence.update', async (data) => {
        this.presenceEventsReceived += 1;
        for (const [userId, p] of Object.entries(data.presences || {})) {
          if (!this.isTrackableJid(userId)) continue;
          const presenceState = p.lastKnownPresence || 'unavailable';
          const nowOnline =
            presenceState === 'available' ||
            presenceState === 'composing' ||
            presenceState === 'recording';
          const prev = this.presence[userId] || {
            lastSeen: null,
            lastOnlineAt: null,
            wasOnline: false,
            everSeen: false,
            lastDM: 0,
            groups: this.memberGroups[userId] || [],
          };
          const wasOnline = Boolean(prev.wasOnline);
          const nowMs = Date.now();
          const lastSeenMs = p.lastSeen
            ? p.lastSeen * (p.lastSeen < 1e12 ? 1000 : 1)
            : nowMs;

          this.presence[userId] = {
            ...prev,
            lastSeen: lastSeenMs,
            lastOnlineAt: nowOnline ? nowMs : prev.lastOnlineAt || null,
            wasOnline: nowOnline,
            everSeen: true,
            presenceState,
            lastDM: prev.lastDM || 0,
            groups: prev.groups || this.memberGroups[userId] || (data.id?.endsWith('@g.us') ? [data.id] : []),
          };

          if (!wasOnline && nowOnline) {
            const label = this.formatMemberLabel(userId);
            const groupNames = (this.presence[userId].groups || []).map(
              (id) => this.groupNameById[id] || id
            );
            const groupLabel = groupNames.length ? ` (${groupNames.slice(0, 2).join(', ')})` : '';
            this.log('success', `Member ${label} came ONLINE${groupLabel}`);
            this.emit('memberOnline', {
              userId,
              phone: label,
              isLid: userId.endsWith('@lid'),
              groups: groupNames,
              timestamp: new Date(nowMs).toISOString(),
            });

            if (
              this.config.trackPresence &&
              this.config.autoDMOnOnline &&
              !this.isOptedOut(userId)
            ) {
              const lastDM = this.presence[userId].lastDM || 0;
              const cooldownMs = this.config.dmCooldownMinutes * 60 * 1000;
              const ok =
                this.withinActiveHours() &&
                nowMs - lastDM > cooldownMs &&
                this.getCount('dmSentToday') < this.config.maxDMsPerDay;

              if (ok) {
                this.enqueueModeBDm(userId, label);
              }
            }
          }
        }
        saveJSON(PRESENCE_FILE, this.presence);
        this.emit('presence', this.getPresenceList());
        this.emit('stats', this.getStats());
      });
    } catch (e) {
      this.setStatus('disconnected');
      this.log('error', `Failed to start bot: ${e.message}`);
    } finally {
      this.isStarting = false;
    }
  }

  async requestPairingCode(phone) {
    const cleaned = String(phone || '').replace(/\D/g, '');
    if (!cleaned || cleaned.length < 8) {
      throw new Error('Please enter a valid phone number with country code (e.g. 919999999999).');
    }
    if (
      !this.sock ||
      this.status === 'disconnected' ||
      this.status === 'logged_out' ||
      this.status === 'qr_expired'
    ) {
      await this.start({ pairPhone: cleaned });
      return { pending: true, message: 'Starting connection and generating pairing code...' };
    }
    if (this.sock.authState?.creds?.registered) {
      throw new Error('Already logged in. Logout first to pair a different number.');
    }
    const code = await this.sock.requestPairingCode(cleaned);
    this.pairingCode = code;
    this.log('success', `Pairing code generated for ${cleaned}: ${code}`);
    this.emit('status', this.getStatusPayload());
    return { code };
  }

  resetOnlineStates({ persist = true, emit = true } = {}) {
    let changed = false;
    for (const userId of Object.keys(this.presence || {})) {
      const entry = this.presence[userId];
      if (entry && entry.wasOnline) {
        entry.wasOnline = false;
        entry.presenceState = entry.everSeen ? 'unavailable' : 'waiting';
        changed = true;
      }
    }
    this.presenceEventsReceived = 0;
    if (changed && persist) {
      saveJSON(PRESENCE_FILE, this.presence);
    }
    if (emit) {
      this.emit('presence', this.getPresenceList());
      this.emit('customContacts', this.getCustomContactsList());
      this.emit('stats', this.getStats());
    }
  }

  clearPresenceData() {
    this.presence = {};
    this.memberGroups = {};
    this.groupNameById = {};
    this.presenceEventsReceived = 0;
    this.lastSweepAt = null;
    this.isSweeping = false;
    this.isFetchingProfiles = false;
    saveJSON(PRESENCE_FILE, this.presence);
    this.emit('presence', []);
    this.emit('stats', this.getStats());
  }

  async stop() {
    this.shouldReconnect = false;
    this.clearTimers();
    if (this.sock) {
      try {
        this.sock.end(new Error('Stopped by user'));
      } catch {}
      this.sock = null;
    }
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.qrCount = 0;
    this.resetOnlineStates({ persist: true, emit: true });
    this.setStatus('disconnected');
    this.log('info', 'Bot stopped by user. Online statuses reset to 0.');
  }

  async logout() {
    this.shouldReconnect = false;
    this.clearTimers();
    if (this.sock) {
      try {
        await this.sock.logout();
      } catch {}
      try {
        this.sock.end(new Error('Logged out by user'));
      } catch {}
      this.sock = null;
    }
    try {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    } catch {}
    this.user = null;
    this.qrDataUrl = null;
    this.pairingCode = null;
    this.qrCount = 0;
    this.groups = [];
    this.clearPresenceData();
    this.setStatus('logged_out');
    this.emit('groups', this.groups);
    this.emit('stats', this.getStats());
    this.log('info', 'Logged out, cleared session files, and reset presence & groups to 0.');
  }

  async refreshGroups() {
    if (!this.sock || this.status !== 'connected') {
      this.log('warn', 'Cannot refresh groups while disconnected.');
      return [];
    }
    try {
      const participating = await this.sock.groupFetchAllParticipating();
      const disabledSet = new Set(this.config.disabledGroups || []);
      let newlyAdded = 0;

      this.groups = Object.values(participating)
        .map((g) => {
          newlyAdded += this.registerGroupMembers(
            g.id,
            g.subject || 'Unnamed Group',
            g.participants || []
          );
          return {
            id: g.id,
            subject: g.subject || 'Unnamed Group',
            participantsCount: Array.isArray(g.participants) ? g.participants.length : 0,
            postsToday: this.getCount(g.id),
            dailyCap: this.config.dailyCapPerGroup,
            enabled: !disabledSet.has(g.id),
          };
        })
        .sort((a, b) => a.subject.localeCompare(b.subject));

      if (newlyAdded > 0) saveJSON(PRESENCE_FILE, this.presence);
      this.emit('groups', this.groups);
      this.emit('presence', this.getPresenceList());
      this.emit('stats', this.getStats());
      this.log(
        'info',
        `Loaded ${this.groups.length} WhatsApp group(s)${
          newlyAdded > 0 ? ` and pre-loaded ${newlyAdded} member(s) into Presence Tracker` : ''
        }.`
      );
      return this.groups;
    } catch (e) {
      this.log('error', `Failed to fetch groups: ${e.message}`);
      return [];
    }
  }

  scheduleJobs() {
    this.clearTimers();
    if (this.status !== 'connected') return;

    if (this.config.postToGroups) {
      const enabledGroups = this.groups.filter((g) => g.enabled);
      const intervalMs = Math.max(1, Number(this.config.groupIntervalMinutes)) * 60 * 1000;

      enabledGroups.forEach((group, index) => {
        const startTimeout = setTimeout(() => {
          const intervalHandle = setInterval(async () => {
            if (this.status !== 'connected') return;
            if (!this.config.postToGroups) return;
            if (!this.withinActiveHours()) return;
            if (this.getCount(group.id) >= this.config.dailyCapPerGroup) return;

            const delayMs = randInt(Number(this.config.jitterSeconds) || 0) * 1000;
            await sleep(delayMs);

            if (this.status !== 'connected' || !this.config.postToGroups) return;
            try {
              await this.sendAd(group.id, `group "${group.subject}"`, { isGroup: true });
              const count = this.bumpCounter(group.id);
              this.updateGroupPostCount(group.id, count);
            } catch (e) {
              this.log('error', `Post failed in "${group.subject}": ${e.message}`);
            }
          }, intervalMs);
          this.groupTimers.push(intervalHandle);
        }, index * 15000);
        this.groupTimers.push(startTimeout);
      });

      this.log(
        'info',
        `Mode A active: posting to ${enabledGroups.length} group(s) every ${this.config.groupIntervalMinutes} min.`
      );
    } else {
      this.log('info', 'Mode A (group posting) is OFF.');
    }

    if (this.config.trackPresence) {
      const pollMs = Math.max(1, Number(this.config.presencePollMinutes)) * 60 * 1000;
      this.presenceTimer = setInterval(() => {
        this.runPresenceSweep();
      }, pollMs);
      this.log(
        'info',
        `Mode B active: presence sweep every ${this.config.presencePollMinutes} min.`
      );
    } else {
      this.log('info', 'Mode B (presence tracking) is OFF.');
    }

    // Time-based Scheduler (delinked while FEATURE_FLAGS.enableScheduler is false)
    if (FEATURE_FLAGS.enableScheduler) {
      this.scheduleTimer = setInterval(() => {
        this.checkDueSchedules();
      }, 30000);
      const activeSchedules = (this.config.schedules || []).filter((s) => s.enabled).length;
      if (activeSchedules > 0) {
        this.log('info', `Scheduler active: ${activeSchedules} enabled schedule(s).`);
      }
    }
  }

  updateGroupPostCount(jid, count) {
    this.groups = this.groups.map((g) => (g.id === jid ? { ...g, postsToday: count } : g));
    this.emit('groups', this.groups);
  }

  async sendAdToGroup(jid) {
    if (this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    const group = this.groups.find((g) => g.id === jid);
    const label = group ? `group "${group.subject}"` : jid;
    await this.sendAd(jid, label, { isGroup: true });
    const count = this.bumpCounter(jid);
    this.updateGroupPostCount(jid, count);
    return { jid, postsToday: count };
  }

  async sendAdToAllGroups() {
    if (this.status !== 'connected') {
      throw new Error('WhatsApp is not connected.');
    }
    const eligible = this.groups.filter((g) => g.enabled);
    if (!eligible.length) throw new Error('No enabled groups to post to.');

    const batchLimit = Math.max(1, Number(this.config.groupMaxBatchSize) || 5);
    const gapMs = Math.max(1, Number(this.config.groupSendGapSeconds) || 15) * 1000;
    const targets = eligible.slice(0, batchLimit);
    if (eligible.length > targets.length) {
      this.log(
        'info',
        `Mode A batch threshold applied: posting to ${targets.length} of ${eligible.length} enabled group(s) (${Math.round(gapMs / 1000)}s gap).`
      );
    }

    let sent = 0;
    let failed = 0;
    for (let i = 0; i < targets.length; i += 1) {
      const g = targets[i];
      try {
        await this.sendAdToGroup(g.id);
        sent += 1;
      } catch (e) {
        failed += 1;
        this.log('error', `Manual post failed in "${g.subject}": ${e.message}`);
      }
      if (i < targets.length - 1) {
        await sleep(gapMs);
      }
    }
    return { sent, failed, total: targets.length, eligibleTotal: eligible.length };
  }

  async runPresenceSweep() {
    if (this.status !== 'connected' || !this.sock) {
      this.log('warn', 'Cannot run presence sweep while disconnected.');
      return;
    }
    if (this.isSweeping) {
      this.log('warn', 'Presence sweep is already running.');
      return;
    }
    this.isSweeping = true;
    this.emit('status', this.getStatusPayload());
    let subscribedTotal = 0;

    try {
      try {
        await this.sock.sendPresenceUpdate('available');
      } catch {}
      const batchSize = Math.max(1, Number(this.config.presenceSubscribeBatch) || 25);
      const uniqueTargets = new Set();

      for (const group of this.groups) {
        if (this.status !== 'connected' || !this.sock) break;
        try {
          const meta = await this.sock.groupMetadata(group.id);
          this.registerGroupMembers(group.id, group.subject, meta.participants || []);
          try {
            await this.sock.presenceSubscribe(group.id);
          } catch {}
          for (const p of meta.participants || []) {
            const info = this.normalizeParticipant(p);
            if (info) uniqueTargets.add(info.userId);
          }
        } catch (e) {
          this.log('error', `Presence metadata fetch failed for "${group.subject}": ${e.message}`);
        }
      }

      saveJSON(PRESENCE_FILE, this.presence);
      this.emit('presence', this.getPresenceList());
      this.emit('stats', this.getStats());

      const targets = Array.from(uniqueTargets);
      for (let i = 0; i < targets.length; i += 1) {
        if (this.status !== 'connected' || !this.sock) break;
        try {
          await this.sock.presenceSubscribe(targets[i]);
          subscribedTotal += 1;
        } catch {}
        if ((i + 1) % batchSize === 0) {
          await sleep(1000);
        }
      }

      this.lastSweepAt = new Date().toISOString();
      this.log(
        'success',
        `Presence sweep completed for ${this.groups.length} group(s) (${subscribedTotal} subscriptions).`
      );
    } finally {
      this.isSweeping = false;
      this.emit('status', this.getStatusPayload());
    }
  }

  setGroupEnabled(jid, enabled) {
    const disabledSet = new Set(this.config.disabledGroups || []);
    if (enabled) disabledSet.delete(jid);
    else disabledSet.add(jid);
    this.config.disabledGroups = Array.from(disabledSet);
    saveJSON(CONFIG_FILE, this.config);

    this.groups = this.groups.map((g) => (g.id === jid ? { ...g, enabled: Boolean(enabled) } : g));
    this.emit('groups', this.groups);
    this.emit('stats', this.getStats());
    this.emit('config', this.config);

    if (this.status === 'connected') this.scheduleJobs();
    const g = this.groups.find((x) => x.id === jid);
    this.log('info', `${enabled ? 'Enabled' : 'Disabled'} auto-posting for "${g?.subject || jid}".`);
  }

  updateConfig(partial) {
    if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
      throw new Error('Invalid config payload.');
    }
    // Whitelist allowed keys only to prevent prototype pollution / unexpected writes
    const safePartial = {};
    for (const [key, value] of Object.entries(partial)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      safePartial[key] = value;
    }

    const next = {
      ...this.config,
      ...safePartial,
      activeHours: {
        ...this.config.activeHours,
        ...(safePartial.activeHours && typeof safePartial.activeHours === 'object'
          ? {
              start: safePartial.activeHours.start ?? this.config.activeHours.start,
              end: safePartial.activeHours.end ?? this.config.activeHours.end,
            }
          : {}),
      },
    };

    if (safePartial.adImagePath !== undefined) {
      next.adImagePath = sanitizeImagePath(safePartial.adImagePath);
    }
    if (Array.isArray(safePartial.adTemplates)) {
      next.adTemplates = safePartial.adTemplates
        .filter((t) => t && typeof t === 'object')
        .map((t, i) => ({
          id: typeof t.id === 'string' && t.id.trim() ? t.id.trim() : `tpl-${Date.now()}-${i}`,
          name: String(t.name || `Template ${i + 1}`).trim(),
          text: String(t.text || ''),
          imagePath: sanitizeImagePath(t.imagePath),
          linkUrl: sanitizeLinkUrl(t.linkUrl),
          enabled: t.enabled !== false,
        }));
    }
    if (safePartial.rotateMode !== undefined) {
      next.rotateMode = safePartial.rotateMode === 'random' ? 'random' : 'round-robin';
    }
    if (Array.isArray(safePartial.disabledGroups)) {
      next.disabledGroups = safePartial.disabledGroups.filter(
        (g) => typeof g === 'string' && g.endsWith('@g.us')
      );
    }

    const numClamp = (key, min, max = Infinity, fallback = min) => {
      if (next[key] !== undefined) {
        const n = Number(next[key]);
        next[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
      }
    };
    numClamp('groupIntervalMinutes', 1, 10080, 60);
    numClamp('jitterSeconds', 0, 600, 45);
    numClamp('dailyCapPerGroup', 1, 500, 20);
    numClamp('groupMaxBatchSize', 1, 100, 5);
    numClamp('groupSendGapSeconds', 1, 600, 15);
    numClamp('dmCooldownMinutes', 1, 10080, 120);
    numClamp('presencePollMinutes', 1, 1440, 5);
    numClamp('presenceSubscribeBatch', 1, 100, 25);
    numClamp('maxDMsPerDay', 1, 2000, 200);
    numClamp('dmSendGapSeconds', 1, 600, 25);
    numClamp('dmMaxBatchSize', 1, 500, 20);
    numClamp('customBatchSize', 1, 500, 20);
    numClamp('customSendGapSeconds', 1, 600, 25);
    numClamp('autoReplyCooldownMinutes', 1, 1440, 60);
    numClamp('maxQrCount', 1, 20, 5);
    numClamp('pinDurationSeconds', 86400, 2592000, 86400);
    if (next.activeHours) {
      next.activeHours.start = Math.min(23, Math.max(0, Number(next.activeHours.start) || 0));
      next.activeHours.end = Math.min(24, Math.max(1, Number(next.activeHours.end) || 24));
    }

    // Keep first template synced if legacy adText changed directly
    if (safePartial.adText !== undefined && !safePartial.adTemplates && next.adTemplates?.length) {
      next.adTemplates[0] = { ...next.adTemplates[0], text: String(safePartial.adText) };
    }

    this.config = next;
    saveJSON(CONFIG_FILE, this.config);

    this.groups = this.groups.map((g) => ({ ...g, dailyCap: this.config.dailyCapPerGroup }));
    this.emit('config', this.config);
    this.emit('groups', this.groups);
    this.emit('stats', this.getStats());

    if (this.status === 'connected') this.scheduleJobs();
    this.log('success', 'Settings saved and applied.');
    return this.config;
  }

  setAdImage(relativePath, templateId = null) {
    const safePath = sanitizeImagePath(relativePath);
    const list = this.config.adTemplates || [];
    const target = templateId ? list.find((t) => t.id === templateId) : list[0];
    if (target) {
      this.updateTemplate(target.id, { imagePath: safePath });
      return;
    }
    if (this.config.adImagePath) {
      this.safeDeleteFile(this.config.adImagePath);
    }
    this.config.adImagePath = safePath;
    saveJSON(CONFIG_FILE, this.config);
    this.emit('config', this.config);
    this.log('success', safePath ? `Ad image updated: ${safePath}` : 'Ad image removed.');
  }

  clearLogs() {
    this.logs = [];
    this.emit('logsCleared');
  }
}

module.exports = WhatsAppBotManager;

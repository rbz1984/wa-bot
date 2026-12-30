const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const multer = require('multer');
const XLSX = require('xlsx');
const WhatsAppBotManager = require('./bot');

const PORT = Number(process.env.PORT) || 3000;
const HOST =
  process.env.HOST ||
  (process.env.RENDER || process.env.RAILWAY_ENVIRONMENT || process.env.FLY_APP_NAME
    ? '0.0.0.0'
    : '127.0.0.1');
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'admin';
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || '';
const PUBLIC_ORIGIN = (
  process.env.PUBLIC_ORIGIN ||
  process.env.RENDER_EXTERNAL_URL ||
  ''
).trim().replace(/\/+$/, '');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAuthorizedHeader(authHeader) {
  if (!DASHBOARD_PASS) return true; // Auth disabled when DASHBOARD_PASS is not set
  if (!authHeader || typeof authHeader !== 'string' || !authHeader.startsWith('Basic ')) {
    return false;
  }
  try {
    const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep === -1) return false;
    const user = decoded.slice(0, sep);
    const pass = decoded.slice(sep + 1);
    return safeEqual(user, DASHBOARD_USER) && safeEqual(pass, DASHBOARD_PASS);
  } catch {
    return false;
  }
}

function isAllowedOrigin(origin, req = null) {
  if (!origin) return true; // same-origin / non-browser CLI clients
  try {
    const cleanOrigin = origin.trim().replace(/\/+$/, '');
    if (PUBLIC_ORIGIN && cleanOrigin === PUBLIC_ORIGIN) return true;
    const url = new URL(origin);
    // Allow exact same-origin host (works automatically on Render / Railway / custom domains)
    const reqHost = req?.headers?.['x-forwarded-host'] || req?.headers?.host;
    if (reqHost && url.host === String(reqHost).split(',')[0].trim()) return true;
    const allowedHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
    return allowedHosts.has(url.hostname) && String(url.port || (url.protocol === 'https:' ? '443' : '80')) === String(PORT);
  } catch {
    return false;
  }
}

const app = express();
app.disable('x-powered-by');
const server = http.createServer(app);
const io = new Server(server, {
  allowRequest: (req, callback) => {
    if (!isAllowedOrigin(req.headers.origin, req)) {
      return callback('Forbidden origin', false);
    }
    if (!isAuthorizedHeader(req.headers.authorization)) {
      return callback('Unauthorized', false);
    }
    return callback(null, true);
  },
});
const bot = new WhatsAppBotManager();

// Optional Basic Auth when DASHBOARD_PASS is configured
app.use((req, res, next) => {
  if (!DASHBOARD_PASS) return next();
  if (isAuthorizedHeader(req.headers.authorization)) return next();
  res.setHeader('WWW-Authenticate', 'Basic realm="WA Ad Bot Dashboard"');
  return res.status(401).send('Authentication required.');
});

// Security headers
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:"
  );
  next();
});

// Reject cross-origin state-changing API requests (CSRF mitigation)
app.use('/api', (req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, req)) {
      return res.status(403).json({ ok: false, error: 'Cross-origin request blocked.' });
    }
  }
  next();
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/uploads', express.static(UPLOADS_DIR));

// File upload config for ad images
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.jpg';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.jpg';
    cb(null, `ad-${Date.now()}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype && file.mimetype.startsWith('image/')) return cb(null, true);
    cb(new Error('Only image files are allowed.'));
  },
});

// Memory upload config for Excel / CSV contact imports (5MB max)
const contactUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (['.xlsx', '.xls', '.csv'].includes(ext)) return cb(null, true);
    cb(new Error('Only .xlsx, .xls, or .csv files are allowed.'));
  },
});

// Relay bot events to all connected browser clients
bot.on('status', (payload) => io.emit('status', payload));
bot.on('config', (config) => io.emit('config', config));
bot.on('stats', (stats) => io.emit('stats', stats));
bot.on('groups', (groups) => io.emit('groups', groups));
bot.on('presence', (presence) => io.emit('presence', presence));
bot.on('customContacts', (list) => io.emit('customContacts', list));
bot.on('memberOnline', (payload) => io.emit('memberOnline', payload));
bot.on('leads', (leads) => io.emit('leads', leads));
bot.on('optOuts', (optOuts) => io.emit('optOuts', optOuts));
bot.on('log', (entry) => io.emit('log', entry));
bot.on('logsCleared', () => io.emit('logsCleared'));

io.on('connection', (socket) => {
  socket.emit('snapshot', bot.getSnapshot());
});

// ---------- API Routes ----------
app.get('/api/snapshot', (_req, res) => {
  res.json(bot.getSnapshot());
});

app.post('/api/bot/start', async (req, res) => {
  try {
    await bot.start({ pairPhone: req.body?.pairPhone || null });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/stop', async (_req, res) => {
  try {
    await bot.stop();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/logout', async (_req, res) => {
  try {
    await bot.logout();
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.post('/api/bot/pair', async (req, res) => {
  try {
    const result = await bot.requestPairingCode(req.body?.phone);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.put('/api/config', (req, res) => {
  try {
    const updated = bot.updateConfig(req.body || {});
    res.json({ ok: true, config: updated });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/ad/image', (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) {
      return res.status(400).json({ ok: false, error: err.message });
    }
    if (!req.file) {
      return res.status(400).json({ ok: false, error: 'No image file provided.' });
    }
    const relPath = `uploads/${req.file.filename}`;
    const templateId = req.query.templateId || req.body?.templateId || null;
    bot.setAdImage(relPath, templateId);
    res.json({ ok: true, adImagePath: relPath, templateId });
  });
});

app.delete('/api/ad/image', (req, res) => {
  const templateId = req.query.templateId || null;
  bot.setAdImage(null, templateId);
  res.json({ ok: true });
});

// Ad templates CRUD
app.post('/api/templates', (req, res) => {
  try {
    const tpl = bot.addTemplate(req.body || {});
    res.json({ ok: true, template: tpl });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.put('/api/templates/:id', (req, res) => {
  try {
    const tpl = bot.updateTemplate(req.params.id, req.body || {});
    res.json({ ok: true, template: tpl });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/templates/:id', (req, res) => {
  try {
    bot.deleteTemplate(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Scheduler CRUD & Run
app.post('/api/schedules', (req, res) => {
  try {
    const schedule = bot.addSchedule(req.body || {});
    res.json({ ok: true, schedule });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.put('/api/schedules/:id', (req, res) => {
  try {
    const schedule = bot.updateSchedule(req.params.id, req.body || {});
    res.json({ ok: true, schedule });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/schedules/:id', (req, res) => {
  try {
    bot.deleteSchedule(req.params.id);
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/schedules/:id/run', async (req, res) => {
  try {
    const result = await bot.runScheduleNow(req.params.id);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/groups/refresh', async (_req, res) => {
  try {
    const groups = await bot.refreshGroups();
    res.json({ ok: true, groups });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.patch('/api/groups/:jid/toggle', (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    bot.setGroupEnabled(jid, Boolean(req.body?.enabled));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/groups/:jid/send', async (req, res) => {
  try {
    const jid = decodeURIComponent(req.params.jid);
    const result = await bot.sendAdToGroup(jid);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/groups/send-all', async (_req, res) => {
  try {
    const result = await bot.sendAdToAllGroups();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/presence/sweep', async (_req, res) => {
  try {
    if (bot.status !== 'connected') {
      return res.status(400).json({ ok: false, error: 'WhatsApp is not connected.' });
    }
    bot.runPresenceSweep().catch((e) => bot.log('error', `Sweep error: ${e.message}`));
    res.json({ ok: true, message: 'Presence sweep started.' });
  } catch (e) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

app.get('/api/presence/export', (req, res) => {
  const groupId = req.query.groupId || 'all';
  const status = req.query.status || 'all';
  const csv = bot.exportPresenceCSV({ groupId, status });
  const filename = `wa-members-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${csv}`);
});

app.post('/api/presence/fetch-business', async (req, res) => {
  try {
    if (bot.status !== 'connected') {
      return res.status(400).json({ ok: false, error: 'WhatsApp is not connected.' });
    }
    const limit = Number(req.body?.limit) || 50;
    const groupId = req.body?.groupId || 'all';
    bot.fetchBusinessProfiles({ limit, groupId }).catch((e) => {
      bot.log('error', `Business lookup error: ${e.message}`);
    });
    res.json({ ok: true, message: `Checking up to ${limit} member(s) for WhatsApp Business profiles...` });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

// Leads routes
app.patch('/api/leads/:id', (req, res) => {
  try {
    const lead = bot.updateLeadStatus(req.params.id, req.body?.status);
    res.json({ ok: true, lead });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/leads/:id', (req, res) => {
  bot.deleteLead(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/leads', (_req, res) => {
  bot.clearLeads();
  res.json({ ok: true });
});

// Custom Contacts CRUD, Import & Send
app.post('/api/custom/contacts', (req, res) => {
  try {
    const result = bot.addCustomContact(req.body || {});
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/custom/import', (req, res) => {
  contactUpload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ ok: false, error: err.message });
    if (!req.file) return res.status(400).json({ ok: false, error: 'No Excel or CSV file provided.' });
    try {
      const wb = XLSX.read(req.file.buffer, {
        type: 'buffer',
        cellFormula: false,
        cellHTML: false,
        cellDates: false,
      });
      const sheetName = wb.SheetNames[0];
      if (!sheetName) return res.status(400).json({ ok: false, error: 'File contains no sheets.' });
      const sheet = wb.Sheets[sheetName];
      const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
      const result = bot.importCustomContactsFromRows(rows.length ? rows : XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false }));
      res.json({ ok: true, ...result });
    } catch (e) {
      res.status(400).json({ ok: false, error: `Failed to parse file: ${e.message}` });
    }
  });
});

app.patch('/api/custom/contacts/toggle-all', (req, res) => {
  bot.toggleAllCustomContacts(Boolean(req.body?.enabled));
  res.json({ ok: true });
});

app.patch('/api/custom/contacts/:id/toggle', (req, res) => {
  try {
    bot.toggleCustomContact(req.params.id, Boolean(req.body?.enabled));
    res.json({ ok: true });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/custom/contacts/:id', (req, res) => {
  bot.deleteCustomContact(req.params.id);
  res.json({ ok: true });
});

app.delete('/api/custom/contacts', (_req, res) => {
  bot.clearCustomContacts();
  res.json({ ok: true });
});

app.post('/api/custom/contacts/:id/send', async (req, res) => {
  try {
    const result = await bot.sendAdToCustomContact(req.params.id);
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/custom/send-all', async (_req, res) => {
  try {
    const result = await bot.sendAdToSelectedCustomContacts();
    res.json({ ok: true, ...result });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.post('/api/custom/presence/sweep', async (_req, res) => {
  try {
    if (bot.status !== 'connected') {
      return res.status(400).json({ ok: false, error: 'WhatsApp is not connected.' });
    }
    bot.runCustomPresenceSweep().catch((e) => bot.log('error', `Custom sweep error: ${e.message}`));
    res.json({ ok: true, message: 'Custom contacts presence sweep started.' });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.get('/api/custom/presence/export', (req, res) => {
  const status = req.query.status || 'all';
  const csv = bot.exportCustomPresenceCSV({ status });
  const filename = `wa-custom-contacts-${new Date().toISOString().slice(0, 10)}.csv`;
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(`\uFEFF${csv}`);
});

// Opt-Out routes
app.post('/api/optouts', (req, res) => {
  try {
    const entry = bot.addOptOut(req.body?.phone || req.body?.userId, req.body?.reason || 'manual');
    res.json({ ok: true, entry });
  } catch (e) {
    res.status(400).json({ ok: false, error: e.message });
  }
});

app.delete('/api/optouts/:userId', (req, res) => {
  bot.removeOptOut(decodeURIComponent(req.params.userId));
  res.json({ ok: true });
});

app.post('/api/stats/reset', (_req, res) => {
  bot.resetDailyCounters();
  res.json({ ok: true });
});

app.delete('/api/logs', (_req, res) => {
  bot.clearLogs();
  res.json({ ok: true });
});

// Fallback to SPA index
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

server.listen(PORT, HOST, () => {
  console.log(`\n  WhatsApp Ad Bot Dashboard running at: http://${HOST}:${PORT}\n`);
  // Auto-connect on startup only if auth session already exists
  if (fs.existsSync(path.join(__dirname, 'wa-auth', 'creds.json'))) {
    bot.log('info', 'Existing WhatsApp session detected. Auto-connecting...');
    bot.start().catch((e) => bot.log('error', `Auto-connect failed: ${e.message}`));
  }
});

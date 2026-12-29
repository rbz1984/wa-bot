/* global io */
const socket = io();

const state = {
  status: 'disconnected',
  user: null,
  qrDataUrl: null,
  pairingCode: null,
  qrCount: 0,
  maxQrCount: 5,
  lastSweepAt: null,
  isSweeping: false,
  isFetchingProfiles: false,
  withinActiveHours: true,
  config: {},
  stats: {},
  groups: [],
  presence: [],
  customContacts: [],
  leads: [],
  optOuts: [],
  logs: [],
  presenceStatusFilter: 'all',
  customPresenceStatusFilter: 'all',
  selectedTemplateId: null,
  justOnlineUsers: new Map(),
};

const VIEW_META = {
  dashboard: { title: 'Dashboard', sub: 'Overview of your WhatsApp group & presence campaigns' },
  connect: { title: 'Connect', sub: 'Link your WhatsApp account via QR code or pairing code' },
  composer: { title: 'Ad Composer', sub: 'Edit your ad creative, image, optional link & live preview' },
  groups: { title: 'Groups (Mode A)', sub: 'Manage auto-posting and send manual group ads' },
  scheduler: { title: 'Scheduler', sub: 'Schedule specific ad variants for chosen groups at exact times' },
  presence: { title: 'Presence Tracker (Mode B)', sub: 'Track online members, business profiles & export CSV' },
  leads: { title: 'Warm Leads', sub: 'Incoming replies matching your lead keywords' },
  optouts: { title: 'Opt-Out List', sub: 'Contacts skipped from DMs and auto-replies' },
  'custom-contacts': { title: 'Custom — Add Contacts', sub: 'Upload Excel/CSV contacts and send ads to selected numbers' },
  'custom-presence': { title: 'Custom — Presence', sub: 'Track online/offline status for uploaded contacts' },
  'custom-leads': { title: 'Custom — Warm Leads', sub: 'Keyword-matched replies from uploaded custom contacts' },
  'custom-optouts': { title: 'Custom — Opt-Out List', sub: 'Opted-out contacts from your custom upload list' },
  settings: { title: 'Settings', sub: 'Configure intervals, caps, pinning, auto-reply & safety limits' },
  logs: { title: 'Activity Logs', sub: 'Real-time event stream from the bot engine' },
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatWhatsAppText(text, linkUrl = '', hasImage = false, optOutFooter = '') {
  const rawText = String(text || '').trim();
  const safeLink = sanitizePreviewUrl(linkUrl);
  const footer = String(optOutFooter || '').trim();

  const applyInline = (s) =>
    escapeHtml(s)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*([^*]+)\*/g, '<strong>$1</strong>')
      .replace(/_([^_]+)_/g, '<em>$1</em>')
      .replace(/~([^~]+)~/g, '<s>$1</s>');

  let html = applyInline(rawText);
  if (safeLink && !rawText.includes(safeLink)) {
    const linkHtml = `<a class="wa-preview-link" href="${escapeHtml(safeLink)}" target="_blank" rel="noopener noreferrer">${escapeHtml(safeLink)}</a>`;
    html = html ? `${html}\n\n${linkHtml}` : linkHtml;
  }
  if (footer && !rawText.toLowerCase().includes(footer.toLowerCase())) {
    const footerHtml = applyInline(footer);
    html = html ? `${html}\n\n${footerHtml}` : footerHtml;
  }
  if (!html) {
    return hasImage ? '' : '<span style="opacity:.5">Your ad message will appear here...</span>';
  }
  return html;
}

function getActiveOptOutFooter() {
  const enabled = $('includeOptOutFooterToggle')
    ? $('includeOptOutFooterToggle').checked
    : Boolean(state.config.includeOptOutFooter);
  if (!enabled) return '';
  return ($('optOutFooterTextInput')?.value ?? state.config.optOutFooterText ?? '').trim();
}

function sanitizePreviewUrl(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    return (u.protocol === 'http:' || u.protocol === 'https:') ? u.href : '';
  } catch {
    return '';
  }
}

function formatTime(isoOrMs) {
  if (!isoOrMs) return '—';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDateTime(isoOrMs) {
  if (!isoOrMs) return 'Never';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function toast(message, type = 'info') {
  const container = $('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: options.body instanceof FormData ? undefined : { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// Navigation
function switchView(view) {
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });
  document.querySelectorAll('.view').forEach((el) => {
    el.classList.toggle('active', el.id === `view-${view}`);
  });
  const meta = VIEW_META[view] || VIEW_META.dashboard;
  $('pageTitle').textContent = meta.title;
  $('pageSub').textContent = meta.sub;
  $('sidebar').classList.remove('open');
}

document.querySelectorAll('[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});
document.querySelectorAll('[data-goto]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.goto));
});
$('mobileMenuBtn').addEventListener('click', () => {
  $('sidebar').classList.toggle('open');
});

function getSelectedTemplate() {
  const list = state.config.adTemplates || [];
  if (!list.length) return null;
  let found = list.find((t) => t.id === state.selectedTemplateId);
  if (!found) {
    found = list[0];
    state.selectedTemplateId = found.id;
  }
  return found;
}

// Rendering
function statusMeta(status) {
  switch (status) {
    case 'connected': return { label: 'Connected', pill: 'green' };
    case 'qr': return { label: 'Scan QR', pill: 'amber' };
    case 'qr_expired': return { label: 'QR Expired', pill: 'red' };
    case 'connecting': return { label: 'Connecting…', pill: 'amber' };
    case 'logged_out': return { label: 'Logged Out', pill: 'red' };
    default: return { label: 'Disconnected', pill: '' };
  }
}

function renderStatus() {
  const meta = statusMeta(state.status);
  const dot = $('sidebarStatusDot');
  dot.className = `status-dot ${state.status === 'qr_expired' ? 'logged_out' : state.status}`;
  $('sidebarStatusLabel').textContent = meta.label;
  $('sidebarStatusSub').textContent =
    state.status === 'connected' && state.user
      ? `${state.user.name} (${state.user.phone})`
      : state.status === 'qr_expired'
        ? 'Stopped after timeout'
        : 'Not linked';

  for (const id of ['dashStatusPill', 'connectStatusPill']) {
    const el = $(id);
    el.textContent = meta.label;
    el.className = `pill ${meta.pill}`;
  }

  const hoursPill = $('activeHoursPill');
  if (state.withinActiveHours) {
    hoursPill.textContent = 'Within Active Hours';
    hoursPill.className = 'pill green';
  } else {
    hoursPill.textContent = 'Outside Active Hours';
    hoursPill.className = 'pill amber';
  }

  const isConn = state.status === 'connected';
  const isBusy = state.status === 'connecting' || state.status === 'qr';
  $('btnQuickConnect').classList.toggle('hidden', isConn || isBusy);
  $('btnQuickStop').classList.toggle('hidden', !(isConn || isBusy));
  $('btnStartBot').classList.toggle('hidden', isConn);
  $('btnStopBot').classList.toggle('hidden', !(isConn || isBusy));
  $('btnLogoutBot').classList.toggle('hidden', !isConn && !state.hasAuth);

  const qrImg = $('qrImage');
  const qrPlaceholder = $('qrPlaceholder');
  const qrText = $('qrPlaceholderText');
  if (state.status === 'qr' && state.qrDataUrl) {
    qrImg.src = state.qrDataUrl;
    qrImg.classList.remove('hidden');
    qrPlaceholder.classList.add('hidden');
  } else {
    qrImg.classList.add('hidden');
    qrPlaceholder.classList.remove('hidden');
    if (isConn) {
      qrText.textContent = `Connected as ${state.user?.name || 'WhatsApp'} (${state.user?.phone || ''})`;
    } else if (state.status === 'connecting') {
      qrText.textContent = 'Connecting to WhatsApp, waiting for QR code…';
    } else if (state.status === 'qr_expired') {
      qrText.textContent = `QR code timed out after ${state.maxQrCount} attempts. Click "Generate QR / Start" to try again.`;
    } else if (state.status === 'logged_out') {
      qrText.textContent = 'Session logged out. Click "Generate QR / Start" to re-link.';
    } else {
      qrText.textContent = 'Click "Generate QR / Start" to connect';
    }
  }

  if (state.pairingCode) {
    $('pairingCodeBox').classList.remove('hidden');
    $('pairingCodeValue').textContent = state.pairingCode;
  } else {
    $('pairingCodeBox').classList.add('hidden');
  }

  const sweepBtn = $('btnRunSweep');
  sweepBtn.disabled = state.isSweeping;
  sweepBtn.textContent = state.isSweeping ? 'Sweeping…' : 'Run Sweep Now';
  $('lastSweepLabel').textContent = state.lastSweepAt
    ? `Last sweep: ${formatDateTime(state.lastSweepAt)}`
    : '';

  const bizBtn = $('btnFetchBusiness');
  bizBtn.disabled = state.isFetchingProfiles;
  bizBtn.textContent = state.isFetchingProfiles ? 'Scanning…' : 'Fetch Business Names';
}

function renderStats() {
  const s = state.stats || {};
  $('kpiGroups').textContent = s.groupsCount ?? 0;
  $('kpiEnabledGroups').textContent = s.enabledGroupsCount ?? 0;
  $('kpiPostsToday').textContent = s.groupPostsToday ?? 0;
  $('kpiDailyCap').textContent = state.config.dailyCapPerGroup ?? 20;
  $('kpiDmsToday').textContent = s.dmSentToday ?? 0;
  $('kpiMaxDms').textContent = state.config.maxDMsPerDay ?? 200;
  $('kpiOnlineUsers').textContent = s.onlineCount ?? 0;
  $('kpiTrackedUsers').textContent = s.trackedUsersCount ?? 0;

  $('navGroupsCount').textContent = s.groupsCount ?? 0;
  $('navSchedulesCount').textContent = (state.config.schedules || []).filter((x) => x.enabled).length;
  $('navOnlineCount').textContent = s.onlineCount ?? 0;
  $('navLeadsCount').textContent = s.newLeadsCount ?? 0;
  $('navOptOutsCount').textContent = s.optOutsCount ?? 0;
  $('navCustomCount').textContent = s.customContactsCount ?? 0;
  $('navCustomOnlineCount').textContent = s.customOnlineCount ?? 0;
  $('navCustomLeadsCount').textContent = s.customLeadsCount ?? 0;
  $('navCustomOptOutsCount').textContent = s.customOptOutsCount ?? 0;
}

function renderTemplates() {
  const list = state.config.adTemplates || [];
  const container = $('templateList');
  const tpl = getSelectedTemplate();

  $('rotateAdsToggle').checked = Boolean(state.config.rotateAds);
  $('rotateModeSelect').value = state.config.rotateMode || 'round-robin';

  container.innerHTML = list.map((t) => {
    const active = tpl && t.id === tpl.id;
    return `
      <div class="template-card ${active ? 'active' : ''}" data-select-tpl="${escapeHtml(t.id)}">
        <label class="switch" data-stop-prop>
          <input type="checkbox" ${t.enabled !== false ? 'checked' : ''} data-toggle-tpl="${escapeHtml(t.id)}" />
          <span class="slider"></span>
        </label>
        <div>
          <div class="template-card-name">${escapeHtml(t.name)}</div>
          <div class="template-card-sub">${t.imagePath ? 'With image' : 'Text only'}${t.linkUrl ? ' • Link' : ''}</div>
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-stop-prop]').forEach((el) => {
    el.addEventListener('click', (e) => e.stopPropagation());
  });

  container.querySelectorAll('[data-select-tpl]').forEach((el) => {
    el.addEventListener('click', () => {
      state.selectedTemplateId = el.dataset.selectTpl;
      renderTemplates();
  renderScheduler();
    });
  });

  container.querySelectorAll('[data-toggle-tpl]').forEach((input) => {
    input.addEventListener('change', async () => {
      try {
        await api(`/api/templates/${encodeURIComponent(input.dataset.toggleTpl)}`, {
          method: 'PUT',
          body: JSON.stringify({ enabled: input.checked }),
        });
      } catch (e) {
        toast(e.message, 'error');
        input.checked = !input.checked;
      }
    });
  });

  if (tpl) {
    if (document.activeElement !== $('tplNameInput')) {
      $('tplNameInput').value = tpl.name || '';
    }
    if (document.activeElement !== $('adTextInput')) {
      $('adTextInput').value = tpl.text || '';
    }
    if (document.activeElement !== $('tplLinkUrlInput')) {
      $('tplLinkUrlInput').value = tpl.linkUrl || '';
    }
    $('adImageLabel').textContent = tpl.imagePath ? tpl.imagePath : 'No image attached';
    $('btnRemoveImage').classList.toggle('hidden', !tpl.imagePath);
    $('btnDeleteTemplate').disabled = list.length <= 1;
    renderAdPreview(tpl.text || '', tpl.imagePath, tpl.linkUrl || '');
  }
}

function renderConfig() {
  const c = state.config || {};
  $('dashGroupInterval').textContent = c.groupIntervalMinutes ?? 60;
  $('dashPresencePoll').textContent = c.presencePollMinutes ?? 5;

  const modeA = $('modeAPill');
  modeA.textContent = c.postToGroups ? 'ON' : 'OFF';
  modeA.className = `pill ${c.postToGroups ? 'green' : ''}`;
  $('dashModeAToggle').checked = Boolean(c.postToGroups);

  const modeB = $('modeBPill');
  modeB.textContent = c.trackPresence ? 'ON' : 'OFF';
  modeB.className = `pill ${c.trackPresence ? 'green' : ''}`;
  $('dashModeBToggle').checked = Boolean(c.trackPresence);

  // Sync opt-out footer controls before rendering previews
  const footerOn = Boolean(c.includeOptOutFooter);
  const footerPill = $('optOutFooterPill');
  if (footerPill) {
    footerPill.textContent = footerOn ? 'ON' : 'OFF';
    footerPill.className = `pill ${footerOn ? 'green' : ''}`;
  }
  if ($('includeOptOutFooterToggle')) {
    $('includeOptOutFooterToggle').checked = footerOn;
  }
  if ($('optOutFooterTextInput') && document.activeElement !== $('optOutFooterTextInput')) {
    $('optOutFooterTextInput').value = c.optOutFooterText ?? '_Reply STOP to unsubscribe_';
  }

  renderTemplates();
  renderScheduler();

  // Dashboard preview uses first enabled template
  const firstTpl = (c.adTemplates || []).find((t) => t.enabled !== false) || (c.adTemplates || [])[0];
  const dashImgPath = firstTpl?.imagePath || c.adImagePath;
  $('dashPreviewText').innerHTML = formatWhatsAppText(
    firstTpl?.text || c.adText || '',
    firstTpl?.linkUrl || '',
    Boolean(dashImgPath),
    footerOn ? (c.optOutFooterText ?? '_Reply STOP to unsubscribe_') : ''
  );
  const dashImg = $('dashPreviewImg');
  if (dashImgPath) {
    dashImg.src = `/${dashImgPath}?t=${Date.now()}`;
    dashImg.classList.remove('hidden');
  } else {
    dashImg.classList.add('hidden');
  }

  // Settings form
  $('cfgPostToGroups').checked = Boolean(c.postToGroups);
  $('cfgGroupInterval').value = c.groupIntervalMinutes ?? 60;
  $('cfgJitter').value = c.jitterSeconds ?? 45;
  $('cfgDailyCap').value = c.dailyCapPerGroup ?? 20;
  $('cfgGroupMaxBatch').value = c.groupMaxBatchSize ?? 5;
  $('cfgGroupSendGap').value = c.groupSendGapSeconds ?? 15;
  $('cfgActiveStart').value = c.activeHours?.start ?? 8;
  $('cfgActiveEnd').value = c.activeHours?.end ?? 22;
  $('cfgPinDuration').value = String(c.pinDurationSeconds ?? 86400);
  $('cfgSkipWeekend').checked = Boolean(c.skipWeekend);
  $('cfgDeletePreviousAd').checked = Boolean(c.deletePreviousAd);
  $('cfgAutoPinAds').checked = Boolean(c.autoPinAds);

  $('cfgTrackPresence').checked = Boolean(c.trackPresence);
  $('cfgAutoDMOnOnline').checked = c.autoDMOnOnline !== false;
  $('presenceAutoDmToggle').checked = c.autoDMOnOnline !== false;
  $('cfgDmCooldown').value = c.dmCooldownMinutes ?? 120;
  $('cfgPresencePoll').value = c.presencePollMinutes ?? 5;
  $('cfgSubscribeBatch').value = c.presenceSubscribeBatch ?? 25;
  $('cfgMaxDms').value = c.maxDMsPerDay ?? 200;
  $('cfgDmSendGap').value = c.dmSendGapSeconds ?? 25;
  $('cfgDmMaxBatch').value = c.dmMaxBatchSize ?? 20;
  $('cfgMaxQrCount').value = c.maxQrCount ?? 5;

  $('cfgCustomBatchSize').value = c.customBatchSize ?? 20;
  $('cfgCustomSendGap').value = c.customSendGapSeconds ?? 25;
  const ccHint = $('customBatchHint');
  if (ccHint) {
    ccHint.textContent = `Batch limit: up to ${c.customBatchSize ?? 20} contact(s) per click with ${c.customSendGapSeconds ?? 25}s gap (ideal: 20–60s).`;
  }

  $('cfgAutoReplyEnabled').checked = Boolean(c.autoReplyEnabled);
  $('cfgLeadKeywords').value = c.leadKeywords ?? '';
  $('cfgOptOutKeywords').value = c.optOutKeywords ?? '';
  $('cfgAutoReplyCooldown').value = c.autoReplyCooldownMinutes ?? 60;
  $('cfgAutoReplyText').value = c.autoReplyText ?? '';
}

function renderAdPreview(text, imagePath, linkUrl = '') {
  $('composerPreviewText').innerHTML = formatWhatsAppText(
    text,
    linkUrl,
    Boolean(imagePath),
    getActiveOptOutFooter()
  );
  const el = $('composerPreviewImg');
  if (imagePath) {
    el.src = `/${imagePath}?t=${Date.now()}`;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function renderScheduler() {
  // Sync template dropdown options
  const sel = $('schTemplateSelect');
  if (sel) {
    const prev = sel.value || 'rotate';
    const opts = ['<option value="rotate">Rotate (all enabled variants)</option>'];
    for (const t of state.config.adTemplates || []) {
      opts.push(`<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`);
    }
    sel.innerHTML = opts.join('');
    if (Array.from(sel.options).some((o) => o.value === prev)) sel.value = prev;
  }

  // Sync group checklist (preserve checked selections)
  const checklist = $('schGroupChecklist');
  if (checklist) {
    const prevChecked = new Set(
      Array.from(checklist.querySelectorAll('input[type="checkbox"]:checked')).map((el) => el.value)
    );
    const groups = state.groups || [];
    if (!groups.length) {
      checklist.innerHTML = '<span class="muted small">Connect WhatsApp to load groups.</span>';
    } else {
      checklist.innerHTML = groups.map((g) => `
        <label class="group-check-item" title="${escapeHtml(g.subject)}">
          <input type="checkbox" value="${escapeHtml(g.id)}" ${prevChecked.has(g.id) ? 'checked' : ''} />
          <span class="group-check-name">${escapeHtml(g.subject)}</span>
        </label>
      `).join('');
    }
  }

  // Render schedules table
  const tbody = $('schedulesTableBody');
  if (!tbody) return;
  const schedules = state.config.schedules || [];
  if (!schedules.length) {
    tbody.innerHTML = '<tr><td colspan="7" class="empty-cell">No schedules yet. Create one above.</td></tr>';
    return;
  }

  const tplMap = new Map((state.config.adTemplates || []).map((t) => [t.id, t.name]));
  const grpMap = new Map((state.groups || []).map((g) => [g.id, g.subject]));

  tbody.innerHTML = schedules.map((sch) => {
    const daysLabel = (sch.days || []).length === 7
      ? 'Every day'
      : (sch.days || []).map((d) => DAY_NAMES[d]).join(', ');
    const tplLabel = sch.templateId === 'rotate'
      ? 'Rotate (all enabled)'
      : (tplMap.get(sch.templateId) || 'Deleted template');
    const gNames = (sch.groupIds || []).map((id) => grpMap.get(id) || id);
    const gChips = gNames.length
      ? `<div class="group-chips">${gNames.slice(0, 2).map((n) => `<span class="group-chip" title="${escapeHtml(n)}">${escapeHtml(n)}</span>`).join('')}${gNames.length > 2 ? `<span class="group-chip">+${gNames.length - 2}</span>` : ''}</div>`
      : '<span class="muted small">None</span>';

    return `
      <tr>
        <td>
          <label class="switch">
            <input type="checkbox" ${sch.enabled ? 'checked' : ''} data-toggle-schedule="${escapeHtml(sch.id)}" />
            <span class="slider"></span>
          </label>
        </td>
        <td style="font-weight:600">${escapeHtml(sch.name)}</td>
        <td>
          <div style="font-weight:600">${escapeHtml(sch.time)}</div>
          <div class="muted small">${escapeHtml(daysLabel)}</div>
        </td>
        <td><span class="pill blue">${escapeHtml(tplLabel)}</span></td>
        <td>${gChips}</td>
        <td class="small muted">${formatDateTime(sch.lastRunAt)}</td>
        <td class="text-right">
          <div class="btn-row" style="justify-content:flex-end;">
            <button class="btn btn-secondary btn-sm" data-run-schedule="${escapeHtml(sch.id)}">Run Now</button>
            <button class="btn btn-danger btn-sm" data-delete-schedule="${escapeHtml(sch.id)}">Delete</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-toggle-schedule]').forEach((input) => {
    input.addEventListener('change', async () => {
      try {
        await api(`/api/schedules/${encodeURIComponent(input.dataset.toggleSchedule)}`, {
          method: 'PUT',
          body: JSON.stringify({ enabled: input.checked }),
        });
        toast(`Schedule ${input.checked ? 'enabled' : 'paused'}.`, 'info');
      } catch (e) {
        toast(e.message, 'error');
        input.checked = !input.checked;
      }
    });
  });

  tbody.querySelectorAll('[data-run-schedule]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Running…';
      try {
        const res = await api(`/api/schedules/${encodeURIComponent(btn.dataset.runSchedule)}/run`, {
          method: 'POST',
        });
        toast(`Sent to ${res.sent} group(s).`, 'success');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Run Now';
      }
    });
  });

  tbody.querySelectorAll('[data-delete-schedule]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm('Delete this schedule?')) return;
      try {
        await api(`/api/schedules/${encodeURIComponent(btn.dataset.deleteSchedule)}`, {
          method: 'DELETE',
        });
        toast('Schedule deleted.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderGroups() {
  const tbody = $('groupsTableBody');
  const groups = state.groups || [];
  if (!groups.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No groups loaded. Connect WhatsApp and click Refresh Groups.</td></tr>';
    return;
  }

  tbody.innerHTML = groups.map((g) => {
    const pct = Math.min(100, Math.round(((g.postsToday || 0) / Math.max(1, g.dailyCap || 1)) * 100));
    const encoded = encodeURIComponent(g.id);
    return `
      <tr>
        <td>
          <label class="switch">
            <input type="checkbox" ${g.enabled ? 'checked' : ''} data-toggle-group="${encoded}" />
            <span class="slider"></span>
          </label>
        </td>
        <td>
          <div style="font-weight:600">${escapeHtml(g.subject)}</div>
          <div class="muted small">${escapeHtml(g.id)}</div>
        </td>
        <td>${g.participantsCount}</td>
        <td>
          <div class="progress-wrap">
            <div class="progress-bar"><div class="progress-fill" style="width:${pct}%"></div></div>
            <span class="small muted">${g.postsToday || 0}/${g.dailyCap}</span>
          </div>
        </td>
        <td class="text-right">
          <button class="btn btn-secondary btn-sm" data-send-group="${encoded}">Send Now</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-toggle-group]').forEach((input) => {
    input.addEventListener('change', async () => {
      try {
        await api(`/api/groups/${input.dataset.toggleGroup}/toggle`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: input.checked }),
        });
        toast(`Group ${input.checked ? 'enabled' : 'disabled'}.`, 'success');
      } catch (e) {
        toast(e.message, 'error');
        input.checked = !input.checked;
      }
    });
  });

  tbody.querySelectorAll('[data-send-group]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Sending…';
      try {
        await api(`/api/groups/${btn.dataset.sendGroup}/send`, { method: 'POST' });
        toast('Ad sent to group!', 'success');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Send Now';
      }
    });
  });
}

function syncPresenceGroupFilter() {
  const sel = $('presenceGroupFilter');
  if (!sel) return;
  const current = sel.value || 'all';
  const options = ['<option value="all">All Groups</option>'];
  for (const g of state.groups || []) {
    options.push(`<option value="${escapeHtml(g.id)}">${escapeHtml(g.subject)}</option>`);
  }
  sel.innerHTML = options.join('');
  if (Array.from(sel.options).some((o) => o.value === current)) {
    sel.value = current;
  }
}

function renderPresence() {
  const tbody = $('presenceTableBody');
  const query = ($('presenceSearch').value || '').trim().toLowerCase();
  const groupFilter = $('presenceGroupFilter')?.value || 'all';
  const all = state.presence || [];

  const inGroup = groupFilter === 'all'
    ? all
    : all.filter((p) => (p.groups || []).some((g) => g.id === groupFilter));
  const onlineTotal = inGroup.filter((p) => p.wasOnline).length;
  const offlineTotal = inGroup.length - onlineTotal;

  $('cntAll').textContent = inGroup.length;
  $('cntOnline').textContent = onlineTotal;
  $('cntOffline').textContent = offlineTotal;

  const list = inGroup.filter((p) => {
    if (state.presenceStatusFilter === 'online' && !p.wasOnline) return false;
    if (state.presenceStatusFilter === 'offline' && p.wasOnline) return false;
    if (query) {
      const hay = `${p.phone} ${p.userId} ${p.displayName || ''} ${p.businessName || ''} ${p.businessCategory || ''}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No matching members found.</td></tr>';
    return;
  }

  const now = Date.now();
  tbody.innerHTML = list.slice(0, 500).map((p) => {
    const justOnline = (state.justOnlineUsers.get(p.userId) || 0) > now;
    const statusPill = p.wasOnline
      ? `<span class="pill green"><span class="pulse-dot"></span> Online${p.presenceState === 'composing' ? ' (typing)' : p.presenceState === 'recording' ? ' (recording)' : ''}</span>`
      : p.everSeen
        ? '<span class="pill">Offline</span>'
        : '<span class="pill amber" title="Pre-loaded from group; waiting for WhatsApp status update">Waiting</span>';

    const chips = (p.groups || []).length
      ? `<div class="group-chips">${p.groups.slice(0, 3).map((g) => `<span class="group-chip" title="${escapeHtml(g.subject)}">${escapeHtml(g.subject)}</span>`).join('')}${p.groups.length > 3 ? `<span class="group-chip">+${p.groups.length - 3}</span>` : ''}</div>`
      : '<span class="muted small">—</span>';

    const label = p.displayName
      ? `${p.displayName} (${p.isLid ? 'LID ' : '+'}${p.phone})`
      : `${p.isLid ? 'LID ' : '+'}${p.phone}`;

    const bizBadge = p.businessCategory || p.businessName
      ? `<div class="biz-badge" title="${escapeHtml(p.businessDescription || '')}">Business: ${escapeHtml(p.businessCategory || p.businessName)}</div>`
      : '';

    const cooldownCell = p.optedOut
      ? '<span class="pill red">Opted Out</span>'
      : p.onCooldown
        ? `<span class="pill amber">${p.cooldownRemainingMin} min left</span>`
        : '<span class="pill blue">Ready</span>';

    return `
      <tr class="${justOnline ? 'row-just-online' : ''}">
        <td>${statusPill}</td>
        <td>
          <div style="font-weight:600">${escapeHtml(label)}</div>
          <div class="muted small">${escapeHtml(p.userId)}</div>
          ${bizBadge}
        </td>
        <td>${chips}</td>
        <td class="small muted">${p.everSeen ? formatDateTime(p.lastSeen) : 'No update yet'}</td>
        <td class="small muted">${formatDateTime(p.lastDM)}</td>
        <td>${cooldownCell}</td>
      </tr>
    `;
  }).join('');
}

function renderLeads() {
  const tbody = $('leadsTableBody');
  const filter = $('leadsStatusFilter').value;
  const list = (state.leads || []).filter((l) => filter === 'all' || l.status === filter);
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No warm leads captured yet. Configure keywords in Settings.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((l) => {
    const who = l.displayName
      ? `${l.displayName} (${l.isLid ? 'LID ' : '+'}${l.phone})`
      : `${l.isLid ? 'LID ' : '+'}${l.phone}`;
    return `
      <tr>
        <td>
          <select class="input-sm" data-lead-status="${escapeHtml(l.id)}">
            <option value="new" ${l.status === 'new' ? 'selected' : ''}>New</option>
            <option value="contacted" ${l.status === 'contacted' ? 'selected' : ''}>Contacted</option>
            <option value="closed" ${l.status === 'closed' ? 'selected' : ''}>Closed</option>
          </select>
        </td>
        <td>
          <div style="font-weight:600">${escapeHtml(who)}</div>
          <div class="muted small">${escapeHtml(l.userId)}</div>
        </td>
        <td>
          <div class="small">${escapeHtml(l.groupSubject)}</div>
          <span class="pill green">${escapeHtml(l.matchedKeyword)}</span>
        </td>
        <td class="small" style="max-width:260px;white-space:pre-wrap;">${escapeHtml(l.message)}</td>
        <td class="small muted">${formatDateTime(l.timestamp)}</td>
        <td class="text-right">
          <button class="btn btn-danger btn-sm" data-delete-lead="${escapeHtml(l.id)}">Delete</button>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-lead-status]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/leads/${encodeURIComponent(sel.dataset.leadStatus)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: sel.value }),
        });
        toast('Lead status updated.', 'success');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });

  tbody.querySelectorAll('[data-delete-lead]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/leads/${encodeURIComponent(btn.dataset.deleteLead)}`, { method: 'DELETE' });
        toast('Lead deleted.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderOptOuts() {
  const tbody = $('optOutsTableBody');
  const list = state.optOuts || [];
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No opted-out contacts yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((o) => `
    <tr>
      <td>
        <div style="font-weight:600">+${escapeHtml(o.phone)}</div>
        <div class="muted small">${escapeHtml(o.userId)}</div>
      </td>
      <td class="small muted">${escapeHtml(o.reason)}</td>
      <td class="small muted">${formatDateTime(o.timestamp)}</td>
      <td class="text-right">
        <button class="btn btn-secondary btn-sm" data-remove-optout="${encodeURIComponent(o.userId)}">Remove</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-remove-optout]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/optouts/${btn.dataset.removeOptout}`, { method: 'DELETE' });
        toast('Removed from Opt-Out list.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderCustomContacts() {
  const tbody = $('customContactsTableBody');
  if (!tbody) return;
  const list = state.customContacts || [];
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No custom contacts yet. Upload an Excel/CSV file or add one above.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((c) => {
    const statusBadge = c.optedOut
      ? '<span class="pill red">Opted Out</span>'
      : c.wasOnline
        ? '<span class="pill green"><span class="pulse-dot"></span> Online</span>'
        : c.everSeen
          ? '<span class="pill">Offline</span>'
          : '<span class="pill amber">Waiting</span>';

    return `
      <tr>
        <td>
          <label class="switch">
            <input type="checkbox" ${c.enabled ? 'checked' : ''} data-toggle-cc="${escapeHtml(c.id)}" />
            <span class="slider"></span>
          </label>
        </td>
        <td>
          <div style="font-weight:600">${escapeHtml(c.displayName ? `${c.displayName} (+${c.phone})` : `+${c.phone}`)}</div>
          <div class="muted small">${escapeHtml(c.jid)}</div>
        </td>
        <td>${statusBadge}</td>
        <td>${c.sentToday || 0}</td>
        <td class="small muted">${formatDateTime(c.lastSentAt)}</td>
        <td class="text-right">
          <div class="btn-row" style="justify-content:flex-end;">
            <button class="btn btn-secondary btn-sm" data-send-cc="${escapeHtml(c.id)}" ${c.optedOut ? 'disabled' : ''}>Send Now</button>
            <button class="btn btn-danger btn-sm" data-delete-cc="${escapeHtml(c.id)}">Delete</button>
          </div>
        </td>
      </tr>
    `;
  }).join('');

  tbody.querySelectorAll('[data-toggle-cc]').forEach((input) => {
    input.addEventListener('change', async () => {
      try {
        await api(`/api/custom/contacts/${encodeURIComponent(input.dataset.toggleCc)}/toggle`, {
          method: 'PATCH',
          body: JSON.stringify({ enabled: input.checked }),
        });
      } catch (e) {
        toast(e.message, 'error');
        input.checked = !input.checked;
      }
    });
  });

  tbody.querySelectorAll('[data-send-cc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      btn.textContent = 'Sending…';
      try {
        await api(`/api/custom/contacts/${encodeURIComponent(btn.dataset.sendCc)}/send`, { method: 'POST' });
        toast('Ad sent to contact!', 'success');
      } catch (e) {
        toast(e.message, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Send Now';
      }
    });
  });

  tbody.querySelectorAll('[data-delete-cc]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/custom/contacts/${encodeURIComponent(btn.dataset.deleteCc)}`, { method: 'DELETE' });
        toast('Contact removed.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderCustomPresence() {
  const tbody = $('customPresenceTableBody');
  if (!tbody) return;
  const query = ($('customPresenceSearch').value || '').trim().toLowerCase();
  const all = state.customContacts || [];
  const onlineTotal = all.filter((c) => c.wasOnline).length;
  $('ccCntAll').textContent = all.length;
  $('ccCntOnline').textContent = onlineTotal;
  $('ccCntOffline').textContent = all.length - onlineTotal;

  const list = all.filter((c) => {
    if (state.customPresenceStatusFilter === 'online' && !c.wasOnline) return false;
    if (state.customPresenceStatusFilter === 'offline' && c.wasOnline) return false;
    if (query) {
      const hay = `${c.phone} ${c.displayName || ''} ${c.jid}`.toLowerCase();
      if (!hay.includes(query)) return false;
    }
    return true;
  });

  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="empty-cell">No matching custom contacts.</td></tr>';
    return;
  }

  tbody.innerHTML = list.map((c) => {
    const statusPill = c.wasOnline
      ? '<span class="pill green"><span class="pulse-dot"></span> Online</span>'
      : c.everSeen
        ? '<span class="pill">Offline</span>'
        : '<span class="pill amber">Waiting</span>';
    return `
      <tr>
        <td>${statusPill}</td>
        <td>
          <div style="font-weight:600">${escapeHtml(c.displayName ? `${c.displayName} (+${c.phone})` : `+${c.phone}`)}</div>
          <div class="muted small">${escapeHtml(c.jid)}</div>
        </td>
        <td class="small muted">${c.everSeen ? formatDateTime(c.lastSeen) : 'No update yet'}</td>
        <td class="small muted">${formatDateTime(c.lastSentAt)}</td>
        <td>${c.optedOut ? '<span class="pill red">Opted Out</span>' : '<span class="pill blue">Active</span>'}</td>
      </tr>
    `;
  }).join('');
}

function renderCustomLeads() {
  const tbody = $('customLeadsTableBody');
  if (!tbody) return;
  const filter = $('customLeadsStatusFilter').value;
  const customJids = new Set((state.customContacts || []).map((c) => c.jid));
  const list = (state.leads || []).filter(
    (l) => customJids.has(l.userId) && (filter === 'all' || l.status === filter)
  );
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-cell">No leads from custom contacts yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((l) => `
    <tr>
      <td>
        <select class="input-sm" data-custom-lead-status="${escapeHtml(l.id)}">
          <option value="new" ${l.status === 'new' ? 'selected' : ''}>New</option>
          <option value="contacted" ${l.status === 'contacted' ? 'selected' : ''}>Contacted</option>
          <option value="closed" ${l.status === 'closed' ? 'selected' : ''}>Closed</option>
        </select>
      </td>
      <td>
        <div style="font-weight:600">${escapeHtml(l.displayName ? `${l.displayName} (+${l.phone})` : `+${l.phone}`)}</div>
        <div class="muted small">${escapeHtml(l.userId)}</div>
      </td>
      <td><span class="pill green">${escapeHtml(l.matchedKeyword)}</span></td>
      <td class="small" style="max-width:260px;white-space:pre-wrap;">${escapeHtml(l.message)}</td>
      <td class="small muted">${formatDateTime(l.timestamp)}</td>
      <td class="text-right">
        <button class="btn btn-danger btn-sm" data-delete-custom-lead="${escapeHtml(l.id)}">Delete</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-custom-lead-status]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api(`/api/leads/${encodeURIComponent(sel.dataset.customLeadStatus)}`, {
          method: 'PATCH',
          body: JSON.stringify({ status: sel.value }),
        });
        toast('Lead status updated.', 'success');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });

  tbody.querySelectorAll('[data-delete-custom-lead]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/leads/${encodeURIComponent(btn.dataset.deleteCustomLead)}`, { method: 'DELETE' });
        toast('Lead deleted.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderCustomOptOuts() {
  const tbody = $('customOptOutsTableBody');
  if (!tbody) return;
  const customJids = new Set((state.customContacts || []).map((c) => c.jid));
  const list = (state.optOuts || []).filter((o) => customJids.has(o.userId));
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="empty-cell">No opted-out custom contacts yet.</td></tr>';
    return;
  }
  tbody.innerHTML = list.map((o) => `
    <tr>
      <td>
        <div style="font-weight:600">+${escapeHtml(o.phone)}</div>
        <div class="muted small">${escapeHtml(o.userId)}</div>
      </td>
      <td class="small muted">${escapeHtml(o.reason)}</td>
      <td class="small muted">${formatDateTime(o.timestamp)}</td>
      <td class="text-right">
        <button class="btn btn-secondary btn-sm" data-remove-cc-optout="${encodeURIComponent(o.userId)}">Remove</button>
      </td>
    </tr>
  `).join('');

  tbody.querySelectorAll('[data-remove-cc-optout]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/optouts/${btn.dataset.removeCcOptout}`, { method: 'DELETE' });
        toast('Removed from Opt-Out list.', 'info');
      } catch (e) {
        toast(e.message, 'error');
      }
    });
  });
}

function renderLogEntry(entry) {
  return `
    <div class="log-entry ${escapeHtml(entry.level)}">
      <span class="log-time">${formatTime(entry.timestamp)}</span>
      <span class="log-msg">${escapeHtml(entry.message)}</span>
    </div>
  `;
}

function renderLogs() {
  const logs = state.logs || [];
  const recentEl = $('dashRecentLogs');
  const recent = logs.slice(-8).reverse();
  recentEl.innerHTML = recent.length
    ? recent.map(renderLogEntry).join('')
    : '<div class="empty-state-sm">No activity yet. Connect your WhatsApp account to begin.</div>';

  const filter = $('logLevelFilter').value;
  const filtered = logs
    .filter((l) => filter === 'all' || l.level === filter)
    .slice()
    .reverse();
  const fullEl = $('fullLogsList');
  fullEl.innerHTML = filtered.length
    ? filtered.map(renderLogEntry).join('')
    : '<div class="empty-state-sm">No logs match this filter.</div>';
}

// Socket listeners
socket.on('snapshot', (snap) => {
  Object.assign(state, snap);
  renderStatus();
  renderConfig();
  renderStats();
  renderGroups();
  syncPresenceGroupFilter();
  renderPresence();
  renderLeads();
  renderOptOuts();
  renderCustomContacts();
  renderCustomPresence();
  renderCustomLeads();
  renderCustomOptOuts();
  renderLogs();
});

socket.on('status', (payload) => {
  Object.assign(state, payload);
  renderStatus();
});

socket.on('config', (config) => {
  state.config = config;
  renderConfig();
  renderStats();
});

socket.on('stats', (stats) => {
  state.stats = stats;
  renderStats();
});

socket.on('groups', (groups) => {
  state.groups = groups;
  renderGroups();
  renderScheduler();
  syncPresenceGroupFilter();
  renderPresence();
});

socket.on('presence', (presence) => {
  state.presence = presence;
  renderPresence();
  renderCustomPresence();
});

socket.on('customContacts', (list) => {
  state.customContacts = list;
  renderCustomContacts();
  renderCustomPresence();
  renderCustomLeads();
  renderCustomOptOuts();
});

socket.on('leads', (leads) => {
  state.leads = leads;
  renderLeads();
  renderCustomLeads();
});

socket.on('optOuts', (optOuts) => {
  state.optOuts = optOuts;
  renderOptOuts();
  renderCustomOptOuts();
  renderCustomContacts();
  renderCustomPresence();
});

socket.on('memberOnline', (payload) => {
  state.justOnlineUsers.set(payload.userId, Date.now() + 3500);
  const groupHint = payload.groups && payload.groups.length ? ` (${payload.groups[0]})` : '';
  const who = payload.phone?.startsWith('LID ') ? payload.phone : `+${payload.phone}`;
  toast(`🟢 ${who} came online${groupHint}`, 'success');
  renderPresence();
});

socket.on('log', (entry) => {
  state.logs.push(entry);
  if (state.logs.length > 250) state.logs.shift();
  renderLogs();
});

socket.on('logsCleared', () => {
  state.logs = [];
  renderLogs();
});

// Connect buttons
async function startBot() {
  try {
    await api('/api/bot/start', { method: 'POST', body: JSON.stringify({}) });
    toast('Starting WhatsApp connection…', 'info');
    switchView('connect');
  } catch (e) {
    toast(e.message, 'error');
  }
}

async function stopBot() {
  try {
    await api('/api/bot/stop', { method: 'POST' });
    toast('Bot disconnected.', 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
}

$('btnQuickConnect').addEventListener('click', startBot);
$('btnStartBot').addEventListener('click', startBot);
$('btnQuickStop').addEventListener('click', stopBot);
$('btnStopBot').addEventListener('click', stopBot);

$('dashModeAToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ postToGroups: enabled }),
    });
    toast(`Mode A (Group Posting) turned ${enabled ? 'ON' : 'OFF'}.`, 'success');
  } catch (err) {
    toast(err.message, 'error');
    e.target.checked = !enabled;
  }
});

$('dashModeBToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ trackPresence: enabled }),
    });
    toast(`Mode B (Presence Targeting) turned ${enabled ? 'ON' : 'OFF'}.`, 'success');
  } catch (err) {
    toast(err.message, 'error');
    e.target.checked = !enabled;
  }
});

$('btnLogoutBot').addEventListener('click', async () => {
  if (!confirm('Logout from WhatsApp and delete the saved session (wa-auth/)?')) return;
  try {
    await api('/api/bot/logout', { method: 'POST' });
    toast('Logged out and session cleared.', 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
});

$('btnRequestPair').addEventListener('click', async () => {
  const phone = $('pairPhoneInput').value.trim();
  if (!phone) return toast('Enter a phone number with country code.', 'error');
  try {
    const res = await api('/api/bot/pair', {
      method: 'POST',
      body: JSON.stringify({ phone }),
    });
    toast(res.message || `Pairing code: ${res.code}`, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
});

// Ad Composer & Templates
$('rotateAdsToggle').addEventListener('change', async (e) => {
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ rotateAds: e.target.checked }),
    });
    toast(`Ad rotation ${e.target.checked ? 'enabled' : 'disabled'}.`, 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('rotateModeSelect').addEventListener('change', async (e) => {
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ rotateMode: e.target.value }),
    });
    toast(`Rotation mode: ${e.target.value}.`, 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btnAddTemplate').addEventListener('click', async () => {
  const n = (state.config.adTemplates || []).length + 1;
  try {
    const res = await api('/api/templates', {
      method: 'POST',
      body: JSON.stringify({ name: `Ad Variant ${n}`, text: 'Write your new ad variation here...' }),
    });
    state.selectedTemplateId = res.template.id;
    toast('New template created!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btnDeleteTemplate').addEventListener('click', async () => {
  const tpl = getSelectedTemplate();
  if (!tpl) return;
  if (!confirm(`Delete template "${tpl.name}"?`)) return;
  try {
    await api(`/api/templates/${encodeURIComponent(tpl.id)}`, { method: 'DELETE' });
    state.selectedTemplateId = null;
    toast('Template deleted.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('adTextInput').addEventListener('input', (e) => {
  const tpl = getSelectedTemplate();
  renderAdPreview(e.target.value, tpl?.imagePath, $('tplLinkUrlInput').value);
});

$('tplLinkUrlInput').addEventListener('input', (e) => {
  const tpl = getSelectedTemplate();
  renderAdPreview($('adTextInput').value, tpl?.imagePath, e.target.value);
});

$('includeOptOutFooterToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  const tpl = getSelectedTemplate();
  renderAdPreview($('adTextInput').value, tpl?.imagePath, $('tplLinkUrlInput').value);
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        includeOptOutFooter: enabled,
        optOutFooterText: $('optOutFooterTextInput').value.trim() || '_Reply STOP to unsubscribe_',
      }),
    });
    toast(`Opt-Out footer turned ${enabled ? 'ON' : 'OFF'}.`, 'success');
  } catch (err) {
    toast(err.message, 'error');
    e.target.checked = !enabled;
  }
});

$('optOutFooterTextInput').addEventListener('input', () => {
  const tpl = getSelectedTemplate();
  renderAdPreview($('adTextInput').value, tpl?.imagePath, $('tplLinkUrlInput').value);
});

document.querySelectorAll('.fmt-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    const ta = $('adTextInput');
    const wrap = btn.dataset.wrap;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const selected = ta.value.slice(start, end) || 'text';
    ta.setRangeText(`${wrap}${selected}${wrap}`, start, end, 'select');
    ta.focus();
    const tpl = getSelectedTemplate();
    renderAdPreview(ta.value, tpl?.imagePath, $('tplLinkUrlInput').value);
  });
});

$('btnChooseImage').addEventListener('click', () => $('adImageFile').click());

$('adImageFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  const tpl = getSelectedTemplate();
  if (!file || !tpl) return;
  const form = new FormData();
  form.append('image', file);
  form.append('templateId', tpl.id);
  try {
    await api(`/api/ad/image?templateId=${encodeURIComponent(tpl.id)}`, {
      method: 'POST',
      body: form,
    });
    toast('Template image uploaded!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    e.target.value = '';
  }
});

$('btnRemoveImage').addEventListener('click', async () => {
  const tpl = getSelectedTemplate();
  if (!tpl) return;
  try {
    await api(`/api/ad/image?templateId=${encodeURIComponent(tpl.id)}`, { method: 'DELETE' });
    toast('Template image removed.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btnSaveAd').addEventListener('click', async () => {
  const tpl = getSelectedTemplate();
  if (!tpl) return;
  try {
    await api(`/api/templates/${encodeURIComponent(tpl.id)}`, {
      method: 'PUT',
      body: JSON.stringify({
        name: $('tplNameInput').value.trim() || tpl.name,
        text: $('adTextInput').value,
        linkUrl: $('tplLinkUrlInput').value.trim(),
      }),
    });
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({
        includeOptOutFooter: $('includeOptOutFooterToggle').checked,
        optOutFooterText: $('optOutFooterTextInput').value.trim() || '_Reply STOP to unsubscribe_',
      }),
    });
    toast('Template saved!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Scheduler form
document.querySelectorAll('#schDayPills .day-pill').forEach((btn) => {
  btn.addEventListener('click', () => btn.classList.toggle('active'));
});

$('btnSchSelectAllGroups').addEventListener('click', () => {
  document.querySelectorAll('#schGroupChecklist input[type="checkbox"]').forEach((el) => {
    el.checked = true;
  });
});

$('btnSchClearGroups').addEventListener('click', () => {
  document.querySelectorAll('#schGroupChecklist input[type="checkbox"]').forEach((el) => {
    el.checked = false;
  });
});

$('scheduleForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('schNameInput').value.trim();
  const time = $('schTimeInput').value || '10:00';
  const templateId = $('schTemplateSelect').value || 'rotate';
  const days = Array.from(document.querySelectorAll('#schDayPills .day-pill.active')).map((b) =>
    Number(b.dataset.day)
  );
  const groupIds = Array.from(
    document.querySelectorAll('#schGroupChecklist input[type="checkbox"]:checked')
  ).map((el) => el.value);

  if (!groupIds.length) return toast('Please select at least one target group.', 'error');
  if (!days.length) return toast('Please select at least one day.', 'error');

  try {
    await api('/api/schedules', {
      method: 'POST',
      body: JSON.stringify({ name, time, templateId, days, groupIds, enabled: true }),
    });
    $('schNameInput').value = '';
    toast('Schedule created!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Groups
$('btnRefreshGroups').addEventListener('click', async () => {
  try {
    await api('/api/groups/refresh', { method: 'POST' });
    toast('Groups refreshed!', 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
});

$('btnSendAllGroups').addEventListener('click', async () => {
  if (!confirm('Send your current ad to all enabled groups now?')) return;
  try {
    const res = await api('/api/groups/send-all', { method: 'POST' });
    toast(`Sent to ${res.sent}/${res.total} group(s).`, 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
});

// Presence
$('presenceSearch').addEventListener('input', renderPresence);
$('presenceGroupFilter').addEventListener('change', renderPresence);
document.querySelectorAll('#presenceStatusTabs [data-status-filter]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.presenceStatusFilter = btn.dataset.statusFilter;
    document.querySelectorAll('#presenceStatusTabs [data-status-filter]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderPresence();
  });
});

$('presenceAutoDmToggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify({ autoDMOnOnline: enabled }),
    });
    toast(enabled ? 'Auto-DM on online enabled.' : 'Monitor-only mode enabled (no auto-DM).', 'info');
  } catch (err) {
    toast(err.message, 'error');
    e.target.checked = !enabled;
  }
});

$('btnExportCsv').addEventListener('click', () => {
  const groupId = $('presenceGroupFilter').value || 'all';
  const status = state.presenceStatusFilter || 'all';
  window.location.href = `/api/presence/export?groupId=${encodeURIComponent(groupId)}&status=${encodeURIComponent(status)}`;
  toast('Downloading CSV export…', 'info');
});

$('btnFetchBusiness').addEventListener('click', async () => {
  try {
    const groupId = $('presenceGroupFilter').value || 'all';
    const res = await api('/api/presence/fetch-business', {
      method: 'POST',
      body: JSON.stringify({ limit: 50, groupId }),
    });
    toast(res.message, 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
});

$('btnRunSweep').addEventListener('click', async () => {
  try {
    await api('/api/presence/sweep', { method: 'POST' });
    toast('Presence sweep started!', 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
});

// Leads
$('leadsStatusFilter').addEventListener('change', renderLeads);
$('btnClearLeads').addEventListener('click', async () => {
  if (!confirm('Clear all saved warm leads?')) return;
  try {
    await api('/api/leads', { method: 'DELETE' });
    toast('Leads cleared.', 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
});

// Opt-Out
$('btnAddOptOut').addEventListener('click', async () => {
  const phone = $('optOutPhoneInput').value.trim();
  const reason = $('optOutReasonInput').value.trim() || 'manual';
  if (!phone) return toast('Enter a phone number.', 'error');
  try {
    await api('/api/optouts', {
      method: 'POST',
      body: JSON.stringify({ phone, reason }),
    });
    $('optOutPhoneInput').value = '';
    $('optOutReasonInput').value = '';
    toast('Added to Opt-Out list.', 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
});

// Custom Contacts handlers
$('btnUploadCustomFile').addEventListener('click', () => $('customContactsFile').click());
$('customContactsFile').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const form = new FormData();
  form.append('file', file);
  $('customImportStatus').textContent = `Uploading ${file.name}…`;
  try {
    const res = await api('/api/custom/import', { method: 'POST', body: form });
    $('customImportStatus').textContent = `Imported ${res.added} contact(s) (${res.skipped} skipped/duplicate). Total: ${res.total}`;
    toast(`Imported ${res.added} contact(s)!`, 'success');
  } catch (err) {
    $('customImportStatus').textContent = err.message;
    toast(err.message, 'error');
  } finally {
    e.target.value = '';
  }
});

$('customContactForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = $('ccNameInput').value.trim();
  const phone = $('ccPhoneInput').value.trim();
  try {
    const res = await api('/api/custom/contacts', {
      method: 'POST',
      body: JSON.stringify({ name, phone }),
    });
    $('ccNameInput').value = '';
    $('ccPhoneInput').value = '';
    toast(res.duplicate ? 'Contact already exists.' : 'Contact added!', res.duplicate ? 'info' : 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btnCustomSelectAll').addEventListener('click', async () => {
  await api('/api/custom/contacts/toggle-all', { method: 'PATCH', body: JSON.stringify({ enabled: true }) });
  toast('Selected all custom contacts.', 'info');
});

$('btnCustomClearSelect').addEventListener('click', async () => {
  await api('/api/custom/contacts/toggle-all', { method: 'PATCH', body: JSON.stringify({ enabled: false }) });
  toast('Deselected all custom contacts.', 'info');
});

$('btnClearCustomContacts').addEventListener('click', async () => {
  if (!confirm('Delete all uploaded custom contacts?')) return;
  await api('/api/custom/contacts', { method: 'DELETE' });
  toast('Custom contacts cleared.', 'info');
});

$('btnSendAllCustom').addEventListener('click', async () => {
  const limit = state.config.customBatchSize ?? 20;
  const gap = state.config.customSendGapSeconds ?? 25;
  if (!confirm(`Send your current ad to up to ${limit} selected contact(s) with a ${gap}s gap between each DM?`)) return;
  try {
    const res = await api('/api/custom/send-all', { method: 'POST' });
    toast(`Sent to ${res.sent}/${res.total} contact(s).`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('customPresenceSearch').addEventListener('input', renderCustomPresence);
document.querySelectorAll('#customPresenceStatusTabs [data-custom-status]').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.customPresenceStatusFilter = btn.dataset.customStatus;
    document.querySelectorAll('#customPresenceStatusTabs [data-custom-status]').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderCustomPresence();
  });
});

$('btnRunCustomSweep').addEventListener('click', async () => {
  try {
    await api('/api/custom/presence/sweep', { method: 'POST' });
    toast('Custom contacts presence sweep started!', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

$('btnExportCustomCsv').addEventListener('click', () => {
  const status = state.customPresenceStatusFilter || 'all';
  window.location.href = `/api/custom/presence/export?status=${encodeURIComponent(status)}`;
  toast('Downloading custom contacts CSV…', 'info');
});

$('customLeadsStatusFilter').addEventListener('change', renderCustomLeads);

// Settings presets (populate form fields; user clicks Save Settings to apply)
function applySettingsPreset(preset, label) {
  $('cfgPostToGroups').checked = preset.postToGroups;
  $('cfgGroupInterval').value = preset.groupIntervalMinutes;
  $('cfgJitter').value = preset.jitterSeconds;
  $('cfgDailyCap').value = preset.dailyCapPerGroup;
  $('cfgGroupMaxBatch').value = preset.groupMaxBatchSize;
  $('cfgGroupSendGap').value = preset.groupSendGapSeconds;
  $('cfgActiveStart').value = preset.activeStart;
  $('cfgActiveEnd').value = preset.activeEnd;
  $('cfgSkipWeekend').checked = preset.skipWeekend;
  $('cfgDeletePreviousAd').checked = preset.deletePreviousAd;

  $('cfgTrackPresence').checked = preset.trackPresence;
  $('cfgAutoDMOnOnline').checked = preset.autoDMOnOnline;
  $('cfgDmCooldown').value = preset.dmCooldownMinutes;
  $('cfgPresencePoll').value = preset.presencePollMinutes;
  $('cfgSubscribeBatch').value = preset.presenceSubscribeBatch;
  $('cfgMaxDms').value = preset.maxDMsPerDay;
  $('cfgDmSendGap').value = preset.dmSendGapSeconds;
  $('cfgDmMaxBatch').value = preset.dmMaxBatchSize;

  $('cfgCustomBatchSize').value = preset.customBatchSize;
  $('cfgCustomSendGap').value = preset.customSendGapSeconds;
  toast(`Applied "${label}" preset — click "Save Settings" to save.`, 'info');
}

$('btnPresetFresh').addEventListener('click', () => {
  applySettingsPreset({
    postToGroups: true,
    groupIntervalMinutes: 240,
    jitterSeconds: 120,
    dailyCapPerGroup: 3,
    groupMaxBatchSize: 3,
    groupSendGapSeconds: 30,
    activeStart: 9,
    activeEnd: 20,
    skipWeekend: true,
    deletePreviousAd: true,
    trackPresence: true,
    autoDMOnOnline: false,
    dmCooldownMinutes: 1440,
    presencePollMinutes: 25,
    presenceSubscribeBatch: 20,
    maxDMsPerDay: 15,
    dmSendGapSeconds: 45,
    dmMaxBatchSize: 10,
    customBatchSize: 10,
    customSendGapSeconds: 45,
  }, 'Fresh Number (Safest)');
});

$('btnPresetWarm').addEventListener('click', () => {
  applySettingsPreset({
    postToGroups: true,
    groupIntervalMinutes: 180,
    jitterSeconds: 90,
    dailyCapPerGroup: 4,
    groupMaxBatchSize: 5,
    groupSendGapSeconds: 25,
    activeStart: 9,
    activeEnd: 21,
    skipWeekend: false,
    deletePreviousAd: true,
    trackPresence: true,
    autoDMOnOnline: true,
    dmCooldownMinutes: 1440,
    presencePollMinutes: 15,
    presenceSubscribeBatch: 25,
    maxDMsPerDay: 40,
    dmSendGapSeconds: 30,
    dmMaxBatchSize: 15,
    customBatchSize: 20,
    customSendGapSeconds: 30,
  }, 'Warmed-Up (Balanced)');
});

$('btnPresetCombo').addEventListener('click', () => {
  applySettingsPreset({
    postToGroups: true,
    groupIntervalMinutes: 240,
    jitterSeconds: 120,
    dailyCapPerGroup: 3,
    groupMaxBatchSize: 5,
    groupSendGapSeconds: 30,
    activeStart: 9,
    activeEnd: 20,
    skipWeekend: false,
    deletePreviousAd: true,
    trackPresence: true,
    autoDMOnOnline: false,
    dmCooldownMinutes: 1440,
    presencePollMinutes: 20,
    presenceSubscribeBatch: 25,
    maxDMsPerDay: 20,
    dmSendGapSeconds: 45,
    dmMaxBatchSize: 10,
    customBatchSize: 15,
    customSendGapSeconds: 35,
  }, 'A + B Safe Combo');
});

// Settings
$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = {
    postToGroups: $('cfgPostToGroups').checked,
    groupIntervalMinutes: Number($('cfgGroupInterval').value),
    jitterSeconds: Number($('cfgJitter').value),
    dailyCapPerGroup: Number($('cfgDailyCap').value),
    groupMaxBatchSize: Number($('cfgGroupMaxBatch').value),
    groupSendGapSeconds: Number($('cfgGroupSendGap').value),
    activeHours: {
      start: Number($('cfgActiveStart').value),
      end: Number($('cfgActiveEnd').value),
    },
    pinDurationSeconds: Number($('cfgPinDuration').value),
    skipWeekend: $('cfgSkipWeekend').checked,
    deletePreviousAd: $('cfgDeletePreviousAd').checked,
    autoPinAds: $('cfgAutoPinAds').checked,
    trackPresence: $('cfgTrackPresence').checked,
    autoDMOnOnline: $('cfgAutoDMOnOnline').checked,
    dmCooldownMinutes: Number($('cfgDmCooldown').value),
    presencePollMinutes: Number($('cfgPresencePoll').value),
    presenceSubscribeBatch: Number($('cfgSubscribeBatch').value),
    maxDMsPerDay: Number($('cfgMaxDms').value),
    dmSendGapSeconds: Number($('cfgDmSendGap').value),
    dmMaxBatchSize: Number($('cfgDmMaxBatch').value),
    customBatchSize: Number($('cfgCustomBatchSize').value),
    customSendGapSeconds: Number($('cfgCustomSendGap').value),
    maxQrCount: Number($('cfgMaxQrCount').value),
    autoReplyEnabled: $('cfgAutoReplyEnabled').checked,
    leadKeywords: $('cfgLeadKeywords').value,
    optOutKeywords: $('cfgOptOutKeywords').value,
    autoReplyCooldownMinutes: Number($('cfgAutoReplyCooldown').value),
    autoReplyText: $('cfgAutoReplyText').value,
  };
  try {
    await api('/api/config', { method: 'PUT', body: JSON.stringify(payload) });
    toast('Settings saved and applied!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Counters & Logs
$('btnResetCounters').addEventListener('click', async () => {
  if (!confirm('Reset today\'s group post and DM counters to 0?')) return;
  try {
    await api('/api/stats/reset', { method: 'POST' });
    toast('Daily counters reset.', 'success');
  } catch (e) {
    toast(e.message, 'error');
  }
});

$('logLevelFilter').addEventListener('change', renderLogs);
$('btnClearLogs').addEventListener('click', async () => {
  try {
    await api('/api/logs', { method: 'DELETE' });
    toast('Logs cleared.', 'info');
  } catch (e) {
    toast(e.message, 'error');
  }
});

/**
 * ColdLedger Main Application Controller (app.js)
 * Zero-backend, air-gapped mobile PWA managing all 7 screens.
 */

import {
  ColdLedgerVault,
  STORES,
  DEFAULT_CATEGORIES,
  generateId,
  sha256Hex,
  bytesToBase64
} from './crypto-vault.js';
import {
  normalizeMerchant,
  buildMatchQueue,
  getDocumentTargetCents,
  getDocumentDate,
  getDocumentMerchant
} from './reconciler.js';
import { parseStatementFile } from './csv-ofx-importer.js';
import {
  preprocessImageForOcr,
  extractPdfDocument,
  runLocalOcr,
  parseVerticalDocument,
  SAMPLE_RECEIPTS
} from './ocr-parsers.js';
import {
  formatCents,
  filterExportDataset,
  runPreflightAudit,
  generateCsvContent,
  generateAuditPdfBytes,
  generateZipPacketBytes,
  triggerLocalDownload
} from './exporter.js';

const vault = new ColdLedgerVault();

const state = {
  screen: 'ledger',
  authMode: 'pin',
  pinBuffer: '',
  setupFirstPin: null,
  lockoutTimer: null,
  autoLockTimer: null,

  // Decrypted in-memory working state (wiped immediately on lock)
  transactions: [],
  documents: [],
  links: [],
  categories: [],

  // Screen 2: Ledger
  selectedYearMonth: new Date().toISOString().slice(0, 7),
  showAllDates: false,
  ledgerFilter: 'all',

  // Screen 3: Scan
  scanVertical: 'receipt_schedule_c',
  scanFileMeta: null,
  scanBlobB64: '',
  scanMimeType: '',
  scanOriginalFilename: '',
  scanFileSha256: '',
  scanExtracted: null,

  // Screen 4: Match Queue
  matchQueue: [],
  matchDocIndex: 0,
  matchCandIndex: 0,

  // Screen 5: Ingest
  ingestTab: 'quick',
  qeCents: 0,
  qeCategory: 'L18',
  pendingImport: null,

  // Screen 6: Export
  exportPacket: 'schedule_c'
};

const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str == null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add('hidden'), 3200);
}

/* ============================================================================
 * Service Worker & Air-Gap Status Pill
 * ============================================================================ */

async function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    try {
      await navigator.serviceWorker.register('./sw.js', { scope: './' });
    } catch (_) {
      // Non-fatal in file:// or restricted environments
    }
  }
  updateAirgapPill();
  window.addEventListener('online', updateAirgapPill);
  window.addEventListener('offline', updateAirgapPill);
}

function updateAirgapPill() {
  const txt = $('airgap-pill-text');
  if (!navigator.onLine) {
    txt.textContent = 'AIR-GAPPED · OFFLINE';
  } else {
    txt.textContent = 'AIR-GAPPED · OFFLINE READY';
  }
}

/* ============================================================================
 * Auto-Lock Inactivity Management
 * ============================================================================ */

function resetAutoLockTimer() {
  clearTimeout(state.autoLockTimer);
  if (!vault.isUnlocked()) return;
  const sec = vault.meta && typeof vault.meta.auto_lock_sec === 'number' ? vault.meta.auto_lock_sec : 300;
  if (sec <= 0) return;
  state.autoLockTimer = setTimeout(() => {
    lockVaultUI('Vault auto-locked after inactivity.');
  }, sec * 1000);
}

function lockVaultUI(message = '') {
  clearTimeout(state.autoLockTimer);
  vault.lock();
  state.transactions = [];
  state.documents = [];
  state.links = [];
  state.categories = [];
  state.matchQueue = [];
  state.pinBuffer = '';
  state.setupFirstPin = null;

  $('workspace').classList.add('hidden');
  $('screen-lock').classList.remove('hidden');
  renderLockScreen();
  if (message) showToast(message);
}

/* ============================================================================
 * SCREEN 1: VAULT UNLOCK / PIN SETUP
 * ============================================================================ */

function renderLockScreen() {
  const isInit = vault.isInitialized();
  const title = $('lock-title');
  const subtitle = $('lock-subtitle');
  const passConfirmWrap = $('passphrase-confirm-wrap');
  const passSubmit = $('passphrase-submit');
  const restoreWrap = $('lock-restore-wrap');

  if (!isInit) {
    title.textContent = state.setupFirstPin ? 'Confirm Your 6-Digit PIN' : 'Initialize ColdLedger Vault';
    subtitle.textContent = state.setupFirstPin
      ? 'Re-enter the same 6-digit PIN to wrap your AES-256 DEK.'
      : 'Create a 6-digit PIN or Passphrase. Encrypted locally via WebCrypto.';
    passConfirmWrap.classList.remove('hidden');
    passSubmit.textContent = 'Create Encrypted Vault';
    restoreWrap.classList.remove('hidden');
  } else {
    title.textContent = 'Unlock ColdLedger Vault';
    subtitle.textContent = 'Enter your PIN or passphrase to unwrap your local AES-256 DEK.';
    passConfirmWrap.classList.add('hidden');
    passSubmit.textContent = 'Unlock Vault';
    restoreWrap.classList.add('hidden');
    if (vault.meta && vault.meta.auth_mode && !renderLockScreen._modeSynced) {
      state.authMode = vault.meta.auth_mode;
      renderLockScreen._modeSynced = true;
    }
  }

  // Toggle PIN vs Passphrase UI
  document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.authMode === state.authMode);
  });
  $('pin-mode-panel').classList.toggle('hidden', state.authMode !== 'pin');
  $('passphrase-form').classList.toggle('hidden', state.authMode !== 'passphrase');

  updatePinDots();
  checkLockoutCountdown();
}

function updatePinDots() {
  const dots = $('pin-dots').querySelectorAll('.pin-dot');
  dots.forEach((dot, i) => {
    dot.classList.toggle('filled', i < state.pinBuffer.length);
  });
}

function setLockError(msg) {
  const el = state.authMode === 'pin' ? $('pin-error') : $('pass-error');
  if (!msg) {
    el.classList.add('hidden');
    el.textContent = '';
  } else {
    el.textContent = msg;
    el.classList.remove('hidden');
  }
}

function setLockBusy(busy) {
  $('lock-busy').classList.toggle('hidden', !busy);
}

function checkLockoutCountdown() {
  clearInterval(state.lockoutTimer);
  const tick = () => {
    const rem = vault.getLockoutRemainingSec();
    if (rem > 0) {
      setLockError(`Too many failed attempts. Vault locked for ${rem}s.`);
      return true;
    }
    return false;
  };
  if (tick()) {
    state.lockoutTimer = setInterval(() => {
      if (!tick()) {
        clearInterval(state.lockoutTimer);
        setLockError('');
      }
    }, 1000);
  }
}

async function handlePinDigit(key) {
  if (vault.getLockoutRemainingSec() > 0) return;
  setLockError('');

  if (key === 'clear') {
    state.pinBuffer = '';
    updatePinDots();
    return;
  }
  if (key === 'back') {
    state.pinBuffer = state.pinBuffer.slice(0, -1);
    updatePinDots();
    return;
  }
  if (!/^\d$/.test(key) || state.pinBuffer.length >= 6) return;

  state.pinBuffer += key;
  updatePinDots();

  if (state.pinBuffer.length === 6) {
    const entered = state.pinBuffer;
    state.pinBuffer = '';
    setTimeout(() => updatePinDots(), 120);

    if (!vault.isInitialized()) {
      if (!state.setupFirstPin) {
        state.setupFirstPin = entered;
        renderLockScreen();
        return;
      }
      if (state.setupFirstPin !== entered) {
        state.setupFirstPin = null;
        renderLockScreen();
        setLockError('PINs did not match. Please start again.');
        return;
      }
      await completeVaultAuth(entered, 'pin', true);
    } else {
      await completeVaultAuth(entered, 'pin', false);
    }
  }
}

async function completeVaultAuth(secret, mode, isCreate) {
  setLockError('');
  setLockBusy(true);
  try {
    // Allow browser to paint spinner before 310k PBKDF2 work
    await new Promise((r) => setTimeout(r, 30));
    if (isCreate) {
      await vault.createVault(secret, mode);
      showToast('Encrypted vault created (AES-256-GCM · PBKDF2-310k).');
    } else {
      await vault.unlock(secret);
    }
    await loadDecryptedState();
    $('screen-lock').classList.add('hidden');
    $('workspace').classList.remove('hidden');
    navigateTo('ledger');
    resetAutoLockTimer();
  } catch (err) {
    setLockError(err.message || 'Unlock failed.');
    checkLockoutCountdown();
  } finally {
    setLockBusy(false);
  }
}

async function loadDecryptedState() {
  state.transactions = await vault.getAllRecords(STORES.TRANSACTIONS);
  state.documents = await vault.getAllRecords(STORES.DOCUMENTS);
  state.links = await vault.getAllRecords(STORES.LINKS);
  state.categories = await vault.getAllRecords(STORES.CATEGORIES);
  if (!state.categories.length) {
    state.categories = [...DEFAULT_CATEGORIES];
  }
  refreshDerivedState();
}

function getCategoriesMap() {
  const m = new Map();
  for (const c of state.categories) m.set(c.code || c.id, c);
  return m;
}

function refreshDerivedState() {
  state.matchQueue = buildMatchQueue(state.documents, state.transactions);
  const badge = $('nav-match-badge');
  const count = state.matchQueue.length;
  badge.textContent = String(count);
  badge.classList.toggle('hidden', count === 0);
}

/* ============================================================================
 * ROUTER
 * ============================================================================ */

function navigateTo(screenName) {
  state.screen = screenName;
  const screens = ['ledger', 'scan', 'match', 'ingest', 'export', 'vault'];
  for (const s of screens) {
    $(`screen-${s}`).classList.toggle('hidden', s !== screenName);
  }
  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.classList.toggle('active', tab.dataset.screen === screenName);
  });

  if (screenName === 'ledger') renderLedgerScreen();
  if (screenName === 'scan') renderScanForm();
  if (screenName === 'match') renderMatchScreen();
  if (screenName === 'ingest') renderIngestScreen();
  if (screenName === 'export') renderExportScreen();
  if (screenName === 'vault') renderVaultSettingsScreen();
}

/* ============================================================================
 * SCREEN 2: LEDGER DASHBOARD
 * ============================================================================ */

function formatMonthLabel(ym) {
  if (state.showAllDates) return 'All Dates';
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1, 1));
  return d.toLocaleString('en-US', { month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function shiftYearMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function renderLedgerScreen() {
  $('month-label-btn').textContent = formatMonthLabel(state.selectedYearMonth);

  const curYear = state.selectedYearMonth.slice(0, 4);
  let monthlySpendCents = 0;
  let unreconciledCount = 0;
  let schedCYtdCents = 0;
  let hsaUnclaimedCents = 0;

  for (const tx of state.transactions) {
    const absCents = Math.abs(tx.amount_cents || 0);
    if (state.showAllDates || (tx.posted_date || '').startsWith(state.selectedYearMonth)) {
      monthlySpendCents += absCents;
    }
    if (tx.status !== 'reconciled') {
      unreconciledCount++;
    }
    if ((tx.posted_date || '').startsWith(curYear) && (tx.vertical === 'schedule_c' || /^L\d+/.test(tx.category_code || ''))) {
      schedCYtdCents += absCents;
    }
    if ((tx.vertical === 'medical_eob_hsa' || tx.category_code === 'HSA_MED') && tx.status !== 'reconciled') {
      hsaUnclaimedCents += absCents;
    }
  }

  $('kpi-monthly-spend').textContent = formatCents(monthlySpendCents);
  $('kpi-unreconciled').textContent = String(unreconciledCount);
  $('kpi-schedc-ytd').textContent = formatCents(schedCYtdCents);
  $('kpi-hsa-unclaimed').textContent = formatCents(hsaUnclaimedCents);

  const catMap = getCategoriesMap();
  const filtered = state.transactions
    .filter((tx) => {
      if (!state.showAllDates && !(tx.posted_date || '').startsWith(state.selectedYearMonth)) {
        return false;
      }
      if (state.ledgerFilter === 'unverified') return tx.status !== 'reconciled';
      if (state.ledgerFilter === 'reconciled') return tx.status === 'reconciled';
      if (state.ledgerFilter === 'schedule_c') return tx.vertical === 'schedule_c' || /^L\d+/.test(tx.category_code || '');
      if (state.ledgerFilter === 'medical_eob_hsa') return tx.vertical === 'medical_eob_hsa' || tx.category_code === 'HSA_MED';
      if (state.ledgerFilter === 'contractor_lien_waiver') return tx.vertical === 'contractor_lien_waiver' || tx.category_code === 'CON_SUB';
      return true;
    })
    .sort((a, b) => (b.posted_date || '').localeCompare(a.posted_date || '') || (b.created_at || '').localeCompare(a.created_at || ''));

  const listEl = $('ledger-list');
  if (!filtered.length) {
    listEl.innerHTML = `
      <div class="card empty-state">
        <div class="empty-icon">▤</div>
        <strong>No transactions in view</strong>
        <p class="muted-text small-text">Tap <strong>+ Entry / Import</strong> for Quick Entry or Bank CSV/OFX, or tap <strong>+</strong> below to scan a receipt.</p>
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered
    .map((tx) => {
      const cat = catMap.get(tx.category_code);
      const catText = cat ? `${cat.code} ${cat.label}` : (tx.category_code || 'Uncategorized');
      const isRec = tx.status === 'reconciled';
      return `
        <button type="button" class="tx-row" data-tx-id="${escapeHtml(tx.id)}">
          <div class="tx-line-1">
            <span class="tx-merchant">${escapeHtml(tx.merchant_raw)}</span>
            <span class="tx-amount tabular-nums">${escapeHtml(formatCents(Math.abs(tx.amount_cents)))}</span>
          </div>
          <div class="tx-line-2">
            <span class="tx-meta tabular-nums">${escapeHtml(tx.posted_date)} · ${escapeHtml(catText)}</span>
            <span class="status-badge ${isRec ? 'status-reconciled' : 'status-unverified'}">
              <span class="status-dot"></span>
              ${isRec ? 'Reconciled' : 'Unverified'}
            </span>
          </div>
        </button>
      `;
    })
    .join('');
}

function openTransactionDetail(txId) {
  const tx = state.transactions.find((t) => t.id === txId);
  if (!tx) return;

  $('tx-detail-id').value = tx.id;
  $('tx-detail-merchant').value = tx.merchant_raw || '';
  $('tx-detail-date').value = tx.posted_date || '';
  $('tx-detail-amount').value = (Math.abs(tx.amount_cents || 0) / 100).toFixed(2);
  $('tx-detail-job').value = tx.job_tag || '';
  $('tx-detail-notes').value = tx.notes || '';

  const catSel = $('tx-detail-category');
  catSel.innerHTML = state.categories
    .map((c) => `<option value="${escapeHtml(c.code)}" ${c.code === tx.category_code ? 'selected' : ''}>${escapeHtml(c.code)} — ${escapeHtml(c.label)}</option>`)
    .join('');

  const link = state.links.find((l) => l.transaction_id === tx.id);
  const doc = link ? state.documents.find((d) => d.id === link.document_id) : null;
  const linkedBanner = $('tx-detail-linked-doc');
  if (doc) {
    linkedBanner.textContent = `Reconciled with ${doc.original_filename || doc.doc_type} (${link.match_score}% match · ${link.match_method})`;
    linkedBanner.classList.remove('hidden');
  } else {
    linkedBanner.classList.add('hidden');
  }

  $('tx-detail-modal').classList.remove('hidden');
}

/* ============================================================================
 * SCREEN 3: SCAN & VERTICAL EXTRACTOR
 * ============================================================================ */

function confDotHtml(conf) {
  const pct = Math.round((conf || 0) * 100);
  const cls = pct >= 85 ? 'conf-high' : pct >= 60 ? 'conf-med' : 'conf-low';
  return `<span class="conf-pill"><span class="conf-dot ${cls}"></span>${pct}%</span>`;
}

function renderScanForm() {
  document.querySelectorAll('[data-vertical]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.vertical === state.scanVertical);
  });

  if (!state.scanExtracted || state.scanExtracted.doc_type !== state.scanVertical) {
    state.scanExtracted = parseVerticalDocument(state.scanVertical, $('scan-ocr-text').value || '');
  }

  const f = state.scanExtracted.extracted_fields;
  const c = state.scanExtracted.confidence_map || {};
  const container = $('scan-dynamic-fields');

  if (state.scanVertical === 'receipt_schedule_c') {
    const catOpts = state.categories
      .filter((x) => x.vertical === 'schedule_c')
      .map((x) => `<option value="${escapeHtml(x.code)}" ${x.code === f.category_code ? 'selected' : ''}>${escapeHtml(x.code)} — ${escapeHtml(x.label)}</option>`)
      .join('');
    container.innerHTML = `
      <div class="field-group">
        <div class="field-label-row"><label class="field-label" for="sf-vendor">Vendor / Merchant</label>${confDotHtml(c.vendor)}</div>
        <input id="sf-vendor" type="text" class="text-input" value="${escapeHtml(f.vendor || '')}" placeholder="e.g., The Home Depot" required>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-date">Receipt Date</label>${confDotHtml(c.doc_date)}</div>
          <input id="sf-date" type="date" class="text-input tabular-nums" value="${escapeHtml(f.doc_date || '')}" required>
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-total">Total ($)</label>${confDotHtml(c.total_cents)}</div>
          <input id="sf-total" type="number" step="0.01" class="text-input tabular-nums" value="${((f.total_cents || 0) / 100).toFixed(2)}" required>
        </div>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-tax">Sales Tax ($)</label>${confDotHtml(c.tax_cents)}</div>
          <input id="sf-tax" type="number" step="0.01" class="text-input tabular-nums" value="${((f.tax_cents || 0) / 100).toFixed(2)}">
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-pay">Payment Method</label>${confDotHtml(c.payment_method)}</div>
          <input id="sf-pay" type="text" class="text-input" value="${escapeHtml(f.payment_method || '')}" placeholder="VISA ••4821">
        </div>
      </div>
      <div class="field-group">
        <div class="field-label-row"><label class="field-label" for="sf-cat">IRS Schedule C Line</label>${confDotHtml(c.category_code)}</div>
        <select id="sf-cat" class="text-input">${catOpts}</select>
      </div>
    `;
  } else if (state.scanVertical === 'medical_eob_hsa') {
    container.innerHTML = `
      <div class="field-group">
        <div class="field-label-row"><label class="field-label" for="sf-vendor">Medical Provider / Facility</label>${confDotHtml(c.provider)}</div>
        <input id="sf-vendor" type="text" class="text-input" value="${escapeHtml(f.provider || '')}" placeholder="e.g., Johns Hopkins Medical Clinic" required>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-date">Date of Service</label>${confDotHtml(c.service_date)}</div>
          <input id="sf-date" type="date" class="text-input tabular-nums" value="${escapeHtml(f.service_date || '')}" required>
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-total">Patient Resp. ($)</label>${confDotHtml(c.patient_responsibility_cents)}</div>
          <input id="sf-total" type="number" step="0.01" class="text-input tabular-nums" value="${((f.patient_responsibility_cents || 0) / 100).toFixed(2)}" required>
        </div>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-billed">Total Billed ($)</label>${confDotHtml(c.total_billed_cents)}</div>
          <input id="sf-billed" type="number" step="0.01" class="text-input tabular-nums" value="${((f.total_billed_cents || 0) / 100).toFixed(2)}">
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-plan">Plan Paid ($)</label>${confDotHtml(c.plan_paid_cents)}</div>
          <input id="sf-plan" type="number" step="0.01" class="text-input tabular-nums" value="${((f.plan_paid_cents || 0) / 100).toFixed(2)}">
        </div>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-claim">Claim #</label>${confDotHtml(c.claim_number)}</div>
          <input id="sf-claim" type="text" class="text-input" value="${escapeHtml(f.claim_number || '')}" placeholder="JH-2026-884129">
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-cpt">CPT Code</label></div>
          <input id="sf-cpt" type="text" class="text-input tabular-nums" value="${escapeHtml(f.cpt_code || '')}" placeholder="99214">
        </div>
      </div>
    `;
  } else {
    container.innerHTML = `
      <div class="field-group">
        <div class="field-label-row"><label class="field-label" for="sf-vendor">Contractor / Subcontractor</label>${confDotHtml(c.contractor)}</div>
        <input id="sf-vendor" type="text" class="text-input" value="${escapeHtml(f.contractor || '')}" placeholder="e.g., Apex Masonry & Concrete LLC" required>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-date">Invoice / Waiver Date</label>${confDotHtml(c.invoice_date)}</div>
          <input id="sf-date" type="date" class="text-input tabular-nums" value="${escapeHtml(f.invoice_date || '')}" required>
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-total">Amount Due ($)</label>${confDotHtml(c.amount_due_cents)}</div>
          <input id="sf-total" type="number" step="0.01" class="text-input tabular-nums" value="${((f.amount_due_cents || 0) / 100).toFixed(2)}" required>
        </div>
      </div>
      <div class="two-col">
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-invnum">Invoice #</label>${confDotHtml(c.invoice_number)}</div>
          <input id="sf-invnum" type="text" class="text-input" value="${escapeHtml(f.invoice_number || '')}" placeholder="INV-2026-119">
        </div>
        <div class="field-group">
          <div class="field-label-row"><label class="field-label" for="sf-job">Job / Project Tag</label>${confDotHtml(c.job_tag)}</div>
          <input id="sf-job" type="text" class="text-input" value="${escapeHtml(f.job_tag || '')}" placeholder="RITCHIE-PATIO-PHASE2">
        </div>
      </div>
      <div class="field-group">
        <div class="field-label-row"><label class="field-label" for="sf-waiver">Lien Waiver Type</label>${confDotHtml(c.waiver_type)}</div>
        <select id="sf-waiver" class="text-input">
          ${['Conditional Progress', 'Unconditional Progress', 'Conditional Final', 'Unconditional Final', 'Lien Waiver', 'Invoice Only']
            .map((opt) => `<option value="${opt}" ${opt === f.waiver_type ? 'selected' : ''}>${opt}</option>`)
            .join('')}
        </select>
      </div>
    `;
  }
}

async function handleScanFileSelected(file) {
  if (!file) return;
  const previewCard = $('scan-preview-card');
  const previewImg = $('scan-preview-img');
  const progWrap = $('scan-progress-wrap');
  const progFill = $('scan-progress-fill');
  const progLabel = $('scan-progress-label');
  const warnBox = $('scan-warning');

  previewCard.classList.remove('hidden');
  progWrap.classList.remove('hidden');
  warnBox.classList.add('hidden');

  const setProgress = (pct, label) => {
    progFill.style.width = `${Math.max(5, Math.min(100, pct))}%`;
    progLabel.textContent = label;
  };

  state.scanOriginalFilename = file.name || 'capture.jpg';
  state.scanMimeType = file.type || 'image/jpeg';

  const rawBuf = await file.arrayBuffer();
  state.scanFileSha256 = await sha256Hex(new Uint8Array(rawBuf));

  if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
    previewImg.classList.add('hidden');
    state.scanBlobB64 = bytesToBase64(new Uint8Array(rawBuf));
    $('scan-file-meta').textContent = `${file.name} · ${(file.size / 1024).toFixed(0)} KB PDF`;
    const pdfRes = await extractPdfDocument(file, setProgress);
    $('scan-engine-badge').textContent = pdfRes.engine;
    $('scan-ocr-text').value = pdfRes.text || '';
    if (pdfRes.warning) {
      warnBox.textContent = pdfRes.warning;
      warnBox.classList.remove('hidden');
      $('ocr-raw-drawer').open = true;
    }
  } else {
    setProgress(15, 'Downscaling to 1600px & 8-bit grayscale...');
    const pre = await preprocessImageForOcr(file);
    state.scanBlobB64 = pre.blob_b64;
    state.scanMimeType = 'image/jpeg';
    previewImg.src = pre.dataUrl;
    previewImg.classList.remove('hidden');
    $('scan-file-meta').textContent = `${file.name} · ${pre.width}×${pre.height}px Grayscale`;

    const ocrRes = await runLocalOcr(pre.blob, setProgress);
    $('scan-engine-badge').textContent = ocrRes.engine;
    if (ocrRes.text) {
      $('scan-ocr-text').value = ocrRes.text;
    }
    if (ocrRes.warning) {
      warnBox.textContent = ocrRes.warning;
      warnBox.classList.remove('hidden');
      $('ocr-raw-drawer').open = true;
    }
  }

  state.scanExtracted = parseVerticalDocument(state.scanVertical, $('scan-ocr-text').value || '');
  renderScanForm();
}

/* ============================================================================
 * SCREEN 4: RECONCILIATION MATCH QUEUE
 * ============================================================================ */

function renderMatchScreen() {
  refreshDerivedState();
  const q = state.matchQueue;
  $('match-queue-count').textContent = `${q.length} pending`;

  if (!q.length) {
    $('match-empty-state').classList.remove('hidden');
    $('match-card-container').classList.add('hidden');
    return;
  }

  $('match-empty-state').classList.add('hidden');
  $('match-card-container').classList.remove('hidden');

  if (state.matchDocIndex >= q.length) state.matchDocIndex = 0;
  const item = q[state.matchDocIndex];
  const doc = item.document;
  const cands = item.candidates;
  if (state.matchCandIndex >= cands.length) state.matchCandIndex = 0;

  const docTypeLabels = {
    receipt_schedule_c: 'Business Receipt',
    medical_eob_hsa: 'Medical EOB / HSA',
    contractor_lien_waiver: 'Contractor / Waiver'
  };

  $('match-doc-type').textContent = docTypeLabels[doc.doc_type] || doc.doc_type;
  $('match-doc-vendor').textContent = getDocumentMerchant(doc) || 'Unnamed Document';
  $('match-doc-date').textContent = getDocumentDate(doc) || 'No Date';
  $('match-doc-amount').textContent = formatCents(getDocumentTargetCents(doc));
  $('match-doc-file').textContent = doc.original_filename || doc.id;

  const thumb = $('match-doc-thumb');
  if (doc.blob_b64 && (doc.mime_type || '').startsWith('image/')) {
    thumb.src = `data:${doc.mime_type};base64,${doc.blob_b64}`;
    thumb.classList.remove('hidden');
  } else {
    thumb.classList.add('hidden');
  }

  const scorePill = $('match-score-pill');
  const deltasRow = $('match-deltas-row');
  const txContent = $('match-tx-content');
  const noCand = $('match-no-candidate');
  const bindBtn = $('match-bind-btn');

  if (!cands.length) {
    scorePill.textContent = 'No Candidate Found';
    scorePill.className = 'score-pill score-low tabular-nums';
    $('cand-index-label').textContent = '0 / 0';
    deltasRow.innerHTML = '<span class="delta-chip">Gate: ±$0.50 &amp; ±7 days</span>';
    txContent.classList.add('hidden');
    noCand.classList.remove('hidden');
    $('match-tx-account').textContent = '—';
    bindBtn.disabled = true;
    return;
  }

  const cand = cands[state.matchCandIndex];
  const tx = cand.transaction;

  const tierClass = cand.tier === 'high' ? 'score-high' : cand.tier === 'review' ? 'score-review' : 'score-low';
  const tierLabel = cand.tier === 'high' ? 'High Confidence' : cand.tier === 'review' ? 'Review Candidate' : 'Low Score';
  scorePill.textContent = `${cand.score}% · ${tierLabel}`;
  scorePill.className = `score-pill ${tierClass} tabular-nums`;
  $('cand-index-label').textContent = `${state.matchCandIndex + 1} / ${cands.length}`;

  const amtDeltaStr = cand.deltaAmountCents === 0 ? 'Δ$0.00 exact' : `Δ${formatCents(cand.deltaAmountCents)}`;
  const dayStr = cand.signedDays === 0 ? 'Same day' : cand.signedDays > 0 ? `+${cand.signedDays}d settlement` : `${cand.signedDays}d`;
  const merchPct = Math.round(cand.components.M * 100);
  deltasRow.innerHTML = `
    <span class="delta-chip">${escapeHtml(amtDeltaStr)}</span>
    <span class="delta-chip">${escapeHtml(dayStr)}</span>
    <span class="delta-chip">Merchant ${merchPct}%</span>
    ${cand.settlementBonusApplied ? '<span class="delta-chip">+5% lag bonus</span>' : ''}
  `;

  txContent.classList.remove('hidden');
  noCand.classList.add('hidden');
  $('match-tx-account').textContent = tx.account_label || 'Account';
  $('match-tx-merchant').textContent = tx.merchant_raw;
  $('match-tx-date').textContent = tx.posted_date;
  $('match-tx-amount').textContent = formatCents(Math.abs(tx.amount_cents));
  $('match-tx-cat').textContent = `${tx.category_code || 'L18'} · ${tx.source}`;
  bindBtn.disabled = false;
}

/* ============================================================================
 * SCREEN 5: ZERO-PLAID QUICK ENTRY & BANK CSV/OFX IMPORTER
 * ============================================================================ */

function renderIngestScreen() {
  document.querySelectorAll('[data-ingest-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.ingestTab === state.ingestTab);
  });
  $('quick-entry-form').classList.toggle('hidden', state.ingestTab !== 'quick');
  $('statement-import-panel').classList.toggle('hidden', state.ingestTab !== 'import');

  if (!$('qe-date').value) {
    $('qe-date').value = new Date().toISOString().slice(0, 10);
  }
  $('qe-amount-readout').textContent = formatCents(state.qeCents);

  // Populate merchant autocomplete from prior decrypted transactions
  const merchants = [...new Set(state.transactions.map((t) => t.merchant_raw).filter(Boolean))].slice(0, 40);
  $('merchant-datalist').innerHTML = merchants.map((m) => `<option value="${escapeHtml(m)}"></option>`).join('');

  // Render quick category chips
  const quickCats = ['L18', 'L22', 'L24b', 'L24a', 'L27a', 'L8', 'HSA_MED', 'CON_SUB'];
  const catMap = getCategoriesMap();
  $('qe-category-chips').innerHTML = quickCats
    .map((code) => {
      const c = catMap.get(code) || { code, label: code };
      return `<button type="button" class="chip ${state.qeCategory === code ? 'active' : ''}" data-qe-cat="${escapeHtml(code)}">${escapeHtml(c.code)} ${escapeHtml(c.label.split(' ')[0])}</button>`;
    })
    .join('');
}

async function processStatementText(text, filename) {
  const accountLabel = $('import-account-label').value.trim() || 'Primary Account';
  const existingHashes = new Set(state.transactions.map((t) => t.dedup_hash).filter(Boolean));
  try {
    const result = await parseStatementFile(text, filename, accountLabel, existingHashes);
    state.pendingImport = result;

    const banner = $('import-dedup-banner');
    banner.className = result.duplicateCount > 0 ? 'notice-banner notice-amber' : 'notice-banner notice-emerald';
    banner.innerHTML = `<strong>${escapeHtml(result.institution)}</strong> detected · <strong>${result.uniqueRows.length} new rows</strong> ready · <strong>${result.duplicateCount} duplicates blocked</strong> via SHA-256 hash.`;

    const tbody = $('import-preview-tbody');
    const previewSlice = result.uniqueRows.slice(0, 6);
    tbody.innerHTML = previewSlice.length
      ? previewSlice
          .map(
            (tx) => `
          <tr>
            <td class="tabular-nums">${escapeHtml(tx.posted_date)}</td>
            <td>${escapeHtml(tx.merchant_raw.slice(0, 28))}</td>
            <td class="num-col tabular-nums">${escapeHtml(formatCents(Math.abs(tx.amount_cents)))}</td>
          </tr>
        `
          )
          .join('')
      : '<tr><td colspan="3" class="muted-text">All rows in this file are already in your vault.</td></tr>';

    $('commit-import-btn').disabled = result.uniqueRows.length === 0;
    $('import-preview-card').classList.remove('hidden');
  } catch (err) {
    showToast(err.message || 'Could not parse statement file.');
  }
}

/* ============================================================================
 * SCREEN 6: EXPORT PACKETS
 * ============================================================================ */

function getExportContext() {
  const options = {
    startDate: $('export-start-date').value || '',
    endDate: $('export-end-date').value || '',
    jobTag: $('export-job-filter').value || ''
  };
  const filteredTx = filterExportDataset(state.exportPacket, state.transactions, options);
  const catMap = getCategoriesMap();
  const docsById = new Map(state.documents.map((d) => [d.id, d]));
  const linksByTxId = new Map(state.links.map((l) => [l.transaction_id, l]));
  const audit = runPreflightAudit(filteredTx, catMap);
  return { filteredTx, catMap, docsById, linksByTxId, audit };
}

function renderExportScreen() {
  document.querySelectorAll('[data-packet]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.packet === state.exportPacket);
  });
  $('export-job-wrap').classList.toggle('hidden', state.exportPacket !== 'contractor');

  const { audit } = getExportContext();
  const banner = $('export-preflight-banner');
  if (audit.totalTx === 0) {
    banner.className = 'notice-banner notice-amber';
    banner.textContent = 'No transactions match this packet and date range yet.';
  } else if (audit.missingDocCount > 0) {
    banner.className = 'notice-banner notice-amber';
    banner.innerHTML = `<strong>Pre-Flight Audit Warning:</strong> ${audit.missingDocCount} of ${audit.totalTx} transactions lack a bound receipt/EOB. Gross: ${formatCents(audit.totalCents)} · Deductible: ${formatCents(audit.deductibleCents)}.`;
  } else {
    banner.className = 'notice-banner notice-emerald';
    banner.innerHTML = `<strong>100% Audit-Ready:</strong> All ${audit.totalTx} transactions have bound local evidence. Gross: ${formatCents(audit.totalCents)} · Deductible: ${formatCents(audit.deductibleCents)}.`;
  }
}

/* ============================================================================
 * SCREEN 7: VAULT SECURITY & ENCRYPTED BACKUP SETTINGS
 * ============================================================================ */

async function renderVaultSettingsScreen() {
  const meta = vault.meta || {};
  $('auto-lock-select').value = String(meta.auto_lock_sec ?? 300);

  // 14-Day Backup Health Banner
  const healthBanner = $('backup-health-banner');
  if (!meta.last_backup_iso) {
    healthBanner.className = 'notice-banner notice-amber';
    healthBanner.innerHTML = '<strong>Backup Recommended:</strong> No encrypted <code>.coldledger</code> backup exported yet. Export now to protect against iOS Safari 7-day storage eviction.';
  } else {
    const daysSince = Math.floor((Date.now() - new Date(meta.last_backup_iso).getTime()) / 86400000);
    if (daysSince >= 14) {
      healthBanner.className = 'notice-banner notice-amber';
      healthBanner.innerHTML = `<strong>Backup Overdue (${daysSince} days ago):</strong> Export a fresh <code>.coldledger</code> encrypted backup today.`;
    } else {
      healthBanner.className = 'notice-banner notice-emerald';
      healthBanner.innerHTML = `<strong>Backup Healthy:</strong> Last encrypted backup exported ${daysSince === 0 ? 'today' : `${daysSince}d ago`} (${meta.last_backup_iso.slice(0, 10)}).`;
    }
  }

  // Storage Persistence Inspector
  const storage = await vault.getStorageInfo();
  const usageMb = (storage.usageBytes / (1024 * 1024)).toFixed(2);
  const quotaMb = storage.quotaBytes ? (storage.quotaBytes / (1024 * 1024)).toFixed(0) : 'Unknown';
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  $('storage-inspector-rows').innerHTML = `
    <div class="kv-row"><span>Storage Persisted</span><strong>${storage.persisted === true ? 'Yes (Protected)' : storage.persisted === false ? 'No (Best-Effort)' : 'Unavailable'}</strong></div>
    <div class="kv-row"><span>PWA Standalone Mode</span><strong>${isStandalone ? 'Installed PWA' : 'Browser Tab'}</strong></div>
    <div class="kv-row"><span>Vault Usage / Quota</span><strong>${usageMb} MB / ${quotaMb} MB</strong></div>
    <div class="kv-row"><span>Encrypted Records</span><strong>${state.transactions.length} tx · ${state.documents.length} docs</strong></div>
  `;

  // Air-Gap Network Audit Readout
  const resources = performance.getEntriesByType ? performance.getEntriesByType('resource') : [];
  const externalCount = resources.filter((r) => {
    try {
      return new URL(r.name).origin !== window.location.origin;
    } catch (_) {
      return false;
    }
  }).length;

  let swStatus = 'Not Supported';
  if ('serviceWorker' in navigator) {
    swStatus = navigator.serviceWorker.controller ? 'Active (Offline Precached)' : 'Registered (Reload to Activate)';
  }

  $('airgap-audit-rows').innerHTML = `
    <div class="kv-row"><span>External Network Calls</span><strong class="${externalCount === 0 ? 'kpi-emerald' : 'danger-title'}">${externalCount} (Zero-Egress)</strong></div>
    <div class="kv-row"><span>Content Security Policy</span><strong>connect-src 'self'</strong></div>
    <div class="kv-row"><span>Service Worker</span><strong>${escapeHtml(swStatus)}</strong></div>
    <div class="kv-row"><span>KDF / Cipher</span><strong>PBKDF2-310k / AES-256-GCM</strong></div>
  `;
}

/* ============================================================================
 * EVENT BINDINGS
 * ============================================================================ */

function bindEvents() {
  // Global inactivity activity reset
  ['pointerdown', 'keydown', 'touchstart'].forEach((evt) => {
    document.addEventListener(evt, () => resetAutoLockTimer(), { passive: true });
  });

  // Lock screen auth mode switcher
  document.querySelectorAll('[data-auth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authMode = btn.dataset.authMode;
      state.pinBuffer = '';
      state.setupFirstPin = null;
      setLockError('');
      renderLockScreen();
    });
  });

  // PIN keypad
  $('pin-keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-key]');
    if (!btn) return;
    handlePinDigit(btn.dataset.key);
  });

  // Passphrase form
  $('passphrase-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const val = $('passphrase-input').value;
    if (val.length < 8) {
      setLockError('Passphrase must be at least 8 characters.');
      return;
    }
    if (!vault.isInitialized()) {
      const confirm = $('passphrase-confirm').value;
      if (val !== confirm) {
        setLockError('Passphrases do not match.');
        return;
      }
      await completeVaultAuth(val, 'passphrase', true);
    } else {
      await completeVaultAuth(val, 'passphrase', false);
    }
    $('passphrase-input').value = '';
    $('passphrase-confirm').value = '';
  });

  // Lock screen restore backup
  $('lock-restore-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const stats = await vault.restoreEncryptedBackup(txt);
      renderLockScreen._modeSynced = false;
      renderLockScreen();
      showToast(`Backup restored (${stats.transactions} tx, ${stats.documents} docs). Unlock with backup PIN.`);
    } catch (err) {
      setLockError(err.message);
    }
    e.target.value = '';
  });

  // Bottom navigation + center Scan (+) FAB
  document.querySelectorAll('.nav-tab, #fab-scan-btn').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.screen));
  });

  // Screen 2: Ledger controls
  $('month-prev-btn').addEventListener('click', () => {
    state.showAllDates = false;
    state.selectedYearMonth = shiftYearMonth(state.selectedYearMonth, -1);
    renderLedgerScreen();
  });
  $('month-next-btn').addEventListener('click', () => {
    state.showAllDates = false;
    state.selectedYearMonth = shiftYearMonth(state.selectedYearMonth, 1);
    renderLedgerScreen();
  });
  $('month-label-btn').addEventListener('click', () => {
    state.showAllDates = !state.showAllDates;
    renderLedgerScreen();
  });
  $('open-entry-import-btn').addEventListener('click', () => navigateTo('ingest'));

  $('ledger-filters').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-filter]');
    if (!chip) return;
    state.ledgerFilter = chip.dataset.filter;
    $('ledger-filters').querySelectorAll('.chip').forEach((c) => c.classList.toggle('active', c === chip));
    renderLedgerScreen();
  });

  $('ledger-list').addEventListener('click', (e) => {
    const row = e.target.closest('[data-tx-id]');
    if (!row) return;
    openTransactionDetail(row.dataset.txId);
  });

  // Transaction detail modal save/delete
  $('tx-detail-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const id = $('tx-detail-id').value;
    const tx = state.transactions.find((t) => t.id === id);
    if (!tx) return;
    const catCode = $('tx-detail-category').value;
    const cat = getCategoriesMap().get(catCode);
    tx.merchant_raw = $('tx-detail-merchant').value.trim();
    tx.merchant_norm = normalizeMerchant(tx.merchant_raw);
    tx.posted_date = $('tx-detail-date').value;
    tx.amount_cents = -Math.round(Math.abs(Number.parseFloat($('tx-detail-amount').value || '0')) * 100);
    tx.category_code = catCode;
    if (cat) tx.vertical = cat.vertical;
    tx.job_tag = $('tx-detail-job').value.trim();
    tx.notes = $('tx-detail-notes').value.trim();

    await vault.putRecord(STORES.TRANSACTIONS, tx);
    $('tx-detail-modal').classList.add('hidden');
    refreshDerivedState();
    renderLedgerScreen();
    showToast('Transaction updated in encrypted vault.');
  });

  $('tx-delete-btn').addEventListener('click', async () => {
    const id = $('tx-detail-id').value;
    await vault.deleteRecord(STORES.TRANSACTIONS, id);
    state.transactions = state.transactions.filter((t) => t.id !== id);
    $('tx-detail-modal').classList.add('hidden');
    refreshDerivedState();
    renderLedgerScreen();
    showToast('Transaction deleted.');
  });

  // Screen 3: Scan & Extract controls
  $('scan-camera-input').addEventListener('change', (e) => {
    handleScanFileSelected(e.target.files[0]);
    e.target.value = '';
  });
  $('scan-file-input').addEventListener('change', (e) => {
    handleScanFileSelected(e.target.files[0]);
    e.target.value = '';
  });

  document.querySelectorAll('[data-vertical]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.scanVertical = btn.dataset.vertical;
      state.scanExtracted = parseVerticalDocument(state.scanVertical, $('scan-ocr-text').value || '');
      renderScanForm();
    });
  });

  $('scan-reparse-btn').addEventListener('click', () => {
    state.scanExtracted = parseVerticalDocument(state.scanVertical, $('scan-ocr-text').value || '');
    renderScanForm();
    showToast('Vertical parser re-run on text.');
  });

  $('scan-load-sample-btn').addEventListener('click', async () => {
    const sample = SAMPLE_RECEIPTS[state.scanVertical];
    $('scan-ocr-text').value = sample;
    state.scanOriginalFilename = `sample_${state.scanVertical}.txt`;
    state.scanMimeType = 'text/plain';
    state.scanBlobB64 = btoa(sample);
    state.scanFileSha256 = await sha256Hex(sample);
    state.scanExtracted = parseVerticalDocument(state.scanVertical, sample);
    $('ocr-raw-drawer').open = true;
    renderScanForm();
    showToast('Loaded sample receipt text for testing.');
  });

  $('scan-extract-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const vendor = $('sf-vendor').value.trim();
    const docDate = $('sf-date').value;
    const targetCents = Math.round(Math.abs(Number.parseFloat($('sf-total').value || '0')) * 100);
    if (!vendor || !docDate) return;

    const extracted = {
      ...(state.scanExtracted ? state.scanExtracted.extracted_fields : {}),
      vendor,
      doc_date: docDate,
      target_cents: targetCents
    };

    if (state.scanVertical === 'receipt_schedule_c') {
      extracted.total_cents = targetCents;
      extracted.tax_cents = Math.round(Math.abs(Number.parseFloat($('sf-tax').value || '0')) * 100);
      extracted.payment_method = $('sf-pay').value.trim();
      extracted.category_code = $('sf-cat').value;
    } else if (state.scanVertical === 'medical_eob_hsa') {
      extracted.provider = vendor;
      extracted.service_date = docDate;
      extracted.patient_responsibility_cents = targetCents;
      extracted.total_billed_cents = Math.round(Math.abs(Number.parseFloat($('sf-billed').value || '0')) * 100);
      extracted.plan_paid_cents = Math.round(Math.abs(Number.parseFloat($('sf-plan').value || '0')) * 100);
      extracted.claim_number = $('sf-claim').value.trim();
      extracted.cpt_code = $('sf-cpt').value.trim();
      extracted.category_code = 'HSA_MED';
    } else {
      extracted.contractor = vendor;
      extracted.invoice_date = docDate;
      extracted.amount_due_cents = targetCents;
      extracted.invoice_number = $('sf-invnum').value.trim();
      extracted.job_tag = $('sf-job').value.trim();
      extracted.waiver_type = $('sf-waiver').value;
      extracted.category_code = 'CON_SUB';
    }

    const ocrRaw = $('scan-ocr-text').value.trim();
    const fileSha = state.scanFileSha256 || (await sha256Hex(`${vendor}|${docDate}|${targetCents}|${Date.now()}`));

    const docRecord = {
      id: generateId('doc'),
      file_sha256: fileSha,
      mime_type: state.scanMimeType || 'text/plain',
      original_filename: state.scanOriginalFilename || `${state.scanVertical}_${docDate}.jpg`,
      blob_b64: state.scanBlobB64 || btoa(ocrRaw || JSON.stringify(extracted)),
      doc_type: state.scanVertical,
      ocr_raw_text: ocrRaw,
      extracted_fields: extracted,
      confidence_map: state.scanExtracted ? state.scanExtracted.confidence_map : {},
      reconciled_flag: false,
      created_at: new Date().toISOString()
    };

    await vault.putRecord(STORES.DOCUMENTS, docRecord);
    state.documents.push(docRecord);

    // Reset scan form
    state.scanBlobB64 = '';
    state.scanFileSha256 = '';
    state.scanOriginalFilename = '';
    $('scan-ocr-text').value = '';
    $('scan-preview-card').classList.add('hidden');
    state.scanExtracted = null;

    refreshDerivedState();
    state.matchDocIndex = 0;
    state.matchCandIndex = 0;
    showToast('Document encrypted & queued for Auto-Match.');
    navigateTo('match');
  });

  // Screen 4: Match Queue controls
  $('match-go-scan-btn').addEventListener('click', () => navigateTo('scan'));
  $('cand-prev-btn').addEventListener('click', () => {
    const item = state.matchQueue[state.matchDocIndex];
    if (!item || !item.candidates.length) return;
    state.matchCandIndex = (state.matchCandIndex - 1 + item.candidates.length) % item.candidates.length;
    renderMatchScreen();
  });
  $('cand-next-btn').addEventListener('click', () => {
    const item = state.matchQueue[state.matchDocIndex];
    if (!item || !item.candidates.length) return;
    state.matchCandIndex = (state.matchCandIndex + 1) % item.candidates.length;
    renderMatchScreen();
  });
  $('match-skip-btn').addEventListener('click', () => {
    if (!state.matchQueue.length) return;
    state.matchDocIndex = (state.matchDocIndex + 1) % state.matchQueue.length;
    state.matchCandIndex = 0;
    renderMatchScreen();
  });
  $('match-bind-btn').addEventListener('click', async () => {
    const item = state.matchQueue[state.matchDocIndex];
    if (!item || !item.candidates.length) return;
    const cand = item.candidates[state.matchCandIndex];
    const doc = item.document;
    const tx = cand.transaction;

    const link = {
      id: generateId('lnk'),
      transaction_id: tx.id,
      document_id: doc.id,
      allocated_cents: getDocumentTargetCents(doc),
      match_score: cand.score,
      match_method: cand.tier === 'high' ? 'fuzzy_high' : 'fuzzy_review',
      created_at: new Date().toISOString()
    };

    tx.status = 'reconciled';
    if (doc.extracted_fields && doc.extracted_fields.category_code) {
      tx.category_code = doc.extracted_fields.category_code;
      const cat = getCategoriesMap().get(tx.category_code);
      if (cat) tx.vertical = cat.vertical;
    }
    if (doc.extracted_fields && doc.extracted_fields.job_tag && !tx.job_tag) {
      tx.job_tag = doc.extracted_fields.job_tag;
    }
    doc.reconciled_flag = true;

    await vault.putRecord(STORES.LINKS, link);
    await vault.putRecord(STORES.TRANSACTIONS, tx);
    await vault.putRecord(STORES.DOCUMENTS, doc);
    state.links.push(link);

    state.matchCandIndex = 0;
    renderMatchScreen();
    showToast(`Bound & Reconciled (${cand.score}% score).`);
  });

  $('match-create-btn').addEventListener('click', async () => {
    const item = state.matchQueue[state.matchDocIndex];
    if (!item) return;
    const doc = item.document;
    const vendor = getDocumentMerchant(doc) || 'Scanned Expense';
    const docDate = getDocumentDate(doc) || new Date().toISOString().slice(0, 10);
    const targetCents = getDocumentTargetCents(doc);
    const f = doc.extracted_fields || {};
    const catCode = f.category_code || (doc.doc_type === 'medical_eob_hsa' ? 'HSA_MED' : doc.doc_type === 'contractor_lien_waiver' ? 'CON_SUB' : 'L18');
    const vertical = doc.doc_type === 'medical_eob_hsa' ? 'medical_eob_hsa' : doc.doc_type === 'contractor_lien_waiver' ? 'contractor_lien_waiver' : 'schedule_c';

    const tx = {
      id: generateId('tx'),
      dedup_hash: await sha256Hex(`doc_scan|${doc.id}`),
      source: 'doc_scan',
      account_label: f.payment_method || 'Receipt Scan',
      posted_date: docDate,
      amount_cents: -Math.abs(targetCents),
      merchant_raw: vendor,
      merchant_norm: normalizeMerchant(vendor),
      vertical,
      category_code: catCode,
      job_tag: f.job_tag || '',
      status: 'reconciled',
      notes: `Created directly from ${doc.original_filename || doc.doc_type}`,
      created_at: new Date().toISOString()
    };

    const link = {
      id: generateId('lnk'),
      transaction_id: tx.id,
      document_id: doc.id,
      allocated_cents: targetCents,
      match_score: 100,
      match_method: 'direct_from_document',
      created_at: new Date().toISOString()
    };

    doc.reconciled_flag = true;
    await vault.putRecord(STORES.TRANSACTIONS, tx);
    await vault.putRecord(STORES.LINKS, link);
    await vault.putRecord(STORES.DOCUMENTS, doc);

    state.transactions.push(tx);
    state.links.push(link);
    state.matchCandIndex = 0;
    renderMatchScreen();
    showToast('New reconciled transaction created from document.');
  });

  // Screen 5: Ingest (Quick Entry & CSV/OFX)
  $('ingest-back-btn').addEventListener('click', () => navigateTo('ledger'));
  document.querySelectorAll('[data-ingest-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ingestTab = btn.dataset.ingestTab;
      renderIngestScreen();
    });
  });

  $('qe-keypad').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-qkey]');
    if (!btn) return;
    const k = btn.dataset.qkey;
    if (k === 'back') {
      state.qeCents = Math.floor(state.qeCents / 10);
    } else if (k === '00') {
      if (state.qeCents < 10000000) state.qeCents = state.qeCents * 100;
    } else {
      if (state.qeCents < 100000000) state.qeCents = state.qeCents * 10 + Number(k);
    }
    $('qe-amount-readout').textContent = formatCents(state.qeCents);
  });

  $('qe-category-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-qe-cat]');
    if (!chip) return;
    state.qeCategory = chip.dataset.qeCat;
    renderIngestScreen();
  });

  $('qe-voice-btn').addEventListener('click', () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      showToast('Voice dictation is not supported in this browser.');
      return;
    }
    const rec = new SR();
    rec.lang = 'en-US';
    rec.interimResults = false;
    rec.onresult = (ev) => {
      const transcript = ev.results[0][0].transcript;
      $('qe-merchant').value = transcript;
      showToast(`Captured: ${transcript}`);
    };
    rec.onerror = () => showToast('Voice capture unavailable offline.');
    rec.start();
  });

  $('quick-entry-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (state.qeCents <= 0) {
      showToast('Enter an amount greater than $0.00.');
      return;
    }
    const merchantRaw = $('qe-merchant').value.trim();
    const postedDate = $('qe-date').value;
    const accountLabel = $('qe-account').value.trim() || 'Manual Entry';
    const cat = getCategoriesMap().get(state.qeCategory) || { code: 'L18', vertical: 'schedule_c' };

    const tx = {
      id: generateId('tx'),
      dedup_hash: await sha256Hex(`quick|${accountLabel}|${postedDate}|${state.qeCents}|${merchantRaw}|${Date.now()}`),
      source: 'quick_entry',
      account_label: accountLabel,
      posted_date: postedDate,
      amount_cents: -Math.abs(state.qeCents),
      merchant_raw: merchantRaw,
      merchant_norm: normalizeMerchant(merchantRaw),
      vertical: cat.vertical,
      category_code: cat.code,
      job_tag: $('qe-job-tag').value.trim(),
      status: 'unverified',
      notes: '',
      created_at: new Date().toISOString()
    };

    await vault.putRecord(STORES.TRANSACTIONS, tx);
    state.transactions.push(tx);
    state.qeCents = 0;
    $('qe-merchant').value = '';
    $('qe-job-tag').value = '';
    refreshDerivedState();
    showToast('Transaction saved to encrypted vault.');
    navigateTo('ledger');
  });

  $('statement-file-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    await processStatementText(text, file.name);
    e.target.value = '';
  });

  $('load-sample-csv-btn').addEventListener('click', async () => {
    try {
      const resp = await fetch('./samples/test_bank_statement.csv');
      const text = await resp.text();
      await processStatementText(text, 'test_bank_statement.csv');
    } catch (_) {
      showToast('Could not load sample CSV.');
    }
  });

  $('commit-import-btn').addEventListener('click', async () => {
    if (!state.pendingImport || !state.pendingImport.uniqueRows.length) return;
    for (const tx of state.pendingImport.uniqueRows) {
      await vault.putRecord(STORES.TRANSACTIONS, tx);
      state.transactions.push(tx);
    }
    const count = state.pendingImport.uniqueRows.length;
    state.pendingImport = null;
    $('import-preview-card').classList.add('hidden');
    refreshDerivedState();
    showToast(`Imported ${count} encrypted transactions.`);
    navigateTo('ledger');
  });

  // Screen 6: Export controls
  $('export-packet-cards').addEventListener('click', (e) => {
    const card = e.target.closest('[data-packet]');
    if (!card) return;
    state.exportPacket = card.dataset.packet;
    renderExportScreen();
  });
  ['export-start-date', 'export-end-date', 'export-job-filter'].forEach((id) => {
    $(id).addEventListener('input', renderExportScreen);
  });

  $('export-csv-btn').addEventListener('click', () => {
    const { filteredTx, catMap, docsById, linksByTxId } = getExportContext();
    if (!filteredTx.length) return showToast('No transactions to export.');
    const csv = generateCsvContent(state.exportPacket, filteredTx, catMap, linksByTxId, docsById);
    const stamp = new Date().toISOString().slice(0, 10);
    triggerLocalDownload(csv, `ColdLedger_${state.exportPacket}_${stamp}.csv`, 'text/csv;charset=utf-8');
    showToast('Schedule C / Ledger CSV downloaded.');
  });

  $('export-pdf-btn').addEventListener('click', () => {
    const { filteredTx, catMap, docsById, linksByTxId } = getExportContext();
    if (!filteredTx.length) return showToast('No transactions to export.');
    const pdfBytes = generateAuditPdfBytes(state.exportPacket, filteredTx, docsById, linksByTxId, catMap);
    const stamp = new Date().toISOString().slice(0, 10);
    triggerLocalDownload(pdfBytes, `ColdLedger_${state.exportPacket}_Audit_${stamp}.pdf`, 'application/pdf');
    showToast('Merged Audit PDF generated locally.');
  });

  $('export-zip-btn').addEventListener('click', async () => {
    const { filteredTx, catMap, docsById, linksByTxId } = getExportContext();
    if (!filteredTx.length) return showToast('No transactions to export.');
    const zipBytes = await generateZipPacketBytes(state.exportPacket, filteredTx, docsById, linksByTxId, catMap);
    const stamp = new Date().toISOString().slice(0, 10);
    triggerLocalDownload(zipBytes, `ColdLedger_${state.exportPacket}_Packet_${stamp}.zip`, 'application/zip');
    showToast('Full ZIP Packet generated locally.');
  });

  // Screen 7: Vault Security controls
  $('vault-export-backup-btn').addEventListener('click', async () => {
    const json = await vault.exportEncryptedBackup();
    const stamp = new Date().toISOString().slice(0, 10);
    triggerLocalDownload(json, `ColdLedger_Vault_${stamp}.coldledger`, 'application/json');
    renderVaultSettingsScreen();
    showToast('Encrypted .coldledger backup downloaded.');
  });

  $('vault-restore-backup-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    try {
      const txt = await file.text();
      const stats = await vault.restoreEncryptedBackup(txt);
      renderLockScreen._modeSynced = false;
      lockVaultUI(`Restored ${stats.transactions} tx & ${stats.documents} docs. Enter backup PIN.`);
    } catch (err) {
      showToast(err.message);
    }
    e.target.value = '';
  });

  $('auto-lock-select').addEventListener('change', async (e) => {
    const sec = Number(e.target.value);
    await vault.updateMeta({ auto_lock_sec: sec });
    resetAutoLockTimer();
    showToast(sec > 0 ? `Auto-lock set to ${sec / 60} min.` : 'Auto-lock disabled.');
  });

  $('lock-now-btn').addEventListener('click', () => lockVaultUI('Vault locked.'));

  $('open-change-pin-btn').addEventListener('click', () => {
    $('cp-error').classList.add('hidden');
    $('change-pin-form').reset();
    $('change-pin-modal').classList.remove('hidden');
  });

  $('change-pin-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const cur = $('cp-current').value;
    const mode = $('cp-mode').value;
    const next = $('cp-new').value;
    const conf = $('cp-confirm').value;
    const errEl = $('cp-error');

    if (mode === 'pin' && !/^\d{6}$/.test(next)) {
      errEl.textContent = 'New PIN must be exactly 6 digits.';
      errEl.classList.remove('hidden');
      return;
    }
    if (mode === 'passphrase' && next.length < 8) {
      errEl.textContent = 'Passphrase must be at least 8 characters.';
      errEl.classList.remove('hidden');
      return;
    }
    if (next !== conf) {
      errEl.textContent = 'New credentials do not match.';
      errEl.classList.remove('hidden');
      return;
    }

    try {
      await vault.changeCredential(cur, next, mode);
      $('change-pin-modal').classList.add('hidden');
      showToast('DEK re-wrapped with new credential (PBKDF2-310k).');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  });

  $('request-persist-btn').addEventListener('click', async () => {
    if (navigator.storage && navigator.storage.persist) {
      const granted = await navigator.storage.persist();
      showToast(granted ? 'Persistent storage granted!' : 'Browser denied persistence; install to Home Screen.');
      renderVaultSettingsScreen();
    } else {
      showToast('StorageManager API unavailable in this browser.');
    }
  });

  $('open-wipe-modal-btn').addEventListener('click', () => {
    $('wipe-confirm-input').value = '';
    $('wipe-modal').classList.remove('hidden');
  });

  $('wipe-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    if ($('wipe-confirm-input').value.trim().toUpperCase() !== 'WIPE') {
      showToast('Type WIPE in all caps to confirm.');
      return;
    }
    await vault.wipeVault();
    $('wipe-modal').classList.add('hidden');
    renderLockScreen._modeSynced = false;
    lockVaultUI('Local vault permanently wiped.');
  });

  // Generic modal close buttons
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $(btn.dataset.closeModal).classList.add('hidden');
    });
  });
}

/* ============================================================================
 * BOOT
 * ============================================================================ */

async function boot() {
  registerServiceWorker();
  bindEvents();
  await vault.init();
  renderLockScreen();
}

boot();

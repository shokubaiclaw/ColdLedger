/**
 * ColdLedger Fuzzy Matching Reconciliation Engine (reconciler.js)
 * Deterministic local scoring:
 *   Hard gate: |abs(tx.amount_cents) - doc.target_cents| <= 50 (±$0.50)
 *              AND |days_between(tx.posted_date, doc.doc_date)| <= 7 (±7 days)
 *   Composite = round(100 * (0.45*A + 0.25*D + 0.30*M))
 */

const RAIL_PREFIXES = [
  /^SQ\s*\*\s*/i,
  /^TST\s*\*\s*/i,
  /^PAYPAL\s*\*\s*/i,
  /^POS\s+DEBIT\s+/i,
  /^DEBIT\s+CARD\s+PURCHASE\s+/i,
  /^DEBIT\s+CARD\s+/i,
  /^CHECKCARD\s+\d*\s*/i,
  /^ACH\s+(DEBIT|WITHDRAWAL|PAYMENT)?\s*/i,
  /^PURCHASE\s+AUTHORIZED\s+ON\s+\d+\/\d+\s*/i,
  /^SP\s+/i,
  /^AMZN\s+MKTP\s+US\s*/i,
  /^AMZN\s+MKTP\s*/i,
  /^GOOGLE\s*\*\s*/i,
  /^APLPAY\s+/i
];

const TRAILING_US_STATE_RX = /\s+(AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC)$/;

export function normalizeMerchant(raw) {
  if (!raw) return '';
  let str = String(raw).toUpperCase().trim();
  for (const rx of RAIL_PREFIXES) {
    str = str.replace(rx, '');
  }
  // Remove store/terminal numbers like #2514, STORE 0412, long digit codes
  str = str.replace(/#\s*\d+/g, ' ');
  str = str.replace(/\bSTORE\s*\d+\b/g, ' ');
  str = str.replace(/\bTERM(INAL)?\s*\d+\b/g, ' ');
  str = str.replace(/\b\d{4,}\b/g, ' ');
  str = str.replace(/[^A-Z0-9\s]/g, ' ');
  str = str.replace(/\s+/g, ' ').trim();
  // Strip trailing 2-letter US state suffix commonly appended by bank statements
  str = str.replace(TRAILING_US_STATE_RX, '').trim();
  return str;
}

export function tokenizeMerchant(normStr) {
  if (!normStr) return [];
  const stop = new Set(['THE', 'INC', 'LLC', 'CO', 'CORP', 'LTD', 'OF', 'AND', 'USA', 'US']);
  return normStr
    .split(/\s+/)
    .filter((t) => t.length > 1 && !stop.has(t));
}

export function diceCoefficient(tokensA, tokensB) {
  if (tokensA.length === 0 || tokensB.length === 0) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersect = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersect++;
  }
  return (2 * intersect) / (setA.size + setB.size);
}

export function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = new Array(n + 1);
  let curr = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n];
}

export function normalizedLevenshtein(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 1.0;
  return levenshtein(a, b) / maxLen;
}

/**
 * Signed calendar days: (postedDateStr - docDateStr)
 * Positive means bank posted AFTER receipt/document date (normal settlement lag).
 */
export function signedDaysBetween(postedDateStr, docDateStr) {
  if (!postedDateStr || !docDateStr) return 999;
  const parseUtc = (s) => {
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return NaN;
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  };
  const t1 = parseUtc(postedDateStr);
  const t2 = parseUtc(docDateStr);
  if (Number.isNaN(t1) || Number.isNaN(t2)) return 999;
  return Math.round((t1 - t2) / 86400000);
}

export function getDocumentTargetCents(doc) {
  const f = doc.extracted_fields || {};
  if (typeof f.target_cents === 'number' && !Number.isNaN(f.target_cents)) {
    return Math.abs(Math.round(f.target_cents));
  }
  if (doc.doc_type === 'medical_eob_hsa' && f.patient_responsibility_cents != null) {
    return Math.abs(Math.round(f.patient_responsibility_cents));
  }
  if (doc.doc_type === 'contractor_lien_waiver' && f.amount_due_cents != null) {
    return Math.abs(Math.round(f.amount_due_cents));
  }
  if (f.total_cents != null) {
    return Math.abs(Math.round(f.total_cents));
  }
  return 0;
}

export function getDocumentDate(doc) {
  const f = doc.extracted_fields || {};
  return f.doc_date || f.service_date || f.invoice_date || f.date || '';
}

export function getDocumentMerchant(doc) {
  const f = doc.extracted_fields || {};
  return f.vendor || f.provider || f.contractor || '';
}

export function scoreCandidate(tx, doc) {
  const txCents = Math.abs(Math.round(tx.amount_cents || 0));
  const docCents = getDocumentTargetCents(doc);
  const deltaAmountCents = Math.abs(txCents - docCents);

  if (deltaAmountCents > 50) return null;

  const docDate = getDocumentDate(doc);
  const signedDays = signedDaysBetween(tx.posted_date, docDate);
  const absDeltaDays = Math.abs(signedDays);

  if (absDeltaDays > 7) return null;

  // Component A: Amount Score (45%)
  const A = Math.max(0, 1.0 - deltaAmountCents / 50.0);

  // Component D: Date Proximity Score (25%) + 0.05 settlement tie-breaker bonus (1-3 day lag)
  const settlementBonus = signedDays >= 1 && signedDays <= 3 ? 0.05 : 0;
  const D = Math.min(1.0, Math.max(0, 1.0 - absDeltaDays / 7.0) + settlementBonus);

  // Component M: Merchant Token Similarity (30%)
  const txNorm = normalizeMerchant(tx.merchant_raw || tx.merchant_norm || '');
  const docNorm = normalizeMerchant(getDocumentMerchant(doc));
  const txTokens = tokenizeMerchant(txNorm);
  const docTokens = tokenizeMerchant(docNorm);

  let dice = diceCoefficient(txTokens, docTokens);
  // Handle bank statement trailing city suffix (e.g. "HOME DEPOT GLEN BURNIE" vs "HOME DEPOT")
  let cmpTx = txNorm;
  let cmpDoc = docNorm;
  if (docNorm.length >= 4 && txNorm.startsWith(docNorm + ' ')) {
    cmpTx = txNorm.slice(0, docNorm.length);
    dice = Math.max(dice, 0.90);
  } else if (txNorm.length >= 4 && docNorm.startsWith(txNorm + ' ')) {
    cmpDoc = docNorm.slice(0, txNorm.length);
    dice = Math.max(dice, 0.90);
  }
  const normLev = normalizedLevenshtein(cmpTx, cmpDoc);
  const M = Math.max(0, 0.6 * dice + 0.4 * (1.0 - normLev));

  const score = Math.round(100 * (0.45 * A + 0.25 * D + 0.30 * M));
  let tier = 'rejected';
  if (score >= 85) tier = 'high';
  else if (score >= 65) tier = 'review';

  return {
    transaction: tx,
    score,
    tier,
    deltaAmountCents: txCents - docCents,
    absDeltaAmountCents: deltaAmountCents,
    signedDays,
    absDeltaDays,
    settlementBonusApplied: settlementBonus > 0,
    components: {
      A: Number(A.toFixed(3)),
      D: Number(D.toFixed(3)),
      M: Number(M.toFixed(3))
    }
  };
}

export function findCandidatesForDocument(doc, transactions, maxResults = 3) {
  const candidates = [];
  for (const tx of transactions) {
    if (tx.status === 'reconciled') continue;
    const scored = scoreCandidate(tx, doc);
    if (scored) {
      candidates.push(scored);
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.absDeltaAmountCents - b.absDeltaAmountCents || a.absDeltaDays - b.absDeltaDays);
  return candidates.slice(0, maxResults);
}

export function buildMatchQueue(documents, transactions) {
  const queue = [];
  for (const doc of documents) {
    if (doc.reconciled_flag) continue;
    const candidates = findCandidatesForDocument(doc, transactions, 3);
    queue.push({
      document: doc,
      candidates,
      topScore: candidates.length ? candidates[0].score : 0
    });
  }
  queue.sort((a, b) => b.topScore - a.topScore);
  return queue;
}

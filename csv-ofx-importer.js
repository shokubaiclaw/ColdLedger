/**
 * ColdLedger Zero-Plaid Bank CSV & OFX/QFX Importer (csv-ofx-importer.js)
 * Auto-detects Chase, AmEx, Bank of America, Capital One, Wells Fargo CSVs & OFX/QFX.
 * Enforces deterministic SHA-256 deduplication hashing.
 */

import { sha256Hex, generateId } from './crypto-vault.js';
import { normalizeMerchant } from './reconciler.js';

function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseCsvMatrix(text) {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    rows.push(parseCsvLine(line));
  }
  return rows;
}

export function normalizeDateIso(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  // YYYY-MM-DD
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  }
  // MM/DD/YYYY or MM-DD-YYYY
  m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2,4})/);
  if (m) {
    const yr = m[3].length === 2 ? `20${m[3]}` : m[3];
    return `${yr}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  // OFX YYYYMMDD...
  m = s.match(/^(\d{4})(\d{2})(\d{2})/);
  if (m) {
    return `${m[1]}-${m[2]}-${m[3]}`;
  }
  return '';
}

function parseMoneyCents(raw) {
  if (raw == null || raw === '') return null;
  let s = String(raw).trim();
  let neg = false;
  if (s.startsWith('(') && s.endsWith(')')) {
    neg = true;
    s = s.slice(1, -1);
  }
  s = s.replace(/[$,\s]/g, '');
  const num = Number.parseFloat(s);
  if (Number.isNaN(num)) return null;
  const cents = Math.round(num * 100);
  return neg ? -Math.abs(cents) : cents;
}

function inferCategoryAndVertical(merchantNorm, bankCategory = '') {
  const text = `${merchantNorm} ${bankCategory}`.toUpperCase();
  if (/(HOSPITAL|MEDICAL|CLINIC|PHARMACY|CVS|WALGREENS|DENTAL|OPTOMETRY|DOCTOR|LABCORP|QUEST|HOPKINS|URGENT CARE|HEALTH)/.test(text)) {
    return { vertical: 'medical_eob_hsa', category_code: 'HSA_MED' };
  }
  if (/(MASONRY|CONCRETE|CONTRACTOR|PLUMBING|ELECTRICAL|ROOFING|EXCAVAT|HARDSCAP|LUMBER|SUBCONTRACT)/.test(text)) {
    return { vertical: 'contractor_lien_waiver', category_code: 'CON_SUB' };
  }
  if (/(COFFEE|CAFE|RESTAURANT|GRILL|BISTRO|DINER|STARBUCKS|FOOD & DRINK|DINING|CHIPOTLE)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L24b' };
  }
  if (/(HOME DEPOT|LOWES|ACE HARDWARE|SUPPLY|SUPPLIES|HARBOR FREIGHT)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L22' };
  }
  if (/(STAPLES|OFFICE DEPOT|OFFICEMAX|USPS|FEDEX|UPS|PRINT)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L18' };
  }
  if (/(AWS|GITHUB|OPENAI|GOOGLE CLOUD|CLOUDFLARE|GODADDY|NAMECHEAP|VERCEL|SOFTWARE|MICROSOFT|ADOBE)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L27a' };
  }
  if (/(AIRLINE|DELTA|UNITED|SOUTHWEST|HOTEL|MARRIOTT|HILTON|UBER|LYFT|AIRBNB|TRAVEL)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L24a' };
  }
  if (/(SHELL|EXXON|CHEVRON|BP |FUEL|GAS|AUTOZONE)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L9' };
  }
  if (/(VERIZON|AT&T|T-MOBILE|COMCAST|XFINITY|ELECTRIC|UTILITIES)/.test(text)) {
    return { vertical: 'schedule_c', category_code: 'L25' };
  }
  return { vertical: 'schedule_c', category_code: 'L18' };
}

function detectCsvInstitution(rows) {
  if (!rows.length) return { institution: 'Unknown CSV', headerRowIndex: 0, mapping: null };

  // Scan first 8 rows for a recognizable header (BofA often has 5 summary lines at top)
  for (let i = 0; i < Math.min(8, rows.length); i++) {
    const hdr = rows[i].map((c) => c.toLowerCase().trim());
    const joined = hdr.join('|');

    // Chase Credit Card: Transaction Date, Post Date, Description, Category, Type, Amount
    if (hdr.includes('post date') && hdr.includes('description') && hdr.includes('amount')) {
      return {
        institution: 'Chase Card',
        headerRowIndex: i,
        invertSign: false,
        mapping: {
          date: hdr.indexOf('post date'),
          fallbackDate: hdr.indexOf('transaction date'),
          desc: hdr.indexOf('description'),
          amount: hdr.indexOf('amount'),
          category: hdr.indexOf('category')
        }
      };
    }

    // Chase Checking: Details, Posting Date, Description, Amount, Type, Balance
    if (hdr.includes('posting date') && hdr.includes('description') && hdr.includes('amount')) {
      return {
        institution: 'Chase Bank',
        headerRowIndex: i,
        invertSign: false,
        mapping: {
          date: hdr.indexOf('posting date'),
          desc: hdr.indexOf('description'),
          amount: hdr.indexOf('amount'),
          category: hdr.indexOf('type')
        }
      };
    }

    // Capital One: Transaction Date, Posted Date, Card No., Description, Category, Debit, Credit
    if (hdr.includes('posted date') && hdr.includes('debit') && hdr.includes('credit')) {
      return {
        institution: 'Capital One',
        headerRowIndex: i,
        invertSign: false,
        mapping: {
          date: hdr.indexOf('posted date'),
          fallbackDate: hdr.indexOf('transaction date'),
          desc: hdr.indexOf('description'),
          debit: hdr.indexOf('debit'),
          credit: hdr.indexOf('credit'),
          category: hdr.indexOf('category')
        }
      };
    }

    // Bank of America: Date, Description, Amount, Running Bal.
    if (hdr.includes('date') && hdr.includes('description') && hdr.includes('amount') && joined.includes('running bal')) {
      return {
        institution: 'Bank of America',
        headerRowIndex: i,
        invertSign: false,
        mapping: {
          date: hdr.indexOf('date'),
          desc: hdr.indexOf('description'),
          amount: hdr.indexOf('amount'),
          category: -1
        }
      };
    }

    // American Express: Date, Description, Amount (or Card Member / Account #) — AmEx charges are positive!
    if (hdr.includes('date') && hdr.includes('description') && hdr.includes('amount') && (hdr.includes('card member') || hdr.includes('account #') || hdr.length === 3)) {
      return {
        institution: 'American Express',
        headerRowIndex: i,
        invertSign: true,
        mapping: {
          date: hdr.indexOf('date'),
          desc: hdr.indexOf('description'),
          amount: hdr.indexOf('amount'),
          category: hdr.indexOf('category')
        }
      };
    }

    // Generic headed CSV
    const dateIdx = hdr.findIndex((h) => /date/.test(h));
    const descIdx = hdr.findIndex((h) => /(description|merchant|payee|name|memo)/.test(h));
    const amtIdx = hdr.findIndex((h) => /(amount|total)/.test(h));
    const debIdx = hdr.findIndex((h) => /debit/.test(h));
    const credIdx = hdr.findIndex((h) => /credit/.test(h));
    if (dateIdx !== -1 && descIdx !== -1 && (amtIdx !== -1 || debIdx !== -1)) {
      return {
        institution: 'Generic Bank CSV',
        headerRowIndex: i,
        invertSign: false,
        mapping: {
          date: dateIdx,
          desc: descIdx,
          amount: amtIdx,
          debit: debIdx,
          credit: credIdx,
          category: hdr.findIndex((h) => /category/.test(h))
        }
      };
    }
  }

  // Wells Fargo headerless 5-column format: "12/05/2026","-45.20","*","","MERCHANT NAME"
  if (rows[0].length >= 5 && normalizeDateIso(rows[0][0]) && parseMoneyCents(rows[0][1]) !== null) {
    return {
      institution: 'Wells Fargo (Headerless)',
      headerRowIndex: -1,
      invertSign: false,
      mapping: {
        date: 0,
        amount: 1,
        desc: 4,
        category: -1
      }
    };
  }

  return { institution: 'Unrecognized CSV', headerRowIndex: 0, mapping: null };
}

function parseOfxTransactions(text) {
  const acctMatch = text.match(/<ACCTID>([^<\r\n]+)/i);
  const detectedAccount = acctMatch ? acctMatch[1].trim().slice(-4) : '';
  const blocks = text.match(/<STMTTRN>[\s\S]*?<\/STMTTRN>/gi) || [];
  const items = [];

  const readTag = (block, tag) => {
    const rx = new RegExp(`<${tag}>([^<\\r\\n]+)`, 'i');
    const m = block.match(rx);
    return m ? m[1].trim() : '';
  };

  for (const block of blocks) {
    const fitid = readTag(block, 'FITID');
    const dtPosted = normalizeDateIso(readTag(block, 'DTPOSTED'));
    const trnAmt = parseMoneyCents(readTag(block, 'TRNAMT'));
    const name = readTag(block, 'NAME');
    const memo = readTag(block, 'MEMO');
    const merchantRaw = [name, memo].filter(Boolean).join(' — ') || 'OFX Transaction';
    if (!dtPosted || trnAmt === null) continue;
    items.push({
      fitid,
      posted_date: dtPosted,
      amount_cents: trnAmt,
      merchant_raw: merchantRaw,
      bank_category: readTag(block, 'TRNTYPE')
    });
  }

  return {
    institution: 'OFX / QFX Financial Statement',
    detectedAccount: detectedAccount ? `Account ••${detectedAccount}` : '',
    items
  };
}

export async function parseStatementFile(text, filename = 'statement.csv', accountLabel = 'Primary Account', existingDedupHashes = new Set()) {
  const isOfx = /\.(ofx|qfx)$/i.test(filename) || /<OFX>/i.test(text) || /<STMTTRN>/i.test(text);
  const effectiveAccount = (accountLabel || 'Primary Account').trim();

  const parsedRows = [];
  let institution = '';

  if (isOfx) {
    const ofx = parseOfxTransactions(text);
    institution = ofx.institution;
    for (const item of ofx.items) {
      const merchantNorm = normalizeMerchant(item.merchant_raw);
      const hashInput = item.fitid
        ? `${effectiveAccount}|${item.fitid}`
        : `${effectiveAccount}|${item.posted_date}|${item.amount_cents}|${merchantNorm}|0`;
      const dedupHash = await sha256Hex(hashInput);
      const inferred = inferCategoryAndVertical(merchantNorm, item.bank_category);
      parsedRows.push({
        id: generateId('tx'),
        dedup_hash: dedupHash,
        source: 'ofx_import',
        account_label: effectiveAccount,
        posted_date: item.posted_date,
        amount_cents: item.amount_cents,
        merchant_raw: item.merchant_raw,
        merchant_norm: merchantNorm,
        vertical: inferred.vertical,
        category_code: inferred.category_code,
        job_tag: '',
        status: 'unverified',
        notes: item.fitid ? `FITID: ${item.fitid}` : '',
        created_at: new Date().toISOString()
      });
    }
  } else {
    const matrix = parseCsvMatrix(text);
    const detected = detectCsvInstitution(matrix);
    institution = detected.institution;
    if (!detected.mapping) {
      throw new Error('Could not detect CSV columns. Ensure header includes Date, Description, and Amount (or Debit/Credit).');
    }

    const { mapping, headerRowIndex, invertSign } = detected;
    const occurrenceCounter = new Map();

    for (let i = headerRowIndex + 1; i < matrix.length; i++) {
      const row = matrix[i];
      if (!row || row.length < 3) continue;

      const rawDate = row[mapping.date] || (mapping.fallbackDate >= 0 ? row[mapping.fallbackDate] : '');
      const postedDate = normalizeDateIso(rawDate);
      const merchantRaw = (row[mapping.desc] || '').trim();
      if (!postedDate || !merchantRaw) continue;

      let amountCents = null;
      if (mapping.amount != null && mapping.amount >= 0) {
        amountCents = parseMoneyCents(row[mapping.amount]);
        if (amountCents !== null && invertSign) {
          amountCents = -amountCents;
        }
      } else {
        const deb = mapping.debit >= 0 ? parseMoneyCents(row[mapping.debit]) : null;
        const cred = mapping.credit >= 0 ? parseMoneyCents(row[mapping.credit]) : null;
        if (deb !== null && deb !== 0) amountCents = -Math.abs(deb);
        else if (cred !== null && cred !== 0) amountCents = Math.abs(cred);
      }

      if (amountCents === null) continue;

      const merchantNorm = normalizeMerchant(merchantRaw);
      const baseKey = `${effectiveAccount}|${postedDate}|${amountCents}|${merchantNorm}`;
      const occIndex = occurrenceCounter.get(baseKey) || 0;
      occurrenceCounter.set(baseKey, occIndex + 1);

      const dedupHash = await sha256Hex(`${baseKey}|${occIndex}`);
      const bankCat = mapping.category >= 0 ? (row[mapping.category] || '') : '';
      const inferred = inferCategoryAndVertical(merchantNorm, bankCat);

      parsedRows.push({
        id: generateId('tx'),
        dedup_hash: dedupHash,
        source: 'csv_import',
        account_label: effectiveAccount,
        posted_date: postedDate,
        amount_cents: amountCents,
        merchant_raw: merchantRaw,
        merchant_norm: merchantNorm,
        vertical: inferred.vertical,
        category_code: inferred.category_code,
        job_tag: '',
        status: 'unverified',
        notes: bankCat ? `Statement Category: ${bankCat}` : '',
        created_at: new Date().toISOString()
      });
    }
  }

  // Filter against existing vault hashes AND intra-file duplicates
  const seenNow = new Set(existingDedupHashes);
  const uniqueRows = [];
  const duplicateRows = [];

  for (const tx of parsedRows) {
    if (seenNow.has(tx.dedup_hash)) {
      duplicateRows.push(tx);
    } else {
      seenNow.add(tx.dedup_hash);
      uniqueRows.push(tx);
    }
  }

  return {
    institution,
    isOfx,
    totalParsed: parsedRows.length,
    uniqueRows,
    duplicateCount: duplicateRows.length
  };
}

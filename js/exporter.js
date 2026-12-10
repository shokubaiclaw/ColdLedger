/**
 * ColdLedger Air-Gapped Export Engine (exporter.js)
 * Generates client-side:
 *   1) IRS Schedule C / HSA / Contractor / Full Ledger CSV
 *   2) Merged Audit PDF (uses vendored jsPDF if present, or built-in pure-JS PDF 1.4 generator)
 *   3) Full ZIP Packet (uses vendored JSZip if present, or built-in pure-JS PKZIP CRC-32 builder)
 */

import { base64ToBytes } from './crypto-vault.js';

const enc = new TextEncoder();

export function formatCents(cents) {
  const num = (cents || 0) / 100;
  const sign = num < 0 ? '-' : '';
  return `${sign}$${Math.abs(num).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatAbsDollars(cents) {
  return (Math.abs(cents || 0) / 100).toFixed(2);
}

export function filterExportDataset(packetType, transactions, options = {}) {
  const { startDate = '', endDate = '', jobTag = '' } = options;
  const tagLower = jobTag.trim().toLowerCase();

  return transactions
    .filter((tx) => {
      if (startDate && tx.posted_date < startDate) return false;
      if (endDate && tx.posted_date > endDate) return false;
      if (packetType === 'schedule_c') {
        return tx.vertical === 'schedule_c' || /^L\d+/.test(tx.category_code || '');
      }
      if (packetType === 'hsa_fsa') {
        return tx.vertical === 'medical_eob_hsa' || tx.category_code === 'HSA_MED';
      }
      if (packetType === 'contractor') {
        const isCon = tx.vertical === 'contractor_lien_waiver' || tx.category_code === 'CON_SUB' || Boolean(tx.job_tag);
        if (!isCon) return false;
        if (tagLower && !(tx.job_tag || '').toLowerCase().includes(tagLower)) return false;
        return true;
      }
      return true;
    })
    .sort((a, b) => (a.posted_date || '').localeCompare(b.posted_date || ''));
}

export function runPreflightAudit(filteredTx, categoriesMap) {
  let totalCents = 0;
  let deductibleCents = 0;
  let reconciledCount = 0;
  const missingRows = [];

  for (const tx of filteredTx) {
    const absCents = Math.abs(tx.amount_cents || 0);
    totalCents += absCents;
    const cat = categoriesMap.get(tx.category_code) || { deductible_pct: 100 };
    deductibleCents += Math.round(absCents * ((cat.deductible_pct || 100) / 100));
    if (tx.status === 'reconciled') {
      reconciledCount++;
    } else {
      missingRows.push(tx);
    }
  }

  return {
    totalTx: filteredTx.length,
    reconciledCount,
    missingDocCount: missingRows.length,
    totalCents,
    deductibleCents,
    missingRows
  };
}

function csvEscape(val) {
  const s = val == null ? '' : String(val);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function generateCsvContent(packetType, filteredTx, categoriesMap, linksByTxId, docsById) {
  const headers = [
    'Posted Date',
    'Merchant',
    'Vertical',
    'Category Code',
    'Category Name',
    'Gross Amount (USD)',
    'Deductible %',
    'Deductible Amount (USD)',
    'Status',
    'Account',
    'Job Tag',
    'Match Score',
    'Bound Document',
    'Notes'
  ];

  const rows = [headers.map(csvEscape).join(',')];
  const rollupByCat = new Map();

  for (const tx of filteredTx) {
    const cat = categoriesMap.get(tx.category_code) || { code: tx.category_code || 'L18', label: tx.category_code || 'Other', deductible_pct: 100 };
    const absCents = Math.abs(tx.amount_cents || 0);
    const dedCents = Math.round(absCents * ((cat.deductible_pct || 100) / 100));
    const link = linksByTxId.get(tx.id);
    const doc = link ? docsById.get(link.document_id) : null;

    rows.push([
      tx.posted_date,
      tx.merchant_raw,
      tx.vertical,
      cat.code,
      cat.label,
      formatAbsDollars(absCents),
      `${cat.deductible_pct || 100}%`,
      formatAbsDollars(dedCents),
      tx.status,
      tx.account_label,
      tx.job_tag || '',
      link ? `${link.match_score}%` : '',
      doc ? (doc.original_filename || doc.id) : '',
      tx.notes || ''
    ].map(csvEscape).join(','));

    const prev = rollupByCat.get(cat.code) || { label: cat.label, pct: cat.deductible_pct || 100, gross: 0, ded: 0, count: 0 };
    prev.gross += absCents;
    prev.ded += dedCents;
    prev.count += 1;
    rollupByCat.set(cat.code, prev);
  }

  // Append IRS Schedule C / Category Rollup Summary
  rows.push('');
  rows.push(['SUMMARY BY CATEGORY', 'Label', 'Count', 'Deductible %', 'Gross Total (USD)', 'Deductible Total (USD)'].map(csvEscape).join(','));
  for (const [code, info] of rollupByCat.entries()) {
    rows.push([
      code,
      info.label,
      info.count,
      `${info.pct}%`,
      formatAbsDollars(info.gross),
      formatAbsDollars(info.ded)
    ].map(csvEscape).join(','));
  }

  // UTF-8 BOM for Excel / Apple Numbers compatibility
  return '\uFEFF' + rows.join('\r\n');
}

/* ============================================================================
 * Built-in Zero-Dependency Pure-JS PDF 1.4 Builder (Offline Fallback)
 * ============================================================================ */

function pdfEscape(str) {
  return String(str || '')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

class MiniPDFBuilder {
  constructor() {
    this.pages = [];
    this.currentOps = [];
    this.y = 740;
    this.newPage();
  }

  newPage() {
    if (this.currentOps.length > 0) {
      this.pages.push(this.currentOps.join('\n'));
    }
    this.currentOps = [];
    this.y = 750;
  }

  ensureSpace(needed = 24) {
    if (this.y - needed < 54) {
      this.newPage();
    }
  }

  drawText(text, x, y, size = 10, bold = false) {
    const font = bold ? '/F2' : '/F1';
    this.currentOps.push(`BT ${font} ${size} Tf 1 0 0 1 ${x} ${y} Tm (${pdfEscape(text)}) Tj ET`);
  }

  drawLine(x1, y1, x2, y2) {
    this.currentOps.push(`0.6 w 0.78 0.82 0.86 RG ${x1} ${y1} m ${x2} ${y2} l S 0 0 0 RG`);
  }

  addTitle(title, subtitle) {
    this.drawText(title, 48, this.y, 16, true);
    this.y -= 18;
    this.drawText(subtitle, 48, this.y, 9, false);
    this.y -= 12;
    this.drawLine(48, this.y, 564, this.y);
    this.y -= 18;
  }

  addHeading(text) {
    this.ensureSpace(28);
    this.y -= 6;
    this.drawText(text, 48, this.y, 11, true);
    this.y -= 16;
  }

  addRow(line, mono = false, size = 9) {
    this.ensureSpace(16);
    const maxChars = 92;
    const str = String(line || '');
    for (let i = 0; i < str.length; i += maxChars) {
      this.ensureSpace(14);
      this.drawText(str.slice(i, i + maxChars), 48, this.y, size, false);
      this.y -= 13;
    }
  }

  build() {
    if (this.currentOps.length > 0) {
      this.pages.push(this.currentOps.join('\n'));
      this.currentOps = [];
    }

    const objects = [];
    const addObj = (body) => {
      objects.push(body);
      return objects.length;
    };

    const catalogId = addObj(''); // placeholder 1
    const pagesId = addObj(''); // placeholder 2
    const fontRegularId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    const fontBoldId = addObj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');

    const pageIds = [];
    for (const streamText of this.pages) {
      const streamBytes = enc.encode(streamText);
      const contentId = addObj(`<< /Length ${streamBytes.length} >>\nstream\n${streamText}\nendstream`);
      const pageId = addObj(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontRegularId} 0 R /F2 ${fontBoldId} 0 R >> >> /Contents ${contentId} 0 R >>`
      );
      pageIds.push(pageId);
    }

    objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
    objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;

    let pdf = '%PDF-1.4\n';
    const offsets = [0];
    for (let i = 0; i < objects.length; i++) {
      offsets.push(pdf.length);
      pdf += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
    }
    const xrefPos = pdf.length;
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (let i = 1; i <= objects.length; i++) {
      pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
    }
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF`;

    return enc.encode(pdf);
  }
}

export function generateAuditPdfBytes(packetType, filteredTx, docsById, linksByTxId, categoriesMap) {
  const titleMap = {
    schedule_c: 'ColdLedger — IRS Schedule C Audit Packet',
    hsa_fsa: 'ColdLedger — HSA / FSA Medical Reimbursement Packet',
    contractor: 'ColdLedger — Contractor & Lien Waiver Packet',
    full_ledger: 'ColdLedger — Full Private Expense Ledger'
  };
  const title = titleMap[packetType] || 'ColdLedger Audit Packet';
  const audit = runPreflightAudit(filteredTx, categoriesMap);
  const subtitle = `Developer: Harrison AI Agents | Publisher: Harrison Arbitrage LLC (D-U-N-S 14-199-8871) | Generated Offline: ${new Date().toISOString().slice(0, 10)} | Rows: ${audit.totalTx} | Reconciled: ${audit.reconciledCount}/${audit.totalTx} | Gross: ${formatCents(audit.totalCents)} | Deductible: ${formatCents(audit.deductibleCents)}`;

  // Use vendored jsPDF if available
  if (window.jspdf && window.jspdf.jsPDF) {
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: 'pt', format: 'letter' });
    let y = 52;
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(15);
    doc.text(title, 44, y);
    y += 18;
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(subtitle, 44, y);
    y += 22;

    for (const tx of filteredTx) {
      if (y > 730) {
        doc.addPage();
        y = 52;
      }
      const line = `${tx.posted_date}  |  ${(tx.category_code || '').padEnd(7)}  |  ${formatCents(Math.abs(tx.amount_cents)).padStart(10)}  |  ${tx.status.toUpperCase().padEnd(10)}  |  ${tx.merchant_raw.slice(0, 38)}`;
      doc.text(line, 44, y);
      y += 14;
    }
    return new Uint8Array(doc.output('arraybuffer'));
  }

  // Built-in pure-JS PDF 1.4 generator
  const pdf = new MiniPDFBuilder();
  pdf.addTitle(title, subtitle);

  pdf.addHeading('1. Ledger Transactions');
  pdf.addRow('DATE        | CAT     | AMOUNT     | STATUS     | MERCHANT');
  pdf.addRow('------------------------------------------------------------------------------------------');
  for (const tx of filteredTx) {
    const row = `${(tx.posted_date || '').padEnd(11)} | ${(tx.category_code || '').padEnd(7)} | ${formatCents(Math.abs(tx.amount_cents)).padStart(10)} | ${(tx.status || '').toUpperCase().padEnd(10)} | ${tx.merchant_raw || ''}`;
    pdf.addRow(row);
  }

  // Bound document evidence appendix
  const boundDocs = [];
  for (const tx of filteredTx) {
    const link = linksByTxId.get(tx.id);
    if (link && docsById.has(link.document_id)) {
      boundDocs.push({ tx, link, doc: docsById.get(link.document_id) });
    }
  }

  if (boundDocs.length) {
    pdf.addHeading(`2. Bound Document Verification Evidence (${boundDocs.length} records)`);
    for (const item of boundDocs) {
      pdf.addRow(`• ${item.tx.posted_date} | ${item.tx.merchant_raw} (${formatCents(Math.abs(item.tx.amount_cents))}) — Score: ${item.link.match_score}% [${item.link.match_method}]`);
      pdf.addRow(`  File: ${item.doc.original_filename || item.doc.id} | Type: ${item.doc.doc_type} | SHA-256: ${(item.doc.file_sha256 || '').slice(0, 16)}...`);
      if (item.doc.ocr_raw_text) {
        const snippet = item.doc.ocr_raw_text.replace(/\s+/g, ' ').slice(0, 160);
        pdf.addRow(`  OCR Excerpt: ${snippet}`);
      }
    }
  }

  return pdf.build();
}

/* ============================================================================
 * Built-in Zero-Dependency Pure-JS PKZIP Builder (Store + CRC-32)
 * ============================================================================ */

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

class MiniZipBuilder {
  constructor() {
    this.entries = [];
  }

  file(name, data) {
    const bytes = typeof data === 'string' ? enc.encode(data) : new Uint8Array(data);
    this.entries.push({ name, bytes, crc: crc32(bytes) });
  }

  build() {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of this.entries) {
      const nameBytes = enc.encode(entry.name);
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, 0x04034B50, true); // Local file header signature
      lv.setUint16(4, 20, true); // Version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 flag
      lv.setUint16(8, 0, true); // Store (no compression)
      lv.setUint16(10, 0, true);
      lv.setUint16(12, 0, true);
      lv.setUint32(14, entry.crc, true);
      lv.setUint32(18, entry.bytes.length, true);
      lv.setUint32(22, entry.bytes.length, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, entry.bytes);

      const centralHeader = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(centralHeader.buffer);
      cv.setUint32(0, 0x02014B50, true); // Central directory signature
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, entry.crc, true);
      cv.setUint32(20, entry.bytes.length, true);
      cv.setUint32(24, entry.bytes.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      centralHeader.set(nameBytes, 46);

      centralParts.push(centralHeader);
      offset += localHeader.length + entry.bytes.length;
    }

    const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054B50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, this.entries.length, true);
    ev.setUint16(10, this.entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true);

    const totalLen = offset + centralSize + eocd.length;
    const out = new Uint8Array(totalLen);
    let pos = 0;
    for (const part of localParts) {
      out.set(part, pos);
      pos += part.length;
    }
    for (const part of centralParts) {
      out.set(part, pos);
      pos += part.length;
    }
    out.set(eocd, pos);
    return out;
  }
}

export async function generateZipPacketBytes(packetType, filteredTx, docsById, linksByTxId, categoriesMap) {
  const csv = generateCsvContent(packetType, filteredTx, categoriesMap, linksByTxId, docsById);
  const pdfBytes = generateAuditPdfBytes(packetType, filteredTx, docsById, linksByTxId, categoriesMap);
  const audit = runPreflightAudit(filteredTx, categoriesMap);
  const manifestJson = JSON.stringify(
    {
      product: 'ColdLedger Phase-1 Web MVP',
      developer: 'Harrison AI Agents',
    publisher: 'Harrison Arbitrage LLC',
    duns: '14-199-8871',
    organization: 'Harrison Arbitrage LLC',
      packet_type: packetType,
      generated_at: new Date().toISOString(),
      transaction_count: audit.totalTx,
      reconciled_count: audit.reconciledCount,
      missing_doc_count: audit.missingDocCount,
      gross_total_usd: formatAbsDollars(audit.totalCents),
      deductible_total_usd: formatAbsDollars(audit.deductibleCents)
    },
    null,
    2
  );

  const attachedDocs = [];
  const addedDocIds = new Set();
  for (const tx of filteredTx) {
    const link = linksByTxId.get(tx.id);
    if (link && docsById.has(link.document_id) && !addedDocIds.has(link.document_id)) {
      addedDocIds.add(link.document_id);
      const doc = docsById.get(link.document_id);
      if (doc.blob_b64) {
        const ext = (doc.mime_type || '').includes('pdf') ? 'pdf' : 'jpg';
        const safeName = (doc.original_filename || `${doc.id}.${ext}`).replace(/[^A-Za-z0-9._-]/g, '_');
        attachedDocs.push({
          path: `documents/${tx.posted_date}_${safeName}`,
          bytes: base64ToBytes(doc.blob_b64)
        });
      }
    }
  }

  // Use vendored JSZip if available
  if (window.JSZip) {
    const zip = new window.JSZip();
    zip.file(`coldledger_${packetType}.csv`, csv);
    zip.file(`coldledger_${packetType}_audit.pdf`, pdfBytes);
    zip.file('packet_manifest.json', manifestJson);
    for (const d of attachedDocs) {
      zip.file(d.path, d.bytes);
    }
    return zip.generateAsync({ type: 'uint8array' });
  }

  // Built-in pure-JS PKZIP builder
  const zip = new MiniZipBuilder();
  zip.file(`coldledger_${packetType}.csv`, csv);
  zip.file(`coldledger_${packetType}_audit.pdf`, pdfBytes);
  zip.file('packet_manifest.json', manifestJson);
  for (const d of attachedDocs) {
    zip.file(d.path, d.bytes);
  }
  return zip.build();
}

export function triggerLocalDownload(content, filename, mimeType = 'application/octet-stream') {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 2500);
}

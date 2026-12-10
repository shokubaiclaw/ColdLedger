/**
 * ColdLedger Encrypted Vault (crypto-vault.js)
 * Zero-metadata IndexedDB + SubtleCrypto AES-256-GCM + PBKDF2-SHA-256 (310,000 iterations)
 * Wrapped-DEK architecture so PIN/passphrase changes only re-wrap the 256-bit DEK.
 */

export const DB_NAME = 'ColdLedgerVault_v1';
export const DB_VERSION = 1;
export const KDF_ALGO = 'PBKDF2-SHA-256';
export const KDF_ITERATIONS = 310000;

export const STORES = {
  META: 'vault_meta',
  TRANSACTIONS: 'transactions',
  DOCUMENTS: 'documents',
  LINKS: 'reconciliation_links',
  CATEGORIES: 'categories_schedule_c'
};

export const DEFAULT_CATEGORIES = [
  { id: 'L8', code: 'L8', label: 'Advertising', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L9', code: 'L9', label: 'Car & Truck Expenses', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L10', code: 'L10', label: 'Commissions & Fees', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L11', code: 'L11', label: 'Contract Labor', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L15', code: 'L15', label: 'Insurance (Business)', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L17', code: 'L17', label: 'Legal & Professional', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L18', code: 'L18', label: 'Office Expense', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L20b', code: 'L20b', label: 'Rent / Equipment Lease', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L21', code: 'L21', label: 'Repairs & Maintenance', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L22', code: 'L22', label: 'Supplies & Materials', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L24a', code: 'L24a', label: 'Travel', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L24b', code: 'L24b', label: 'Business Meals (50%)', vertical: 'schedule_c', deductible_pct: 50 },
  { id: 'L25', code: 'L25', label: 'Utilities & Telecom', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'L27a', code: 'L27a', label: 'Software, Cloud & AI', vertical: 'schedule_c', deductible_pct: 100 },
  { id: 'HSA_MED', code: 'HSA_MED', label: 'Medical / HSA-FSA Eligible', vertical: 'medical_eob_hsa', deductible_pct: 100 },
  { id: 'CON_SUB', code: 'CON_SUB', label: 'Contractor / Subcontractor Draw', vertical: 'contractor_lien_waiver', deductible_pct: 100 }
];

const enc = new TextEncoder();
const dec = new TextDecoder();

export function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function generateId(prefix = 'rec') {
  if (crypto.randomUUID) {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const rnd = crypto.getRandomValues(new Uint8Array(12));
  return `${prefix}_${Array.from(rnd, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export async function sha256Hex(input) {
  const data = typeof input === 'string' ? enc.encode(input) : input;
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0')).join('');
}

function openVaultDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      Object.values(STORES).forEach((storeName) => {
        if (!db.objectStoreNames.contains(storeName)) {
          db.createObjectStore(storeName, { keyPath: 'id' });
        }
      });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txRequest(db, storeName, mode, op) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode);
    const store = tx.objectStore(storeName);
    const req = op(store);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function deriveKEK(secret, saltBytes, iterations = KDF_ITERATIONS) {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'PBKDF2' },
    false,
    ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: saltBytes,
      iterations,
      hash: 'SHA-256'
    },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['wrapKey', 'unwrapKey']
  );
}

async function generateDEK() {
  return crypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    true,
    ['encrypt', 'decrypt']
  );
}

function getLockoutSeconds(failedAttempts) {
  if (failedAttempts >= 5) return 300;
  if (failedAttempts === 4) return 60;
  if (failedAttempts === 3) return 15;
  return 0;
}

export class ColdLedgerVault {
  constructor() {
    this.db = null;
    this.dek = null;
    this.meta = null;
  }

  async init() {
    this.db = await openVaultDB();
    this.meta = await txRequest(this.db, STORES.META, 'readonly', (s) => s.get('primary'));
    return this.meta;
  }

  isInitialized() {
    return Boolean(this.meta && this.meta.wrapped_dek_b64);
  }

  isUnlocked() {
    return Boolean(this.dek);
  }

  lock() {
    this.dek = null;
  }

  getLockoutRemainingSec() {
    if (!this.meta || !this.meta.lockout_until_iso) return 0;
    const diffMs = new Date(this.meta.lockout_until_iso).getTime() - Date.now();
    return diffMs > 0 ? Math.ceil(diffMs / 1000) : 0;
  }

  async createVault(secret, authMode = 'pin') {
    if (!this.db) await this.init();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const wrapIv = crypto.getRandomValues(new Uint8Array(12));
    const kek = await deriveKEK(secret, salt, KDF_ITERATIONS);
    const dek = await generateDEK();
    const wrappedBuf = await crypto.subtle.wrapKey('raw', dek, kek, {
      name: 'AES-GCM',
      iv: wrapIv
    });

    const meta = {
      id: 'primary',
      schema_version: 1,
      kdf_algo: KDF_ALGO,
      kdf_iterations: KDF_ITERATIONS,
      salt_b64: bytesToBase64(salt),
      wrapped_dek_b64: bytesToBase64(new Uint8Array(wrappedBuf)),
      wrapped_dek_iv_b64: bytesToBase64(wrapIv),
      auth_mode: authMode,
      failed_attempts: 0,
      lockout_until_iso: null,
      auto_lock_sec: 300,
      last_backup_iso: null,
      created_at: new Date().toISOString()
    };

    await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(meta));
    this.meta = meta;
    this.dek = dek;

    // Seed IRS Schedule C + HSA + Contractor categories (encrypted)
    for (const cat of DEFAULT_CATEGORIES) {
      await this.putRecord(STORES.CATEGORIES, cat);
    }

    // Request persistent storage on initial setup (iOS/Chrome mitigation)
    if (navigator.storage && navigator.storage.persist) {
      try {
        await navigator.storage.persist();
      } catch (_) {
        // Non-fatal
      }
    }

    return meta;
  }

  async unlock(secret) {
    if (!this.db) await this.init();
    if (!this.meta) {
      throw new Error('Vault is not initialized.');
    }

    const remaining = this.getLockoutRemainingSec();
    if (remaining > 0) {
      const err = new Error(`Vault locked. Try again in ${remaining}s.`);
      err.code = 'LOCKOUT';
      err.remainingSec = remaining;
      throw err;
    }

    const salt = base64ToBytes(this.meta.salt_b64);
    const wrapIv = base64ToBytes(this.meta.wrapped_dek_iv_b64);
    const wrappedBytes = base64ToBytes(this.meta.wrapped_dek_b64);
    const iterations = this.meta.kdf_iterations || KDF_ITERATIONS;

    try {
      const kek = await deriveKEK(secret, salt, iterations);
      const dek = await crypto.subtle.unwrapKey(
        'raw',
        wrappedBytes,
        kek,
        { name: 'AES-GCM', iv: wrapIv },
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      );

      this.dek = dek;
      if (this.meta.failed_attempts !== 0 || this.meta.lockout_until_iso) {
        this.meta.failed_attempts = 0;
        this.meta.lockout_until_iso = null;
        await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(this.meta));
      }
      return true;
    } catch (_) {
      const nextAttempts = (this.meta.failed_attempts || 0) + 1;
      const lockoutSec = getLockoutSeconds(nextAttempts);
      this.meta.failed_attempts = nextAttempts;
      this.meta.lockout_until_iso = lockoutSec > 0
        ? new Date(Date.now() + lockoutSec * 1000).toISOString()
        : null;
      await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(this.meta));

      const err = new Error(
        lockoutSec > 0
          ? `Incorrect credential. Vault locked for ${lockoutSec}s.`
          : `Incorrect credential (${nextAttempts}/3 before lockout).`
      );
      err.code = 'INVALID_CREDENTIAL';
      err.failedAttempts = nextAttempts;
      err.lockoutSec = lockoutSec;
      throw err;
    }
  }

  async changeCredential(currentSecret, newSecret, newAuthMode = 'pin') {
    if (!this.meta) throw new Error('Vault not initialized.');
    // Verify current secret by unwrapping DEK
    const saltOld = base64ToBytes(this.meta.salt_b64);
    const ivOld = base64ToBytes(this.meta.wrapped_dek_iv_b64);
    const wrappedOld = base64ToBytes(this.meta.wrapped_dek_b64);
    const oldKek = await deriveKEK(currentSecret, saltOld, this.meta.kdf_iterations || KDF_ITERATIONS);

    let dek;
    try {
      dek = await crypto.subtle.unwrapKey(
        'raw',
        wrappedOld,
        oldKek,
        { name: 'AES-GCM', iv: ivOld },
        { name: 'AES-GCM', length: 256 },
        true,
        ['encrypt', 'decrypt']
      );
    } catch (_) {
      throw new Error('Current PIN or passphrase is incorrect.');
    }

    // Re-wrap existing DEK with fresh salt + fresh IV (no record re-encryption)
    const newSalt = crypto.getRandomValues(new Uint8Array(16));
    const newWrapIv = crypto.getRandomValues(new Uint8Array(12));
    const newKek = await deriveKEK(newSecret, newSalt, KDF_ITERATIONS);
    const newWrappedBuf = await crypto.subtle.wrapKey('raw', dek, newKek, {
      name: 'AES-GCM',
      iv: newWrapIv
    });

    this.meta.salt_b64 = bytesToBase64(newSalt);
    this.meta.wrapped_dek_b64 = bytesToBase64(new Uint8Array(newWrappedBuf));
    this.meta.wrapped_dek_iv_b64 = bytesToBase64(newWrapIv);
    this.meta.kdf_iterations = KDF_ITERATIONS;
    this.meta.auth_mode = newAuthMode;
    this.meta.failed_attempts = 0;
    this.meta.lockout_until_iso = null;
    this.dek = dek;

    await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(this.meta));
    return this.meta;
  }

  async updateMeta(patch) {
    if (!this.meta) return null;
    this.meta = { ...this.meta, ...patch };
    await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(this.meta));
    return this.meta;
  }

  async encryptEnvelope(record) {
    if (!this.dek) throw new Error('Vault is locked.');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const plaintext = enc.encode(JSON.stringify(record));
    const cipherBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv },
      this.dek,
      plaintext
    );
    return {
      id: record.id,
      iv: bytesToBase64(iv),
      ciphertext: bytesToBase64(new Uint8Array(cipherBuf))
    };
  }

  async decryptEnvelope(envelope) {
    if (!this.dek) throw new Error('Vault is locked.');
    const iv = base64ToBytes(envelope.iv);
    const cipherBytes = base64ToBytes(envelope.ciphertext);
    const plainBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv },
      this.dek,
      cipherBytes
    );
    return JSON.parse(dec.decode(plainBuf));
  }

  async putRecord(storeName, record) {
    if (!record.id) record.id = generateId(storeName.slice(0, 3));
    const envelope = await this.encryptEnvelope(record);
    await txRequest(this.db, storeName, 'readwrite', (s) => s.put(envelope));
    return record;
  }

  async deleteRecord(storeName, id) {
    await txRequest(this.db, storeName, 'readwrite', (s) => s.delete(id));
  }

  async getAllRecords(storeName) {
    const envelopes = await txRequest(this.db, storeName, 'readonly', (s) => s.getAll());
    const out = [];
    for (const env of envelopes) {
      out.push(await this.decryptEnvelope(env));
    }
    return out;
  }

  async getRawEnvelopes(storeName) {
    return txRequest(this.db, storeName, 'readonly', (s) => s.getAll());
  }

  async exportEncryptedBackup() {
    if (!this.meta) throw new Error('Vault not initialized.');
    const nowIso = new Date().toISOString();
    await this.updateMeta({ last_backup_iso: nowIso });

    const payload = {
      format: 'coldledger-encrypted-vault-v1',
      organization: 'Harrison Arbitrage LLC',
      exported_at: nowIso,
      vault_meta: this.meta,
      stores: {
        [STORES.TRANSACTIONS]: await this.getRawEnvelopes(STORES.TRANSACTIONS),
        [STORES.DOCUMENTS]: await this.getRawEnvelopes(STORES.DOCUMENTS),
        [STORES.LINKS]: await this.getRawEnvelopes(STORES.LINKS),
        [STORES.CATEGORIES]: await this.getRawEnvelopes(STORES.CATEGORIES)
      }
    };
    return JSON.stringify(payload, null, 2);
  }

  async restoreEncryptedBackup(jsonText) {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch (_) {
      throw new Error('Invalid .coldledger JSON file.');
    }

    if (
      parsed.format !== 'coldledger-encrypted-vault-v1' ||
      !parsed.vault_meta ||
      !parsed.vault_meta.wrapped_dek_b64 ||
      !parsed.stores
    ) {
      throw new Error('File is not a valid ColdLedger v1 encrypted vault backup.');
    }

    if (!this.db) await this.init();

    const storeNames = [STORES.META, STORES.TRANSACTIONS, STORES.DOCUMENTS, STORES.LINKS, STORES.CATEGORIES];
    for (const name of storeNames) {
      await txRequest(this.db, name, 'readwrite', (s) => s.clear());
    }

    const restoredMeta = { ...parsed.vault_meta, id: 'primary', failed_attempts: 0, lockout_until_iso: null };
    await txRequest(this.db, STORES.META, 'readwrite', (s) => s.put(restoredMeta));

    for (const name of [STORES.TRANSACTIONS, STORES.DOCUMENTS, STORES.LINKS, STORES.CATEGORIES]) {
      const items = Array.isArray(parsed.stores[name]) ? parsed.stores[name] : [];
      for (const env of items) {
        if (env && env.id && env.iv && env.ciphertext) {
          await txRequest(this.db, name, 'readwrite', (s) => s.put(env));
        }
      }
    }

    this.meta = restoredMeta;
    this.dek = null; // Force unlock with the backup's PIN/passphrase
    return {
      transactions: (parsed.stores[STORES.TRANSACTIONS] || []).length,
      documents: (parsed.stores[STORES.DOCUMENTS] || []).length,
      links: (parsed.stores[STORES.LINKS] || []).length
    };
  }

  async wipeVault() {
    this.dek = null;
    this.meta = null;
    if (this.db) {
      const storeNames = Object.values(STORES);
      for (const name of storeNames) {
        await txRequest(this.db, name, 'readwrite', (s) => s.clear());
      }
    }
  }

  async getStorageInfo() {
    const info = {
      persisted: null,
      usageBytes: 0,
      quotaBytes: 0,
      supported: Boolean(navigator.storage)
    };
    if (navigator.storage) {
      try {
        if (navigator.storage.persisted) {
          info.persisted = await navigator.storage.persisted();
        }
        if (navigator.storage.estimate) {
          const est = await navigator.storage.estimate();
          info.usageBytes = est.usage || 0;
          info.quotaBytes = est.quota || 0;
        }
      } catch (_) {
        // Ignore
      }
    }
    return info;
  }
}

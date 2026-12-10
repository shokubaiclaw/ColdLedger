# ColdLedger v1.1.0 — Air-Gapped Expense Vault PWA

**Developer:** Harrison AI Agents (`https://harrisonaiagents.com`)  
**Publisher:** Harrison Arbitrage LLC (`HA_LLC`, D-U-N-S `14-199-8871`)  
**Live HTTPS URL:** `https://shokubaiclaw.github.io/ColdLedger/`

## v1.1.0 Standardization Highlights
- Moved all 6 first-party ES modules into `js/` to match the canonical HA_LLC PWA folder layout.
- Updated `sw.js` (`coldledger-vault-v1.1.0`) to precache `js/*` and both sample CSVs while removing non-existent vendor probes that caused install-time 404s.
- Added 2-layer attribution (`Developer: Harrison AI Agents` / `Publisher: Harrison Arbitrage LLC, D-U-N-S 14-199-8871`) and split `any` / `maskable` icon entries in `manifest.json`.
- Added descriptive `README.md` documentation to every directory.

# ColdLedger — Air-Gapped Vertical Document Extractor & Zero-Plaid Private Expense Vault

**Organization:** Harrison Arbitrage LLC  
**Product:** ColdLedger v1.0.1 (Phase-1 Web-First Mobile PWA)  
**GitHub Repository:** `https://github.com/ShokubaiClaw/ColdLedger`  
**GitHub Pages HTTPS Test URL:** `https://shokubaiclaw.github.io/ColdLedger/`  
**Target Runtime:** iOS Safari & Android Chrome (Installed Offline Standalone PWA)

---

## 1. Overview & Privacy Architecture

ColdLedger is a **100% zero-backend, air-gapped static Progressive Web App (PWA)** built with plain HTML5, CSS3, and Vanilla ES Modules. There are no cloud servers, no Plaid credentials, no external CDNs, and no telemetry.

- **Zero-Egress Enforcement:** `index.html` enforces a strict Content Security Policy (`default-src 'self'; connect-src 'self'; worker-src 'self' blob:; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'`), and `sw.js` actively rejects cross-origin `fetch` calls with `403 Forbidden (Air-Gapped)`.
- **Zero-Metadata Encrypted IndexedDB Vault (`ColdLedgerVault_v1`):**
  - **Key Derivation:** PBKDF2-SHA-256 (`310,000` iterations, 128-bit random salt) derives a 256-bit Key Encryption Key (KEK) from your 6-digit PIN or Passphrase.
  - **Wrapped-DEK Architecture:** The KEK unwraps a random 256-bit AES-GCM Data Encryption Key (DEK). Changing your PIN re-wraps the DEK without re-encrypting vault records.
  - **Record Confidentiality:** Every transaction, document, reconciliation link, and category is stored as an opaque `{ id, iv, ciphertext }` envelope with a unique random 96-bit IV.
- **3 Deterministic Vertical Schema Parsers:**
  1. **IRS Schedule C Business Receipt** (`receipt_schedule_c`)
  2. **Medical EOB / HSA-FSA** (`medical_eob_hsa`)
  3. **Contractor Invoice / Lien Waiver** (`contractor_lien_waiver`)
- **Zero-Plaid Transaction Ingestion:** 1-tap Quick Entry (keypad + local merchant autocomplete + device voice input) plus local **Chase, AmEx, Bank of America, Capital One, Wells Fargo CSV** and **OFX / QFX** statement parsing with deterministic **SHA-256 deduplication**.
- **Fuzzy Matching Reconciliation Engine:** Hard candidate gate (`±$0.50`, `±7 calendar days`) with weighted composite scoring (`45% Amount + 25% Date Proximity w/ +5% 1–3d settlement lag bonus + 30% Dice/Levenshtein Merchant Similarity`).
- **Offline Exports & Encrypted Backups:** Client-side IRS Schedule C CSV, pure-JS Merged Audit PDF (`MiniPDFBuilder` or vendored `jsPDF`), pure-JS Full ZIP Packet (`MiniZipBuilder` or vendored `JSZip`), and encrypted `.coldledger` JSON vault backup/restore.

---

## 2. GitHub Pages Setup (`ShokubaiClaw/ColdLedger`)

All assets, manifest entries, and Service Worker caches use explicit relative paths (`./`) so the app deploys cleanly under a GitHub Pages subpath.

1. Push the contents of this repository folder to the `main` branch of `https://github.com/ShokubaiClaw/ColdLedger`.
2. In GitHub, open **Settings → Pages**.
3. Under **Build and deployment → Source**, select **Deploy from a branch**.
4. Set **Branch** to `main`, folder to `/ (root)`, and click **Save**.
5. Wait 1–2 minutes for deployment, then open `https://shokubaiclaw.github.io/ColdLedger/` over HTTPS on iOS Safari or Android Chrome.

### Optional: Adding Local WASM Raster OCR (`vendor/`)
ColdLedger works 100% offline out-of-the-box using its built-in PDF text extractor, editable OCR drawer, and pure-JS PDF/ZIP builders. To enable automatic on-device raster OCR on camera photos without violating the zero-egress CSP, drop the official static builds into `./vendor/` (see `vendor/README.md`) and commit them; `sw.js` will precache them automatically.

---

## 3. 10-Minute Airplane Mode Real-Receipt Test Protocol

Validate the full offline operational envelope on physical mobile hardware using 2 paper receipts (or the built-in samples) and the included CSV fixtures (`samples/test_bank_statement.csv` and `samples/test_bank_statement_overlap.csv`):

1. **PWA Installation & Cold Start Verification (~2 min)**
   - Open `https://shokubaiclaw.github.io/ColdLedger/` in mobile Safari (iOS) or Chrome (Android).
   - Tap **Share → Add to Home Screen** (iOS) or **Install App** (Android).
   - Launch ColdLedger from the Home Screen icon and configure a **6-digit PIN**.
   - Toggle **Airplane Mode ON**, force-close the PWA, relaunch from the Home Screen, and verify successful offline PIN decryption and the green `AIR-GAPPED · OFFLINE` pill.
2. **Zero-Plaid Bank CSV Ingestion & SHA-256 Deduplication (~2 min)**
   - From the Ledger Dashboard, tap **+ Entry / Import → Import CSV / OFX**.
   - Import `samples/test_bank_statement.csv` (or tap **Load Built-In Sample Statement CSV**) and tap **Commit Encrypted Import**.
   - Next, import `samples/test_bank_statement_overlap.csv` (which contains 2 overlapping rows and 2 new rows). Confirm the Pre-Import Deduplication Banner detects and blocks the **2 duplicates via SHA-256** while importing the 2 unique rows.
3. **Air-Gapped Camera Scanning & Vertical Extraction (~2 min)**
   - Tap the center emerald **`+` Scan FAB**.
   - Capture a real Schedule C business receipt using **Camera Scan** (verify 1600px grayscale downscale without Safari memory crash), or tap **Load Sample** to test the Home Depot receipt parser.
   - Verify Vendor, Date, Total, Tax, and IRS Schedule C line code, then tap **Save & Run Auto-Match**.
   - Repeat under the **Medical EOB/HSA** tab with a medical EOB or sample.
4. **Auto-Reconciliation Verification (~2 min)**
   - Open the **Match** tab.
   - Confirm the scanned Home Depot receipt pairs with the imported bank row at **≥85% High Confidence** (green score pill, `Δ$0.00 exact`, `+2d settlement`).
   - Tap **Bind & Reconcile** and confirm the transaction flips to **Reconciled** (emerald dot) on the Ledger Dashboard.
5. **Export Packet & Encrypted Backup Generation (~2 min)**
   - Open the **Export** tab, select **IRS Schedule C**, check the Pre-Flight Audit banner, and tap **Generate Full ZIP Packet** (verifying local `.zip` download containing CSV + Merged Audit PDF + bound document evidence while still in Airplane Mode).
   - Open the **Vault** tab, tap **Export Backup**, and confirm the encrypted `.coldledger` JSON file downloads locally and the 14-day Backup Health banner turns emerald. Confirm **Air-Gap Network Audit** reads `0 (Zero-Egress)` external network calls.

---

## 4. Phase-2 Native Upgrade Triggers

ColdLedger Phase-1 (Web PWA) validates real-world accounting workflows before investing in native iOS/Android shells. Upgrade to Phase-2 Native (**SQLCipher + Secure Enclave/Keystore + VisionKit/ML Kit + Apple Foundation Models / Gemini Nano + NotificationListener / Apple Pay Shortcuts**) once all four operational gates are met:

1. **Capture Throughput:** `< 20 sec/doc` average capture-to-save time across **50+ real receipts/EOBs**.
2. **Statement Ingestion Accuracy:** `>= 2` consecutive monthly CSV/OFX imports with **zero duplicates** and `>= 80%` auto-match recall.
3. **Real Filing Acceptance:** `>= 1` IRS Schedule C ZIP packet and `>= 1` HSA/FSA reimbursement PDF accepted for real accountant or administrator submission.
4. **Mobile Storage Reliability:** Confirmed storage persistence check on iOS Safari standalone PWA (or clear evidence that WebKit storage/background limits block daily capture).

---

## 5. Repository Layout

```text
ColdLedger/
├── README.md
├── index.html
├── manifest.json
├── sw.js
├── styles.css
├── app.js
├── crypto-vault.js
├── ocr-parsers.js
├── csv-ofx-importer.js
├── reconciler.js
├── exporter.js
├── favicon.ico
├── icons/
│   ├── apple-touch-icon.png
│   ├── icon-192.png
│   ├── icon-512.png
│   └── icon.svg
├── samples/
│   ├── test_bank_statement.csv
│   └── test_bank_statement_overlap.csv
└── vendor/
    ├── README.md
    ├── tesseract/
    ├── tessdata/
    └── pdfjs/
```

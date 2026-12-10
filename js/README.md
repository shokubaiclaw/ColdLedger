# ColdLedger — `js/` Application Modules

Contains all first-party ES modules for the ColdLedger Phase-1 PWA:
- `app.js` — Main UI controller, navigation, settings, and root `./sw.js` registration.
- `crypto-vault.js` — Local AES-GCM / PBKDF2-SHA-256 encrypted IndexedDB storage (`ColdLedgerVault_v1`).
- `csv-ofx-importer.js` — Offline bank statement CSV and OFX parser with deduplication hashing.
- `ocr-parsers.js` — Offline document preprocessing and Schedule C / HSA EOB / Lien Waiver extractors.
- `reconciler.js` — Fuzzy merchant/date/amount transaction-to-receipt matching engine.
- `exporter.js` — Offline audit PDF, CSV, and ZIP packet builder.

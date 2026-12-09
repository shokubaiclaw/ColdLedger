# ColdLedger Local Vendor Directory (Zero-CDN / Air-Gapped)

ColdLedger runs **100% offline out-of-the-box** using built-in zero-dependency engines for:
- AES-256-GCM + PBKDF2-SHA-256 (310k) encryption (`SubtleCrypto`)
- Canvas 1600px downscaling + 8-bit grayscale receipt preprocessing
- Pure-JS PDF text-layer extraction fallback & 3 deterministic vertical parsers
- Pure-JS multi-page PDF 1.4 audit packet generation (`MiniPDFBuilder`)
- Pure-JS PKZIP archive builder (`MiniZipBuilder`) for full `.zip` packets

## Optional Drop-In Local Libraries (Full On-Device Raster OCR & Enhanced PDF)

Because ColdLedger enforces a strict Zero-Egress Content Security Policy (`default-src 'self'; connect-src 'self'`), external CDN scripts are permanently blocked. To enable full local WASM raster OCR on camera photos, place the official static files into the paths below and commit them to your repository — `sw.js` automatically precaches them on next load:

```text
vendor/
├── tesseract/
│   ├── tesseract.min.js        # tesseract.js v5 UMD build
│   ├── worker.min.js           # tesseract.js worker script
│   └── tesseract-core.wasm.js  # tesseract.js-core WASM bundle
├── tessdata/
│   └── eng.traineddata.gz      # English fast traineddata (~4 MB)
├── pdfjs/
│   ├── pdf.min.js              # pdfjs-dist legacy/UMD build
│   └── pdf.worker.min.js       # pdfjs-dist worker
├── jspdf.umd.min.js            # Optional jsPDF UMD build (overrides built-in MiniPDFBuilder)
└── jszip.min.js                # Optional JSZip UMD build (overrides built-in MiniZipBuilder)
```

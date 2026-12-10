# ColdLedger — `samples/` Test Import Files

Contains sample bank statement CSV files used to test offline CSV importing and duplicate detection without touching real financial accounts:
- `test_bank_statement.csv` — Primary sample statement for initial import testing.
- `test_bank_statement_overlap.csv` — Overlapping date-range statement to verify zero-duplicate hashing.

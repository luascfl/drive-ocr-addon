# Server Configuration Reference

This document is the single-source reference for all environment variables read by `server/ocr_server.py`.

See [`.env.example`](../.env.example) for a copyable template, [`docs/SETUP.md`](SETUP.md) for guided self-hosted setup, and [`docs/DEVELOPMENT.md`](DEVELOPMENT.md) for offline testing. Back to [README (English)](../README.md) | [README (Português - Brasil)](../README.pt-BR.md).

## Server environment variables

All 34 `OCR_*` variables read by `server/ocr_server.py` are also listed with defaults in [`.env.example`](../.env.example):

| Variable | Default | Description |
|---|---|---|
| `OCR_TOKEN` | `""` | Shared bearer token protecting synchronous `POST /process` (required for `/process`). |
| `OCR_ALLOWED_AUD` | `""` | Comma-separated Google OAuth client IDs allowed to call `/jobs` endpoints (required for add-on jobs). |
| `OCR_REQUIRED_SCOPE` | `https://www.googleapis.com/auth/drive.file` | Required OAuth scope verified on Google access tokens. |
| `OCR_TOKENINFO_URL` | `https://oauth2.googleapis.com/tokeninfo` | Google OAuth tokeninfo endpoint URL. |
| `OCR_DRIVE_API` | `https://www.googleapis.com/drive/v3` | Google Drive API base URL. |
| `OCR_DRIVE_UPLOAD` | `https://www.googleapis.com/upload/drive/v3` | Google Drive upload API base URL. |
| `OCR_HOST` | `127.0.0.1` | Local bind address for `server/ocr_server.py` (note: deploy scripts use `OCR_HOST` for the public HTTPS hostname). |
| `OCR_PORT` | `8080` | Local TCP listen port. |
| `OCR_MAX_WORKERS` | `16` | Maximum HTTP request handler worker threads. |
| `OCR_SOCKET_TIMEOUT` | `30` | Per-request socket timeout in seconds. |
| `OCR_MAX_MB` | `50` | Maximum PDF size in MiB. |
| `OCR_MAX_PAGES` | `100` | Maximum pages per PDF (`deploy/setup.sh` auto-tunes from OCI host RAM: `60` on 1 GB, `100` on 2–4 GB, `200` on 6–12 GB, `300` on 16+ GB). |
| `OCR_MAX_PAGE_PT` | `2400` | Maximum PDF page width or height in points (~33.3 in). |
| `OCR_MAX_PIXELS` | `40000000` | Maximum rendered pixels per page at `OCR_DPI` (~40 MP). |
| `OCR_CMD_TIMEOUT` | `120` | Timeout in seconds for external CLI tools (`pdftoppm`, `tesseract`, `qpdf`, etc.). |
| `OCR_DPI` | `300` | Rasterization DPI for OCR. |
| `OCR_BATCH_SIZE` | `8` | Pages processed per `pdftoppm`/`tesseract` chunk. |
| `OCR_PARALLEL_BATCHES` | `auto` (`1..4`) | Concurrent OCR batches per PDF (defaults to `min(4, cpu_count)`; `deploy/setup.sh` auto-tunes from OCI host CPU/RAM). |
| `OCR_GUTTER_BATCH_SIZE` | `16` | Landscape pages processed per 60 DPI gutter-detection chunk. |
| `OCR_THRESHOLDING_METHOD` | `2` | Tesseract thresholding method (`0`=Otsu, `1`=LeptonicaOtsu, `2`=Sauvola). |
| `OCR_WORKERS` | `2` | Parallel Tesseract page workers per job (clamped to `1..4`). |
| `OCR_TEXT_MIN_CHARS` | `25` | Minimum extractable characters on a page to treat it as already searchable. |
| `OCR_OSD_MIN_CONF` | `3` | Minimum Tesseract OSD confidence for a sampled page to vote on orientation. |
| `OCR_SPREAD_MIN_ASPECT` | `1.2` | Minimum width/height ratio for a page to be considered a two-page spread. |
| `OCR_QUEUE_MAX` | `5` | Maximum queued jobs waiting behind the active job (`deploy/setup.sh` auto-tunes from OCI host RAM: `5` on 1 GB, `10` on 2–4 GB, `20` on 6+ GB). |
| `OCR_IDENT_CACHE_MAX` | `1024` | Maximum entries in the positive token-identity cache. |
| `OCR_IDENT_NEG_TTL` | `30` | Negative token-identity cache TTL in seconds. |
| `OCR_IDENT_NEG_CACHE_MAX` | `1024` | Maximum entries in the negative token-identity cache. |
| `OCR_TOKENINFO_CONCURRENCY` | `4` | Maximum concurrent outbound calls to `OCR_TOKENINFO_URL`. |
| `OCR_TOKENINFO_WAIT` | `0.5` | Seconds to wait for a tokeninfo concurrency slot before failing. |
| `OCR_IDENT_INFLIGHT_WAIT` | `25` | Seconds to wait for an in-flight verification of the same token. |
| `OCR_IP_RATE_BURST` | `10` | Per-IP token-bucket rate limiter burst capacity. |
| `OCR_IP_RATE_PER_SEC` | `0.5` | Per-IP token-bucket refill rate (requests per second). |
| `OCR_IP_RATE_MAX_ENTRIES` | `4096` | Maximum tracked IPs in the in-memory rate limiter. |

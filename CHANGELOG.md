# Changelog

All notable changes are listed here. The version lives in `VERSION` and in `server/ocr_server.py` (`VERSION`); a test keeps them equal, and the server reports it at `GET /health`. This project follows [Semantic Versioning](https://semver.org/) and keeps a changelog in the [Keep a Changelog](https://keepachangelog.com/) style. Versions below 1.0.0 may still change behavior between minor releases.

## [0.1.38] - 2026-12-26

### Changed
- Add optional setting to trash Google Drive shortcut after OCR (#99)

## [0.1.37] - 2026-12-26

### Changed
- Remove per-user quotas and auto-tune OCI instance limits (#98)

## [0.1.36] - 2026-12-26

### Changed
- Batch independent HTTP calls and reuse job sync in Apps Script (#94)

## [0.1.35] - 2026-12-26

### Changed
- feat(addon): add universal actions, settings card, and language-aware doc links (#92)

## [0.1.34] - 2026-12-26

### Changed
- build(deps): bump actions/attest-build-provenance from 3.2.0 to 4.2.2 (#97)
- Guard permission continuation with shared capacity checks (#91)

## [0.1.33] - 2026-12-26

### Changed
- ci: automate GitHub release tagging and publication on version bump (#96)
- Cap probe fallback scans and precheck content streams (#93)
- Memoize Apps Script storage reads per execution with write-through (#88)
- Extract shared OCR ownership predicate and prefetch resolution helpers (#75)

## [0.1.32] - 2026-12-26

### Changed
- Run OCR batches concurrently with a bounded thread pool (#95)
- Consolidate dotenv and OAuth audience helpers into deploy/dotenv-helpers.sh (#90)
- Extract shared PDF text mode and Form XObject helpers (#89)
- docs: sync public copy with live add-on labels and link GitHub support (#87)
- Add permissions OpenLink button to reauth card and 401 sync banners (#86)
- Remove unused private helpers and actionLowerLabels maps (#85)

## [0.1.31] - 2026-12-25

### Changed
- Fix shellcheck SC2030/SC2031 and SC2251 failures in deploy scripts (#82)
- Add shared deploy i18n helper for en and pt-BR (#78)
- perf(addon): batch recovery Drive v3 verification in up to two parallel waves (#72)
- Rewrite add-on copy, limit notices, and pt-BR templates (#70)

## [0.1.30] - 2026-12-25

### Changed
- Unify shortcut resolution state and error handling (#68)

## [0.1.29] - 2026-12-25

### Changed
- test(bump-version): include deploy/dotenv-helpers.sh in workflow paths guardrail (#81)
- Decouple Tesseract batching from contiguous pdftoppm ranges (#73)
- Preserve created_elsewhere links and gate full-capacity prompts (#71)
- Centralize shellcheck and Code.gs syntax checks in scripts/check_static.sh (#69)
- Persist .env in setup wizard and guide bootstrap OAuth setup (#67)
- perf(addon): pass resolved selection through Drive callbacks (#65)

## [0.1.28] - 2026-12-22

### Changed
- feat: resolve Google Drive PDF shortcuts to target files in add-on and server

## [0.1.27] - 2026-12-22

### Changed
- fix(server): apply page /Rotate when reading PDF dimensions for spread splitting

## [0.1.26] - 2026-12-22

### Changed
- Add interactive self-host setup wizard and rewrite English setup guide

## [0.1.25] - 2026-12-22

### Changed
- Standardize deploy defaults, config templates, and public docs

## [0.1.24] - 2026-12-22

### Changed
- fix(server): release JOBS_LOCK before writing 404 and 429 responses

## [0.1.23] - 2026-12-22

### Changed
- Stop rotation voting early on strict majority lock

## [0.1.22] - 2026-12-22

### Changed
- Wire upgrade OCR passes into unified OCR progress

## [0.1.21] - 2026-12-21

### Changed
- Refactor: extract shared job validation, quota, and builder helpers

## [0.1.20] - 2026-12-21

### Changed
- Remove obsolete BUSY alias and migrate tests to OCR_LOCK

## [0.1.19] - 2026-12-21

### Changed
- perf(server): parse pdfinfo once and check overlay safety before prepare_pdf

## [0.1.18] - 2026-12-21

### Changed
- Run a bounded pool of OCR workers sharing OCR_LOCK

## [0.1.17] - 2026-12-21

### Changed
- Centralize permission queue reconciliation and auto-start recovery

## [0.1.16] - 2026-12-21

### Changed
- Unify add-on submission errors and add persistent failure cards

## [0.1.15] - 2026-12-21

### Changed
- Add action-scoped flatten guard and reorder Drive sidebar cards

## [0.1.14] - 2026-12-21

### Changed
- Add expired recovery, empty guidance, and refresh cues to status card

## [0.1.13] - 2026-12-21

### Changed
- Batch Drive metadata and job submission in pending handlers

## [0.1.12] - 2026-12-21

### Changed
- Remove hardcoded font color tags in buildDriveCard_

## [0.1.11] - 2026-12-21

### Changed
- feat(server): split/rotate searchable PDFs and upgrade poor OCR layers

## [0.1.10] - 2026-12-21

### Changed
- fix(server): use Sauvola thresholding for shadowed scans

## [0.1.9] - 2026-12-21

### Changed
- fix(addon): return notification ActionResponse from onOcrLangChange

## [0.1.8] - 2026-12-21

### Changed
- fix(deploy): retry post-restart health check in deploy/update.sh

## [0.1.7] - 2026-12-21

### Changed
- ci: automate Oracle VM and Apps Script deployment via Tailscale SSH and clasp

## [0.1.6] - 2026-12-20

### Changed
- ci: auto-bump release version on main updates
- fix(addon): align post-merge activeFileActions_, HEALTH_CACHE_KEY, and test_addon.js
- Narrow OCR lock to ocr_pdf() and add dedicated revert lane
- Remove unused server wrapper and dead add-on status code
- Declare light/dark doc colors and inherit host card text colors
- Add per-token in-flight coalescing to identify()
- Include PDF names in Recent jobs button labels
- Consolidate token cache TTL and LRU helpers in server/ocr_server.py
- Reconcile active job status on Drive card load
- Align batch action eligibility and surface full failure details

## [0.1.5] - 2026-10-18

### Fixed
- Split pages now have independent normalized coordinate origins. The scan and OCR layer are translated together into each half, instead of retaining a shared spread-wide text run that some viewers select across multiple lines.

## [0.1.4] - 2026-10-18

### Fixed
- OCR now runs on the intact spread before a detected double-page scan is split. The final crop applies equally to the original scan and its text layer, keeping selection coordinates in the same coordinate system.


## [0.1.3] - 2026-10-18

### Added
- `deploy/update.sh`: checked deployment for the existing Oracle VM. It refuses to restart while jobs are busy or queued, validates release versions, checks public health through the cached host and IP, validates Python before installing, restores the previous server if systemd cannot restart it, then confirms the version. It prints the separate Apps Script update step.

## [0.1.2] - 2026-10-18

### Added
- The add-on displays its installed version below the title on the home, selected-file and job-status cards.

## [0.1.1] - 2026-10-18

### Fixed
- **Double-page scans were not split.** The gutter detector required an almost pure white gap (at most 0.2% dark pixels per column), but real scans have 1 to 3% of grain and shadow, so it found no gutter in any of the 29 pages of a real book scan. A gap is now "quiet" relative to the page's own text (under 30% of the median text-column ink, at most 6%), measured on a moving average. On that scan 27 of 29 spreads were detected correctly by the page alone (one found nothing and one guessed wrong).
- When at least three and at least half of the landscape pages have a detected gutter, missing cuts and guesses more than 8% of the width from the median use that median; the other cuts stay unchanged. This fixed a chapter opening with a narrow gutter and a photo page with an almost empty facing page (the guess was 69% of the width). This assumes a uniform book scan and can misclassify mixed-layout documents.

### Added
- `deploy/setup.sh`: idempotent setup of the server on a fresh Ubuntu 24.04 VM.

## [0.1.0] - 2026-10-16

First public release (testing phase: the add-on is not yet verified by Google, so Google shows an "unverified app" screen).

### Added
- Google Drive add-on (Apps Script) with one **Start OCR** button. If the add-on has no access to the file yet, the same button opens Drive's permission dialog and starts the OCR once the user allows it.
- OCR server (Python standard library, Tesseract, Poppler, qpdf, pypdf): the PDF is downloaded with the user's own OAuth token, prepared, OCR'd and written back. Jobs are asynchronous, so the card callback returns in about a second.
- **Replace in place:** the file's content becomes the searchable version. The original revision is pinned (`keepForever`) first and recorded in the file's `appProperties`; if it cannot be pinned, nothing is replaced.
- **Revert OCR** restores the original, byte for byte, only while the file is still exactly our result.
- **Flatten and re-OCR** writes a separate `<name> (flatten).pdf`, ignoring existing text, so an existing OCR can be compared with ours.
- Preparation steps, cheapest first: refuse a PDF that already has text on every page; straighten sideways pages (Tesseract orientation detection, majority vote over sampled pages); split double-page scans down the middle (dark binding shadow or a blank gap of at least 3% of the width); OCR only the pages without text.
- The text layer is overlaid on the original with `qpdf`, so the file grows about 1% instead of about 2.7 times. The two halves of a split page share the same images.
- Per-user authorization (token `aud` and `drive.file` scope), per-user limits (2 active jobs, 30 per 24 h), job ownership, and no document content, token or e-mail in logs.
- Public home page and privacy policy (GitHub Pages), MIT license.

### Known limits
- PDFs up to 50 MB and 60 pages; one job at a time with a queue of 5.
- A page whose CropBox differs from its MediaBox cannot get an overlay, so Start OCR leaves such a file alone (use Flatten).
- The double-page detector was tested on synthetic scans only.
- Languages requested by the add-on: Portuguese and English.

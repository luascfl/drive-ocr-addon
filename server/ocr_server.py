#!/usr/bin/env python3
"""Add-on OCR service.

Routes:
- POST /jobs      Authorization: Bearer <user's OAuth token, drive.file scope>; JSON {"fileId", "action"?, "lang"?, "psm"?, "shortcutId"?}.
                  The token is validated (aud = OCR_ALLOWED_AUD, drive.file scope) and the user is identified by the
                  Drive permissionId (only an in-memory HMAC). Queues the job and answers 202 right away.
                  action "replace" (default): downloads the PDF, straightens sideways pages, runs OCR on each intact
                  spread, then splits double-page spreads and REPLACES the file's content, after pinning the original
                  revision (keepForever) and recording it in the file's appProperties. action "revert": restores that
                  revision, only while the file still equals our result. action "flatten": ignores existing text,
                  re-runs OCR on every page and writes a NEW "<name> (flatten).pdf" in the original's folder (it needs
                  confirmed `parents`: a create call without them lands in the root of My Drive, measured in US-002).
- POST /jobs/batch same header; JSON {"items": [{"fileId", "action"?, "lang"?, "psm"?, "shortcutId"?}, ...]} (up to 10 items).
                  Validates the token once and atomically enforces instance queue limits, returning per-item results.
- GET  /jobs/<id> same header; only the owner sees the job (another user gets 404): queued, running, done or error
                  (with a short code, no document text), plus live stage, page progress, and queue position.
- POST /jobs/status same header; JSON {"jobIds": [...]} (up to 10 IDs); returns {"jobs": {<id>: state | {"status": "expired"}}}.
- POST /process   Authorization: Bearer <OCR_TOKEN>; PDF in the body, returns the searchable PDF (synchronous; test only).
- GET  /health

Privacy: the user's token and the PDF exist only in memory and in a temporary directory, deleted when the job ends
(including on error). No file name, ID, e-mail or text goes to the log, only sizes, page counts and timings. Jobs
live only in memory (a restart loses them) and expire after 1 hour.
Environment: OCR_TOKEN (required, /process only), OCR_ALLOWED_AUD (required, the add-on's client ID; several separated by
comma), OCR_HOST (127.0.0.1; the HTTPS proxy sits in front), OCR_PORT (8080), OCR_MAX_MB (50), OCR_MAX_PAGES (100),
OCR_MAX_PAGE_PT (2400), OCR_MAX_PIXELS (40000000), OCR_CMD_TIMEOUT (120), OCR_DPI (300), OCR_BATCH_SIZE (8),
OCR_PARALLEL_BATCHES (auto, 1 on 1-core, up to 4), OCR_GUTTER_BATCH_SIZE (16), OCR_THRESHOLDING_METHOD (2), OCR_QUEUE_MAX (5), OCR_TOKENINFO_URL.
"""
import collections
import concurrent.futures
import hashlib
import hmac
import http.client
import ipaddress
import json
import math
import os
import queue
import re
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, quote, urlencode, urlparse

VERSION = "0.1.38"  # keep equal to the VERSION file at the repository root (a test checks it); the server is deployed as one file
TOKEN = os.environ.get("OCR_TOKEN", "")
PORT = int(os.environ.get("OCR_PORT", "8080"))
HOST = os.environ.get("OCR_HOST", "127.0.0.1")
MAX_BYTES = int(os.environ.get("OCR_MAX_MB", "50")) * 1024 * 1024
MAX_PAGES = int(os.environ.get("OCR_MAX_PAGES", "100"))
MAX_PAGE_PT = float(os.environ.get("OCR_MAX_PAGE_PT", "2400"))  # max page width or height in points (~33.3 in)
MAX_PIXELS = int(os.environ.get("OCR_MAX_PIXELS", "40000000"))  # max rendered pixels per page at DPI (~40 MP)
CMD_TIMEOUT = float(os.environ.get("OCR_CMD_TIMEOUT", "120"))  # default timeout in seconds for external CLI tools
DPI = int(os.environ.get("OCR_DPI", "300"))
OCR_BATCH_SIZE = max(1, int(os.environ.get("OCR_BATCH_SIZE", "8")))  # pages per pdftoppm/tesseract chunk
OCR_PARALLEL_BATCHES_MIN = 1
OCR_PARALLEL_BATCHES_MAX = 4


def _parse_ocr_parallel_batches(raw, cpu_count=None):
    cpus = max(1, int(cpu_count if cpu_count is not None else (os.cpu_count() or 1)))
    cap = min(OCR_PARALLEL_BATCHES_MAX, cpus)
    default = cap
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        return default
    try:
        n = int(raw)
    except (TypeError, ValueError):
        n = default
    return max(OCR_PARALLEL_BATCHES_MIN, min(cap, n))


OCR_PARALLEL_BATCHES = _parse_ocr_parallel_batches(os.environ.get("OCR_PARALLEL_BATCHES"))
GUTTER_BATCH_SIZE = max(1, int(os.environ.get("OCR_GUTTER_BATCH_SIZE", "16")))  # landscape pages per 60 DPI gutter chunk
THRESHOLDING_METHOD = os.environ.get("OCR_THRESHOLDING_METHOD", "2").strip()  # 0=Otsu, 1=LeptonicaOtsu, 2=Sauvola
QUEUE_MAX = int(os.environ.get("OCR_QUEUE_MAX", "5"))
OCR_WORKERS_MIN = 1
OCR_WORKERS_MAX = 4


def _parse_ocr_workers(raw, default=2):
    try:
        n = int(raw)
    except (TypeError, ValueError):
        n = default
    return max(OCR_WORKERS_MIN, min(OCR_WORKERS_MAX, n))


OCR_WORKERS = _parse_ocr_workers(os.environ.get("OCR_WORKERS", "2"))
TEXT_MIN_CHARS = int(os.environ.get("OCR_TEXT_MIN_CHARS", "25"))  # a page with this much extractable text already counts as searchable
OSD_MIN_CONF = float(os.environ.get("OCR_OSD_MIN_CONF", "3"))  # Tesseract orientation confidence needed for a page to vote
SPREAD_MIN_ASPECT = float(os.environ.get("OCR_SPREAD_MIN_ASPECT", "1.2"))  # width/height from which a page may be a two-page spread
PROBE_INSPECT_MAX = 9  # max pages inspected during probe selection (3 initial samples + up to 6 fallback pages)
DRIVE_API = os.environ.get("OCR_DRIVE_API", "https://www.googleapis.com/drive/v3")
DRIVE_UPLOAD = os.environ.get("OCR_DRIVE_UPLOAD", "https://www.googleapis.com/upload/drive/v3")
CHUNK_SIZE = 65536
JOB_TTL = 3600
BATCH_MAX = 10
BATCH_STATUS_MAX = BATCH_MAX
DEFAULT_UI_LANG = "en"
FLATTEN_SUFFIXES = {
    "en": " (flatten).pdf",
    "pt-BR": " (achatado).pdf",
}
LANG_RE = re.compile(r"^[a-z]{3}(_[A-Za-z]+)?(\+[a-z]{3}(_[A-Za-z]+)?)*$")
SINGLE_LANG_RE = re.compile(r"^[a-z]{3}(_[A-Za-z]+)?$")
INSTALLED_LANGS = None
ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,120}$")
JOB_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,40}$")
SHORTCUT_MIME = "application/vnd.google-apps.shortcut"
MAX_SHORTCUT_HOPS = 3
REV_RE = re.compile(r"^[A-Za-z0-9_.-]{1,128}\Z")
OCR_LOCK = threading.Semaphore(1)  # one OCR CPU: ocr_pdf() runs at most one at a time
ACTIVE_WORK = 0  # in-flight OCR jobs, revert jobs, and /process requests (under JOBS_LOCK)
JOBS = {}
JOBS_LOCK = threading.Lock()
QUEUE = queue.Queue(maxsize=QUEUE_MAX)
REVERT_QUEUE = queue.Queue(maxsize=QUEUE_MAX)
_WORKERS_LOCK = threading.Lock()
_WORKERS_STARTED = False
IDENT_CACHE = collections.OrderedDict()  # sha256(token) -> (user key, expiry); in memory only
IDENT_NEG_CACHE = collections.OrderedDict()  # sha256(token) -> (True, expiry); in memory only
IDENT_INFLIGHT = {}  # sha256(token) -> _IdentFlight; coalesces concurrent verifications of the same token
KEY_SALT = secrets.token_bytes(32)  # changes on every start: user keys are not comparable across runs
IDENT_TTL = 300
IDENT_CACHE_MAX = int(os.environ.get("OCR_IDENT_CACHE_MAX", "1024"))
IDENT_NEG_TTL = int(os.environ.get("OCR_IDENT_NEG_TTL", "30"))
IDENT_NEG_CACHE_MAX = int(os.environ.get("OCR_IDENT_NEG_CACHE_MAX", "1024"))
ALLOWED_AUD = {a.strip() for a in os.environ.get("OCR_ALLOWED_AUD", "").split(",") if a.strip()}
TOKENINFO = os.environ.get("OCR_TOKENINFO_URL", "https://oauth2.googleapis.com/tokeninfo")
TOKENINFO_CONCURRENCY = int(os.environ.get("OCR_TOKENINFO_CONCURRENCY", "4"))
TOKENINFO_WAIT = float(os.environ.get("OCR_TOKENINFO_WAIT", "0.5"))
IDENT_INFLIGHT_WAIT = float(os.environ.get("OCR_IDENT_INFLIGHT_WAIT", "25"))
TOKENINFO_SEM = threading.Semaphore(TOKENINFO_CONCURRENCY)
MAX_WORKERS = int(os.environ.get("OCR_MAX_WORKERS", "16"))
SOCKET_TIMEOUT = float(os.environ.get("OCR_SOCKET_TIMEOUT", "30"))
HTTP_POOL_MAX_IDLE = max(1, int(os.environ.get("OCR_HTTP_POOL_MAX_IDLE", "8")))
HTTP_POOL_IDLE_TTL = max(1.0, float(os.environ.get("OCR_HTTP_POOL_IDLE_TTL", "45")))
IP_RATE_BURST = float(os.environ.get("OCR_IP_RATE_BURST", "10"))
IP_RATE_PER_SEC = float(os.environ.get("OCR_IP_RATE_PER_SEC", "0.5"))
IP_RATE_MAX_ENTRIES = int(os.environ.get("OCR_IP_RATE_MAX_ENTRIES", "4096"))
REQUIRED_SCOPE = os.environ.get("OCR_REQUIRED_SCOPE", "https://www.googleapis.com/auth/drive.file")
LOOPBACK_PEERS = frozenset(("127.0.0.1", "::1"))


def extract_client_ip(peer_ip, xff_header=""):
    """Returns the client IP, reading the rightmost untrusted address from X-Forwarded-For only when the peer is loopback."""
    if peer_ip in LOOPBACK_PEERS and xff_header:
        for raw in reversed(xff_header.split(",")):
            part = raw.strip()
            if not part:
                continue
            try:
                addr = ipaddress.ip_address(part)
            except ValueError:
                break
            if addr.is_loopback:
                continue
            return str(addr)
    return peer_ip


class IPRateLimiter:
    """In-memory per-IP token-bucket rate limiter with bounded size and periodic pruning. Never logs IPs."""

    def __init__(self, burst=IP_RATE_BURST, rate=IP_RATE_PER_SEC, max_entries=IP_RATE_MAX_ENTRIES, prune_interval=60.0):
        self.burst = float(burst)
        self.rate = max(float(rate), 1e-9)
        self.max_entries = int(max_entries)
        self.prune_interval = float(prune_interval)
        self._buckets = collections.OrderedDict()
        self._lock = threading.Lock()
        self._last_prune = time.monotonic()

    def _prune_locked(self, now):
        full_after = self.burst / self.rate
        stale = [ip for ip, (tokens, last) in self._buckets.items() if tokens + (now - last) * self.rate >= self.burst and (now - last) >= full_after]
        for ip in stale:
            del self._buckets[ip]
        self._last_prune = now

    def prune(self):
        now = time.monotonic()
        with self._lock:
            self._prune_locked(now)

    def allow(self, ip):
        now = time.monotonic()
        with self._lock:
            if now - self._last_prune >= self.prune_interval or (ip not in self._buckets and len(self._buckets) >= self.max_entries):
                self._prune_locked(now)
            entry = self._buckets.get(ip)
            if entry is None:
                while len(self._buckets) >= self.max_entries and self._buckets:
                    self._buckets.popitem(last=False)
                tokens = self.burst
            else:
                tokens = min(self.burst, entry[0] + (now - entry[1]) * self.rate)
            if tokens < 1.0:
                self._buckets[ip] = (tokens, now)
                self._buckets.move_to_end(ip)
                retry_after = max(1, math.ceil((1.0 - tokens) / self.rate))
                return False, retry_after
            self._buckets[ip] = (tokens - 1.0, now)
            self._buckets.move_to_end(ip)
            return True, 0

    def refund(self, ip):
        now = time.monotonic()
        with self._lock:
            entry = self._buckets.get(ip)
            if entry is not None:
                tokens = min(self.burst, entry[0] + (now - entry[1]) * self.rate + 1.0)
                self._buckets[ip] = (tokens, now)
                self._buckets.move_to_end(ip)

    def clear(self):
        with self._lock:
            self._buckets.clear()
            self._last_prune = time.monotonic()

    def __len__(self):
        with self._lock:
            return len(self._buckets)


IP_LIMITER = IPRateLimiter()


def log(**kw):
    kw["t"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    print(json.dumps(kw, ensure_ascii=False), flush=True)


def run(cmd, *, check=False, **kw):
    timeout = kw.pop("timeout", CMD_TIMEOUT)
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=check, **kw)


def _thresholding_args():
    """Returns Tesseract CLI flags for the configured binarization method (Sauvola by default)."""
    return ["-c", f"thresholding_method={THRESHOLDING_METHOD}"] if THRESHOLDING_METHOD in ("0", "1", "2") else []


def installed_languages():
    """Queries `tesseract --list-langs` and returns sorted installed language codes excluding `osd`."""
    try:
        r = run(["tesseract", "--list-langs"])
    except OSError:
        return []
    if r.returncode != 0:
        return []
    langs = {line.strip() for line in r.stdout.splitlines() if SINGLE_LANG_RE.match(line.strip()) and line.strip() != "osd"}
    return sorted(langs)


def get_installed_languages():
    """Returns cached installed Tesseract language codes, querying once on first call."""
    global INSTALLED_LANGS
    if INSTALLED_LANGS is None:
        INSTALLED_LANGS = installed_languages()
    return INSTALLED_LANGS


def langs_installed(langs):
    """True when every `+`-separated language code in `langs` is installed on the server."""
    installed = set(get_installed_languages())
    return all(code in installed for code in langs.split("+"))


class JobError(Exception):
    """Expected job failure; `code` is what the client sees (short, no document content)."""

    def __init__(self, code, details=None):
        super().__init__(code)
        self.code = code
        self.details = details


class PdfRejected(ValueError):
    """The PDF cannot be processed; `code` maps to a short job error code (no document content)."""

    def __init__(self, code, message, details=None):
        super().__init__(message)
        self.code = code
        self.details = details


def _size_details(size_bytes):
    max_mb = MAX_BYTES // 1048576 if MAX_BYTES % 1048576 == 0 else round(MAX_BYTES / 1048576, 1)
    return {"size_mb": round(size_bytes / 1048576, 1), "max_mb": max_mb}


def overlay_safe(src, pages, box_output=None):
    """The overlay is used only when qpdf exists and every page has a CropBox equal to its MediaBox.
    Rotations 0, 90, 180 and 270 were measured as aligned (0.0 pt deviation against full mode, with a 96 pt negative control).
    A CropBox different from the MediaBox does NOT align (14 pt deviation, even with `pdftoppm -cropbox`), so it falls back."""
    if not shutil.which("qpdf"):
        return False
    if box_output is None:
        r = run(["pdfinfo", "-box", "-f", "1", "-l", str(pages), src])
        if r.returncode != 0:
            return False
        box_output = r.stdout
    rots = re.findall(r"^Page\s+\d+\s+rot:\s+(-?\d+)", box_output, re.MULTILINE)
    media = re.findall(r"^Page\s+\d+\s+MediaBox:\s+(.+?)\s*$", box_output, re.MULTILINE)
    crop = re.findall(r"^Page\s+\d+\s+CropBox:\s+(.+?)\s*$", box_output, re.MULTILINE)
    return (len(rots) == len(media) == len(crop) == pages and all(x in ("0", "90", "180", "270") for x in rots)
            and media == crop)


def page_count(path):
    r = run(["pdfinfo", path])
    m = re.search(r"^Pages:\s+(\d+)", r.stdout, re.MULTILINE) if r.returncode == 0 else None
    return int(m.group(1)) if m else None


def _contiguous_chunks(nums, max_size):
    """Groups sorted integers into inclusive (start, end) contiguous ranges of at most max_size elements."""
    max_size = max(1, int(max_size))
    chunks = []
    start = prev = None
    for n in nums:
        if start is None:
            start = prev = n
        elif n == prev + 1 and (n - start + 1) <= max_size:
            prev = n
        else:
            chunks.append((start, prev))
            start = prev = n
    if start is not None:
        chunks.append((start, prev))
    return chunks


def _render_pgms(src, work, prefix, dpi, start, end):
    """Renders 1-based pages [start, end] to grayscale PGM files and returns (returncode, {page_num: path})."""
    base = os.path.join(work, prefix)
    r = run(["pdftoppm", "-r", str(dpi), "-gray", "-f", str(start), "-l", str(end), src, base])
    pat = re.compile(rf"^{re.escape(prefix)}-(\d+)\.pgm$")
    pgms = {}
    for name in os.listdir(work):
        m = pat.match(name)
        if m:
            pgms[int(m.group(1))] = os.path.join(work, name)
    return r.returncode, pgms


def extract_page_texts(src, pages):
    """Returns {1-based page: extracted text} for all pages 1..pages via pdftotext."""
    if pages <= 0:
        return {}
    r = run(["pdftotext", src, "-"])
    if r.returncode == 0 and r.stdout.endswith("\x0c"):
        chunks = r.stdout[:-1].split("\x0c")
        if len(chunks) == pages:
            return dict(enumerate(chunks, 1))
    texts = {}
    for n in range(1, pages + 1):
        r = run(["pdftotext", "-f", str(n), "-l", str(n), src, "-"])
        texts[n] = r.stdout if r.returncode == 0 else ""
    return texts


def pages_with_text(src, pages):
    """Pages that already have extractable text (at least TEXT_MIN_CHARS non-whitespace characters)."""
    if pages <= 0:
        return set()
    return {
        n for n, text in extract_page_texts(src, pages).items()
        if len(re.sub(r"\s", "", text)) >= TEXT_MIN_CHARS
    }


_DEFAULT_PAGES_WITH_TEXT = pages_with_text
_PUNCT_STRIP_CHARS = ".,;:!?()[]{}\"'`~^*+=<>|\\/_-"
_CLEAN_NUM_RE = re.compile(r"^\d+(?:[.,:/-]\d+)*$")


def ocr_text_quality(text):
    """Computes a lightweight readability score for extracted OCR text."""
    compact = re.sub(r"\s+", "", text or "")
    chars = len(compact)
    if chars == 0:
        return {"chars": 0, "good_chars": 0, "clean_ratio": 0.0, "score": 0.0}
    good_chars = 0
    for raw_tok in (text or "").split():
        tok = raw_tok.strip(_PUNCT_STRIP_CHARS)
        if not tok:
            continue
        if len(tok) >= 2 and all(ch.isalpha() or ch in "-'" for ch in tok) and any(ch.isalpha() for ch in tok):
            good_chars += len(tok)
        elif _CLEAN_NUM_RE.match(tok):
            good_chars += len(tok)
    clean_ratio = good_chars / chars
    return {
        "chars": chars,
        "good_chars": good_chars,
        "clean_ratio": clean_ratio,
        "score": good_chars * clean_ratio,
    }


def is_ocr_significantly_better(old_text, new_text):
    """Returns True only when new_text is a substantially cleaner/richer OCR than old_text."""
    old_q = ocr_text_quality(old_text)
    new_q = ocr_text_quality(new_text)
    if new_q["score"] < 40 or new_q["clean_ratio"] < 0.65:
        return False
    if new_q["score"] >= max(old_q["score"] * 1.5, old_q["score"] + 150):
        return True
    if (
        old_q["clean_ratio"] < 0.60
        and new_q["clean_ratio"] >= old_q["clean_ratio"] + 0.20
        and new_q["score"] >= old_q["score"] * 1.25
        and (new_q["score"] - old_q["score"]) >= 30
    ):
        return True
    return False


def is_suspicious_ocr_text(text, *, page_height_pt=0.0, doc_median_chars=0):
    """Flags existing OCR text likely worth re-evaluating for a lossless upgrade."""
    q = ocr_text_quality(text)
    if q["clean_ratio"] < 0.72:
        return True
    if q["chars"] < 250 and (
        page_height_pt >= 500
        or (doc_median_chars >= 600 and q["chars"] < doc_median_chars * 0.35)
    ):
        return True
    return False


_TEXT_SHOW_OPS = (b"Tj", b"TJ", b"'", b'"')


def _deref(obj):
    return obj.get_object() if hasattr(obj, "get_object") else obj


def _iter_ops_with_text_mode(operations):
    """Yields (operands, op, tr) while tracking q/Q graphics state and Tr rendering mode."""
    tr_stack = [0]
    tr = 0
    for operands, op in operations:
        if op == b"q":
            tr_stack.append(tr)
        elif op == b"Q":
            tr = tr_stack.pop() if len(tr_stack) > 1 else 0
        elif op == b"Tr" and operands:
            try:
                tr = int(operands[0])
            except (TypeError, ValueError):
                pass
        yield operands, op, tr


def _get_resource_xobjects(resources):
    """Dereferences /Resources and returns its /XObject dictionary, or None."""
    res = _deref(resources) if resources is not None else None
    if not isinstance(res, dict) or "/XObject" not in res:
        return None
    xobjs = _deref(res.get("/XObject"))
    return xobjs if isinstance(xobjs, dict) else None


def _claim_form_xobject(xobj, visited):
    """Returns True if xobj is an unvisited Form XObject, recording its id in visited."""
    if not hasattr(xobj, "get") or xobj.get("/Subtype") != "/Form":
        return False
    oid = id(xobj)
    if oid in visited:
        return False
    visited.add(oid)
    return True


def _analyze_content_stream(stream_obj, resources, pdf, visited, require_invis=False):
    """Returns (has_img, has_vis_text, has_invis_text) for a page or Form XObject stream."""
    from pypdf.generic import ContentStream

    has_img = False
    has_vis_text = False
    has_invis_text = False
    if stream_obj is None:
        return has_img, has_vis_text, has_invis_text
    res = _deref(resources) if resources is not None else {}
    xobjs = _get_resource_xobjects(res)
    if require_invis and hasattr(stream_obj, "get_data"):
        has_form_xobj = False
        if xobjs is not None:
            for xobj_ref in xobjs.values():
                xobj = _deref(xobj_ref)
                if hasattr(xobj, "get") and xobj.get("/Subtype") == "/Form":
                    has_form_xobj = True
                    break
        if not has_form_xobj:
            raw = stream_obj.get_data()
            if isinstance(raw, (bytes, bytearray)) and b"Tr" not in raw:
                return False, False, False
    cs = ContentStream(stream_obj, pdf)
    for operands, op, tr in _iter_ops_with_text_mode(cs.operations):
        if op in _TEXT_SHOW_OPS:
            if tr == 3:
                has_invis_text = True
            else:
                return has_img, True, has_invis_text
        elif op == b"BI":
            has_img = True
        elif op == b"Do" and operands and xobjs is not None:
            name = operands[0]
            if name in xobjs:
                xobj = _deref(xobjs[name])
                if not hasattr(xobj, "get"):
                    continue
                if xobj.get("/Subtype") == "/Image":
                    has_img = True
                elif _claim_form_xobject(xobj, visited):
                    sub_res = xobj.get("/Resources") or res
                    si, sv, sn = _analyze_content_stream(xobj, sub_res, pdf, visited)
                    has_img |= si
                    has_vis_text |= sv
                    has_invis_text |= sn
                    if has_vis_text:
                        return has_img, True, has_invis_text
    return has_img, has_vis_text, has_invis_text


def _is_page_replaceable_ocr(reader, page_num):
    if not (1 <= page_num <= len(reader.pages)):
        return False
    page = reader.pages[page_num - 1]
    contents = page.get_contents()
    if contents is None:
        return False
    res = page.get("/Resources")
    has_img, has_vis, has_invis = _analyze_content_stream(contents, res, reader, set(), require_invis=True)
    return has_img and has_invis and not has_vis


class _ReplaceableOcrInspector:
    """Lazily opens one PdfReader and caches per-page replaceability results."""

    def __init__(self, src):
        self._src = src
        self._reader = None
        self._failed = False
        self._cache = {}

    def is_replaceable(self, page_num):
        if page_num in self._cache:
            return self._cache[page_num]
        if self._failed:
            return False
        try:
            if self._reader is None:
                from pypdf import PdfReader

                self._reader = PdfReader(self._src)
            result = _is_page_replaceable_ocr(self._reader, page_num)
        except Exception as e:  # noqa: BLE001
            log(ev="prep_error", step="inspect_ocr", type=type(e).__name__)
            self._failed = True
            return False
        self._cache[page_num] = result
        return result


def _strip_invisible_ops(cs):
    """Removes BT..ET blocks whose text-drawing operators all use rendering mode 3."""
    new_ops = []
    removed = False
    in_bt = False
    bt_buf = []
    bt_has_invis = False
    bt_has_vis = False
    for operands, op, tr in _iter_ops_with_text_mode(cs.operations):
        if op == b"BT":
            in_bt = True
            bt_buf = [(operands, op)]
            bt_has_invis = False
            bt_has_vis = False
            continue
        if in_bt:
            bt_buf.append((operands, op))
            if op in _TEXT_SHOW_OPS:
                if tr == 3:
                    bt_has_invis = True
                else:
                    bt_has_vis = True
            if op == b"ET":
                in_bt = False
                if bt_has_invis and not bt_has_vis:
                    removed = True
                else:
                    new_ops.extend(bt_buf)
                bt_buf = []
            continue
        new_ops.append((operands, op))
    if in_bt and bt_buf:
        new_ops.extend(bt_buf)
    if removed:
        cs.operations = new_ops
    return removed


def _strip_form_xobjects(resources, writer, visited):
    """Clones and strips invisible OCR text inside Form XObjects without mutating shared streams."""
    from pypdf.generic import ContentStream, DecodedStreamObject, DictionaryObject

    xobjs = _get_resource_xobjects(resources)
    if xobjs is None:
        return False
    changed = False
    for name in list(xobjs.keys()):
        xobj = _deref(xobjs[name])
        if not _claim_form_xobject(xobj, visited):
            continue
        cs = ContentStream(xobj, writer)
        stream_removed = _strip_invisible_ops(cs)
        sub_res = _deref(xobj.get("/Resources")) if "/Resources" in xobj else None
        sub_changed = _strip_form_xobjects(sub_res, writer, visited) if isinstance(sub_res, dict) else False
        if stream_removed or sub_changed:
            clone = DecodedStreamObject()
            for k, v in xobj.items():
                if k in ("/Length", "/Filter", "/DecodeParms"):
                    continue
                clone[k] = v
            if sub_changed and isinstance(sub_res, dict):
                clone_res = DictionaryObject()
                for k, v in sub_res.items():
                    clone_res[k] = v
                clone[list(xobj.keys())[0].__class__("/Resources")] = clone_res
            clone.set_data(cs.get_data() if stream_removed else xobj.get_data())
            xobjs[name] = writer._add_object(clone)
            changed = True
    return changed


def strip_invisible_text_from_pages(src, dst, pages_to_strip):
    """Losslessly removes invisible OCR text layers from selected pages while keeping images intact."""
    if not pages_to_strip:
        return False
    try:
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import ContentStream

        reader = PdfReader(src)
        writer = PdfWriter()
        writer.append(reader)
        total = len(writer.pages)
        for n in sorted(set(pages_to_strip)):
            if not (1 <= n <= total):
                return False
            page = writer.pages[n - 1]
            contents = page.get_contents()
            if contents is not None:
                cs = ContentStream(contents, writer)
                if _strip_invisible_ops(cs):
                    page.replace_contents(cs)
            _strip_form_xobjects(page.get("/Resources"), writer, set())
        with open(dst, "wb") as fh:
            writer.write(fh)
        if page_count(dst) != page_count(src):
            return False
        after_texts = extract_page_texts(dst, total)
        for n in pages_to_strip:
            if len(re.sub(r"\s", "", after_texts.get(n, ""))) >= TEXT_MIN_CHARS:
                return False
        return True
    except Exception as e:  # noqa: BLE001
        log(ev="prep_error", step="strip_ocr", type=type(e).__name__)
        return False


PGM_DARK = bytes(1 if v < 128 else 0 for v in range(256))


def read_pgm(path, max_pixels=None):
    """Reads a binary PGM (P5) written by pdftoppm -gray: returns (width, height, pixel bytes)."""
    cap = MAX_PIXELS if max_pixels is None else max_pixels
    with open(path, "rb") as f:
        if os.fstat(f.fileno()).st_size > cap + 4096:
            raise ValueError("PGM exceeds pixel limit")
        head = f.read(256)
        m = re.match(rb"P5\s+(\d+)\s+(\d+)\s+(\d+)\s", head)
        if not m:
            raise ValueError("not a P5 PGM")
        w, h = int(m.group(1)), int(m.group(2))
        if w <= 0 or h <= 0 or w * h > cap:
            raise ValueError("PGM exceeds pixel limit")
        f.seek(m.end())
        px = f.read(w * h)
    return w, h, px


def find_gutter(w, h, px):
    """Looks for a vertical gutter in a rendered spread. Returns the cut as a fraction of the page width, or None.

    Two kinds of gutter are accepted, both only near the middle of the page and both continuous along the whole height
    (a column is 'continuous' because its ink fraction is computed over every row):
    - a low-ink gap at least 3% wide, relative to the page's text density, with content on BOTH sides;
    - a dark shadow band (ink fraction >= 50%) with lighter flanks, centered on the band.
    The cut goes through the middle of the detected gap. Nothing reliable found: None (no split)."""
    if w < 50 or h < 50 or len(px) < w * h:
        return None
    ink = [px[x::w][:h].translate(PGM_DARK).count(1) / h for x in range(w)]
    lo, hi = int(w * 0.35), int(w * 0.65)

    def runs(seq, pred, min_run):
        out, start = [], None
        for x in range(w + 1):
            ok = x < w and pred(seq[x])
            if ok and start is None:
                start = x
            elif not ok and start is not None:
                out.append((start, x))
                start = None
        return [r for r in out if r[1] - r[0] >= min_run and r[0] <= hi and r[1] >= lo]

    def side_ink(a, b):
        return sum(ink[a:b]) / (b - a) if b > a else 0.0

    # 1) dark shadow band (at least 1% wide, 50%+ ink along the whole height): this is the real binding, so it wins
    flank = max(3, int(w * 0.03))
    for a, b in sorted(runs(ink, lambda v: v >= 0.5, max(2, int(w * 0.01))), key=lambda r: r[0] - r[1]):
        if a > flank and b + flank < w and side_ink(a - flank, a) < 0.3 and side_ink(b, b + flank) < 0.3 \
                and side_ink(0, a) >= 0.004 and side_ink(b, w) >= 0.004:
            return (a + b) / 2 / w
    # 2) quiet gap of at least 3% of the width (a word space is about 1%, a pair of page margins is much wider).
    # Real scans are never pure white (paper grain, a soft shadow near the fold: 1-3% of the pixels in a column), so
    # "quiet" is relative to the page's own text: under 30% of the median text-column ink (at most 6%), measured on a
    # moving average a few columns wide so that one stray speck does not split the gap in two.
    k = max(3, int(w * 0.01)) | 1
    smooth = [sum(ink[max(0, x - k // 2):x + k // 2 + 1]) / len(ink[max(0, x - k // 2):x + k // 2 + 1]) for x in range(w)]
    body = sorted(v for v in smooth[int(w * 0.05):int(w * 0.95)] if v >= 0.035)
    if not body:
        return None
    quiet = max(0.002, min(0.06, 0.3 * body[len(body) // 2]))
    gaps = [r for r in runs(smooth, lambda v: v <= quiet, max(3, int(w * 0.03)))
            if r[0] > 0 and r[1] < w and side_ink(0, r[0]) >= 0.004 and side_ink(r[1], w) >= 0.004]
    if gaps:
        a, b = max(gaps, key=lambda r: r[1] - r[0])
        return (a + b) / 2 / w
    return None


SPREAD_CONSENSUS_MIN = 3  # landscape pages with a detected gutter needed before the others follow them
SPREAD_CONSENSUS_TOL = 0.08  # a cut this far (fraction of the width) from the median is treated as a detection error


def settle_cuts(cuts, landscape):
    """Uses the document as a whole to correct the per-page gutter guesses. `cuts` maps a 0-based page to its cut and
    `landscape` lists the pages that may be spreads. When at least three and at least half of the landscape pages
    found a gutter, missing and outlying cuts use the median position; cuts within 8% of it stay unchanged.
    This assumes a uniform book scan, including chapter openings and sparse facing pages. Mixed-layout documents
    whose landscape pages mostly resemble spreads can therefore be split incorrectly."""
    if len(cuts) < SPREAD_CONSENSUS_MIN or len(cuts) * 2 < len(landscape):
        return cuts
    ordered = sorted(cuts.values())
    median = ordered[len(ordered) // 2]
    return {i: (cuts[i] if i in cuts and abs(cuts[i] - median) <= SPREAD_CONSENSUS_TOL else median) for i in landscape}


def sample_pages(pages, k=5):
    """Up to k page numbers (1-based) spread evenly over the document."""
    if pages <= k:
        return list(range(1, pages + 1))
    return sorted({1 + round(i * (pages - 1) / (k - 1)) for i in range(k)})


def detect_rotation(src, work, pages):
    """Clockwise rotation (0, 90, 180 or 270) that makes most of the document upright, by a vote of Tesseract's
    orientation detection (OSD) over a few sampled pages. Pages where OSD is unsure (blank, few characters, low
    confidence) do not vote. A rotation needs a strict majority of the confident votes, and sampling stops early as
    soon as one orientation locks a strict majority over all possible remaining votes."""
    votes = []
    env = dict(os.environ, OMP_THREAD_LIMIT="1")
    sampled = sample_pages(pages)
    for idx, n in enumerate(sampled):
        base = os.path.join(work, f"osd{n:04d}")
        if run(["pdftoppm", "-r", "150", "-gray", "-f", str(n), "-l", str(n), "-singlefile", src, base]).returncode != 0:
            continue
        r = run(["tesseract", base + ".pgm", "stdout", "--psm", "0", *_thresholding_args()], env=env)
        os.remove(base + ".pgm")
        rot = re.search(r"^Rotate:\s+(\d+)", r.stdout, re.MULTILINE)
        conf = re.search(r"^Orientation confidence:\s+([\d.]+)", r.stdout, re.MULTILINE)
        if rot and conf and float(conf.group(1)) >= OSD_MIN_CONF:
            votes.append(int(rot.group(1)) % 360)
            remaining = len(sampled) - idx - 1
            top_rot, top_count = collections.Counter(votes).most_common(1)[0]
            if top_count * 2 > len(votes) + remaining:
                return top_rot
    if not votes:
        return 0
    rot, count = collections.Counter(votes).most_common(1)[0]
    return rot if rot and count * 2 > len(votes) else 0


def _parse_pdfinfo_displayed_sizes(output):
    """Parses displayed (width, height) in points from pdfinfo output, applying Page N rot."""
    rots = {
        int(pno): int(deg)
        for pno, deg in re.findall(r"^Page\s+(\d+)\s+rot:\s+(-?\d+)", output, re.MULTILINE)
    }
    sizes = []
    for pno, a, b in re.findall(r"^Page\s+(\d+)\s+size:\s+([\d.]+)\s+x\s+([\d.]+)", output, re.MULTILINE):
        w, h = float(a), float(b)
        if rots.get(int(pno), 0) % 180 == 90:
            w, h = h, w
        sizes.append((w, h))
    return sizes


def page_sizes(path, pages):
    """Displayed (width, height) in points per page, after /Rotate."""
    r = run(["pdfinfo", "-f", "1", "-l", str(pages), path])
    if r.returncode != 0:
        return []
    return _parse_pdfinfo_displayed_sizes(r.stdout)


def _check_dims(w, h, dpi, page_idx):
    if w <= 0 or h <= 0:
        raise PdfRejected("page_too_large", f"page {page_idx} has invalid dimensions", details={"page": page_idx})
    if w > MAX_PAGE_PT or h > MAX_PAGE_PT:
        raise PdfRejected(
            "page_too_large",
            f"page {page_idx} exceeds maximum size ({MAX_PAGE_PT:g} pt)",
            details={"page": page_idx},
        )
    if (w * dpi / 72.0) * (h * dpi / 72.0) > MAX_PIXELS:
        raise PdfRejected(
            "page_too_large",
            f"page {page_idx} exceeds maximum rasterized size",
            details={"page": page_idx},
        )


def validate_page_sizes(src, pages, dpi):
    """Validates displayed page sizes as well as MediaBox/CropBox dimensions for every page 1..pages.

    Returns (sizes, box_output) parsed from a single `pdfinfo -box` invocation so callers can reuse both.
    """
    r = run(["pdfinfo", "-box", "-f", "1", "-l", str(pages), src])
    if r.returncode != 0:
        raise PdfRejected("invalid_pdf", "could not read PDF page dimensions")
    sizes = _parse_pdfinfo_displayed_sizes(r.stdout)
    if len(sizes) != pages:
        raise PdfRejected("invalid_pdf", "could not read PDF page dimensions")
    for idx, (w, h) in enumerate(sizes, 1):
        _check_dims(w, h, dpi, idx)
    for pno, x0, y0, x1, y1 in re.findall(
        r"^Page\s+(\d+)\s+(?:MediaBox|CropBox):\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)",
        r.stdout,
        re.MULTILINE,
    ):
        _check_dims(abs(float(x1) - float(x0)), abs(float(y1) - float(y0)), dpi, int(pno))
    return sizes, r.stdout


def rewrite_pages(src, dst, cuts):
    """Splits pages in `cuts` ({0-based page: fraction of width}) into independent, normalized pages.

    Each half is rebuilt with a MediaBox and CropBox starting at (0, 0). The source page is translated into that box,
    so its image and existing OCR layer stay in the same coordinate system. Merely narrowing the boxes leaves the
    right half at a nonzero origin; some PDF viewers then select the original spread's multi-line text run."""
    from pypdf import PdfReader, PdfWriter, Transformation
    reader, writer = PdfReader(src), PdfWriter()
    for i, page in enumerate(reader.pages):
        if page.rotation % 360:
            page.transfer_rotation_to_content()
        if i not in cuts:
            writer.add_page(page)
            continue
        box = page.cropbox
        x0, y0, x1, y1 = (float(v) for v in (box.left, box.bottom, box.right, box.top))
        cut = x0 + (x1 - x0) * cuts[i]
        for left, right in ((x0, cut), (cut, x1)):
            added = writer.add_blank_page(width=right - left, height=y1 - y0)
            added.merge_transformed_page(page, Transformation().translate(tx=-left, ty=-y0), expand=False)
    with open(dst, "wb") as fh:
        writer.write(fh)


def prepare_pdf(src, work, pages, info, src_sizes=None):
    """Prepares orientation and finds double-page cuts before OCR.

    Returns the oriented PDF and its requested cuts. The cuts are deliberately applied only after OCR: text and image
    then share one coordinate system before both halves are cropped. Optional preparation failures are logged and
    skipped."""
    info.update(rotated=0, split=0, upgraded=0)
    cur = src
    try:
        rot = detect_rotation(src, work, pages)
    except subprocess.TimeoutExpired:
        raise
    except Exception as e:  # noqa: BLE001
        log(ev="prep_error", step="rotation", type=type(e).__name__)
        rot = 0
    if rot:
        rotated = os.path.join(work, "rotated.pdf")
        r = run(["qpdf", f"--rotate=+{rot}", src, "--", rotated])
        if r.returncode in (0, 3) and os.path.exists(rotated) and page_count(rotated) == pages:
            cur, info["rotated"] = rotated, rot
    cuts, landscape = {}, []
    try:
        sizes = src_sizes if cur == src and src_sizes is not None else page_sizes(cur, pages)
        landscape = [i for i, (w, h) in enumerate(sizes) if h > 0 and w / h >= SPREAD_MIN_ASPECT]
        for start_i, end_i in _contiguous_chunks(landscape, GUTTER_BATCH_SIZE):
            pgms = {}
            try:
                rc, pgms = _render_pgms(cur, work, f"gut_{start_i:04d}_{end_i:04d}", 60, start_i + 1, end_i + 1)
                if rc != 0:
                    continue
                for i in range(start_i, end_i + 1):
                    pgm = pgms.get(i + 1)
                    if not pgm:
                        continue
                    cut = find_gutter(*read_pgm(pgm))
                    if cut is not None:
                        cuts[i] = cut
            finally:
                for p in pgms.values():
                    try:
                        os.remove(p)
                    except FileNotFoundError:
                        pass
        cuts = settle_cuts(cuts, landscape)
    except subprocess.TimeoutExpired:
        raise
    except Exception as e:  # noqa: BLE001
        log(ev="prep_error", step="gutter", type=type(e).__name__)
        cuts = {}
    return cur, cuts

def _set_progress(job, *, stage=None, pages_done=None, pages_total=None):
    """Updates live job progress fields under JOBS_LOCK."""
    with JOBS_LOCK:
        if stage is not None:
            job["stage"] = stage
        if pages_done is not None:
            job["pages_done"] = pages_done
        if pages_total is not None:
            job["pages_total"] = pages_total


def ocr_pdf(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
    """Returns (PDF path, pages, per-OCR'd-page timings, mode, skipped pages).

    mode 'overlay': Tesseract produces only the text layer (textonly_pdf) and qpdf overlays it on the ORIGINAL PDF,
    which keeps its images (output ~1% larger than the input, versus 2.7x for full mode). Pages that already have text
    are left as they are (no duplicate layer) and cost no OCR.
    mode 'full': Tesseract rewrites the image at 300 DPI into the PDF (heavier, works for any PDF; the old text
    is discarded and every page goes through OCR). It is the fallback when the overlay is not safe or fails.
    A PDF with text on EVERY page is refused (PdfRejected 'already_searchable')."""
    try:
        return _ocr_pdf(
            src, work, langs, dpi, psm=psm, overlay=overlay, action=action,
            prep_info=prep_info, on_progress=on_progress,
        )
    except subprocess.TimeoutExpired as e:
        raise PdfRejected("ocr_timeout", "OCR processing timed out") from e


def _ocr_pages_to_text_pdfs(src, work, page_nums, langs, dpi, psm, use_overlay, env, prefix, on_progress=None, done_offset=0, total_pages=0):
    """Renders and runs Tesseract on page_nums in batches of up to OCR_BATCH_SIZE pages.

    When OCR_PARALLEL_BATCHES > 1 and more than one batch is scheduled, independent batches run
    concurrently in a bounded ThreadPoolExecutor while preserving deterministic output order,
    thread-safe monotonic progress updates, and guaranteed temporary file cleanup.

    Returns (parts, page_map, per_page, done_pages) where page_map maps each 1-based source page
    number to (batch_pdf_path, 1_based_index_inside_batch_pdf).
    """
    parts, per_page = [], []
    page_map = {}
    done_pages = done_offset
    batch_size = max(1, int(OCR_BATCH_SIZE))
    sorted_pages = sorted(page_nums)
    batches = [
        (idx, sorted_pages[batch_start:batch_start + batch_size])
        for idx, batch_start in enumerate(range(0, len(sorted_pages), batch_size))
    ]
    if not batches:
        return parts, page_map, per_page, done_pages

    def _run_batch(idx, batch_pages, stop_event=None):
        if stop_event is not None and stop_event.is_set():
            return None
        list_path = os.path.join(work, f"{prefix}{idx:04d}.txt")
        out_base = os.path.join(work, f"{prefix}{idx:04d}")
        batch_pgm_prefix = f"{prefix}p{idx:04d}_"
        pgms = {}
        pgm_paths = []
        try:
            t0 = time.time()
            for sub_idx, (start, end) in enumerate(_contiguous_chunks(batch_pages, batch_size)):
                if stop_event is not None and stop_event.is_set():
                    return None
                rc, sub_pgms = _render_pgms(src, work, f"{batch_pgm_prefix}{sub_idx:04d}", dpi, start, end)
                pgm_paths.extend(sub_pgms.values())
                pgms.update(sub_pgms)
                if rc != 0 or any(n not in sub_pgms for n in range(start, end + 1)):
                    raise RuntimeError("pdftoppm failed")
            if stop_event is not None and stop_event.is_set():
                return None
            with open(list_path, "w") as f:
                for n in batch_pages:
                    f.write(pgms[n] + "\n")
            t1 = time.time()
            cmd = ["tesseract", list_path, out_base, "-l", langs, "--dpi", str(dpi), "--psm", psm or "3", *_thresholding_args()]
            batch_timeout = CMD_TIMEOUT * max(1.0, len(batch_pages) / 4.0)
            r = run(cmd + (["-c", "textonly_pdf=1"] if use_overlay else []) + ["pdf"], env=env, timeout=batch_timeout)
            if r.returncode != 0 or not os.path.exists(out_base + ".pdf"):
                raise RuntimeError("tesseract failed")
            batch_pdf = out_base + ".pdf"
            timing = {"render_s": round(t1 - t0, 2), "ocr_s": round(time.time() - t1, 2)}
            return batch_pdf, timing
        finally:
            for p in pgm_paths:
                try:
                    os.remove(p)
                except FileNotFoundError:
                    pass
            try:
                for name in os.listdir(work):
                    if name.startswith(batch_pgm_prefix) and name.endswith(".pgm"):
                        try:
                            os.remove(os.path.join(work, name))
                        except FileNotFoundError:
                            pass
            except OSError:
                pass
            try:
                os.remove(list_path)
            except FileNotFoundError:
                pass

    parallel_batches = max(1, int(OCR_PARALLEL_BATCHES))
    if parallel_batches == 1 or len(batches) <= 1:
        for idx, batch_pages in batches:
            batch_pdf, timing = _run_batch(idx, batch_pages)
            parts.append(batch_pdf)
            for offset, n in enumerate(batch_pages, 1):
                page_map[n] = (batch_pdf, offset)
            per_page.append(timing)
            done_pages += len(batch_pages)
            if on_progress:
                on_progress(stage="ocr", pages_done=done_pages, pages_total=total_pages)
        return parts, page_map, per_page, done_pages

    max_workers = min(parallel_batches, len(batches))
    results = [None] * len(batches)
    stop_event = threading.Event()
    first_exc = None
    with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
        future_to_batch = {
            pool.submit(_run_batch, idx, batch_pages, stop_event): (idx, batch_pages)
            for idx, batch_pages in batches
        }
        try:
            for fut in concurrent.futures.as_completed(future_to_batch):
                if fut.cancelled():
                    continue
                idx, batch_pages = future_to_batch[fut]
                try:
                    res = fut.result()
                except BaseException as exc:
                    if first_exc is None:
                        first_exc = exc
                        stop_event.set()
                        for pending in future_to_batch:
                            pending.cancel()
                    continue
                if res is None:
                    continue
                batch_pdf, timing = res
                results[idx] = (batch_pages, batch_pdf, timing)
                done_pages += len(batch_pages)
                if on_progress and first_exc is None:
                    on_progress(stage="ocr", pages_done=done_pages, pages_total=total_pages)
        finally:
            if first_exc is not None:
                stop_event.set()
                for pending in future_to_batch:
                    pending.cancel()
    if first_exc is not None:
        raise first_exc

    for batch_pages, batch_pdf, timing in results:
        parts.append(batch_pdf)
        for offset, n in enumerate(batch_pages, 1):
            page_map[n] = (batch_pdf, offset)
        per_page.append(timing)
    return parts, page_map, per_page, done_pages


def _extract_batch_page_texts(page_map):
    """Extracts per-page OCR text from generated batch PDFs keyed by original 1-based page number."""
    by_pdf = collections.defaultdict(list)
    for page_num, (pdf_path, pdf_idx) in page_map.items():
        by_pdf[pdf_path].append((pdf_idx, page_num))
    extracted = {}
    for pdf_path, items in by_pdf.items():
        count = max(idx for idx, _ in items)
        batch_texts = extract_page_texts(pdf_path, count)
        for pdf_idx, page_num in items:
            extracted[page_num] = batch_texts.get(pdf_idx, "")
    return extracted


def _apply_spread_splits(out, work, pages, cuts, prep_info):
    """Splits double-page spreads in `out` when `cuts` is non-empty, returning `(pdf_path, pages)`."""
    if not cuts:
        return out, pages
    split = os.path.join(work, "split.pdf")
    try:
        rewrite_pages(out, split, cuts)
        if page_count(split) != pages + len(cuts):
            raise RuntimeError("unexpected page count")
    except subprocess.TimeoutExpired:
        raise
    except Exception as e:  # noqa: BLE001
        log(ev="prep_error", step="split", type=type(e).__name__)
        return out, pages
    if prep_info is not None:
        prep_info["split"] = len(cuts)
    return split, pages + len(cuts)


def _ocr_pdf(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
    info = run(["pdfinfo", src])
    if info.returncode != 0:
        raise PdfRejected("invalid_pdf", "invalid PDF")
    if re.search(r"^Encrypted:\s+yes", info.stdout, re.MULTILINE):
        raise PdfRejected("invalid_pdf", "PDF is encrypted")
    m = re.search(r"^Pages:\s+(\d+)", info.stdout, re.MULTILINE)
    if not m or int(m.group(1)) <= 0:
        raise PdfRejected("invalid_pdf", "invalid PDF")
    pages = int(m.group(1))
    if pages > MAX_PAGES:
        raise PdfRejected("too_many_pages", f"PDF has {pages} pages; the limit is {MAX_PAGES}",
                          details={"pages": pages, "max_pages": MAX_PAGES})
    orig_src = src
    src_sizes, box_output = validate_page_sizes(src, pages, dpi)
    if prep_info is not None:
        prep_info.setdefault("rotated", 0)
        prep_info.setdefault("split", 0)
        prep_info.setdefault("upgraded", 0)
    existing_texts = {}
    if action != "flatten":
        if pages_with_text is _DEFAULT_PAGES_WITH_TEXT:
            existing_texts = extract_page_texts(src, pages)
            has_text = {
                n for n, text in existing_texts.items()
                if len(re.sub(r"\s", "", text)) >= TEXT_MIN_CHARS
            }
        else:
            has_text = pages_with_text(src, pages)
    else:
        has_text = set()
    use_overlay = action != "flatten" and overlay and overlay_safe(src, pages, box_output=box_output)
    if action == "replace" and not use_overlay:
        if len(has_text) == pages:
            raise PdfRejected("already_searchable", "PDF already has text on every page")
        raise PdfRejected("overlay_unavailable", "the text layer cannot be added to this PDF without re-encoding its pages")
    cuts = {}
    if prep_info is not None and action == "replace":
        # Prepare orientation and spread cuts first so already-searchable PDFs can still be straightened and split.
        if on_progress:
            on_progress(stage="preparing")
        prepared, cuts = prepare_pdf(src, work, pages, prep_info, src_sizes=src_sizes)
        if prepared != src:
            src = prepared
    missing_pages = [n for n in range(1, pages + 1) if not (use_overlay and n in has_text)]

    env = dict(os.environ, OMP_THREAD_LIMIT="1")
    cand_pdfs = {}
    cand_texts = {}
    per_page = []
    upgraded_pages = []
    ocr_done_offset = 0
    ocr_total_pages = 0
    allow_upgrade = (
        action != "flatten"
        and use_overlay
        and bool(has_text)
        and bool(existing_texts)
        and shutil.which("qpdf") is not None
    )
    if allow_upgrade:
        sizes = src_sizes if src == orig_src else page_sizes(src, pages)
        char_counts = sorted(
            len(re.sub(r"\s", "", existing_texts.get(n, "")))
            for n in range(1, pages + 1)
            if len(re.sub(r"\s", "", existing_texts.get(n, ""))) >= TEXT_MIN_CHARS
        )
        doc_median_chars = char_counts[len(char_counts) // 2] if char_counts else 0
        sorted_text_pages = sorted(has_text)
        suspect_candidates = [
            n for n in sorted_text_pages
            if is_suspicious_ocr_text(
                existing_texts.get(n, ""),
                page_height_pt=sizes[n - 1][1] if n - 1 < len(sizes) else 0.0,
                doc_median_chars=doc_median_chars,
            )
        ]
        inspector = _ReplaceableOcrInspector(src)
        suspects = [n for n in suspect_candidates if inspector.is_replaceable(n)]
        if suspects:
            ocr_total_pages = len(suspects) + len(missing_pages)
            if on_progress:
                on_progress(stage="ocr", pages_done=0, pages_total=ocr_total_pages)
            _, smap, sper, ocr_done_offset = _ocr_pages_to_text_pdfs(
                src, work, suspects, langs, dpi, psm, True, env, "u",
                on_progress=on_progress, done_offset=0, total_pages=ocr_total_pages,
            )
            per_page.extend(sper)
            cand_pdfs.update(smap)
            cand_texts.update(_extract_batch_page_texts(smap))
            for n in suspects:
                if is_ocr_significantly_better(existing_texts.get(n, ""), cand_texts.get(n, "")):
                    upgraded_pages.append(n)
        elif not missing_pages:
            suspect_set = set(suspect_candidates)
            probe_pool = [n for n in sorted_text_pages if n not in suspect_set]
            probe = []
            if probe_pool:
                initial_probe = [probe_pool[i - 1] for i in sample_pages(len(probe_pool), k=3)]
                initial_set = set(initial_probe)
                for n in initial_probe:
                    if inspector.is_replaceable(n):
                        probe.append(n)
                inspected = len(initial_probe)
                if len(probe) < 3 and inspected < PROBE_INSPECT_MAX:
                    for n in probe_pool:
                        if n in initial_set:
                            continue
                        inspected += 1
                        if inspector.is_replaceable(n):
                            probe.append(n)
                            if len(probe) == 3:
                                break
                        if inspected >= PROBE_INSPECT_MAX:
                            break
                probe.sort()
            if probe:
                if on_progress:
                    on_progress(stage="ocr", pages_done=0, pages_total=len(probe))
                _, pmap, pper, _ = _ocr_pages_to_text_pdfs(
                    src, work, probe, langs, dpi, psm, True, env, "q",
                    on_progress=on_progress, done_offset=0, total_pages=len(probe),
                )
                per_page.extend(pper)
                cand_pdfs.update(pmap)
                cand_texts.update(_extract_batch_page_texts(pmap))
                probe_winners = [
                    n for n in probe
                    if is_ocr_significantly_better(existing_texts.get(n, ""), cand_texts.get(n, ""))
                ]
                if probe_winners:
                    upgraded_pages.extend(probe_winners)
                    probe_set = set(probe)
                    remaining = [
                        n for n in probe_pool
                        if n not in probe_set and inspector.is_replaceable(n)
                    ]
                    if remaining:
                        total_probe_and_remaining = len(probe) + len(remaining)
                        if on_progress:
                            on_progress(
                                stage="ocr",
                                pages_done=len(probe),
                                pages_total=total_probe_and_remaining,
                            )
                        _, rmap, rper, _ = _ocr_pages_to_text_pdfs(
                            src, work, remaining, langs, dpi, psm, True, env, "r",
                            on_progress=on_progress,
                            done_offset=len(probe),
                            total_pages=total_probe_and_remaining,
                        )
                        per_page.extend(rper)
                        cand_pdfs.update(rmap)
                        cand_texts.update(_extract_batch_page_texts(rmap))
                        for n in remaining:
                            if is_ocr_significantly_better(existing_texts.get(n, ""), cand_texts.get(n, "")):
                                upgraded_pages.append(n)

    base_src = src
    if upgraded_pages:
        stripped = os.path.join(work, "stripped.pdf")
        if strip_invisible_text_from_pages(src, stripped, upgraded_pages):
            base_src = stripped
        else:
            log(ev="upgrade_strip_skipped", pages=len(upgraded_pages))
            upgraded_pages = []

    overlay_pages = sorted(set(missing_pages) | set(upgraded_pages))
    if not overlay_pages:
        if prep_info is not None and (prep_info.get("rotated") or cuts):
            out, pages = _apply_spread_splits(src, work, pages, cuts, prep_info)
            if prep_info.get("rotated") or prep_info.get("split"):
                return out, pages, per_page, "overlay", pages - prep_info.get("split", 0)
        raise PdfRejected("already_searchable", "PDF already has text on every page")

    if action == "replace" and not use_overlay:
        raise PdfRejected("overlay_unavailable", "the text layer cannot be added to this PDF without re-encoding its pages")

    skipped = pages - len(overlay_pages)
    parts, miss_map = [], {}
    if missing_pages:
        if ocr_done_offset == 0:
            ocr_total_pages = len(missing_pages)
            if on_progress:
                on_progress(stage="ocr", pages_done=0, pages_total=ocr_total_pages)
        parts, miss_map, miss_per, _ = _ocr_pages_to_text_pdfs(
            src, work, missing_pages, langs, dpi, psm, use_overlay, env, "c",
            on_progress=on_progress, done_offset=ocr_done_offset, total_pages=ocr_total_pages,
        )
        per_page.extend(miss_per)

    merged = os.path.join(work, "text.pdf" if use_overlay else "out.pdf")
    if not upgraded_pages:
        if len(parts) == 1:
            shutil.copy(parts[0], merged)
        else:
            r = run(["pdfunite", *parts, merged])
            if r.returncode != 0:
                raise RuntimeError("pdfunite failed")
    else:
        all_map = dict(cand_pdfs)
        all_map.update(miss_map)
        ordered_specs = []
        for n in overlay_pages:
            pdf_path, pdf_idx = all_map[n]
            ordered_specs.extend([pdf_path, str(pdf_idx)])
        r = run(["qpdf", "--empty", "--pages", *ordered_specs, "--", merged])
        if r.returncode not in (0, 3) or not os.path.exists(merged):
            raise RuntimeError("qpdf merge failed")

    if not use_overlay:
        return merged, pages, per_page, "full", 0
    out = os.path.join(work, "out.pdf")
    # Page i of the text layer goes to page overlay_pages[i] of base_src. Split only after this overlay so its
    # coordinates and the scan are cropped together.
    r = run(["qpdf", base_src, "--overlay", merged, f"--from=1-{len(overlay_pages)}", "--to=" + ",".join(map(str, overlay_pages)), "--", out])
    if r.returncode not in (0, 3) or not os.path.exists(out) or page_count(out) != pages:  # 3 = warnings, output generated
        log(ev="overlay_fallback", pages=pages)
        if action == "replace":
            raise PdfRejected("overlay_unavailable", "adding the text layer failed")
        return ocr_pdf(src, work, langs, dpi, psm, overlay=False, action=action, on_progress=on_progress)
    out, pages = _apply_spread_splits(out, work, pages, cuts, prep_info)
    if prep_info is not None:
        prep_info["upgraded"] = len(upgraded_pages)
    return out, pages, per_page, "overlay", skipped


# ---- Outbound HTTP connection pool ----

_STALE_SOCKET_ERRORS = (
    http.client.RemoteDisconnected,
    http.client.BadStatusLine,
    ConnectionResetError,
    BrokenPipeError,
    ssl.SSLEOFError,
)


def _close_quietly(obj):
    try:
        obj.close()
    except Exception:  # noqa: BLE001
        pass


class _PooledResponse:
    """Context-managed HTTPResponse wrapper that returns healthy keep-alive connections to HTTPConnectionPool."""

    def __init__(self, pool, origin, conn, resp):
        self._pool = pool
        self._origin = origin
        self._conn = conn
        self._resp = resp
        self._closed = False
        self._error = False

    @property
    def status(self):
        return self._resp.status

    @property
    def headers(self):
        return self._resp.headers

    def isclosed(self):
        return self._resp.isclosed()

    def read(self, amt=None):
        try:
            return self._resp.read() if amt is None else self._resp.read(amt)
        except Exception:
            self._error = True
            raise

    def close(self, *, reusable=True):
        if self._closed:
            return
        self._closed = True
        can_reuse = (
            reusable
            and not self._error
            and not self._resp.will_close
            and self._resp.isclosed()
            and self._conn.sock is not None
        )
        if can_reuse:
            _close_quietly(self._resp)
            self._pool._release(self._origin, self._conn)
        else:
            _close_quietly(self._resp)
            _close_quietly(self._conn)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        self.close(reusable=(exc_type is None))
        return False


class _KeepAliveHTTPConnection(http.client.HTTPConnection):
    def connect(self):
        super().connect()
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


class _KeepAliveHTTPSConnection(http.client.HTTPSConnection):
    def connect(self):
        super().connect()
        try:
            self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass


class HTTPConnectionPool:
    """Thread-safe bounded per-origin HTTP/HTTPS connection pool using only Python stdlib."""

    def __init__(self, max_idle_per_origin=HTTP_POOL_MAX_IDLE, idle_ttl=HTTP_POOL_IDLE_TTL, ssl_context=None):
        self.max_idle_per_origin = max(1, int(max_idle_per_origin))
        self.idle_ttl = max(0.0, float(idle_ttl))
        self._ssl_context = ssl_context if ssl_context is not None else ssl.create_default_context()
        self._idle = {}  # (scheme, host, port) -> collections.deque[(conn, idle_since)]
        self._lock = threading.Lock()

    @staticmethod
    def _parse_url(url):
        parsed = urlparse(url)
        scheme = parsed.scheme.lower()
        if scheme not in ("http", "https") or not parsed.hostname:
            raise ValueError("unsupported URL scheme or missing host")
        host = parsed.hostname.lower()
        port = parsed.port or (443 if scheme == "https" else 80)
        target = parsed.path or "/"
        if parsed.query:
            target = f"{target}?{parsed.query}"
        return (scheme, host, port), target

    def _new_conn(self, origin, timeout):
        scheme, host, port = origin
        if scheme == "https":
            return _KeepAliveHTTPSConnection(host, port, timeout=timeout, context=self._ssl_context)
        return _KeepAliveHTTPConnection(host, port, timeout=timeout)

    def _checkout(self, origin, timeout):
        now = time.monotonic()
        to_close = []
        conn = None
        with self._lock:
            dq = self._idle.get(origin)
            if dq:
                while dq and now - dq[0][1] >= self.idle_ttl:
                    old_conn, _ = dq.popleft()
                    to_close.append(old_conn)
                while dq:
                    cand, idle_since = dq.pop()
                    if now - idle_since >= self.idle_ttl or cand.sock is None:
                        to_close.append(cand)
                        continue
                    conn = cand
                    break
                if not dq:
                    self._idle.pop(origin, None)
        for c in to_close:
            _close_quietly(c)
        if conn is not None:
            try:
                conn.timeout = timeout
                if conn.sock is not None:
                    conn.sock.settimeout(timeout)
                return conn, True
            except OSError:
                _close_quietly(conn)
        return self._new_conn(origin, timeout), False

    def _release(self, origin, conn):
        if conn.sock is None:
            _close_quietly(conn)
            return
        now = time.monotonic()
        to_close = []
        with self._lock:
            dq = self._idle.get(origin)
            if dq is None:
                dq = collections.deque()
                self._idle[origin] = dq
            while dq and now - dq[0][1] >= self.idle_ttl:
                old_conn, _ = dq.popleft()
                to_close.append(old_conn)
            dq.append((conn, now))
            while len(dq) > self.max_idle_per_origin:
                old_conn, _ = dq.popleft()
                to_close.append(old_conn)
        for c in to_close:
            _close_quietly(c)

    def request(self, url, *, method="GET", data=None, headers=None, timeout=120):
        origin, target = self._parse_url(url)
        req_headers = dict(headers) if headers else {}
        replayable = data is None or isinstance(data, (bytes, bytearray, memoryview))
        conn, reused = self._checkout(origin, timeout)
        for attempt in range(2):
            try:
                conn.request(method, target, body=data, headers=req_headers)
                resp = conn.getresponse()
                return _PooledResponse(self, origin, conn, resp)
            except _STALE_SOCKET_ERRORS:
                _close_quietly(conn)
                if reused and replayable and attempt == 0:
                    conn = self._new_conn(origin, timeout)
                    reused = False
                    continue
                raise
            except Exception:
                _close_quietly(conn)
                raise
        raise AssertionError("unreachable")

    def prune(self):
        now = time.monotonic()
        to_close = []
        with self._lock:
            empty_origins = []
            for origin, dq in self._idle.items():
                while dq and now - dq[0][1] >= self.idle_ttl:
                    old_conn, _ = dq.popleft()
                    to_close.append(old_conn)
                if not dq:
                    empty_origins.append(origin)
            for origin in empty_origins:
                del self._idle[origin]
        for c in to_close:
            _close_quietly(c)

    def close_all(self):
        to_close = []
        with self._lock:
            for dq in self._idle.values():
                while dq:
                    conn, _ = dq.popleft()
                    to_close.append(conn)
            self._idle.clear()
        for c in to_close:
            _close_quietly(c)

    def idle_count(self, origin=None):
        with self._lock:
            if origin is not None:
                return len(self._idle.get(origin, ()))
            return sum(len(dq) for dq in self._idle.values())


HTTP_POOL = HTTPConnectionPool()


def _drain_and_close(resp):
    """Drains up to CHUNK_SIZE bytes of a small error response so keep-alive connections can be reused safely."""
    try:
        resp.read(CHUNK_SIZE)
    except (http.client.HTTPException, TimeoutError, OSError):
        resp.close(reusable=False)
    else:
        resp.close(reusable=resp.isclosed())


# ---- Drive ----

def _drive(url, token, *, method="GET", data=None, headers=None, timeout=120):
    req_headers = {"Authorization": "Bearer " + token, **(headers or {})}
    try:
        resp = HTTP_POOL.request(url, method=method, data=data, headers=req_headers, timeout=timeout)
    except (http.client.HTTPException, TimeoutError, OSError, ValueError):
        raise JobError("drive_unreachable")
    if not (200 <= resp.status < 300):
        code = resp.status
        _drain_and_close(resp)
        if code == 401:
            raise JobError("drive_auth")
        if code == 403:
            raise JobError("drive_forbidden")  # no permission (for example, no edit access to the file)
        if code == 404:
            raise JobError("drive_not_found")  # Drive hides files without access behind a 404
        raise JobError("drive_error")
    return resp


def _file_md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        while chunk := f.read(CHUNK_SIZE):
            h.update(chunk)
    return h.hexdigest()


def _drive_multipart(url, token, method, metadata, path):
    boundary = secrets.token_hex(16)
    b = boundary.encode()
    meta = json.dumps(metadata).encode()
    prefix = (b"--" + b + b"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta
              + b"\r\n--" + b + b"\r\nContent-Type: application/pdf\r\n\r\n")
    suffix = b"\r\n--" + b + b"--"
    with open(path, "rb") as f:
        size = os.fstat(f.fileno()).st_size

        def body():
            yield prefix
            while chunk := f.read(CHUNK_SIZE):
                yield chunk
            yield suffix

        headers = {
            "Content-Type": "multipart/related; boundary=" + boundary,
            "Content-Length": str(len(prefix) + size + len(suffix)),
        }
        with _drive(url, token, method=method, data=body(), headers=headers, timeout=300) as r:
            return json.loads(r.read()), size


def valid_revision_id(revision):
    return isinstance(revision, str) and bool(REV_RE.fullmatch(revision)) and revision not in (".", "..")


def drive_meta(file_id, token):
    url = f"{DRIVE_API}/files/{quote(file_id, safe='')}?fields=id,name,parents,size,mimeType,md5Checksum,headRevisionId,appProperties,shortcutDetails&supportsAllDrives=true"
    with _drive(url, token) as r:
        return json.loads(r.read())


def resolve_drive_pdf_target(file_id, token):
    """Follows Drive shortcut items to the underlying PDF file (up to MAX_SHORTCUT_HOPS)."""
    cur_id = file_id
    seen = {cur_id}
    meta = drive_meta(cur_id, token)
    hops = 0
    while meta.get("mimeType") == SHORTCUT_MIME:
        hops += 1
        if hops > MAX_SHORTCUT_HOPS:
            raise JobError("not_pdf")
        details = meta.get("shortcutDetails") or {}
        target_id = details.get("targetId")
        target_mime = details.get("targetMimeType")
        if not isinstance(target_id, str) or not ID_RE.match(target_id) or target_id in seen:
            raise JobError("not_pdf")
        if target_mime and target_mime not in ("application/pdf", SHORTCUT_MIME):
            raise JobError("not_pdf")
        cur_id = target_id
        seen.add(cur_id)
        meta = drive_meta(cur_id, token)
    return cur_id, meta


def drive_download(file_id, token, dest, revision=None):
    if revision is not None and not valid_revision_id(revision):
        raise JobError("revision_unavailable")
    path = f"/files/{quote(file_id, safe='')}/revisions/{quote(revision, safe='')}" if revision else f"/files/{quote(file_id, safe='')}"
    url = f"{DRIVE_API}{path}?alt=media&supportsAllDrives=true"
    total = 0
    with _drive(url, token, timeout=300) as r, open(dest, "wb") as f:
        try:
            content_len = int(r.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            content_len = 0
        while True:
            chunk = r.read(CHUNK_SIZE)
            if not chunk:
                break
            total += len(chunk)
            if total > MAX_BYTES:
                raise JobError("too_large", details=_size_details(max(total, content_len)))
            f.write(chunk)
    return total


def drive_upload(name, parents, path, token):
    url = f"{DRIVE_UPLOAD}/files?uploadType=multipart&fields=id,parents&supportsAllDrives=true"
    return _drive_multipart(url, token, "POST", {"name": name, "parents": parents, "mimeType": "application/pdf"}, path)


def drive_replace(file_id, path, token, app_properties):
    """Replaces the content of an existing file (same id, name and parents) and sets its appProperties (None deletes
    a key). One multipart call, so content and properties change together."""
    url = f"{DRIVE_UPLOAD}/files/{quote(file_id, safe='')}?uploadType=multipart&fields=id,headRevisionId,md5Checksum&supportsAllDrives=true"
    return _drive_multipart(url, token, "PATCH", {"appProperties": app_properties}, path)


def drive_revision_pin(file_id, revision, token, keep):
    """Marks a revision keepForever (or not). Needed so the original outlives Drive's purge of old versions."""
    if not valid_revision_id(revision):
        raise JobError("revision_unavailable")
    url = f"{DRIVE_API}/files/{quote(file_id, safe='')}/revisions/{quote(revision, safe='')}?fields=id,keepForever"
    with _drive(url, token, method="PATCH", data=json.dumps({"keepForever": bool(keep)}).encode(),
                headers={"Content-Type": "application/json"}) as r:
        return json.loads(r.read())


def drive_trash_shortcut(shortcut_id, token):
    """Verifies shortcut_id is a Google Drive shortcut and moves it to the trash.

    Best-effort helper called after OCR completes: logs a warning and returns a short status string
    without raising so a completed OCR job is never marked as failed.
    """
    try:
        meta_url = f"{DRIVE_API}/files/{quote(shortcut_id, safe='')}?fields=id,mimeType,trashed&supportsAllDrives=true"
        with _drive(meta_url, token, timeout=30) as r:
            meta = json.loads(r.read())
    except JobError as e:
        log(ev="shortcut_trash_skipped", reason=e.code)
        return e.code
    except Exception as e:  # noqa: BLE001
        log(ev="shortcut_trash_skipped", reason="error", type=type(e).__name__)
        return "error"
    if not isinstance(meta, dict) or meta.get("mimeType") != SHORTCUT_MIME:
        log(ev="shortcut_trash_skipped", reason="not_shortcut")
        return "not_shortcut"
    try:
        patch_url = f"{DRIVE_API}/files/{quote(shortcut_id, safe='')}?supportsAllDrives=true"
        with _drive(
            patch_url,
            token,
            method="PATCH",
            data=json.dumps({"trashed": True}).encode(),
            headers={"Content-Type": "application/json"},
            timeout=30,
        ) as r:
            r.read()
    except JobError as e:
        log(ev="shortcut_trash_failed", reason=e.code)
        return e.code
    except Exception as e:  # noqa: BLE001
        log(ev="shortcut_trash_failed", reason="error", type=type(e).__name__)
        return "error"
    log(ev="shortcut_trashed")
    return "trashed"


class AuthError(Exception):
    def __init__(self, http, retry_after=None):
        super().__init__(http)
        self.http = http
        self.retry_after = retry_after


class _IdentFlight:
    __slots__ = ("done", "result", "error")

    def __init__(self):
        self.done = threading.Event()
        self.result = None
        self.error = None


def _ttl_cache_prune_locked(cache, now):
    """Deletes expired entries from a TTL cache; caller must hold JOBS_LOCK."""
    for k in [k for k, (_, exp) in cache.items() if exp <= now]:
        del cache[k]


def _ttl_cache_get_locked(cache, key, now):
    """Looks up a TTL cache entry and updates LRU order; caller must hold JOBS_LOCK."""
    hit = cache.get(key)
    if hit is None:
        return None
    value, exp = hit
    if exp <= now:
        cache.pop(key, None)
        return None
    cache.move_to_end(key)
    return value


def _ttl_cache_get(cache, key, now):
    with JOBS_LOCK:
        return _ttl_cache_get_locked(cache, key, now)


def _ttl_cache_put(cache, max_size, key, value, exp, now):
    with JOBS_LOCK:
        if len(cache) >= max_size and key not in cache:
            _ttl_cache_prune_locked(cache, now)
            while len(cache) >= max_size and cache:
                cache.popitem(last=False)
        cache[key] = (value, exp)
        cache.move_to_end(key)


def _ident_cache_get(h, now):
    return _ttl_cache_get(IDENT_CACHE, h, now)


def _ident_cache_put(h, key, exp, now):
    _ttl_cache_put(IDENT_CACHE, IDENT_CACHE_MAX, h, key, exp, now)


def _neg_cache_put(h, now):
    _ttl_cache_put(IDENT_NEG_CACHE, IDENT_NEG_CACHE_MAX, h, True, now + IDENT_NEG_TTL, now)


def _identify_upstream(token, h):
    if not TOKENINFO_SEM.acquire(timeout=TOKENINFO_WAIT):
        raise AuthError(503, retry_after=5)
    try:
        resp = HTTP_POOL.request(
            TOKENINFO,
            method="POST",
            data=urlencode({"access_token": token}).encode(),
            headers={"Content-Type": "application/x-www-form-urlencoded"},
            timeout=10,
        )
        if not (200 <= resp.status < 300):
            _drain_and_close(resp)
            _neg_cache_put(h, time.time())
            raise AuthError(401)
        with resp as r:
            info = json.loads(r.read())
    except AuthError:
        raise
    except (http.client.HTTPException, TimeoutError, OSError, ValueError):
        raise AuthError(503)
    finally:
        TOKENINFO_SEM.release()
    scopes = str(info.get("scope", "")).split()
    try:
        left = int(info.get("expires_in", 0))
    except (TypeError, ValueError):
        left = 0
    if info.get("aud") not in ALLOWED_AUD or REQUIRED_SCOPE not in scopes or left <= 0:
        # the client ID (aud) is public and is used to configure OCR_ALLOWED_AUD; never log the token or the user
        log(ev="auth_rejected", aud=str(info.get("aud"))[:100], scopes=[s[-40:] for s in scopes][:8], expired=left <= 0)
        _neg_cache_put(h, time.time())
        raise AuthError(401)
    try:
        with _drive(f"{DRIVE_API}/about?fields=user(permissionId)", token, timeout=10) as r:
            pid = json.loads(r.read())["user"]["permissionId"]
    except JobError as e:
        if e.code in ("drive_auth", "drive_forbidden"):
            _neg_cache_put(h, time.time())
            raise AuthError(401)
        raise AuthError(503)
    except (KeyError, TypeError, ValueError):
        _neg_cache_put(h, time.time())
        raise AuthError(401)
    key = hmac.new(KEY_SALT, str(pid).encode(), "sha256").hexdigest()[:16]
    now = time.time()
    _ident_cache_put(h, key, now + min(IDENT_TTL, left), now)
    return key


def identify(token):
    """Validates the user's OAuth token and returns an anonymous user key.

    1. tokeninfo: the `aud` must be the add-on's client ID (OCR_ALLOWED_AUD) and the scope must include drive.file,
       so only someone holding a token issued for our add-on gets in. That response carries no user or e-mail.
    2. Drive about.get (allowed with drive.file): `permissionId` identifies the user. It becomes an HMAC with a
       random key that exists only in process memory; nothing that identifies the person is stored or logged.
    The result is cached (in memory only) for up to 5 min or until the token expires.
    """
    h = hashlib.sha256(token.encode()).hexdigest()
    now = time.time()
    with JOBS_LOCK:
        cached = _ttl_cache_get_locked(IDENT_CACHE, h, now)
        if cached is not None:
            return cached
        if _ttl_cache_get_locked(IDENT_NEG_CACHE, h, now) is not None:
            raise AuthError(401)
        flight = IDENT_INFLIGHT.get(h)
        if flight is None:
            flight = _IdentFlight()
            IDENT_INFLIGHT[h] = flight
            leader = True
        else:
            leader = False
    if not leader:
        if not flight.done.wait(timeout=IDENT_INFLIGHT_WAIT):
            raise AuthError(503, retry_after=5)
        if flight.error is not None:
            if isinstance(flight.error, AuthError):
                raise AuthError(flight.error.http, retry_after=flight.error.retry_after)
            raise AuthError(503)
        if flight.result is None:
            raise AuthError(503)
        return flight.result
    try:
        key = _identify_upstream(token, h)
        flight.result = key
        return key
    except BaseException as exc:
        flight.error = exc
        raise
    finally:
        with JOBS_LOCK:
            if IDENT_INFLIGHT.get(h) is flight:
                del IDENT_INFLIGHT[h]
        flight.done.set()


def revert_job(job, meta, token, work):
    """Restores the revision that the OCR replaced. Only when the file is still exactly our result (its md5 equals the
    `ocrMd5` we stored in the file's appProperties): an edit made after the OCR is never thrown away."""
    _set_progress(job, stage="reverting")
    props = meta.get("appProperties") or {}
    prev = props.get("ocrPrevRev")
    if not prev:
        raise JobError("nothing_to_revert")
    if not valid_revision_id(prev):
        raise JobError("revision_unavailable")
    if props.get("ocrMd5") != meta.get("md5Checksum"):
        raise JobError("file_changed")
    dest = os.path.join(work, "prev.pdf")
    t0 = time.time()
    try:
        job["bytes_in"] = drive_download(job["_file_id"], token, dest, revision=prev)
    except JobError as e:
        if e.code in ("drive_not_found", "drive_error"):
            raise JobError("revision_unavailable") from e
        raise JobError(e.code, details=e.details) from e
    job["download_s"] = round(time.time() - t0, 2)
    with open(dest, "rb") as f:
        if f.read(5) != b"%PDF-":
            raise JobError("revision_unavailable")
    cleared = {"ocrPrevRev": None, "ocrMd5": None, "ocrAt": None}  # null removes the property
    t1 = time.time()
    restored, size_out = drive_replace(job["_file_id"], dest, token, cleared)
    if restored.get("id") != job["_file_id"]:
        raise JobError("replace_failed")
    try:
        drive_revision_pin(job["_file_id"], prev, token, False)  # the original is the head again: free the pin
    except JobError:
        pass
    job["upload_s"] = round(time.time() - t1, 2)
    job["bytes_out"] = size_out
    job["result_id"] = restored["id"]


def process_job(job):
    """Runs a whole job. The token lives only in `job['_token']` and is cleared by the caller.

    action 'replace' (default): the searchable PDF replaces the original file's content (same file id). Before that the
    original revision is pinned (keepForever) and recorded in the file's appProperties, so action 'revert' can restore it.
    It only runs when the text layer can be overlaid on the original, because the full mode re-encodes pages in
    grayscale and would degrade the original.
    action 'revert': restores the pinned original revision (see revert_job).
    action 'flatten': ignores any text the PDF already has, rasterizes every page, runs OCR again and writes a NEW file
    "<name> (flatten).pdf" next to the original, so an existing OCR can be compared with ours."""
    token = job["_token"]
    action = job["action"]
    work = tempfile.mkdtemp(prefix="job_")
    try:
        _set_progress(job, stage="reverting" if action == "revert" else "downloading")
        target_id, meta = resolve_drive_pdf_target(job["_file_id"], token)
        job["_file_id"] = target_id
        if meta.get("mimeType") != "application/pdf":
            raise JobError("not_pdf")
        meta_size = int(meta.get("size", 0) or 0)
        if meta_size > MAX_BYTES:
            raise JobError("too_large", details=_size_details(meta_size))
        if action == "revert":
            revert_job(job, meta, token, work)
            return
        parents = meta.get("parents")
        if action == "flatten" and not parents:
            raise JobError("no_parents")  # a new file without `parents` would land in the root of My Drive
        src = os.path.join(work, "in.pdf")
        t_dl = time.time()
        bytes_in = drive_download(job["_file_id"], token, src)
        with JOBS_LOCK:
            job["bytes_in"] = bytes_in
            job["download_s"] = round(time.time() - t_dl, 2)
        _set_progress(job, stage="preparing")
        prep = {}
        try:
            with OCR_LOCK:
                t_ocr = time.time()
                out, pages, _per_page, mode, skipped = ocr_pdf(
                    src, work, job["lang"], DPI, job.get("psm"), action=action, prep_info=prep,
                    on_progress=lambda **kw: _set_progress(job, **kw),
                )
                ocr_elapsed = round(time.time() - t_ocr, 2)
        except ValueError as e:
            if isinstance(e, PdfRejected):
                raise JobError(e.code, details=e.details) from e
            raise JobError("internal") from e
        with JOBS_LOCK:
            job["pages"], job["mode"], job["skipped"] = pages, mode, skipped
            job["rotated"], job["split"], job["upgraded"] = prep.get("rotated", 0), prep.get("split", 0), prep.get("upgraded", 0)
            job["ocr_s"] = ocr_elapsed
        _set_progress(job, stage="uploading")
        t_up = time.time()
        if action == "replace":
            fresh = drive_meta(job["_file_id"], token)
            if fresh.get("md5Checksum") != meta.get("md5Checksum"):
                raise JobError("file_changed")  # someone edited the file while it was being processed
            prev_rev = fresh.get("headRevisionId")
            if not valid_revision_id(prev_rev):
                raise JobError("revision_unavailable")
            try:
                # pin the original revision so Revert still works after Drive's ~30-day purge of old versions
                drive_revision_pin(job["_file_id"], prev_rev, token, True)
            except JobError as e:
                raise JobError("revision_unavailable") from e  # never replace what cannot be restored
            new_md5 = _file_md5(out)
            props = {"ocrPrevRev": prev_rev, "ocrMd5": new_md5, "ocrAt": time.strftime("%Y-%m-%d")}
            try:
                replaced, size_out = drive_replace(job["_file_id"], out, token, props)
            except JobError:
                try:
                    drive_revision_pin(job["_file_id"], prev_rev, token, False)
                except JobError:
                    pass
                raise
            if replaced.get("id") != job["_file_id"]:
                raise JobError("replace_failed")
            old_prev = (fresh.get("appProperties") or {}).get("ocrPrevRev")
            if valid_revision_id(old_prev) and old_prev != prev_rev:  # an earlier OCR of this file left its original pinned
                try:
                    drive_revision_pin(job["_file_id"], old_prev, token, False)
                except JobError:
                    pass
            result_id = replaced["id"]
        else:
            base = re.sub(r"\.pdf$", "", meta.get("name") or "document", flags=re.IGNORECASE)
            suffix = FLATTEN_SUFFIXES.get(job.get("ui_lang"), FLATTEN_SUFFIXES[DEFAULT_UI_LANG])
            created, size_out = drive_upload(base + suffix, parents, out, token)
            if created.get("parents") != parents:
                with JOBS_LOCK:
                    if created.get("id"):
                        job["result_id"] = created["id"]
                    job["upload_s"] = round(time.time() - t_up, 2)
                    job["bytes_out"] = size_out
                raise JobError("created_elsewhere")
            result_id = created["id"]
        with JOBS_LOCK:
            job["result_id"] = result_id
            job["upload_s"] = round(time.time() - t_up, 2)
            job["bytes_out"] = size_out
    finally:
        shutil.rmtree(work, ignore_errors=True)


class _ActiveWork:
    """Tracks in-flight OCR jobs, revert jobs, and /process requests for /health."""

    def __enter__(self):
        global ACTIVE_WORK
        with JOBS_LOCK:
            ACTIVE_WORK += 1
        return self

    def __exit__(self, exc_type, exc, tb):
        global ACTIVE_WORK
        with JOBS_LOCK:
            ACTIVE_WORK = max(0, ACTIVE_WORK - 1)
        return False


def _active_work():
    return _ActiveWork()


def _job_lane(action):
    return "revert" if action == "revert" else "ocr"


def _job_queue(action):
    return REVERT_QUEUE if action == "revert" else QUEUE


def _run_worker(job_queue):
    while True:
        job = job_queue.get()
        with _active_work():
            with JOBS_LOCK:
                job["status"], job["started"] = "running", time.time()
            try:
                process_job(job)
                with JOBS_LOCK:
                    still_running = job.get("status") == "running"
                if still_running:
                    shortcut_id = job.get("_shortcut_id")
                    if shortcut_id and job.get("action") in ("replace", "flatten"):
                        trash_result = drive_trash_shortcut(shortcut_id, job["_token"])
                        with JOBS_LOCK:
                            job["shortcut_trashed"] = trash_result == "trashed"
                    with JOBS_LOCK:
                        job["status"] = "done"
            except JobError as e:
                with JOBS_LOCK:
                    job["status"], job["error"] = "error", e.code
                    if e.details:
                        job["error_details"] = e.details
            except Exception as e:  # noqa: BLE001
                with JOBS_LOCK:
                    job["status"], job["error"] = "error", "internal"
                log(ev="job_internal_error", type=type(e).__name__)
            finally:
                with JOBS_LOCK:
                    job["finished"] = time.time()
                    job["_token"] = None  # the user's token does not outlive the job
                    job["_shortcut_id"] = None
        log(ev="job", status=job["status"], error=job.get("error"), pages=job.get("pages"), skipped=job.get("skipped"), mode=job.get("mode"), bytes_in=job.get("bytes_in"),
            bytes_out=job.get("bytes_out"), download_s=job.get("download_s"), ocr_s=job.get("ocr_s"), upload_s=job.get("upload_s"),
            wait_s=round(job["started"] - job["created"], 2), total_s=round(job["finished"] - job["created"], 2))
        job_queue.task_done()


def worker():
    _run_worker(QUEUE)


def revert_worker():
    _run_worker(REVERT_QUEUE)


def start_worker():
    global _WORKERS_STARTED
    with _WORKERS_LOCK:
        if _WORKERS_STARTED:
            return
        count = _parse_ocr_workers(OCR_WORKERS)
        for i in range(1, count + 1):
            threading.Thread(target=worker, name=f"ocr-worker-{i}", daemon=True).start()
        threading.Thread(target=revert_worker, name="revert-worker", daemon=True).start()
        _WORKERS_STARTED = True


def prune_jobs():
    now = time.time()
    with JOBS_LOCK:
        for jid in [j for j, v in JOBS.items() if now - v["created"] > JOB_TTL and v["status"] in ("done", "error")]:
            del JOBS[jid]
        _ttl_cache_prune_locked(IDENT_CACHE, now)
        _ttl_cache_prune_locked(IDENT_NEG_CACHE, now)
    IP_LIMITER.prune()
    HTTP_POOL.prune()


def _queued_positions_locked(lane=None):
    """Computes 1-based queue positions per lane; caller must hold JOBS_LOCK."""
    by_lane = collections.defaultdict(list)
    for j in JOBS.values():
        if j.get("status") != "queued":
            continue
        j_lane = _job_lane(j.get("action"))
        if lane is not None and j_lane != lane:
            continue
        by_lane[j_lane].append(j)
    positions = {}
    for items in by_lane.values():
        items.sort(key=lambda j: (j["created"], j["id"]))
        for idx, j in enumerate(items, 1):
            positions[j["id"]] = idx
    return positions


def _public_state_locked(job, queued_positions=None):
    """Serializes public job state; caller must hold JOBS_LOCK."""
    keys = (
        "status", "error", "error_details", "action", "stage", "pages_done", "pages_total",
        "pages", "skipped", "rotated", "split", "upgraded", "mode", "result_id", "shortcut_trashed",
        "bytes_in", "bytes_out", "download_s", "ocr_s", "upload_s",
    )
    out = {k: job[k] for k in keys if k in job}
    now = time.time()
    out["age_s"] = round(now - job["created"], 1)
    if job.get("started"):
        out["run_s"] = round((job.get("finished") or now) - job["started"], 1)
    if job.get("status") == "queued":
        if queued_positions is None:
            queued_positions = _queued_positions_locked(lane=_job_lane(job.get("action")))
        pos = queued_positions.get(job.get("id"))
        if pos is not None:
            out["queue_pos"] = pos
    return out


def _normalize_ui_lang(raw):
    if not isinstance(raw, str):
        return DEFAULT_UI_LANG
    tag = raw.strip().replace("_", "-").lower()
    if tag in ("pt", "pt-br"):
        return "pt-BR"
    return DEFAULT_UI_LANG


def _validate_job_params(payload, *, missing_error):
    """Validates and normalizes job submission parameters; returns ((file_id, langs, psm, action, ui_lang, shortcut_id), err_msg, err_code)."""
    if not isinstance(payload, dict) or "fileId" not in payload:
        return None, missing_error, "missing_file_id"
    file_id = payload["fileId"]
    langs = str(payload.get("lang", "por+eng")).replace(" ", "+")
    psm = payload.get("psm")
    action = payload.get("action", "replace")
    ui_lang = _normalize_ui_lang(payload.get("uiLang"))
    shortcut_id = payload.get("shortcutId")
    if not isinstance(file_id, str) or not ID_RE.match(file_id):
        return None, "invalid fileId", "invalid_file_id"
    if shortcut_id is not None and (not isinstance(shortcut_id, str) or not ID_RE.match(shortcut_id)):
        return None, "invalid shortcutId", "invalid_shortcut_id"
    if not LANG_RE.match(langs) or (psm is not None and str(psm) not in {"3", "4", "6"}):
        return None, "invalid lang or psm", "invalid_lang_or_psm"
    if not langs_installed(langs):
        return None, "unsupported language", "unsupported_language"
    if action not in ("replace", "flatten", "revert"):
        return None, "invalid action: use replace, flatten or revert", "invalid_action"
    return (file_id, langs, str(psm) if psm is not None else None, action, ui_lang, shortcut_id), None, None


def _build_queued_job(now, file_id, langs, psm, action, utoken, user, ui_lang=DEFAULT_UI_LANG, shortcut_id=None):
    """Builds a new queued job dictionary."""
    return {
        "id": secrets.token_urlsafe(9),
        "status": "queued",
        "created": now,
        "lang": langs,
        "action": action,
        "psm": psm,
        "ui_lang": _normalize_ui_lang(ui_lang),
        "_file_id": file_id,
        "_shortcut_id": shortcut_id,
        "_token": utoken,
        "_user": user,
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "ocr/" + VERSION

    def log_message(self, *a):  # no default access log: avoids IP and path on disk
        pass

    def _send(self, code, body=b"", ctype="application/json", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def _send_file(self, code, f, size, ctype="application/pdf", extra=None):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        shutil.copyfileobj(f, self.wfile, CHUNK_SIZE)

    def _json(self, code, obj, extra=None):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode(), extra=extra)

    def _authorized(self):
        got = self.headers.get("Authorization", "")
        return bool(TOKEN) and hmac.compare_digest(got, "Bearer " + TOKEN)

    def _client_ip(self):
        peer = self.client_address[0] if self.client_address else ""
        return extract_client_ip(peer, self.headers.get("X-Forwarded-For", ""))

    def _user(self):
        """Identifies the user by the OAuth token in the header; sends the error and returns None on failure."""
        got = self.headers.get("Authorization", "")
        valid_syntax = got.startswith("Bearer ") and (20 <= len(got) - 7 <= 4096)
        if valid_syntax:
            token = got[7:]
            cached = _ident_cache_get(hashlib.sha256(token.encode()).hexdigest(), time.time())
            if cached is not None:
                return cached, token
        ip = self._client_ip()
        allowed, retry_after = IP_LIMITER.allow(ip)
        if not allowed:
            self._json(
                429,
                {"error": "too many requests, try again shortly", "error_code": "rate_limited"},
                extra={"Retry-After": str(retry_after)},
            )
            return None
        if not valid_syntax:
            self._json(401, {"error": "unauthorized", "error_code": "unauthorized"})
            return None
        try:
            user = identify(token)
        except AuthError as e:
            extra = {"Retry-After": str(e.retry_after)} if e.retry_after else None
            if e.http == 401:
                self._json(e.http, {"error": "unauthorized", "error_code": "unauthorized"}, extra=extra)
            else:
                self._json(
                    e.http,
                    {"error": "token verification unavailable", "error_code": "token_verification_unavailable"},
                    extra=extra,
                )
            return None
        IP_LIMITER.refund(ip)
        return user, token

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/health":
            with JOBS_LOCK:
                busy = ACTIVE_WORK > 0 or OCR_LOCK._value == 0
                queued = QUEUE.qsize() + REVERT_QUEUE.qsize()
            return self._json(200, {
                "ok": True,
                "version": VERSION,
                "busy": busy,
                "queued": queued,
                "languages": list(get_installed_languages()),
            })
        m = re.fullmatch(r"/jobs/([A-Za-z0-9_-]{6,40})", path)
        if m:
            who = self._user()
            if not who:
                return
            prune_jobs()
            with JOBS_LOCK:
                job = JOBS.get(m.group(1))
                if not job or job["_user"] != who[0]:  # another user's job is indistinguishable from a nonexistent one
                    state = None
                else:
                    state = _public_state_locked(job)
            if state is None:
                return self._json(404, {"error": "unknown or expired job", "error_code": "job_not_found"})
            return self._json(200, state)
        self._json(404, {"error": "not found", "error_code": "not_found"})

    def _read_body(self, limit):
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            size = 0
        if size <= 0:
            return None, (411, {"error": "Content-Length required", "error_code": "length_required"})
        if size > limit:
            return None, (413, {"error": f"body larger than {limit // 1024} KB", "error_code": "payload_too_large"})
        return size, None

    def do_POST(self):
        u = urlparse(self.path)
        if u.path == "/jobs":
            return self._post_job()
        if u.path == "/jobs/batch":
            return self._post_jobs_batch()
        if u.path == "/jobs/status":
            return self._post_jobs_status()
        if u.path != "/process":
            return self._json(404, {"error": "not found", "error_code": "not_found"})
        if not self._authorized():
            return self._json(401, {"error": "unauthorized", "error_code": "unauthorized"})
        size, err = self._read_body(MAX_BYTES)
        if err:
            return self._json(*err)
        q = parse_qs(u.query)
        langs = (q.get("lang", ["por+eng"])[0]).replace(" ", "+")
        if not LANG_RE.match(langs):
            return self._json(400, {"error": "invalid lang parameter", "error_code": "invalid_lang"})
        if not langs_installed(langs):
            return self._json(400, {"error": "unsupported language", "error_code": "unsupported_language"})
        psm = q.get("psm", [None])[0]
        if psm is not None and psm not in {"3", "4", "6"}:
            return self._json(400, {"error": "invalid psm", "error_code": "invalid_psm"})
        work = tempfile.mkdtemp(prefix="ocr_")
        t0 = time.time()
        try:
            with _active_work():
                src = os.path.join(work, "in.pdf")
                remaining = size
                with open(src, "wb") as f:
                    while remaining > 0:
                        chunk = self.rfile.read(min(CHUNK_SIZE, remaining))
                        if not chunk:
                            break
                        f.write(chunk)
                        remaining -= len(chunk)
                if remaining:
                    return self._json(400, {"error": "incomplete body", "error_code": "incomplete_body"})
                if not OCR_LOCK.acquire(blocking=False):
                    return self._json(
                        503,
                        {"error": "busy, try again shortly", "error_code": "server_busy"},
                        extra={"Retry-After": "30"},
                    )
                try:
                    out, pages, per_page, mode, skipped = ocr_pdf(src, work, langs, DPI, psm)
                finally:
                    OCR_LOCK.release()
                with open(out, "rb") as f:
                    out_size = os.fstat(f.fileno()).st_size
                    total = round(time.time() - t0, 2)
                    log(ev="ok", bytes_in=size, bytes_out=out_size, pages=pages, skipped=skipped, mode=mode, langs=langs, total_s=total,
                        ocr_s=round(sum(p["ocr_s"] for p in per_page), 2))
                    self._send_file(200, f, out_size, "application/pdf", {"X-OCR-Pages": str(pages), "X-OCR-Seconds": str(total)})
        except ValueError as e:
            log(ev="rejected", reason=str(e)[:80])
            self._json(422, {"error": str(e), "error_code": e.code if isinstance(e, PdfRejected) else "unprocessable_pdf"})
        except Exception as e:  # noqa: BLE001
            log(ev="error", type=type(e).__name__)
            self._json(500, {"error": "processing failed", "error_code": "processing_failed"})
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def _post_job(self):
        who = self._user()
        if not who:
            return
        user, utoken = who
        size, err = self._read_body(8192)
        if err:
            return self._json(*err)
        try:
            req = json.loads(self.rfile.read(size))
        except ValueError:
            return self._json(400, {"error": "invalid JSON: fileId is required", "error_code": "invalid_json"})
        params, param_err, param_code = _validate_job_params(req, missing_error="invalid JSON: fileId is required")
        if param_err:
            return self._json(400, {"error": param_err, "error_code": param_code})
        file_id, langs, psm, action, ui_lang, shortcut_id = params
        now = time.time()
        job = _build_queued_job(now, file_id, langs, psm, action, utoken, user, ui_lang=ui_lang, shortcut_id=shortcut_id)
        prune_jobs()
        with JOBS_LOCK:
            JOBS[job["id"]] = job
        target_queue = _job_queue(action)
        try:
            target_queue.put_nowait(job)
        except queue.Full:
            with JOBS_LOCK:
                JOBS.pop(job["id"], None)
            return self._json(
                503,
                {"error": "queue is full, try again shortly", "error_code": "queue_full"},
                extra={"Retry-After": "60"},
            )
        self._json(202, {"jobId": job["id"], "status": "queued", "queued": target_queue.qsize()})

    def _post_jobs_status(self):
        who = self._user()
        if not who:
            return
        user, _ = who
        size, err = self._read_body(8192)
        if err:
            return self._json(*err)
        try:
            req = json.loads(self.rfile.read(size))
            if not isinstance(req, dict) or not isinstance(req.get("jobIds"), list):
                raise ValueError("jobIds must be a list")
            job_ids = req["jobIds"]
        except (ValueError, TypeError):
            return self._json(400, {"error": "invalid JSON: jobIds list is required", "error_code": "invalid_json"})
        if len(job_ids) > BATCH_STATUS_MAX:
            return self._json(400, {"error": f"at most {BATCH_STATUS_MAX} jobIds allowed", "error_code": "too_many_job_ids"})
        if any(not isinstance(jid, str) or not JOB_ID_RE.match(jid) for jid in job_ids):
            return self._json(400, {"error": "invalid jobIds", "error_code": "invalid_job_ids"})
        prune_jobs()
        out = {}
        with JOBS_LOCK:
            queued_positions = _queued_positions_locked()
            for jid in job_ids:
                job = JOBS.get(jid)
                if not job or job["_user"] != user:
                    out[jid] = {"status": "expired"}
                else:
                    out[jid] = _public_state_locked(job, queued_positions=queued_positions)
        self._json(200, {"jobs": out})

    def _post_jobs_batch(self):
        who = self._user()
        if not who:
            return
        user, utoken = who
        size, err = self._read_body(16384)
        if err:
            return self._json(*err)
        try:
            req = json.loads(self.rfile.read(size))
            if not isinstance(req, dict):
                raise TypeError
            raw_items = req["items"]
        except (ValueError, KeyError, TypeError):
            return self._json(400, {"error": "invalid JSON: items list is required", "error_code": "invalid_json"})
        if not isinstance(raw_items, list) or not (1 <= len(raw_items) <= BATCH_MAX):
            return self._json(400, {"error": f"items must be a list of 1 to {BATCH_MAX} items", "error_code": "invalid_items"})
        validated = []
        for item in raw_items:
            params, param_err, param_code = _validate_job_params(item, missing_error="invalid item: fileId is required")
            if param_err:
                return self._json(400, {"error": param_err, "error_code": param_code})
            validated.append(params)
        now = time.time()
        prune_jobs()
        results = []
        with JOBS_LOCK:
            for file_id, langs, psm, action, ui_lang, shortcut_id in validated:
                job = _build_queued_job(now, file_id, langs, psm, action, utoken, user, ui_lang=ui_lang, shortcut_id=shortcut_id)
                JOBS[job["id"]] = job
                try:
                    _job_queue(action).put_nowait(job)
                except queue.Full:
                    JOBS.pop(job["id"], None)
                    results.append({
                        "fileId": file_id,
                        "http": 503,
                        "status": "error",
                        "error": "queue is full, try again shortly",
                        "error_code": "queue_full",
                    })
                    continue
                results.append({"fileId": file_id, "http": 202, "status": "queued", "jobId": job["id"]})
        self._json(200, {"results": results, "queued": QUEUE.qsize() + REVERT_QUEUE.qsize()})


class BoundedHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer backed by a bounded ThreadPoolExecutor and finite per-connection socket timeout."""

    request_queue_size = 64

    def __init__(self, server_address, RequestHandlerClass, max_workers=None, socket_timeout=None):
        self._max_workers = MAX_WORKERS if max_workers is None else max_workers
        self._socket_timeout = SOCKET_TIMEOUT if socket_timeout is None else socket_timeout
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=self._max_workers, thread_name_prefix="http")
        super().__init__(server_address, RequestHandlerClass)

    def process_request(self, request, client_address):
        try:
            request.settimeout(self._socket_timeout)
        except OSError:
            self.shutdown_request(request)
            return
        try:
            self._pool.submit(self.process_request_thread, request, client_address)
        except RuntimeError:
            self.shutdown_request(request)

    def server_close(self):
        super().server_close()
        self._pool.shutdown(wait=False, cancel_futures=True)


def main():
    if not TOKEN or len(TOKEN) < 24:
        sys.exit("set OCR_TOKEN to at least 24 characters (it protects only /process, for testing)")
    if not ALLOWED_AUD:
        sys.exit("set OCR_ALLOWED_AUD to the add-on project's client ID (the aud field from tokeninfo)")
    langs = get_installed_languages()
    log(ev="start", port=PORT, max_mb=MAX_BYTES // 1048576, max_pages=MAX_PAGES, dpi=DPI, queue_max=QUEUE_MAX, ocr_workers=OCR_WORKERS, languages=langs)
    start_worker()
    srv = BoundedHTTPServer((HOST, PORT), Handler)

    def _stop(*_args):
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _stop)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        srv.server_close()
        HTTP_POOL.close_all()


if __name__ == "__main__":
    main()

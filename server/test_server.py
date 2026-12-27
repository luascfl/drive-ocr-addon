"""Tests for the OCR server against local fake Drive and tokeninfo servers (no network, no Google account).

Run: python3 -m unittest server.test_server -v   (needs tesseract, poppler-utils and ImageMagick `convert`)
"""
import collections
import concurrent.futures
import hashlib
import hmac
import http.client
import itertools
import json
import math
import os
import posixpath
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import tracemalloc
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import ClassVar
from unittest import mock
from urllib.parse import parse_qs, urlparse

from server import ocr_server as S

SERVICE_TOKEN = "t" * 32
AUD = "111111111111-addon.apps.googleusercontent.com"
DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"
HAVE_TOOLS = all(shutil.which(c) for c in ("tesseract", "pdftoppm", "pdfunite", "pdfinfo", "convert"))


def tok(name, aud=AUD, scope=DRIVE_FILE):
    """Fake token: the fake Drive decodes name, aud and scope from the text itself."""
    return f"ya29.{name}|{aud}|{scope}".ljust(40, "x")


class FakeGoogle(BaseHTTPRequestHandler):
    files: ClassVar[dict] = {}      # id -> {meta, data}
    uploads: ClassVar[list] = []    # (token, metadata, bytes)
    multipart_requests: ClassVar[list] = []  # (method, content_type, path)
    next_status = None  # optional forced HTTP status for multipart upload/replace tests
    pins: ClassVar[list] = []       # (revision, keep)
    trashed: ClassVar[list] = []    # file IDs trashed via PATCH /drive/v3/files/{id}
    requests: ClassVar[list] = []   # (method, raw_path)
    tokeninfo_requests: ClassVar[list] = []  # recorded /tokeninfo requests
    gate = None     # threading.Event: if set, the download waits for it
    after_download = None  # callable(file): runs right after the PDF is served

    def log_message(self, *a):
        pass

    def _reply(self, code, body=b"", ctype="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    @staticmethod
    def _decode(token):
        m = re.match(r"ya29\.([^|]+)\|([^|]+)\|(\S+?)x*$", token or "")
        return m.groups() if m else None

    def do_GET(self):
        FakeGoogle.requests.append(("GET", self.path))
        u = urlparse(self.path)
        d = self._decode((self.headers.get("Authorization") or "")[7:])
        if not d:
            return self._reply(401, b"{}")
        if u.path == "/drive/v3/about":
            return self._reply(200, json.dumps({"user": {"permissionId": "perm_" + d[0]}}).encode())
        m = re.match(r"/drive/v3/files/([^/?]+)/revisions/([^/?]+)", u.path)
        if m:  # download one revision
            f = FakeGoogle.files.get(m.group(1))
            rev = f["revisions"].get(m.group(2)) if f else None
            return self._reply(200, rev, "application/pdf") if rev is not None else self._reply(404, b"{}")
        m = re.match(r"/drive/v3/files/([^/?]+)", u.path)
        f = FakeGoogle.files.get(m.group(1)) if m else None
        if not f:
            return self._reply(404, b"{}")
        if "alt=media" in u.query:
            if FakeGoogle.gate:
                FakeGoogle.gate.wait(10)
            data = f["data"]
            if FakeGoogle.after_download:
                FakeGoogle.after_download(f)  # simulates an edit that happens while the job is processing
            return self._reply(200, data, "application/pdf")
        meta = {k: v for k, v in f["meta"].items() if not k.startswith("_")}
        meta["md5Checksum"] = hashlib.md5(f["data"]).hexdigest()
        meta["headRevisionId"] = f["head"]
        meta["appProperties"] = dict(f["props"])
        return self._reply(200, json.dumps(meta).encode())

    def _parse_multipart(self, body):
        ctype = self.headers["Content-Type"]
        FakeGoogle.multipart_requests.append((self.command, ctype, self.path))
        boundary = re.search(r"boundary=(\S+)", ctype).group(1).encode()
        parts = body.split(b"--" + boundary)
        meta = json.loads(parts[1].split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n", 1)[0])
        pdf = parts[2].split(b"\r\n\r\n", 1)[1].rsplit(b"\r\n", 1)[0]
        return meta, pdf

    def do_PATCH(self):
        FakeGoogle.requests.append(("PATCH", self.path))
        body = self.rfile.read(int(self.headers["Content-Length"]))
        if not self._decode((self.headers.get("Authorization") or "")[7:]):
            return self._reply(401, b"{}")
        path = urlparse(self.path).path
        m = re.match(r"/drive/v3/files/([^/?]+)/revisions/([^/?]+)", path)
        if m:  # pin / unpin a revision (keepForever)
            f = FakeGoogle.files.get(m.group(1))
            if not f or m.group(2) not in f["revisions"]:
                return self._reply(404, b"{}")
            if f["meta"].get("_no_revisions"):
                return self._reply(403, b"{}")
            keep = bool(json.loads(body)["keepForever"])
            (f["pinned"].add if keep else f["pinned"].discard)(m.group(2))
            FakeGoogle.pins.append((m.group(2), keep))
            return self._reply(200, json.dumps({"id": m.group(2), "keepForever": keep}).encode())
        m = re.match(r"/drive/v3/files/([^/?]+)$", path)
        if m:  # metadata update (e.g. {"trashed": true})
            f = FakeGoogle.files.get(m.group(1))
            if not f:
                return self._reply(404, b"{}")
            forced = f["meta"].get("_patch_status")
            if forced is not None:
                return self._reply(forced, b"{}")
            if f["meta"].get("_readonly"):
                return self._reply(403, b"{}")
            patch = json.loads(body)
            if patch.get("trashed") is True:
                f["meta"]["trashed"] = True
                FakeGoogle.trashed.append(m.group(1))
            return self._reply(200, json.dumps({"id": m.group(1), "trashed": bool(f["meta"].get("trashed"))}).encode())
        m = re.match(r"/upload/drive/v3/files/([^/?]+)", path)  # replace content (multipart with appProperties)
        f = FakeGoogle.files.get(m.group(1)) if m else None
        if not f:
            return self._reply(404, b"{}")
        if f["meta"].get("_readonly"):
            return self._reply(403, b"{}")
        meta, pdf = self._parse_multipart(body)
        props = meta.get("appProperties", {})
        f["data"] = pdf
        f["meta"]["size"] = str(len(pdf))
        f["head"] = f"rev{len(f['revisions']) + 1}"
        f["revisions"][f["head"]] = pdf
        for k, v in props.items():
            if v is None:
                f["props"].pop(k, None)
            else:
                f["props"][k] = v
        FakeGoogle.uploads.append((self.headers.get("Authorization"), {"replaced": m.group(1), "appProperties": props}, pdf))
        self._reply(200, json.dumps({"id": m.group(1), "headRevisionId": f["head"], "md5Checksum": hashlib.md5(pdf).hexdigest()}).encode())

    def do_POST(self):
        FakeGoogle.requests.append(("POST", self.path))
        u = urlparse(self.path)
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if u.path == "/tokeninfo":
            text = body.decode("utf-8", "replace")
            FakeGoogle.tokeninfo_requests.append({
                "method": "POST",
                "path": self.path,
                "query": u.query,
                "content_type": self.headers.get("Content-Type", ""),
                "body": text,
            })
            d = self._decode(parse_qs(text).get("access_token", [""])[0])
            if not d:
                return self._reply(400, b'{"error":"invalid_token"}')
            return self._reply(200, json.dumps({"azp": d[1], "aud": d[1], "scope": d[2], "exp": "9999999999", "expires_in": "3500",
                                                "access_type": "online"}).encode())
        if not self._decode((self.headers.get("Authorization") or "")[7:]):
            return self._reply(401, b"{}")
        if FakeGoogle.next_status is not None:
            code, FakeGoogle.next_status = FakeGoogle.next_status, None
            return self._reply(code, b"{}")
        meta, pdf = self._parse_multipart(body)
        FakeGoogle.uploads.append((self.headers.get("Authorization"), meta, pdf))
        self._reply(200, json.dumps({"id": "created_" + str(len(FakeGoogle.uploads)).zfill(8), "parents": meta.get("parents")}).encode())


def synthetic_pdf(path, text="relatorio sintetico de teste"):
    subprocess.run(["convert", "-size", "900x300", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "44", "-fill", "black",
                    "-annotate", "+30+150", text, "-units", "PixelsPerInch", "-density", "150", path], check=True)


def call(base, method, path, body=None, token=None):
    req = urllib.request.Request(base + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + token} if token else {})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read() or b"{}")


_WORKER_STARTED = False


def _ensure_worker():
    global _WORKER_STARTED
    if not _WORKER_STARTED:
        S.start_worker()
        _WORKER_STARTED = True


class _ServerHarnessTestCase(unittest.TestCase):
    """Shared local FakeGoogle + S.Handler integration test harness."""

    GOOGLE_HANDLER: ClassVar[type[BaseHTTPRequestHandler]] = FakeGoogle
    SERVER_FACTORY: ClassVar[type[ThreadingHTTPServer]] = ThreadingHTTPServer
    SERVER_KWARGS: ClassVar[dict[str, object]] = {}
    START_WORKER: ClassVar[bool] = False
    USE_TEMP_DIR: ClassVar[bool] = False
    _BASE_SAVED_ATTRS: ClassVar[tuple[str, ...]] = (
        "TOKEN",
        "ALLOWED_AUD",
        "TOKENINFO",
        "DRIVE_API",
        "DRIVE_UPLOAD",
        "log",
    )
    EXTRA_SAVED_ATTRS: ClassVar[tuple[str, ...]] = ()
    RESET_SAVED_ATTRS: ClassVar[tuple[str, ...]] = ()
    DEFAULT_FILE_NAME: ClassVar[str] = "Relatorio.pdf"
    DEFAULT_FILE_PARENTS: ClassVar[tuple[str, ...]] = ("PASTA_1",)
    DEFAULT_FILE_DATA: ClassVar[bytes] = b"%PDF-1.4\n%fake\n"
    DEFAULT_SUBMIT_EXTRA: ClassVar[dict[str, object]] = {}
    DEFAULT_WAIT_TIMEOUT: ClassVar[float] = 15
    DEFAULT_WAIT_INTERVAL: ClassVar[float] = 0.05

    @classmethod
    def setUpClass(cls):
        saved_names = dict.fromkeys((*cls._BASE_SAVED_ATTRS, *cls.EXTRA_SAVED_ATTRS))
        cls._saved = {name: getattr(S, name) for name in saved_names}
        cls.google = ThreadingHTTPServer(("127.0.0.1", 0), cls.GOOGLE_HANDLER)
        threading.Thread(target=cls.google.serve_forever, daemon=True).start()
        port = cls.google.server_port
        S.TOKEN = SERVICE_TOKEN
        S.ALLOWED_AUD = {AUD}
        S.TOKENINFO = f"http://127.0.0.1:{port}/tokeninfo"
        S.DRIVE_API = f"http://127.0.0.1:{port}/drive/v3"
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{port}/upload/drive/v3"
        cls.logs = []
        S.log = lambda **kw: cls.logs.append(kw)
        if cls.START_WORKER:
            _ensure_worker()
        cls.srv = cls.SERVER_FACTORY(("127.0.0.1", 0), S.Handler, **cls.SERVER_KWARGS)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_port}"
        if cls.USE_TEMP_DIR:
            cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.google.shutdown()
        cls.google.server_close()
        for name, value in cls._saved.items():
            setattr(S, name, value)
        if cls.USE_TEMP_DIR and hasattr(cls, "tmp"):
            shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        FakeGoogle.files = {}
        FakeGoogle.uploads = []
        FakeGoogle.gate = None
        FakeGoogle.after_download = None
        FakeGoogle.pins = []
        FakeGoogle.trashed = []
        FakeGoogle.requests = []
        FakeGoogle.tokeninfo_requests = []
        FakeGoogle.multipart_requests = []
        FakeGoogle.next_status = None
        with S.JOBS_LOCK:
            S.JOBS.clear()
            S.IDENT_CACHE.clear()
            S.IDENT_NEG_CACHE.clear()
        S.IP_LIMITER.clear()
        for name in self.RESET_SAVED_ATTRS:
            setattr(S, name, self._saved[name])
        self.logs.clear()

    def tearDown(self):
        if FakeGoogle.gate:
            FakeGoogle.gate.set()
            FakeGoogle.gate = None
        for name in self.RESET_SAVED_ATTRS:
            setattr(S, name, self._saved[name])

    def _default_file_data(self):
        return self.DEFAULT_FILE_DATA

    def add(self, fid, data=None, *, head="rev1", revisions=None, props=None, pinned=None, **meta):
        if data is None:
            data = self._default_file_data()
        m = {
            "id": fid,
            "name": self.DEFAULT_FILE_NAME,
            "mimeType": "application/pdf",
            "parents": list(self.DEFAULT_FILE_PARENTS),
            "size": str(len(data)),
        }
        m.update(meta)
        FakeGoogle.files[fid] = {
            "meta": m,
            "data": data,
            "revisions": dict(revisions) if revisions is not None else {head: data},
            "head": head,
            "pinned": set(pinned) if pinned is not None else set(),
            "props": dict(props) if props is not None else {},
        }
        return FakeGoogle.files[fid]

    def submit(self, token, fid="ARQUIVO_0001", **extra):
        payload = {"fileId": fid, **self.DEFAULT_SUBMIT_EXTRA, **extra}
        return call(self.base, "POST", "/jobs", payload, token=token)

    def wait(self, jid, token, timeout=None, interval=None):
        timeout = self.DEFAULT_WAIT_TIMEOUT if timeout is None else timeout
        interval = self.DEFAULT_WAIT_INTERVAL if interval is None else interval
        end = time.time() + timeout
        while time.time() < end:
            code, st = call(self.base, "GET", f"/jobs/{jid}", token=token)
            self.assertEqual(code, 200)
            if st["status"] in ("done", "error"):
                return st
            time.sleep(interval)
        self.fail(f"job {jid} did not finish in {timeout}s")


@unittest.skipUnless(HAVE_TOOLS, "tesseract, poppler or ImageMagick missing")
class JobFlow(_ServerHarnessTestCase):
    START_WORKER = True
    USE_TEMP_DIR = True
    EXTRA_SAVED_ATTRS = ("INSTALLED_LANGS",)
    DEFAULT_FILE_PARENTS = ("PASTA_ORIGINAL_1",)
    DEFAULT_WAIT_TIMEOUT = 60
    DEFAULT_WAIT_INTERVAL = 0.3

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        S.INSTALLED_LANGS = None
        cls.pdf = os.path.join(cls.tmp, "a.pdf")
        synthetic_pdf(cls.pdf)
        with open(cls.pdf, "rb") as f:
            cls.pdf_bytes = f.read()

    def _default_file_data(self):
        return self.pdf_bytes

    def test_replace_overwrites_the_original_content_with_the_user_token(self):
        self.add("ARQUIVO_0001")
        t = tok("ana")
        code, r = self.submit(t)  # replace is the default action
        self.assertEqual(code, 202)
        st = self.wait(r["jobId"], t)
        self.assertEqual(st["status"], "done", st)
        self.assertEqual(len(FakeGoogle.uploads), 1)
        auth, meta, pdf = FakeGoogle.uploads[0]
        self.assertEqual(auth, "Bearer " + t)
        self.assertEqual(meta["replaced"], "ARQUIVO_0001")  # same file id: no new file
        self.assertEqual(FakeGoogle.files["ARQUIVO_0001"]["meta"]["name"], "Relatorio.pdf")  # name and folder stay
        self.assertEqual(FakeGoogle.files["ARQUIVO_0001"]["data"], pdf)  # the content in Drive is now the searchable PDF
        self.assertNotEqual(pdf, self.pdf_bytes)
        out = os.path.join(self.tmp, "out.pdf")
        with open(out, "wb") as f:
            f.write(pdf)
        self.assertIn("sintetico", subprocess.run(["pdftotext", out, "-"], capture_output=True, text=True, check=True).stdout)
        self.assertEqual((st["result_id"], st["action"]), ("ARQUIVO_0001", "replace"))

    def test_replace_does_not_need_parents_but_flatten_does(self):
        self.add("ARQUIVO_0002", parents=None)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0002")[1]["jobId"], t)
        self.assertEqual(st["status"], "done", st)  # a replace creates nothing, so there is no folder to confirm
        uploads = len(FakeGoogle.uploads)
        st = self.wait(self.submit(t, "ARQUIVO_0002", action="flatten")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "no_parents"))  # a new file without parents would land in the Drive root
        self.assertEqual(len(FakeGoogle.uploads), uploads)

    def test_flatten_creates_a_new_file_and_leaves_the_original_alone(self):
        self.add("ARQUIVO_0011")
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0011", action="flatten")[1]["jobId"], t, 90)
        self.assertEqual((st["status"], st["action"], st["mode"]), ("done", "flatten", "full"), st)
        _auth, meta, _pdf = FakeGoogle.uploads[-1]
        self.assertEqual(meta["name"], "Relatorio (flatten).pdf")
        self.assertEqual(meta["parents"], ["PASTA_ORIGINAL_1"])
        self.assertEqual(FakeGoogle.files["ARQUIVO_0011"]["data"], self.pdf_bytes)  # the original is untouched
        self.assertTrue(st["result_id"].startswith("created_"))

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_flatten_redoes_ocr_on_a_pdf_that_already_has_text_while_replace_refuses_it(self):
        _, out = self._run_pdf(self._two_page_pdf())  # a searchable PDF made by the server itself
        with open(out, "rb") as f:
            searchable = f.read()
        self.add("ARQUIVO_0012", data=searchable)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0012")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "already_searchable"))
        uploads = len(FakeGoogle.uploads)
        st = self.wait(self.submit(t, "ARQUIVO_0012", action="flatten")[1]["jobId"], t, 120)
        self.assertEqual((st["status"], st["mode"], st["skipped"]), ("done", "full", 0), st)  # nothing skipped: every page re-OCR'd
        self.assertEqual(len(FakeGoogle.uploads), uploads + 1)
        self.assertEqual(FakeGoogle.files["ARQUIVO_0012"]["data"], searchable)

    def test_replace_is_refused_if_the_file_changed_while_processing(self):
        self.add("ARQUIVO_0013")
        FakeGoogle.after_download = lambda f: f.__setitem__("data", f["data"] + b"\n% edited by someone else\n")
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0013")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "file_changed"))
        self.assertEqual(FakeGoogle.uploads, [])

    def test_replace_without_edit_permission_fails_the_original_stays_and_the_pin_is_released(self):
        self.add("ARQUIVO_0014", _readonly=True)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0014")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "drive_forbidden"))
        self.assertEqual(FakeGoogle.files["ARQUIVO_0014"]["data"], self.pdf_bytes)
        self.assertEqual(FakeGoogle.uploads, [])
        self.assertEqual(FakeGoogle.pins, [("rev1", True), ("rev1", False)])  # pinned for the attempt, released after the failure
        self.assertEqual(FakeGoogle.files["ARQUIVO_0014"]["pinned"], set())

    def test_replace_is_refused_when_the_original_cannot_be_kept_for_revert(self):
        self.add("ARQUIVO_0016", _no_revisions=True)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0016")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "revision_unavailable"))  # never replace what cannot be restored
        self.assertEqual(FakeGoogle.uploads, [])
        self.assertEqual(FakeGoogle.files["ARQUIVO_0016"]["data"], self.pdf_bytes)

    def _replace_then(self, fid):
        self.add(fid)
        t = tok("ana")
        st = self.wait(self.submit(t, fid)[1]["jobId"], t)
        self.assertEqual(st["status"], "done", st)
        return t

    def test_revert_restores_the_original_and_cleans_up(self):
        t = self._replace_then("ARQUIVO_0017")
        f = FakeGoogle.files["ARQUIVO_0017"]
        self.assertNotEqual(f["data"], self.pdf_bytes)
        self.assertEqual(f["pinned"], {"rev1"})  # the original is pinned beyond Drive's purge
        self.assertEqual(set(f["props"]), {"ocrPrevRev", "ocrMd5", "ocrAt"})
        self.assertEqual((f["props"]["ocrPrevRev"], f["props"]["ocrMd5"]), ("rev1", hashlib.md5(f["data"]).hexdigest()))
        st = self.wait(self.submit(t, "ARQUIVO_0017", action="revert")[1]["jobId"], t)
        self.assertEqual((st["status"], st["action"], st["result_id"]), ("done", "revert", "ARQUIVO_0017"), st)
        self.assertEqual(f["data"], self.pdf_bytes)  # the original content is back
        self.assertEqual(f["props"], {})  # the OCR marker is gone, so the add-on offers Start OCR again
        self.assertEqual(f["pinned"], set())  # the pin was released
        self.assertEqual(f["meta"]["name"], "Relatorio.pdf")

    def test_revert_never_throws_away_an_edit_made_after_the_ocr(self):
        t = self._replace_then("ARQUIVO_0018")
        f = FakeGoogle.files["ARQUIVO_0018"]
        f["data"] = f["data"] + b"\n% a later edit\n"  # someone edited the OCR result
        edited = f["data"]
        st = self.wait(self.submit(t, "ARQUIVO_0018", action="revert")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "file_changed"))
        self.assertEqual(f["data"], edited)

    def test_revert_with_no_ocr_on_the_file_has_nothing_to_revert(self):
        self.add("ARQUIVO_0019")
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0019", action="revert")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "nothing_to_revert"))
        self.assertEqual(FakeGoogle.uploads, [])

    def test_revert_fails_clearly_if_the_original_revision_is_gone(self):
        t = self._replace_then("ARQUIVO_0020")
        f = FakeGoogle.files["ARQUIVO_0020"]
        del f["revisions"]["rev1"]  # Drive purged it
        ocr = f["data"]
        st = self.wait(self.submit(t, "ARQUIVO_0020", action="revert")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "revision_unavailable"))
        self.assertEqual(f["data"], ocr)  # nothing was lost

    def test_invalid_action_is_rejected(self):
        self.add("ARQUIVO_0015")
        self.assertEqual(self.submit(tok("ana"), "ARQUIVO_0015", action="delete")[0], 400)

    def test_shortcut_replace_flatten_and_revert_operate_on_target_pdf(self):
        target_id = "TARGET_PDF_0001"
        shortcut_id = "SHORTCUT_PDF_0001"
        self.add(target_id, name="Original.pdf", parents=["REAL_FOLDER_1"], data=self.pdf_bytes)
        self.add(
            shortcut_id,
            name="Shortcut.pdf",
            parents=["OCR_FOLDER_1"],
            mimeType=S.SHORTCUT_MIME,
            data=b"",
            shortcutDetails={"targetId": target_id, "targetMimeType": "application/pdf"},
        )
        t = tok("ana")
        st = self.wait(self.submit(t, shortcut_id)[1]["jobId"], t)
        self.assertEqual((st["status"], st["result_id"]), ("done", target_id), st)
        target = FakeGoogle.files[target_id]
        shortcut = FakeGoogle.files[shortcut_id]
        self.assertNotEqual(target["data"], self.pdf_bytes)
        self.assertEqual(target["props"]["ocrPrevRev"], "rev1")
        self.assertEqual(shortcut["data"], b"")
        self.assertEqual(shortcut["props"], {})

        # Flatten on shortcut creates the copy inside the real target's parents, not OCR_FOLDER_1.
        st_flat = self.wait(self.submit(t, shortcut_id, action="flatten")[1]["jobId"], t)
        self.assertEqual(st_flat["status"], "done", st_flat)
        upload_meta = FakeGoogle.uploads[-1][1]
        self.assertEqual(upload_meta["parents"], ["REAL_FOLDER_1"])
        self.assertTrue(upload_meta["name"].startswith("Original"), upload_meta)

        # Revert on shortcut restores the target PDF.
        st_rev = self.wait(self.submit(t, shortcut_id, action="revert")[1]["jobId"], t)
        self.assertEqual((st_rev["status"], st_rev["action"], st_rev["result_id"]), ("done", "revert", target_id), st_rev)
        self.assertEqual(target["data"], self.pdf_bytes)
        self.assertEqual(target["props"], {})

    def test_shortcut_rejects_non_pdf_cycle_and_missing_target_details(self):
        t = tok("ana")
        self.add(
            "SHORTCUT_DOC_001",
            mimeType=S.SHORTCUT_MIME,
            data=b"",
            shortcutDetails={"targetId": "TARGET_DOC_0001", "targetMimeType": "application/vnd.google-apps.document"},
        )
        st_doc = self.wait(self.submit(t, "SHORTCUT_DOC_001")[1]["jobId"], t)
        self.assertEqual((st_doc["status"], st_doc["error"]), ("error", "not_pdf"), st_doc)

        self.add(
            "SHORTCUT_LOOP_01",
            mimeType=S.SHORTCUT_MIME,
            data=b"",
            shortcutDetails={"targetId": "SHORTCUT_LOOP_02", "targetMimeType": S.SHORTCUT_MIME},
        )
        self.add(
            "SHORTCUT_LOOP_02",
            mimeType=S.SHORTCUT_MIME,
            data=b"",
            shortcutDetails={"targetId": "SHORTCUT_LOOP_01", "targetMimeType": S.SHORTCUT_MIME},
        )
        st_loop = self.wait(self.submit(t, "SHORTCUT_LOOP_01")[1]["jobId"], t)
        self.assertEqual((st_loop["status"], st_loop["error"]), ("error", "not_pdf"), st_loop)

        self.add("SHORTCUT_BAD_001", mimeType=S.SHORTCUT_MIME, data=b"", shortcutDetails={})
        st_bad = self.wait(self.submit(t, "SHORTCUT_BAD_001")[1]["jobId"], t)
        self.assertEqual((st_bad["status"], st_bad["error"]), ("error", "not_pdf"), st_bad)

    def test_non_pdf_and_inaccessible_file(self):
        self.add("ARQUIVO_0003", mimeType="application/vnd.google-apps.folder")
        t = tok("ana")
        self.assertEqual(self.wait(self.submit(t, "ARQUIVO_0003")[1]["jobId"], t)["error"], "not_pdf")
        self.assertEqual(self.wait(self.submit(t, "ARQUIVO_INEXISTENTE")[1]["jobId"], t)["error"], "drive_not_found")
        self.assertEqual(FakeGoogle.uploads, [])

    def _run_pdf(self, data, fid="ARQUIVO_0006", action="replace"):
        self.add(fid, data=data)
        t = tok("ana")
        st = self.wait(self.submit(t, fid, action=action)[1]["jobId"], t, 120)
        self.assertEqual(st["status"], "done", st)
        out = os.path.join(self.tmp, "o.pdf")
        with open(out, "wb") as f:
            f.write(FakeGoogle.uploads[-1][2])
        return st, out

    def _two_page_pdf(self):
        a, b, pdf = (os.path.join(self.tmp, n) for n in ("a2.png", "b2.png", "two.pdf"))
        for path, text, size in ((a, "primeira pagina laranja com texto bastante longo", "1800x300"), (b, "segunda pagina banana com texto bastante longo", "1900x400")):
            subprocess.run(["convert", "-size", size, "xc:white", "-font", "DejaVu-Sans", "-pointsize", "44", "-fill", "black",
                            "-annotate", "+30+150", text, "-units", "PixelsPerInch", "-density", "150", path], check=True)
        subprocess.run(["convert", a, b, "-units", "PixelsPerInch", "-density", "150", pdf], check=True)
        with open(pdf, "rb") as f:
            return f.read()

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_overlay_keeps_original_images_and_size(self):
        data = self._two_page_pdf()
        st, out = self._run_pdf(data)
        self.assertEqual(st["mode"], "overlay")
        overlay_size = len(FakeGoogle.uploads[-1][2])
        kept = os.path.join(self.tmp, "overlay.pdf")
        shutil.copy(out, kept)  # _run_pdf reuses the same output file
        self.assertLess(overlay_size - len(data), 2 * 3000)  # only the text layer (font + words) per page
        full_st, _ = self._run_pdf(data, "ARQUIVO_0007", action="flatten")  # full mode on the SAME file, for comparison
        self.assertEqual(full_st["mode"], "full")
        self.assertLess(overlay_size, len(FakeGoogle.uploads[-1][2]))
        src = os.path.join(self.tmp, "src.pdf")
        with open(src, "wb") as f:
            f.write(data)
        dims = lambda p: [l.split()[3:5] for l in subprocess.run(["pdfimages", "-list", p], capture_output=True, text=True, check=True).stdout.splitlines()[2:]]
        self.assertEqual(dims(kept), dims(src))  # the same images, not resampled
        text = subprocess.run(["pdftotext", kept, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("laranja", text)
        self.assertIn("banana", text)  # the page 2 text layer (different size) also stayed in place
        self.assertRegex(subprocess.run(["pdfinfo", kept], capture_output=True, text=True, check=True).stdout, r"Pages:\s+2\b")

    def _words(self, pdf):
        html = subprocess.run(["pdftotext", "-bbox", pdf, "-"], capture_output=True, text=True, check=True).stdout
        return [(m.group(5), *map(float, m.groups()[:4])) for m in re.finditer(
            r'xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</word>', html)]

    def _single_page_pdf(self, rotate=0):
        """A page that shows upright after /Rotate: the image is rotated the opposite way and /Rotate undoes it."""
        png, raw, out = (os.path.join(self.tmp, n) for n in (f"sp{rotate}.png", f"sp_raw{rotate}.pdf", f"sp{rotate}.pdf"))
        subprocess.run(["convert", "-size", "900x300", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "44", "-fill", "black",
                        "-annotate", "+30+150", "relatorio sintetico de teste", "-rotate", str((360 - rotate) % 360),
                        "-units", "PixelsPerInch", "-density", "150", png], check=True)
        subprocess.run(["convert", png, "-units", "PixelsPerInch", "-density", "150", raw], check=True)
        if rotate:
            subprocess.run(["qpdf", f"--rotate=+{rotate}", raw, out], check=True)
            raw = out
        with open(raw, "rb") as f:
            return f.read()

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_rotated_pages_use_overlay_aligned_with_full_mode(self):
        for rotate in (90, 180, 270):
            data = self._single_page_pdf(rotate)
            st, out = self._run_pdf(data, f"ARQUIVO_R{rotate:03d}_01")
            self.assertEqual(st["mode"], "overlay", rotate)
            kept = os.path.join(self.tmp, f"ov{rotate}.pdf")
            shutil.copy(out, kept)
            full_st, full_out = self._run_pdf(data, f"ARQUIVO_R{rotate:03d}_02", action="flatten")  # full mode on the SAME file, the position reference
            self.assertEqual(full_st["mode"], "full")
            a, b = self._words(full_out), self._words(kept)
            self.assertGreaterEqual(len(a), 3, rotate)  # the comparison must not be empty
            self.assertEqual([w[0] for w in a], [w[0] for w in b], rotate)
            dev = max(abs(x[i] - y[i]) for x, y in zip(a, b) for i in range(1, 5))
            self.assertLess(dev, 1.0, f"rotation {rotate}: deviation {dev} pt")

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_cropbox_different_from_mediabox_refuses_replace_and_flatten_still_works(self):
        src, qdf, cropped = (os.path.join(self.tmp, n) for n in ("c_src.pdf", "c.qdf", "c_crop.pdf"))
        with open(src, "wb") as f:
            f.write(self._single_page_pdf(0))
        text = subprocess.run(["qpdf", "--qdf", "--object-streams=disable", src, "-"], capture_output=True, check=False).stdout
        box = rb"/CropBox [ 10 10 400 130 ]"
        text = re.sub(rb"/CropBox \[[^\]]*\]", box, text) if b"/CropBox" in text else re.sub(rb"(/MediaBox \[[^\]]*\])", rb"\1\n  " + box, text)
        with open(qdf, "wb") as f:
            f.write(text)
        subprocess.run(["qpdf", qdf, cropped], check=False, capture_output=True)  # xref warnings from the edited QDF are expected
        info = subprocess.run(["pdfinfo", "-box", cropped], capture_output=True, text=True, check=True).stdout
        self.assertRegex(info, r"CropBox:\s+10\.00\s+10\.00\s+400\.00\s+130\.00")  # precondition: the CropBox was really applied (the page is 432 pt)
        with open(cropped, "rb") as f:
            data = f.read()
        self.add("ARQUIVO_CROP_01", data=data)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_CROP_01")[1]["jobId"], t, 120)
        self.assertEqual((st["status"], st["error"]), ("error", "overlay_unavailable"))  # replacing would re-encode the page
        self.assertEqual(FakeGoogle.uploads, [])
        self.assertEqual(FakeGoogle.files["ARQUIVO_CROP_01"]["data"], data)
        st, _ = self._run_pdf(data, "ARQUIVO_CROP_02", action="flatten")  # a separate copy is fine
        self.assertEqual(st["mode"], "full")

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_overlay_failure_never_replaces_the_original(self):
        data = self._two_page_pdf()
        self.add("ARQUIVO_0010", data=data)
        old = S.page_count
        S.page_count = lambda p: -1  # validation of the qpdf result fails
        try:
            t = tok("ana")
            st = self.wait(self.submit(t, "ARQUIVO_0010")[1]["jobId"], t, 120)
        finally:
            S.page_count = old
        self.assertEqual((st["status"], st["error"]), ("error", "overlay_unavailable"))
        self.assertEqual(FakeGoogle.uploads, [])
        self.assertEqual(FakeGoogle.files["ARQUIVO_0010"]["data"], data)  # the original is untouched
        self.assertIn("overlay_fallback", [l.get("ev") for l in self.logs])

    def test_already_searchable_pdf_is_refused_without_creating_a_file(self):
        raw = self._two_page_pdf()
        _, out = self._run_pdf(raw)  # the server's own result already has text on every page
        with open(out, "rb") as f:
            searchable = f.read()
        uploads = len(FakeGoogle.uploads)
        self.add("ARQUIVO_0008", data=searchable)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_0008")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "already_searchable"))
        self.assertEqual(len(FakeGoogle.uploads), uploads)

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_page_that_already_has_text_gets_no_duplicate_layer(self):
        raw = self._two_page_pdf()
        _, out = self._run_pdf(raw)
        searchable, rawp, mixed = (os.path.join(self.tmp, n) for n in ("s.pdf", "raw.pdf", "mixed.pdf"))
        shutil.copy(out, searchable)
        with open(rawp, "wb") as f:
            f.write(raw)
        subprocess.run(["qpdf", "--empty", "--pages", searchable, "1", rawp, "2", "--", mixed], check=True)  # page 1 with text, page 2 without
        with open(mixed, "rb") as f:
            st, out2 = self._run_pdf(f.read(), "ARQUIVO_0009")
        self.assertEqual((st["mode"], st["skipped"], st["pages"]), ("overlay", 1, 2))
        page = lambda n: subprocess.run(["pdftotext", "-f", str(n), "-l", str(n), out2, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("banana", page(2))  # the page without text was OCR'd and the layer landed on the right page
        # pdftotext hides identical overlapping layers (tested: 1 and 2 layers give the same output), so the layers are
        # counted through the `Do` operator in the content, whose per-layer count comes from the server itself in this environment.
        dos = lambda p: len(re.findall(rb" Do\r?\n", subprocess.run(["qpdf", "--qdf", "--object-streams=disable", "--stream-data=uncompress", p, "-"], capture_output=True, check=False).stdout))
        per_layer, rest = divmod(dos(searchable) - dos(rawp), 2)  # searchable has 2 layers over raw
        self.assertEqual(rest, 0)
        self.assertGreater(per_layer, 0)
        self.assertEqual(dos(out2) - dos(mixed), per_layer)  # only page 2 gained a layer; page 1 did not gain a second one

    # ---- preparation: orientation and double-page split ----

    LEFT_TEXT = "alpha bravo charlie\\ndelta echo foxtrot\\ngolf hotel india"
    RIGHT_TEXT = "juliet kilo lima\\nmike november oscar\\npapa quebec romeo"

    def _to_pdf(self, png, name):
        pdf = os.path.join(self.tmp, name)
        subprocess.run(["convert", png, "-units", "PixelsPerInch", "-density", "150", pdf], check=True)
        with open(pdf, "rb") as f:
            return f.read()

    def _spread_pdf(self, shadow=False, name="spread.pdf", grain=0.0):
        png = os.path.join(self.tmp, name + ".png")
        cmd = ["convert", "-size", "2000x1000", "xc:white"]
        if grain:  # paper grain: a real scan is never pure white; 8 px dashes put about 0.9% of ink in every gap column
            dashes = " ".join(f"rectangle {x},{(x * 37) % 980} {x + 2},{(x * 37) % 980 + 7}" for x in range(700, 1300, 3))
            cmd += ["-fill", "black", "-draw", dashes]
        cmd += ["-font", "DejaVu-Sans", "-pointsize", "44", "-fill", "black",
                "-annotate", "+80+300", self.LEFT_TEXT, "-annotate", "+1250+300", self.RIGHT_TEXT]
        if shadow:
            cmd += ["-draw", "rectangle 975,0 1025,999"]
        subprocess.run(cmd + ["-units", "PixelsPerInch", "-density", "150", png], check=True)
        return self._to_pdf(png, name)

    def _gutter_of(self, data, name):
        src = os.path.join(self.tmp, name)
        with open(src, "wb") as f:
            f.write(data)
        base = os.path.join(self.tmp, name + "_g")
        subprocess.run(["pdftoppm", "-r", "60", "-gray", "-singlefile", src, base], check=True)
        return S.find_gutter(*S.read_pgm(base + ".pgm"))

    def test_gutter_blank_gap_between_two_pages_is_found_in_the_middle_of_the_gap(self):
        cut = self._gutter_of(self._spread_pdf(), "g1.pdf")
        self.assertIsNotNone(cut)
        self.assertTrue(0.30 < cut < 0.60, cut)  # inside the blank gap (text ends near 0.28 and restarts near 0.62)

    def test_gutter_dark_shadow_band_wins_and_is_cut_through_its_center(self):
        cut = self._gutter_of(self._spread_pdf(shadow=True), "g2.pdf")
        self.assertIsNotNone(cut)
        self.assertAlmostEqual(cut, 0.5, delta=0.02)

    def test_gutter_is_not_invented_on_a_landscape_page_of_single_page_text(self):
        png = os.path.join(self.tmp, "wide.png")
        text = "the quick brown fox jumps over the lazy dog and keeps running until the very end of this long line"
        subprocess.run(["convert", "-size", "2000x1000", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "40", "-fill", "black",
                        "-annotate", "+60+300", text, "-annotate", "+60+450", text[::-1][:96], "-annotate", "+60+600", text,
                        "-units", "PixelsPerInch", "-density", "150", png], check=True)
        self.assertIsNone(self._gutter_of(self._to_pdf(png, "wide.pdf"), "g3.pdf"))

    def test_a_title_line_with_word_gaps_on_a_landscape_slide_is_not_split(self):
        png = os.path.join(self.tmp, "slide.png")
        subprocess.run(["convert", "-size", "2000x1000", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "60", "-fill", "black",
                        "-annotate", "+80+450", "Quarterly results    and    outlook", "-units", "PixelsPerInch", "-density", "150", png], check=True)
        self.assertIsNone(self._gutter_of(self._to_pdf(png, "slide.pdf"), "g4.pdf"))

    def test_gutter_is_found_on_a_grainy_scan_where_the_gap_is_not_pure_white(self):
        data = self._spread_pdf(grain=True, name="grain.pdf")
        base = os.path.join(self.tmp, "grain_probe")
        with open(os.path.join(self.tmp, "grain.pdf"), "wb") as f:
            f.write(data)
        subprocess.run(["pdftoppm", "-r", "60", "-gray", "-singlefile", os.path.join(self.tmp, "grain.pdf"), base], check=True)
        w, h, px = S.read_pgm(base + ".pgm")
        gap_ink = [px[x::w][:h].translate(S.PGM_DARK).count(1) / h for x in range(int(w * 0.40), int(w * 0.60))]
        self.assertGreater(min(gap_ink), 0.004)  # the fixture is noisy enough that the old 0.2% rule could not see the gap
        cut = S.find_gutter(w, h, px)
        self.assertIsNotNone(cut)
        self.assertTrue(0.30 < cut < 0.60, cut)

    def test_settle_cuts_fills_the_pages_that_found_nothing_and_fixes_the_outliers(self):
        landscape = [0, 1, 2, 3, 4]
        settled = S.settle_cuts({1: 0.48, 2: 0.50, 3: 0.51, 4: 0.69}, landscape)  # page 0 found nothing; page 4 is far off
        self.assertEqual(sorted(settled), landscape)
        self.assertEqual(settled[0], 0.51)  # the (upper) median of the four detections
        self.assertEqual(settled[4], 0.51)  # 0.69 is 0.18 from the median: a detection error, not a real gutter
        self.assertEqual((settled[1], settled[2], settled[3]), (0.48, 0.50, 0.51))  # honest detections are kept

    def test_settle_cuts_does_not_force_a_split_on_a_mixed_document(self):
        # 2 of 8 landscape pages found a gutter: most of the document is not a book scan, so only those 2 are cut
        cuts = {0: 0.48, 5: 0.50}
        self.assertEqual(S.settle_cuts(dict(cuts), list(range(8))), cuts)
        # a single detection never drags the other landscape pages along
        self.assertEqual(S.settle_cuts({2: 0.5}, [2, 3]), {2: 0.5})

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_replace_splits_a_double_page_scan_after_ocr(self):
        pytest_pypdf = __import__("importlib").util.find_spec("pypdf")
        if not pytest_pypdf:
            self.skipTest("pypdf missing")
        spread = self._spread_pdf()
        st, out = self._run_pdf(spread, "ARQUIVO_SPLIT_01")
        self.assertEqual((st["split"], st["pages"], st["rotated"]), (1, 2, 0), st)
        info = subprocess.run(["pdfinfo", "-f", "1", "-l", "2", "-box", out], capture_output=True, text=True, check=True).stdout
        sizes = re.findall(r"Page\s+\d+ size:\s+([\d.]+) x ([\d.]+)", info)
        self.assertEqual(len(sizes), 2)
        for w, h in sizes:
            self.assertAlmostEqual(float(h), 1000 * 72 / 150, delta=1)  # same height as the spread
        self.assertAlmostEqual(sum(float(w) for w, _ in sizes), 2000 * 72 / 150, delta=2)  # the two halves cover the spread
        self.assertRegex(info, r"Page\s+2 MediaBox:\s+0\.00\s+0\.00")  # every output page has its own normalized origin
        page = lambda n: subprocess.run(["pdftotext", "-f", str(n), "-l", str(n), out, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("alpha", page(1))
        self.assertNotIn("juliet", page(1))
        self.assertIn("juliet", page(2))
        self.assertNotIn("alpha", page(2))
        imgs = subprocess.run(["pdfimages", "-list", out], capture_output=True, text=True, check=True).stdout.splitlines()[2:]
        self.assertEqual({l.split()[3] for l in imgs}, {"2000"})  # the original image, not re-rasterized
        self.assertLess(len(FakeGoogle.uploads[-1][2]) - len(spread), 2 * 4000)  # one spread text layer and cloned page dictionaries; the image remains shared

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_split_after_ocr_keeps_the_text_layer_aligned_with_full_mode(self):
        if not __import__("importlib").util.find_spec("pypdf"):
            self.skipTest("pypdf missing")
        src = os.path.join(self.tmp, "sp_src.pdf")
        with open(src, "wb") as f:
            f.write(self._spread_pdf(name="sp_src_raw.pdf"))
        result_work = tempfile.mkdtemp(dir=self.tmp)
        info = {}
        overlay, pages, *_ = S.ocr_pdf(src, result_work, "por+eng", 300, action="replace", prep_info=info)
        self.assertEqual((info["split"], pages, S.page_count(overlay)), (1, 2, 2))

        reference_work = tempfile.mkdtemp(dir=self.tmp)
        prepared, cuts = S.prepare_pdf(src, reference_work, 1, {})
        self.assertEqual((S.page_count(prepared), len(cuts)), (1, 1))
        full, *_ = S.ocr_pdf(prepared, tempfile.mkdtemp(dir=self.tmp), "por+eng", 300, overlay=False)
        reference = os.path.join(reference_work, "reference.pdf")
        S.rewrite_pages(full, reference, cuts)

        a, b = self._words(reference), self._words(overlay)
        self.assertGreaterEqual(len(a), 12)
        self.assertEqual([w[0] for w in a], [w[0] for w in b])
        dev = max(abs(x[i] - y[i]) for x, y in zip(a, b) for i in range(1, 5))
        self.assertLess(dev, 1.0, f"deviation {dev} pt")

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_replace_splits_rotated_double_page_spread_and_keeps_text_aligned(self):
        if not __import__("importlib").util.find_spec("pypdf"):
            self.skipTest("pypdf missing")
        upright_png = os.path.join(self.tmp, "rot90_spread_upright.png")
        rotated_png = os.path.join(self.tmp, "rot90_spread_raw.png")
        subprocess.run([
            "convert", "-size", "2000x1200", "xc:white",
            "-font", "DejaVu-Sans", "-pointsize", "44", "-fill", "black",
            "-annotate", "+80+300", self.LEFT_TEXT,
            "-annotate", "+1250+300", self.RIGHT_TEXT,
            "-draw", "rectangle 975,0 1025,1199",
            "-units", "PixelsPerInch", "-density", "150", upright_png,
        ], check=True)
        subprocess.run([
            "convert", upright_png, "-rotate", "-90",
            "-units", "PixelsPerInch", "-density", "150", rotated_png,
        ], check=True)
        raw_pdf = os.path.join(self.tmp, "rot90_spread_raw.pdf")
        with open(raw_pdf, "wb") as f:
            f.write(self._to_pdf(rotated_png, "rot90_spread_raw.pdf"))
        rot90_pdf = os.path.join(self.tmp, "rot90_spread.pdf")
        subprocess.run(["qpdf", "--rotate=+90", raw_pdf, "--", rot90_pdf], check=True)
        pre_info = subprocess.run(["pdfinfo", "-f", "1", "-l", "1", rot90_pdf], capture_output=True, text=True, check=True).stdout
        m = re.search(r"^Page\s+1\s+size:\s+([\d.]+)\s+x\s+([\d.]+)", pre_info, re.MULTILINE)
        self.assertIsNotNone(m)
        self.assertLess(float(m.group(1)), float(m.group(2)))  # unrotated MediaBox is portrait
        self.assertRegex(pre_info, r"(?m)^Page\s+1\s+rot:\s+90$")
        with open(rot90_pdf, "rb") as f:
            spread_rot90 = f.read()

        st, out = self._run_pdf(spread_rot90, "ARQUIVO_SPLIT_ROT90_01")
        self.assertEqual((st["split"], st["pages"], st["rotated"], st["mode"]), (1, 2, 0, "overlay"), st)
        info = subprocess.run(["pdfinfo", "-f", "1", "-l", "2", "-box", out], capture_output=True, text=True, check=True).stdout
        sizes = re.findall(r"^Page\s+\d+\s+size:\s+([\d.]+)\s+x\s+([\d.]+)", info, re.MULTILINE)
        rots = re.findall(r"^Page\s+\d+\s+rot:\s+(-?\d+)", info, re.MULTILINE)
        self.assertEqual(len(sizes), 2)
        self.assertEqual(rots, ["0", "0"])
        for w, h in sizes:
            self.assertLess(float(w), float(h))
            self.assertAlmostEqual(float(h), 1200 * 72 / 150, delta=1)
        self.assertAlmostEqual(sum(float(w) for w, _ in sizes), 2000 * 72 / 150, delta=2)
        self.assertRegex(info, r"Page\s+1\s+MediaBox:\s+0\.00\s+0\.00")
        self.assertRegex(info, r"Page\s+2\s+MediaBox:\s+0\.00\s+0\.00")
        page = lambda n: subprocess.run(["pdftotext", "-f", str(n), "-l", str(n), out, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("alpha", page(1))
        self.assertNotIn("juliet", page(1))
        self.assertIn("juliet", page(2))
        self.assertNotIn("alpha", page(2))

        result_work = tempfile.mkdtemp(dir=self.tmp)
        prep_info = {}
        overlay, pages, *_ = S.ocr_pdf(rot90_pdf, result_work, "por+eng", 300, action="replace", prep_info=prep_info)
        self.assertEqual((prep_info["split"], pages, S.page_count(overlay)), (1, 2, 2))
        reference_work = tempfile.mkdtemp(dir=self.tmp)
        prepared, cuts = S.prepare_pdf(rot90_pdf, reference_work, 1, {})
        self.assertEqual((S.page_count(prepared), len(cuts)), (1, 1))
        full, *_ = S.ocr_pdf(prepared, tempfile.mkdtemp(dir=self.tmp), "por+eng", 300, overlay=False)
        reference = os.path.join(reference_work, "reference_rot90.pdf")
        S.rewrite_pages(full, reference, cuts)
        a, b = self._words(reference), self._words(overlay)
        self.assertGreaterEqual(len(a), 12)
        self.assertEqual([w[0] for w in a], [w[0] for w in b])
        dev = max(abs(x[i] - y[i]) for x, y in zip(a, b) for i in range(1, 5))
        self.assertLess(dev, 1.0, f"deviation {dev} pt")

        # Also verify an already-searchable /Rotate 90 spread is split cleanly without re-OCR.
        txt_base = os.path.join(self.tmp, "rot90_spread_txt")
        subprocess.run(["pdftoppm", "-r", "150", "-gray", "-f", "1", "-l", "1", "-singlefile", rot90_pdf, txt_base + "_img"], check=True)
        subprocess.run(
            ["tesseract", txt_base + "_img.pgm", txt_base, "-l", "eng", "--dpi", "150", "--psm", "3", "-c", "textonly_pdf=1", "pdf"],
            check=True, capture_output=True,
        )
        pre_searchable_path = os.path.join(self.tmp, "pre_searchable_rot90_spread.pdf")
        subprocess.run(["qpdf", rot90_pdf, "--overlay", txt_base + ".pdf", "--", pre_searchable_path], check=True)
        with open(pre_searchable_path, "rb") as f:
            pre_searchable_bytes = f.read()
        self.assertEqual(len(S.pages_with_text(pre_searchable_path, 1)), 1)
        self.add("ARQUIVO_SEARCHABLE_ROT90_SPREAD", data=pre_searchable_bytes)
        t = tok("ana")
        st2 = self.wait(self.submit(t, "ARQUIVO_SEARCHABLE_ROT90_SPREAD")[1]["jobId"], t)
        self.assertEqual((st2["status"], st2["split"], st2["pages"], st2["rotated"]), ("done", 1, 2, 0), st2)
        self.assertEqual(st2["skipped"], 1)
        out2 = os.path.join(self.tmp, "split_searchable_rot90_out.pdf")
        with open(out2, "wb") as f:
            f.write(FakeGoogle.files["ARQUIVO_SEARCHABLE_ROT90_SPREAD"]["data"])
        left2 = subprocess.run(["pdftotext", "-f", "1", "-l", "1", out2, "-"], capture_output=True, text=True, check=True).stdout.lower()
        right2 = subprocess.run(["pdftotext", "-f", "2", "-l", "2", out2, "-"], capture_output=True, text=True, check=True).stdout.lower()
        self.assertIn("alpha", left2)
        self.assertNotIn("juliet", left2)
        self.assertIn("juliet", right2)
        self.assertNotIn("alpha", right2)

    def _sideways_pdf(self):
        png = os.path.join(self.tmp, "side.png")
        para = ("The committee reviewed the annual report and approved the budget for the next fiscal year. "
                "Several members asked for more detail about the infrastructure projects, and the chair promised "
                "a written summary before the end of the month. The meeting was adjourned at five in the afternoon.")
        subprocess.run(["convert", "-size", "1300x900", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "38", "-fill", "black",
                        "-gravity", "NorthWest", "-annotate", "+40+40", "\n".join(textwrap.wrap(para, 52)), "-rotate", "90",
                        "-units", "PixelsPerInch", "-density", "150", png], check=True)
        return self._to_pdf(png, "side.pdf")

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_replace_turns_a_sideways_scan_upright_before_ocr(self):
        st, out = self._run_pdf(self._sideways_pdf(), "ARQUIVO_ROT_01")
        self.assertEqual((st["rotated"], st["split"]), (270, 0), st)  # the image was turned 90 degrees clockwise
        text = subprocess.run(["pdftotext", out, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("committee", text)  # OCR only reads this if the page was upright
        self.assertIn("infrastructure", text)

    def test_an_upright_page_is_left_alone(self):
        work = tempfile.mkdtemp(dir=self.tmp)
        info = {}
        src = os.path.join(self.tmp, "up.pdf")
        with open(src, "wb") as f:
            f.write(self._to_pdf(self._png_text(), "up_raw.pdf"))
        prepared, cuts = S.prepare_pdf(src, work, 1, info)
        self.assertEqual((prepared, cuts), (src, {}))
        self.assertEqual((info["rotated"], info["split"]), (0, 0))

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_pages_with_text_uses_single_call_and_falls_back_on_embedded_form_feed(self):
        raw = self._two_page_pdf()
        _, searchable_out = self._run_pdf(raw, "ARQUIVO_PWT_01")
        searchable, rawp, mixed = (os.path.join(self.tmp, n) for n in ("pwt_s.pdf", "pwt_r.pdf", "pwt_m.pdf"))
        shutil.copy(searchable_out, searchable)
        with open(rawp, "wb") as f:
            f.write(raw)
        # 3-page PDF: page 1 has text, page 2 is image-only, page 3 has text
        subprocess.run(["qpdf", "--empty", "--pages", searchable, "1", rawp, "2", searchable, "2", "--", mixed], check=True)

        orig_run = S.run
        calls = []

        def spy_run(cmd, **kw):
            calls.append(list(cmd))
            return orig_run(cmd, **kw)

        S.run = spy_run
        try:
            self.assertEqual(S.pages_with_text(mixed, 3), {1, 3})
        finally:
            S.run = orig_run
        self.assertEqual([c[0] for c in calls], ["pdftotext"])  # single full-PDF call

        # Embedded form-feed in batch output triggers per-page fallback and still detects {1, 3}
        calls.clear()

        def spy_ff(cmd, **kw):
            calls.append(list(cmd))
            if cmd[0] == "pdftotext" and "-f" not in cmd:
                return subprocess.CompletedProcess(cmd, 0, "alpha\x0cbeta\x0c\x0cgamma\x0c", "")
            return orig_run(cmd, **kw)

        S.run = spy_ff
        try:
            self.assertEqual(S.pages_with_text(mixed, 3), {1, 3})
        finally:
            S.run = orig_run
        self.assertEqual(len(calls), 4)  # 1 batch call + 3 per-page fallback calls

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_prepare_pdf_batches_gutter_rendering_and_cleans_pgms(self):
        spread = self._spread_pdf(shadow=True, name="batched_spread.pdf")
        one, four = (os.path.join(self.tmp, n) for n in ("gs1.pdf", "gs4.pdf"))
        with open(one, "wb") as f:
            f.write(spread)
        subprocess.run(["qpdf", "--empty", "--pages", *([one, "1"] * 4), "--", four], check=True)
        work = tempfile.mkdtemp(dir=self.tmp)
        orig_run, orig_batch = S.run, S.GUTTER_BATCH_SIZE
        calls = []

        def spy_run(cmd, **kw):
            calls.append(list(cmd))
            return orig_run(cmd, **kw)

        S.run = spy_run
        S.GUTTER_BATCH_SIZE = 2
        try:
            _, cuts = S.prepare_pdf(four, work, 4, {})
        finally:
            S.run = orig_run
            S.GUTTER_BATCH_SIZE = orig_batch
        gutter_calls = [c for c in calls if c[0] == "pdftoppm" and "-r" in c and c[c.index("-r") + 1] == "60"]
        self.assertEqual(len(gutter_calls), 2)  # 4 landscape pages in chunks of 2
        self.assertEqual(sorted(cuts), [0, 1, 2, 3])
        self.assertEqual([f for f in os.listdir(work) if f.endswith(".pgm")], [])

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_multipage_replace_and_flatten_batch_subprocesses(self):
        raw2 = self._two_page_pdf()
        p2, p6 = (os.path.join(self.tmp, n) for n in ("b2.pdf", "b6.pdf"))
        with open(p2, "wb") as f:
            f.write(raw2)
        subprocess.run(["qpdf", "--empty", "--pages", p2, "1-2", p2, "1-2", p2, "1-2", "--", p6], check=True)
        with open(p6, "rb") as f:
            data6 = f.read()

        orig_run, orig_batch = S.run, S.OCR_BATCH_SIZE
        calls = []

        def spy_run(cmd, **kw):
            calls.append((list(cmd), kw.get("env")))
            return orig_run(cmd, **kw)

        # 1) replace on 6 pages with OCR_BATCH_SIZE=4 -> 1 pdftotext, 2 OCR pdftoppm, 2 OCR tesseract, 1 pdfunite
        S.run = spy_run
        S.OCR_BATCH_SIZE = 4
        try:
            st, out = self._run_pdf(data6, "ARQUIVO_BATCH_REP")
        finally:
            S.run = orig_run
            S.OCR_BATCH_SIZE = orig_batch
        self.assertEqual((st["mode"], st["pages"], st["skipped"]), ("overlay", 6, 0))
        pdftotext_calls = [c for c, _ in calls if c[0] == "pdftotext"]
        ocr_pdftoppm = [c for c, _ in calls if c[0] == "pdftoppm" and c[c.index("-r") + 1] == str(S.DPI)]
        ocr_tess = [(c, e) for c, e in calls if c[0] == "tesseract" and "--psm" in c and c[c.index("--psm") + 1] != "0"]
        pdfunite_calls = [c for c, _ in calls if c[0] == "pdfunite"]
        self.assertEqual(len(pdftotext_calls), 1)
        self.assertEqual(len(ocr_pdftoppm), 2)
        self.assertEqual(len(ocr_tess), 2)
        self.assertEqual(len(pdfunite_calls), 1)
        self.assertTrue(all(e and e.get("OMP_THREAD_LIMIT") == "1" for _, e in ocr_tess))
        out_text = subprocess.run(["pdftotext", out, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("laranja", out_text)
        self.assertIn("banana", out_text)

        # 2) flatten on 6 pages with OCR_BATCH_SIZE=6 -> 0 pdftotext, 1 pdftoppm, 1 tesseract, 0 pdfunite (skipped)
        calls.clear()
        S.run = spy_run
        S.OCR_BATCH_SIZE = 6
        try:
            st_f, _ = self._run_pdf(data6, "ARQUIVO_BATCH_FLT", action="flatten")
        finally:
            S.run = orig_run
            S.OCR_BATCH_SIZE = orig_batch
        self.assertEqual((st_f["mode"], st_f["pages"], st_f["skipped"]), ("full", 6, 0))
        self.assertEqual(sum(1 for c, _ in calls if c[0] == "pdftotext"), 0)
        self.assertEqual(sum(1 for c, _ in calls if c[0] == "pdftoppm"), 1)
        self.assertEqual(sum(1 for c, _ in calls if c[0] == "tesseract"), 1)
        self.assertEqual(sum(1 for c, _ in calls if c[0] == "pdfunite"), 0)

        # 3) partial-text 5-page PDF (page 3 searchable, pages 1-2 and 4-5 missing) -> 2 contiguous chunks
        searchable = os.path.join(self.tmp, "b_search.pdf")
        shutil.copy(out, searchable)
        partial = os.path.join(self.tmp, "b_partial.pdf")
        subprocess.run(["qpdf", "--empty", "--pages", p2, "1-2", searchable, "1", p2, "1-2", "--", partial], check=True)
        with open(partial, "rb") as f:
            partial_data = f.read()
        calls.clear()
        S.run = spy_run
        S.OCR_BATCH_SIZE = 8
        try:
            st_p, out_p = self._run_pdf(partial_data, "ARQUIVO_BATCH_PART")
        finally:
            S.run = orig_run
            S.OCR_BATCH_SIZE = orig_batch
        self.assertEqual((st_p["mode"], st_p["pages"], st_p["skipped"]), ("overlay", 5, 1))
        self.assertEqual(sum(1 for c, _ in calls if c[0] == "pdftotext"), 1)
        ocr_pdftoppm = [c for c, _ in calls if c[0] == "pdftoppm" and c[c.index("-r") + 1] == str(S.DPI)]
        self.assertEqual(len(ocr_pdftoppm), 2)  # contiguous runs [1-2] and [4-5]
        page_text = lambda n: subprocess.run(["pdftotext", "-f", str(n), "-l", str(n), out_p, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("laranja", page_text(1))
        self.assertIn("banana", page_text(5))

    def _png_text(self):
        png = os.path.join(self.tmp, "upright.png")
        para = ("The committee reviewed the annual report and approved the budget for the next fiscal year. "
                "Several members asked for more detail about the infrastructure projects, and the chair promised "
                "a written summary before the end of the month.")
        subprocess.run(["convert", "-size", "900x1100", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "34", "-fill", "black",
                        "-gravity", "NorthWest", "-annotate", "+40+40", "\n".join(textwrap.wrap(para, 40)),
                        "-units", "PixelsPerInch", "-density", "150", png], check=True)
        return png

    def test_version_file_constant_health_and_changelog_agree(self):
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        with open(os.path.join(root, "VERSION")) as f:
            file_version = f.read().strip()
        self.assertRegex(file_version, r"^\d+\.\d+\.\d+$")
        self.assertEqual(S.VERSION, file_version)  # the server is deployed as one file, so it carries its own copy
        code, body = call(self.base, "GET", "/health")
        self.assertEqual((code, body["version"]), (200, file_version))
        with open(os.path.join(root, "CHANGELOG.md")) as f:
            self.assertIn(f"## [{file_version}]", f.read())  # every released version has a changelog entry

    def test_token_id_name_and_user_do_not_stay_in_state_or_log(self):
        self.add("ARQUIVO_0004")
        t = tok("bia")
        jid = self.submit(t, "ARQUIVO_0004")[1]["jobId"]
        st = self.wait(jid, t)
        everything = json.dumps(st) + json.dumps(self.logs)
        for secret in (t, "Relatorio", "perm_bia", "bia"):
            self.assertNotIn(secret, everything)
        self.assertNotIn("ARQUIVO_0004", json.dumps(self.logs))  # the id is returned to the owner as result_id, but never logged
        self.assertIsNone(S.JOBS[jid]["_token"])
        self.assertNotIn("bia", S.JOBS[jid]["_user"])  # the user key is an HMAC, not the permissionId

    def test_only_accepts_token_issued_for_the_addon_with_drive_file(self):
        self.add("ARQUIVO_0001")
        before = len(S.JOBS)
        self.assertEqual(self.submit(None)[0], 401)
        self.assertEqual(self.submit("curto")[0], 401)
        self.assertEqual(self.submit(SERVICE_TOKEN)[0], 401)  # the service secret no longer works on the job routes
        self.assertEqual(self.submit("ya29.invalido-sem-formato-nenhum-xx")[0], 401)
        self.assertEqual(self.submit(tok("ana", aud="999-outro-app.apps.googleusercontent.com"))[0], 401)
        self.assertEqual(self.submit(tok("ana", scope="https://www.googleapis.com/auth/drive.readonly"))[0], 401)
        self.assertEqual(FakeGoogle.uploads, [])
        self.assertEqual(len(S.JOBS), before)  # no refused attempt created a job
        rej = [l for l in self.logs if l.get("ev") == "auth_rejected"]
        self.assertTrue(any(l["aud"] == "999-outro-app.apps.googleusercontent.com" for l in rej))  # the rejected aud appears, for configuration
        self.assertNotIn("ya29", json.dumps(self.logs))  # but never the token
        self.assertNotIn("ana", json.dumps(rej))  # nor the user

    def test_other_users_job_looks_nonexistent(self):
        self.add("ARQUIVO_0001")
        ana, bia = tok("ana"), tok("bia")
        jid = self.submit(ana)[1]["jobId"]
        self.assertEqual(call(self.base, "GET", f"/jobs/{jid}", token=bia)[0], 404)
        self.assertEqual(call(self.base, "GET", f"/jobs/{jid}", token=None)[0], 401)
        self.assertEqual(self.wait(jid, ana)["status"], "done")

    def test_input_validation(self):
        t = tok("ana")
        self.assertEqual(self.submit(t, "../x")[0], 400)
        self.assertEqual(self.submit(t, "ARQUIVO_0001", lang="../x")[0], 400)
        self.assertEqual(self.submit(t, "ARQUIVO_0001", lang="zzz")[0], 400)
        self.assertEqual(self.submit(t, "ARQUIVO_0001", lang="por+zzz")[0], 400)
        self.assertEqual(self.submit(t, "ARQUIVO_0001", psm=11)[0], 400)
        self.assertEqual(call(self.base, "GET", "/jobs/desconhecido1", token=t)[0], 404)

    def test_health_lists_installed_languages_without_osd(self):
        code, body = call(self.base, "GET", "/health")
        self.assertEqual(code, 200)
        self.assertIsInstance(body.get("languages"), list)
        self.assertIn("eng", body["languages"])
        self.assertIn("por", body["languages"])
        self.assertNotIn("osd", body["languages"])

    def test_custom_lang_job_completes_with_requested_language(self):
        self.add("ARQUIVO_LANG_01")
        t = tok("ana")
        code, r = self.submit(t, "ARQUIVO_LANG_01", lang="eng")
        self.assertEqual(code, 202, r)
        self.assertEqual(S.JOBS[r["jobId"]]["lang"], "eng")
        st = self.wait(r["jobId"], t)
        self.assertEqual(st["status"], "done", st)

    def test_google_down_returns_503_not_401(self):
        old = S.TOKENINFO
        S.TOKENINFO = "http://127.0.0.1:9/tokeninfo"  # port with no service
        try:
            self.assertEqual(self.submit(tok("ana"))[0], 503)
        finally:
            S.TOKENINFO = old

    def test_full_queue_returns_503_and_queued_jobs_finish(self):
        self.add("ARQUIVO_0005")
        FakeGoogle.gate = threading.Event()
        ana = tok("ana")
        ids, codes = [], []
        for _ in range(S.QUEUE_MAX + 3):
            c, r = self.submit(ana, "ARQUIVO_0005", action="flatten")  # flatten is repeatable: a replace would make the file searchable
            codes.append(c)
            if c == 202:
                ids.append((r["jobId"], ana))
        self.assertIn(503, codes)
        self.assertGreaterEqual(codes.count(202), S.QUEUE_MAX)
        FakeGoogle.gate.set()
        for jid, t in ids:
            self.assertEqual(self.wait(jid, t, 120)["status"], "done")

    # ---- resource bounds: PDF page dimensions and subprocess timeouts ----

    @staticmethod
    def _minimal_pdf(pages):
        """Builds a valid minimal PDF from a list of (mediabox, cropbox_or_none) tuples."""
        kids = " ".join(f"{3 + i} 0 R" for i in range(len(pages)))
        objs = [
            b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
            f"2 0 obj << /Type /Pages /Kids [{kids}] /Count {len(pages)} >> endobj\n".encode(),
        ]
        for i, (media, crop) in enumerate(pages):
            extra = f" /CropBox [{crop}]" if crop else ""
            objs.append(f"{3 + i} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [{media}]{extra} >> endobj\n".encode())
        out = bytearray(b"%PDF-1.4\n")
        offsets = []
        for o in objs:
            offsets.append(len(out))
            out.extend(o)
        xref = len(out)
        out.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode())
        for off in offsets:
            out.extend(f"{off:010d} 00000 n \n".encode())
        out.extend(f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
        return bytes(out)

    def _post_process(self, pdf_bytes, query="lang=eng"):
        req = urllib.request.Request(
            f"{self.base}/process?{query}",
            method="POST",
            data=pdf_bytes,
            headers={"Authorization": "Bearer " + SERVICE_TOKEN, "Content-Type": "application/pdf"},
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def _assert_busy_released(self):
        acquired = S.OCR_LOCK.acquire(timeout=2)
        self.assertTrue(acquired, "OCR_LOCK semaphore was not released")
        S.OCR_LOCK.release()
        self.assertEqual(call(self.base, "GET", "/health")[1]["busy"], False)

    def test_oversized_page_is_rejected_before_pdftoppm_on_process_and_jobs(self):
        big = self._minimal_pdf([("0 0 14400 14400", None)])
        seen_cmds = []
        orig_run = S.run

        def spy_run(cmd, **kw):
            seen_cmds.append(cmd[0])
            return orig_run(cmd, **kw)

        S.run = spy_run
        try:
            code, body = self._post_process(big)
            self.assertEqual(code, 422, body)
            self.assertNotIn("pdftoppm", seen_cmds)
            self._assert_busy_released()

            seen_cmds.clear()
            self.add("ARQUIVO_BIG_01", data=big)
            t = tok("ana")
            c, r = self.submit(t, "ARQUIVO_BIG_01")
            self.assertEqual(c, 202)
            st = self.wait(r["jobId"], t)
            self.assertEqual((st["status"], st["error"]), ("error", "page_too_large"))
            self.assertNotIn("pdftoppm", seen_cmds)
            self.assertEqual(FakeGoogle.uploads, [])
            self._assert_busy_released()
        finally:
            S.run = orig_run

    def test_multipage_pdf_with_oversized_later_page_or_mediabox_is_rejected(self):
        cases = [
            ("ARQUIVO_BIG_P2", self._minimal_pdf([("0 0 612 792", None), ("0 0 14400 14400", None)])),
            ("ARQUIVO_BIG_MB", self._minimal_pdf([("0 0 14400 14400", "0 0 612 792")])),
        ]
        seen_cmds = []
        orig_run = S.run

        def spy_run(cmd, **kw):
            seen_cmds.append(cmd[0])
            return orig_run(cmd, **kw)

        S.run = spy_run
        try:
            for fid, data in cases:
                seen_cmds.clear()
                code, _ = self._post_process(data)
                self.assertEqual(code, 422, fid)
                self.assertNotIn("pdftoppm", seen_cmds, fid)

                seen_cmds.clear()
                self.add(fid, data=data)
                t = tok("ana")
                st = self.wait(self.submit(t, fid)[1]["jobId"], t)
                self.assertEqual((st["status"], st["error"]), ("error", "page_too_large"), fid)
                self.assertNotIn("pdftoppm", seen_cmds, fid)
        finally:
            S.run = orig_run

    def test_standard_large_document_sizes_pass_dimension_validation(self):
        # Letter, A4, Legal, Tabloid, A3, and 17 x 24 in spread (1224 x 1728 pt)
        pdf = self._minimal_pdf([
            ("0 0 612 792", None),
            ("0 0 595 842", None),
            ("0 0 612 1008", None),
            ("0 0 792 1224", None),
            ("0 0 842 1191", None),
            ("0 0 1224 1728", None),
        ])
        path = os.path.join(self.tmp, "standard_sizes.pdf")
        with open(path, "wb") as f:
            f.write(pdf)
        S.validate_page_sizes(path, 6, S.DPI)

    def test_slow_subprocess_times_out_and_releases_busy(self):
        orig_run = S.run
        orig_timeout = S.CMD_TIMEOUT

        def slow_run(cmd, **kw):
            if cmd[0] == "pdftoppm":
                return orig_run([sys.executable, "-c", "import time; time.sleep(5)"], **kw)
            return orig_run(cmd, **kw)

        S.CMD_TIMEOUT = 0.2
        S.run = slow_run
        try:
            self.add("ARQUIVO_SLOW_01")
            t = tok("ana")
            c, r = self.submit(t, "ARQUIVO_SLOW_01", action="flatten")
            self.assertEqual(c, 202)
            st = self.wait(r["jobId"], t, timeout=15)
            self.assertEqual((st["status"], st["error"]), ("error", "ocr_timeout"))
            self.assertEqual(FakeGoogle.uploads, [])
            self._assert_busy_released()

            code, body = self._post_process(self.pdf_bytes)
            self.assertEqual(code, 422, body)
            self._assert_busy_released()
        finally:
            S.run = orig_run
            S.CMD_TIMEOUT = orig_timeout

        # OCR_LOCK is released and normal processing works again
        code, _ = self._post_process(self.pdf_bytes)
        self.assertEqual(code, 200)

    def test_read_pgm_rejects_oversized_files_and_prepare_pdf_skips_zero_height(self):
        hdr_only = os.path.join(self.tmp, "huge_hdr.pgm")
        with open(hdr_only, "wb") as f:
            f.write(b"P5\n10000 10000\n255\n")
        with self.assertRaises(ValueError):
            S.read_pgm(hdr_only, max_pixels=1000)

        big_file = os.path.join(self.tmp, "big_file.pgm")
        with open(big_file, "wb") as f:
            f.write(b"P5\n10 10\n255\n" + b"\x00" * 6000)
        with self.assertRaises(ValueError):
            S.read_pgm(big_file, max_pixels=100)

        orig_sizes = S.page_sizes
        orig_rot = S.detect_rotation
        S.page_sizes = lambda p, n: [(612.0, 0.0)]
        S.detect_rotation = lambda src, work, pages: 0
        try:
            work = tempfile.mkdtemp(dir=self.tmp)
            info = {}
            cur, cuts = S.prepare_pdf(self.pdf, work, 1, info)
            self.assertEqual((cur, cuts), (self.pdf, {}))
        finally:
            S.page_sizes = orig_sizes
            S.detect_rotation = orig_rot

    def test_sauvola_thresholding_recovers_shadowed_phone_photo_page(self):
        orig_method = S.THRESHOLDING_METHOD
        try:
            S.THRESHOLDING_METHOD = "2"
            self.assertEqual(S._thresholding_args(), ["-c", "thresholding_method=2"])
            S.THRESHOLDING_METHOD = ""
            self.assertEqual(S._thresholding_args(), [])
            S.THRESHOLDING_METHOD = "9"
            self.assertEqual(S._thresholding_args(), [])

            # Synthesize a phone-camera-style scan: pure-white borders around gray paper (150) with dark text.
            # Global Otsu (method 0) splits the white border from gray paper and blanks out the text;
            # Sauvola (method 2) preserves local contrast and recovers both OCR text and OSD.
            paper_png = os.path.join(self.tmp, "shadow_paper.png")
            shadow_jpg = os.path.join(self.tmp, "shadow_page.jpg")
            shadow_pdf = os.path.join(self.tmp, "shadow_page.pdf")
            subprocess.run(
                [
                    "convert", "-size", "1600x2200", "xc:gray(150)",
                    "-fill", "gray(25)", "-pointsize", "72", "-gravity", "North",
                    "-annotate", "+0+260", "Educacao popular e fracasso escolar no Brasil",
                    "-annotate", "+0+420", "Linha de teste com sombra e margens brancas",
                    "-annotate", "+0+580", "Segunda frase legivel sobre papel acinzentado",
                    "-annotate", "+0+740", "Terceira frase para garantir orientacao clara",
                    paper_png,
                ],
                check=True,
            )
            subprocess.run(
                [
                    "convert", "-size", "2200x2200", "xc:white",
                    paper_png, "-gravity", "Center", "-composite",
                    "-quality", "90", shadow_jpg,
                ],
                check=True,
            )
            subprocess.run(["convert", shadow_jpg, "-density", "300", shadow_pdf], check=True)

            # Confirm the bug reproduction under global Otsu (method 0)
            otsu_pgm = os.path.join(self.tmp, "shadow_otsu")
            subprocess.run(
                ["pdftoppm", "-r", "300", "-gray", "-f", "1", "-l", "1", "-singlefile", shadow_pdf, otsu_pgm],
                check=True,
            )
            otsu_res = subprocess.run(
                ["tesseract", otsu_pgm + ".pgm", "stdout", "-l", "eng", "--dpi", "300", "--psm", "3", "-c", "thresholding_method=0"],
                capture_output=True, text=True, check=True,
            )
            self.assertNotIn("Educacao", otsu_res.stdout)

            # Confirm Sauvola (default method 2) recovers the text via ocr_pdf and keeps OSD working
            S.THRESHOLDING_METHOD = "2"
            work = tempfile.mkdtemp(dir=self.tmp)
            out_pdf, pages, _timings, mode, skipped = S.ocr_pdf(shadow_pdf, work, "eng", 300, action="replace")
            self.assertEqual((pages, mode, skipped), (1, "overlay", 0))
            out_text = subprocess.run(["pdftotext", out_pdf, "-"], capture_output=True, text=True, check=True).stdout
            self.assertIn("Educacao", out_text)
            self.assertIn("fracasso", out_text)
            self.assertIn("escolar", out_text)

            osd_work = tempfile.mkdtemp(dir=self.tmp)
            self.assertEqual(S.detect_rotation(shadow_pdf, osd_work, 1), 0)
        finally:
            S.THRESHOLDING_METHOD = orig_method

    def test_ocr_quality_helpers(self):
        good = "Educacao popular e fracasso escolar no Brasil com texto longo e legivel."
        garbled = "l!1~ @# x9! _^% k0# |l1! ~@# z8* q$% w&* v4# m^&"
        good_q = S.ocr_text_quality(good)
        garbled_q = S.ocr_text_quality(garbled)
        self.assertGreater(good_q["clean_ratio"], 0.90)
        self.assertLess(garbled_q["clean_ratio"], 0.30)
        self.assertTrue(S.is_ocr_significantly_better(garbled, good))
        self.assertFalse(S.is_ocr_significantly_better(good, good))
        self.assertFalse(S.is_ocr_significantly_better(good, garbled))
        self.assertTrue(S.is_suspicious_ocr_text(garbled, page_height_pt=200))
        self.assertFalse(S.is_suspicious_ocr_text("primeira pagina laranja com texto bastante longo", page_height_pt=144))
        self.assertTrue(S.is_suspicious_ocr_text("short clean line", page_height_pt=792))
        self.assertTrue(S.is_suspicious_ocr_text("short clean line", page_height_pt=300, doc_median_chars=1200))

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_already_searchable_spread_is_split_without_re_ocr(self):
        spread = self._spread_pdf(shadow=True, name="searchable_spread_src.pdf")
        _, searchable_path = self._run_pdf(spread, "ARQUIVO_SPREAD_SRC", action="flatten")
        with open(searchable_path, "rb") as f:
            searchable_spread = f.read()
        # Craft a 1-page searchable landscape spread by overlaying text on the raw spread
        raw_spread_path = os.path.join(self.tmp, "raw_spread_ov.pdf")
        with open(raw_spread_path, "wb") as f:
            f.write(spread)
        txt_base = os.path.join(self.tmp, "spread_txt")
        subprocess.run(["pdftoppm", "-r", "150", "-gray", "-f", "1", "-l", "1", "-singlefile", raw_spread_path, txt_base + "_img"], check=True)
        subprocess.run(
            ["tesseract", txt_base + "_img.pgm", txt_base, "-l", "eng", "--dpi", "150", "--psm", "3", "-c", "textonly_pdf=1", "pdf"],
            check=True, capture_output=True,
        )
        pre_searchable_path = os.path.join(self.tmp, "pre_searchable_spread.pdf")
        subprocess.run(["qpdf", raw_spread_path, "--overlay", txt_base + ".pdf", "--", pre_searchable_path], check=True)
        with open(pre_searchable_path, "rb") as f:
            pre_searchable_bytes = f.read()
        self.assertEqual(len(S.pages_with_text(pre_searchable_path, 1)), 1)
        self.assertTrue(searchable_spread)  # ensure baseline spread was valid

        self.add("ARQUIVO_SEARCHABLE_SPREAD", data=pre_searchable_bytes)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_SEARCHABLE_SPREAD")[1]["jobId"], t)
        self.assertEqual((st["status"], st["split"], st["pages"], st["rotated"]), ("done", 1, 2, 0), st)
        self.assertEqual(st["skipped"], 1)
        out_path = os.path.join(self.tmp, "split_searchable_out.pdf")
        with open(out_path, "wb") as f:
            f.write(FakeGoogle.files["ARQUIVO_SEARCHABLE_SPREAD"]["data"])
        left = subprocess.run(["pdftotext", "-f", "1", "-l", "1", out_path, "-"], capture_output=True, text=True, check=True).stdout.lower()
        right = subprocess.run(["pdftotext", "-f", "2", "-l", "2", out_path, "-"], capture_output=True, text=True, check=True).stdout.lower()
        self.assertIn("alpha", left)
        self.assertIn("juliet", right)

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_already_searchable_sideways_pdf_is_rotated_upright(self):
        upright_png = os.path.join(self.tmp, "upright_rot.png")
        sideways_png = os.path.join(self.tmp, "sideways_rot.png")
        lines = [
            "alpha bravo charlie delta echo foxtrot",
            "golf hotel india juliet kilo lima mike",
            "november oscar papa quebec romeo sierra",
            "tango uniform victor whiskey xray yankee",
            "zulu first second third fourth fifth",
            "sixth seventh eighth ninth tenth line",
        ]
        subprocess.run(
            ["convert", "-size", "1200x1000", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "42", "-fill", "black",
             "-gravity", "NorthWest", "-annotate", "+60+80", "\n".join(lines), upright_png],
            check=True,
        )
        subprocess.run(["convert", upright_png, "-rotate", "90", sideways_png], check=True)
        sideways_pdf = os.path.join(self.tmp, "sideways_src.pdf")
        subprocess.run(["convert", sideways_png, "-units", "PixelsPerInch", "-density", "150", sideways_pdf], check=True)
        # Rotate upright temporarily to embed a valid OCR text layer, then store sideways with /Rotate? Wait:
        # emulate a sideways scan that already has OCR embedded in its rotated orientation.
        txt_base = os.path.join(self.tmp, "sideways_txt")
        subprocess.run(
            ["tesseract", upright_png, txt_base, "-l", "eng", "--dpi", "150", "--psm", "3", "-c", "textonly_pdf=1", "pdf"],
            check=True, capture_output=True,
        )
        upright_pdf = os.path.join(self.tmp, "upright_src.pdf")
        subprocess.run(["convert", upright_png, "-units", "PixelsPerInch", "-density", "150", upright_pdf], check=True)
        upright_ocr = os.path.join(self.tmp, "upright_ocr.pdf")
        subprocess.run(["qpdf", upright_pdf, "--overlay", txt_base + ".pdf", "--", upright_ocr], check=True)
        sideways_ocr = os.path.join(self.tmp, "sideways_ocr.pdf")
        subprocess.run(["qpdf", "--rotate=+90", upright_ocr, "--", sideways_ocr], check=True)
        with open(sideways_ocr, "rb") as f:
            data = f.read()

        self.add("ARQUIVO_SEARCHABLE_ROT", data=data)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_SEARCHABLE_ROT")[1]["jobId"], t)
        self.assertEqual((st["status"], st["rotated"], st["split"], st["pages"]), ("done", 270, 0, 1), st)
        self.assertEqual(st["skipped"], 1)

    @unittest.skipUnless(shutil.which("qpdf"), "qpdf missing")
    def test_significantly_worse_existing_ocr_is_replaced_losslessly(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

        png = os.path.join(self.tmp, "upgrade_scan.png")
        scan_pdf = os.path.join(self.tmp, "upgrade_scan.pdf")
        subprocess.run(
            ["convert", "-size", "1400x450", "xc:white", "-font", "DejaVu-Sans", "-pointsize", "48", "-fill", "black",
             "-annotate", "+40+180", "primeira pagina laranja com texto muito limpo",
             "-annotate", "+40+280", "segunda linha com palavras corretas e legiveis",
             png],
            check=True,
        )
        subprocess.run(["convert", png, "-units", "PixelsPerInch", "-density", "150", scan_pdf], check=True)

        # Attach a garbled invisible OCR layer (Tr 3) over the crisp image
        reader = PdfReader(scan_pdf)
        writer = PdfWriter()
        writer.append(reader)
        page = writer.pages[0]
        res = page["/Resources"].get_object()
        fonts = res.get("/Font").get_object() if "/Font" in res else DictionaryObject()
        font_obj = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        fonts[NameObject("/F9")] = writer._add_object(font_obj)
        res[NameObject("/Font")] = fonts
        garbled = "l!1~ @# x9! _^% k0# |l1! ~@# z8* q$% w&* v4#"
        overlay_stream = DecodedStreamObject()
        overlay_stream.set_data(f"q BT 3 Tr /F9 12 Tf 20 20 Td ({garbled}) Tj ET Q\n".encode("latin-1"))
        orig_contents = page.raw_get("/Contents")
        if not hasattr(orig_contents, "idnum"):
            orig_contents = writer._add_object(orig_contents)
        from pypdf.generic import ArrayObject
        page[NameObject("/Contents")] = ArrayObject([orig_contents, writer._add_object(overlay_stream)])
        bad_pdf = os.path.join(self.tmp, "upgrade_bad.pdf")
        with open(bad_pdf, "wb") as f:
            writer.write(f)

        self.assertTrue(S._ReplaceableOcrInspector(bad_pdf).is_replaceable(1))
        before_text = subprocess.run(["pdftotext", bad_pdf, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("l!1~", before_text)

        with open(bad_pdf, "rb") as f:
            data = f.read()
        self.add("ARQUIVO_UPGRADE_OCR", data=data)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_UPGRADE_OCR")[1]["jobId"], t)
        self.assertEqual((st["status"], st["upgraded"], st["skipped"], st["pages"]), ("done", 1, 0, 1), st)

        out_path = os.path.join(self.tmp, "upgrade_out.pdf")
        with open(out_path, "wb") as f:
            f.write(FakeGoogle.files["ARQUIVO_UPGRADE_OCR"]["data"])
        after_text = subprocess.run(["pdftotext", out_path, "-"], capture_output=True, text=True, check=True).stdout
        self.assertIn("primeira", after_text)
        self.assertIn("laranja", after_text)
        self.assertIn("legiveis", after_text)
        self.assertNotIn("l!1~", after_text)
        imgs = subprocess.run(["pdfimages", "-list", out_path], capture_output=True, text=True, check=True).stdout.strip().splitlines()
        self.assertGreaterEqual(len(imgs) - 2, 1)

    def test_born_digital_pdf_is_never_stripped_or_re_ocrd(self):
        from pypdf import PdfWriter
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

        writer = PdfWriter()
        page = writer.add_blank_page(width=612, height=792)
        font_obj = DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        })
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): writer._add_object(font_obj)}),
        })
        stream = DecodedStreamObject()
        stream.set_data(b"BT /F1 14 Tf 72 700 Td (Short visible born-digital text only.) Tj ET\n")
        page[NameObject("/Contents")] = writer._add_object(stream)
        digital_pdf = os.path.join(self.tmp, "born_digital.pdf")
        with open(digital_pdf, "wb") as f:
            writer.write(f)

        self.assertFalse(S._ReplaceableOcrInspector(digital_pdf).is_replaceable(1))
        with open(digital_pdf, "rb") as f:
            data = f.read()
        self.add("ARQUIVO_BORN_DIGITAL", data=data)
        t = tok("ana")
        st = self.wait(self.submit(t, "ARQUIVO_BORN_DIGITAL")[1]["jobId"], t)
        self.assertEqual((st["status"], st["error"]), ("error", "already_searchable"), st)


class SlowTokenInfo(BaseHTTPRequestHandler):
    delay = 0.0
    lock = threading.Lock()
    in_flight = 0
    peak_in_flight = 0
    tokeninfo_calls = 0
    about_calls = 0
    fail_mode = None  # None, "503"

    def log_message(self, *a):
        pass

    def _reply(self, code, body=b""):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        u = urlparse(self.path)
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        if u.path != "/tokeninfo":
            return self._reply(404, b"{}")
        with SlowTokenInfo.lock:
            SlowTokenInfo.tokeninfo_calls += 1
            SlowTokenInfo.in_flight += 1
            if SlowTokenInfo.in_flight > SlowTokenInfo.peak_in_flight:
                SlowTokenInfo.peak_in_flight = SlowTokenInfo.in_flight
        try:
            if SlowTokenInfo.delay:
                time.sleep(SlowTokenInfo.delay)
            if SlowTokenInfo.fail_mode == "503":
                return self._reply(200, b"not-json")  # triggers ValueError -> 503
            text = body.decode("utf-8", "replace")
            d = FakeGoogle._decode(parse_qs(text).get("access_token", [""])[0])
            if not d:
                return self._reply(400, b'{"error":"invalid_token"}')
            return self._reply(200, json.dumps({"azp": d[1], "aud": d[1], "scope": d[2], "exp": "9999999999",
                                                "expires_in": "3500", "access_type": "online"}).encode())
        finally:
            with SlowTokenInfo.lock:
                SlowTokenInfo.in_flight -= 1

    def do_GET(self):
        u = urlparse(self.path)
        d = FakeGoogle._decode((self.headers.get("Authorization") or "")[7:])
        if not d:
            return self._reply(401, b"{}")
        if u.path == "/drive/v3/about":
            with SlowTokenInfo.lock:
                SlowTokenInfo.about_calls += 1
            return self._reply(200, json.dumps({"user": {"permissionId": "perm_" + d[0]}}).encode())
        return self._reply(404, b"{}")


class ConcurrencyAndRateLimitTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.orig_state = (
            S.TOKEN, S.ALLOWED_AUD, S.TOKENINFO, S.DRIVE_API, S.log,
            S.TOKENINFO_SEM, S.TOKENINFO_WAIT, S.IDENT_INFLIGHT_WAIT, S.IP_LIMITER,
            S.IDENT_CACHE_MAX, S.IDENT_NEG_CACHE_MAX, S.IDENT_NEG_TTL,
        )
        cls.mock_google = ThreadingHTTPServer(("127.0.0.1", 0), SlowTokenInfo)
        threading.Thread(target=cls.mock_google.serve_forever, daemon=True).start()
        gport = cls.mock_google.server_port
        S.TOKEN = SERVICE_TOKEN
        S.ALLOWED_AUD = {AUD}
        S.TOKENINFO = f"http://127.0.0.1:{gport}/tokeninfo"
        S.DRIVE_API = f"http://127.0.0.1:{gport}/drive/v3"
        cls.logs = []
        S.log = lambda **kw: cls.logs.append(kw)
        cls.srv = S.BoundedHTTPServer(("127.0.0.1", 0), S.Handler, max_workers=16, socket_timeout=10.0)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.port = cls.srv.server_port

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.mock_google.shutdown()
        cls.mock_google.server_close()
        (
            S.TOKEN, S.ALLOWED_AUD, S.TOKENINFO, S.DRIVE_API, S.log,
            S.TOKENINFO_SEM, S.TOKENINFO_WAIT, S.IDENT_INFLIGHT_WAIT, S.IP_LIMITER,
            S.IDENT_CACHE_MAX, S.IDENT_NEG_CACHE_MAX, S.IDENT_NEG_TTL,
        ) = cls.orig_state

    def setUp(self):
        with SlowTokenInfo.lock:
            SlowTokenInfo.delay = 0.0
            SlowTokenInfo.in_flight = 0
            SlowTokenInfo.peak_in_flight = 0
            SlowTokenInfo.tokeninfo_calls = 0
            SlowTokenInfo.about_calls = 0
            SlowTokenInfo.fail_mode = None
        S.IDENT_CACHE.clear()
        S.IDENT_NEG_CACHE.clear()
        S.IDENT_INFLIGHT.clear()
        S.JOBS.clear()
        S.TOKENINFO_SEM = threading.Semaphore(4)
        S.TOKENINFO_WAIT = 0.25
        S.IDENT_INFLIGHT_WAIT = 25.0
        S.IDENT_CACHE_MAX = 1024
        S.IDENT_NEG_CACHE_MAX = 1024
        S.IDENT_NEG_TTL = 30
        S.IP_LIMITER = S.IPRateLimiter(burst=10, rate=0.5, max_entries=4096)
        self.logs.clear()

    def _request(self, method, path, headers=None, timeout=10.0, body=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=timeout)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read()
            return resp.status, dict(resp.getheaders()), json.loads(raw or b"{}")
        finally:
            conn.close()

    def test_extract_client_ip_trusts_xff_only_from_loopback(self):
        self.assertEqual(S.extract_client_ip("127.0.0.1", "198.51.100.1, 203.0.113.5"), "203.0.113.5")
        self.assertEqual(S.extract_client_ip("::1", "198.51.100.1, 203.0.113.9, 127.0.0.1"), "203.0.113.9")
        self.assertEqual(S.extract_client_ip("127.0.0.1", "198.51.100.1, not-an-ip"), "127.0.0.1")
        self.assertEqual(S.extract_client_ip("127.0.0.1", "127.0.0.1, ::1"), "127.0.0.1")
        self.assertEqual(S.extract_client_ip("127.0.0.1", ""), "127.0.0.1")
        # Non-loopback peer must ignore X-Forwarded-For to prevent spoofing
        self.assertEqual(S.extract_client_ip("203.0.113.7", "198.51.100.1"), "203.0.113.7")

    def test_ip_rate_limiter_enforces_burst_refill_and_cap(self):
        limiter = S.IPRateLimiter(burst=3, rate=10.0, max_entries=5)
        for _ in range(3):
            ok, retry = limiter.allow("203.0.113.1")
            self.assertTrue(ok)
            self.assertEqual(retry, 0)
        ok, retry = limiter.allow("203.0.113.1")
        self.assertFalse(ok)
        self.assertGreaterEqual(retry, 1)
        # Different IP has its own bucket
        self.assertTrue(limiter.allow("203.0.113.2")[0])
        # Wait for refill
        time.sleep(0.15)
        self.assertTrue(limiter.allow("203.0.113.1")[0])
        # Bounded table size under high-cardinality IPs
        for i in range(20):
            limiter.allow(f"198.51.100.{i}")
        self.assertLessEqual(len(limiter), 5)

    def test_negative_cache_avoids_repeated_tokeninfo_and_skips_503(self):
        bad_token = "invalid-token-repeat-0001"
        code1, _, _ = self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {bad_token}"})
        code2, _, _ = self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {bad_token}"})
        self.assertEqual((code1, code2), (401, 401))
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 1)

        # Transient 503 must not be negatively cached
        SlowTokenInfo.fail_mode = "503"
        transient_token = "invalid-token-repeat-0002"
        code3, _, _ = self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {transient_token}"})
        self.assertEqual(code3, 503)
        SlowTokenInfo.fail_mode = None
        code4, _, _ = self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {transient_token}"})
        self.assertEqual(code4, 401)
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 3)

    def test_ident_and_negative_cache_size_caps(self):
        S.IDENT_CACHE_MAX = 4
        S.IDENT_NEG_CACHE_MAX = 4
        now = time.time()
        for i in range(10):
            S._ident_cache_put(f"pos_{i}", f"user_{i}", now + 300, now)
            S._neg_cache_put(f"neg_{i}", now)
        self.assertLessEqual(len(S.IDENT_CACHE), 4)
        self.assertLessEqual(len(S.IDENT_NEG_CACHE), 4)

    def test_token_caches_enforce_expiry_boundary(self):
        S.IDENT_NEG_TTL = 30
        now = 1000.0
        S._ident_cache_put("pos_tok", "user_1", now + 10.0, now)
        S._neg_cache_put("neg_tok", now)

        # Just before expiry: both hit
        self.assertEqual(S._ident_cache_get("pos_tok", now + 9.9), "user_1")
        self.assertTrue(S._ttl_cache_get(S.IDENT_NEG_CACHE, "neg_tok", now + 29.9))

        # Exact expiry boundary (exp <= now): both miss and evict the expired entry
        self.assertIsNone(S._ident_cache_get("pos_tok", now + 10.0))
        self.assertNotIn("pos_tok", S.IDENT_CACHE)
        self.assertIsNone(S._ttl_cache_get(S.IDENT_NEG_CACHE, "neg_tok", now + 30.0))
        self.assertNotIn("neg_tok", S.IDENT_NEG_CACHE)

    def test_token_caches_lru_eviction_and_expired_sweep(self):
        S.IDENT_CACHE_MAX = 2
        S.IDENT_NEG_CACHE_MAX = 2
        S.IDENT_NEG_TTL = 30
        now = 2000.0

        # Positive cache: move_to_end on get keeps 'a' over 'b'
        S._ident_cache_put("a", "ua", now + 100, now)
        S._ident_cache_put("b", "ub", now + 100, now)
        self.assertEqual(S._ident_cache_get("a", now + 1), "ua")
        S._ident_cache_put("c", "uc", now + 100, now + 1)
        self.assertEqual(list(S.IDENT_CACHE.keys()), ["a", "c"])

        # Updating an existing key at capacity does not evict the other live entry
        S._ident_cache_put("a", "ua_new", now + 200, now + 2)
        self.assertEqual(list(S.IDENT_CACHE.keys()), ["c", "a"])
        self.assertEqual(S._ident_cache_get("a", now + 2), "ua_new")

        # Expired entry is swept before LRU eviction so a live entry is not displaced
        S._ident_cache_put("c", "uc_exp", now + 5, now + 2)
        S._ident_cache_put("d", "ud", now + 200, now + 5)
        self.assertEqual(list(S.IDENT_CACHE.keys()), ["a", "d"])

        # Negative cache: move_to_end on hit keeps 'na' over 'nb'
        S._neg_cache_put("na", now)
        S._neg_cache_put("nb", now)
        self.assertTrue(S._ttl_cache_get(S.IDENT_NEG_CACHE, "na", now + 1))
        S._neg_cache_put("nc", now + 1)
        self.assertEqual(list(S.IDENT_NEG_CACHE.keys()), ["na", "nc"])

        # Updating an existing negative key at capacity does not evict the other entry
        S._neg_cache_put("na", now + 5)
        self.assertEqual(list(S.IDENT_NEG_CACHE.keys()), ["nc", "na"])

        # Touch 'nc' so live 'na' (expires at now + 35) is LRU while 'nc' (expires at now + 31) is MRU
        self.assertTrue(S._ttl_cache_get(S.IDENT_NEG_CACHE, "nc", now + 6))
        self.assertEqual(list(S.IDENT_NEG_CACHE.keys()), ["na", "nc"])
        S._neg_cache_put("nd", now + 31)
        self.assertEqual(list(S.IDENT_NEG_CACHE.keys()), ["na", "nd"])

    def test_prune_jobs_clears_expired_token_cache_entries(self):
        S.IDENT_NEG_TTL = 30
        now = time.time()
        S._ident_cache_put("pos_expired", "u_old", now - 1.0, now - 10.0)
        S._ident_cache_put("pos_live", "u_live", now + 300.0, now)
        S._neg_cache_put("neg_expired", now - 31.0)
        S._neg_cache_put("neg_live", now)

        S.prune_jobs()

        self.assertNotIn("pos_expired", S.IDENT_CACHE)
        self.assertIn("pos_live", S.IDENT_CACHE)
        self.assertNotIn("neg_expired", S.IDENT_NEG_CACHE)
        self.assertIn("neg_live", S.IDENT_NEG_CACHE)

    def test_concurrency_cap_and_rate_limit_under_unauthenticated_burst(self):
        # Prime a valid cached user and job before the burst
        valid_token = tok("legit")
        user_key = S.identify(valid_token)
        S.JOBS["validjob01"] = {"id": "validjob01", "status": "queued", "created": time.time(), "_user": user_key}

        SlowTokenInfo.delay = 1.5
        SlowTokenInfo.tokeninfo_calls = 0
        SlowTokenInfo.peak_in_flight = 0
        S.TOKENINFO_SEM = threading.Semaphore(4)
        S.TOKENINFO_WAIT = 0.25
        S.IP_LIMITER = S.IPRateLimiter(burst=8, rate=0.5, max_entries=1024)

        def send_invalid(idx):
            token = f"invalid-token-canary-{idx:04d}"
            return self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {token}"}, timeout=10.0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=20) as pool:
            futs = [pool.submit(send_invalid, i) for i in range(1, 21)]
            # Wait briefly so the semaphore is saturated, then verify /health and cached valid-token responsiveness
            time.sleep(0.2)
            t0 = time.monotonic()
            h_code, _, h_body = self._request("GET", "/health", timeout=2.0)
            j_code, _, j_body = self._request("GET", "/jobs/validjob01", {"Authorization": f"Bearer {valid_token}"}, timeout=2.0)
            elapsed = time.monotonic() - t0
            results = [f.result() for f in futs]

        self.assertEqual(h_code, 200)
        self.assertTrue(h_body.get("ok"))
        self.assertEqual(j_code, 200)
        self.assertEqual(j_body.get("status"), "queued")
        self.assertLess(elapsed, 1.0)

        codes = [r[0] for r in results]
        self.assertLessEqual(SlowTokenInfo.peak_in_flight, 4)
        self.assertIn(429, codes)
        self.assertIn(503, codes)
        for code, headers, _ in results:
            if code in (429, 503):
                self.assertIn("Retry-After", headers)
        # Privacy: no raw tokens or client IPs in logs
        dumped = json.dumps(self.logs)
        self.assertNotIn("invalid-token-canary-", dumped)
        self.assertNotIn("127.0.0.1", dumped)

    def test_distinct_xff_ips_trigger_tokeninfo_semaphore_503(self):
        SlowTokenInfo.delay = 1.0
        S.TOKENINFO_SEM = threading.Semaphore(3)
        S.TOKENINFO_WAIT = 0.2

        def send_from_ip(idx):
            token = f"invalid-token-unique-{idx:04d}"
            return self._request("GET", "/jobs/testjob01", {
                "Authorization": f"Bearer {token}",
                "X-Forwarded-For": f"203.0.113.{idx}",
            }, timeout=10.0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(send_from_ip, range(1, 11)))

        codes = [r[0] for r in results]
        self.assertLessEqual(SlowTokenInfo.peak_in_flight, 3)
        self.assertGreaterEqual(codes.count(503), 1)
        for code, headers, _ in results:
            if code == 503:
                self.assertIn("Retry-After", headers)

    def test_same_token_cold_burst_coalesces_into_single_upstream_check(self):
        SlowTokenInfo.delay = 0.6
        S.TOKENINFO_SEM = threading.Semaphore(4)
        S.TOKENINFO_WAIT = 0.5
        cold_token = tok("burstuser")
        expected_user = hmac.new(S.KEY_SALT, b"perm_burstuser", "sha256").hexdigest()[:16]
        S.JOBS["burstjob01"] = {"id": "burstjob01", "status": "queued", "created": time.time(), "_user": expected_user}

        barrier = threading.Barrier(10)

        def send(_):
            barrier.wait()
            return self._request("GET", "/jobs/burstjob01", {"Authorization": f"Bearer {cold_token}"}, timeout=10.0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(send, range(10)))

        codes = [r[0] for r in results]
        self.assertEqual(codes, [200] * 10)
        self.assertTrue(all(r[2].get("status") == "queued" for r in results))
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 1)
        self.assertEqual(SlowTokenInfo.about_calls, 1)
        self.assertEqual(S.IDENT_INFLIGHT, {})
        dumped = json.dumps(self.logs)
        self.assertNotIn(cold_token, dumped)

    def test_same_token_invalid_burst_coalesces_to_single_upstream_and_401(self):
        SlowTokenInfo.delay = 0.3
        S.TOKENINFO_SEM = threading.Semaphore(4)
        S.TOKENINFO_WAIT = 0.2
        bad_token = "invalid-token-coalesce-0001"

        barrier = threading.Barrier(10)

        def send(_):
            barrier.wait()
            return self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {bad_token}"}, timeout=10.0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(send, range(10)))

        self.assertEqual([r[0] for r in results], [401] * 10)
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 1)
        self.assertEqual(SlowTokenInfo.about_calls, 0)
        self.assertEqual(S.IDENT_INFLIGHT, {})

        # Negative cache must serve subsequent requests without hitting tokeninfo again
        S.IP_LIMITER = S.IPRateLimiter(burst=10, rate=0.5, max_entries=4096)
        code_after, _, _ = self._request("GET", "/jobs/testjob01", {"Authorization": f"Bearer {bad_token}"})
        self.assertEqual(code_after, 401)
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 1)

    def test_same_token_transient_503_burst_coalesces_without_negative_caching(self):
        SlowTokenInfo.delay = 0.3
        SlowTokenInfo.fail_mode = "503"
        S.TOKENINFO_SEM = threading.Semaphore(4)
        S.TOKENINFO_WAIT = 0.2
        S.IP_LIMITER = S.IPRateLimiter(burst=20, rate=0.5, max_entries=4096)
        valid_token = tok("transientuser")
        expected_user = hmac.new(S.KEY_SALT, b"perm_transientuser", "sha256").hexdigest()[:16]
        S.JOBS["transjob01"] = {"id": "transjob01", "status": "queued", "created": time.time(), "_user": expected_user}

        barrier = threading.Barrier(10)

        def send(_):
            barrier.wait()
            return self._request("GET", "/jobs/transjob01", {"Authorization": f"Bearer {valid_token}"}, timeout=10.0)

        with concurrent.futures.ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(send, range(10)))

        self.assertEqual([r[0] for r in results], [503] * 10)
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 1)
        self.assertEqual(SlowTokenInfo.about_calls, 0)
        self.assertEqual(S.IDENT_INFLIGHT, {})

        # Transient 503 must not be negatively cached; a clean retry must succeed
        SlowTokenInfo.fail_mode = None
        SlowTokenInfo.delay = 0.0
        code_retry, _, body_retry = self._request("GET", "/jobs/transjob01", {"Authorization": f"Bearer {valid_token}"})
        self.assertEqual(code_retry, 200)
        self.assertEqual(body_retry.get("status"), "queued")
        self.assertEqual(SlowTokenInfo.tokeninfo_calls, 2)
        self.assertEqual(SlowTokenInfo.about_calls, 1)

    def test_inflight_unexpected_exception_cleans_up_without_deadlock(self):
        started = threading.Event()
        release = threading.Event()
        orig_upstream = S._identify_upstream

        def boom(token, h):
            started.set()
            release.wait(timeout=5.0)
            raise RuntimeError("unexpected upstream failure")

        S._identify_upstream = boom
        try:
            token = tok("boomuser")
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                leader_fut = pool.submit(S.identify, token)
                self.assertTrue(started.wait(timeout=5.0))
                waiter_fut = pool.submit(S.identify, token)
                # Give waiter a moment to attach to the in-flight event
                time.sleep(0.05)
                release.set()
                with self.assertRaises(RuntimeError):
                    leader_fut.result(timeout=5.0)
                with self.assertRaises(S.AuthError) as ctx:
                    waiter_fut.result(timeout=5.0)
                self.assertEqual(ctx.exception.http, 503)
            self.assertEqual(S.IDENT_INFLIGHT, {})
        finally:
            S._identify_upstream = orig_upstream

    def test_bounded_http_server_caps_workers_and_sets_socket_timeout(self):
        seen_timeouts = []
        active = 0
        peak = 0
        lock = threading.Lock()

        class ProbeHandler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_GET(self):
                nonlocal active, peak
                with lock:
                    seen_timeouts.append(self.connection.gettimeout())
                    active += 1
                    peak = max(peak, active)
                try:
                    time.sleep(0.15)
                    self.send_response(200)
                    self.send_header("Content-Length", "2")
                    self.end_headers()
                    self.wfile.write(b"ok")
                finally:
                    with lock:
                        active -= 1

        srv = S.BoundedHTTPServer(("127.0.0.1", 0), ProbeHandler, max_workers=3, socket_timeout=7.5)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            def hit(_):
                conn = http.client.HTTPConnection("127.0.0.1", srv.server_port, timeout=5.0)
                try:
                    conn.request("GET", "/")
                    resp = conn.getresponse()
                    resp.read()
                    return resp.status
                finally:
                    conn.close()

            with concurrent.futures.ThreadPoolExecutor(max_workers=9) as pool:
                statuses = list(pool.map(hit, range(9)))
        finally:
            srv.shutdown()
            srv.server_close()

        self.assertEqual(statuses, [200] * 9)
        self.assertLessEqual(peak, 3)
        self.assertTrue(all(t == 7.5 for t in seen_timeouts))

    def test_get_job_404_releases_jobs_lock_before_writing_response(self):
        ana = tok("ana_404")
        bia = tok("bia_404")
        bia_key = S.identify(bia)
        now = time.time()
        with S.JOBS_LOCK:
            S.JOBS["other_user_job"] = {
                "id": "other_user_job",
                "status": "queued",
                "created": now,
                "action": "replace",
                "_user": bia_key,
            }

        orig_send = S.Handler._send
        try:
            for path in ("/jobs/missing_job_01", "/jobs/other_user_job"):
                with self.subTest(path=path):
                    stalled = threading.Event()
                    release = threading.Event()
                    lock_held = [None]

                    def stalled_send(handler, code, body=b"", ctype="application/json", extra=None,
                                     _stalled=stalled, _release=release, _lock_held=lock_held):
                        if code == 404:
                            acquired = S.JOBS_LOCK.acquire(blocking=False)
                            _lock_held[0] = not acquired
                            if acquired:
                                S.JOBS_LOCK.release()
                            _stalled.set()
                            _release.wait(timeout=5.0)
                        return orig_send(handler, code, body, ctype, extra)

                    S.Handler._send = stalled_send
                    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                        fut = pool.submit(
                            self._request,
                            "GET",
                            path,
                            {"Authorization": "Bearer " + ana},
                        )
                        self.assertTrue(stalled.wait(timeout=5.0))
                        t0 = time.monotonic()
                        h_status, _, h_body = self._request("GET", "/health", timeout=2.0)
                        health_elapsed = time.monotonic() - t0
                        release.set()
                        status, _, body = fut.result(timeout=5.0)

                    self.assertFalse(lock_held[0])
                    self.assertEqual(h_status, 200)
                    self.assertTrue(h_body.get("ok"))
                    self.assertLess(health_elapsed, 0.25)
                    self.assertEqual(status, 404)
                    self.assertEqual(body, {"error": "unknown or expired job", "error_code": "job_not_found"})
        finally:
            S.Handler._send = orig_send
            with S.JOBS_LOCK:
                S.JOBS.clear()

    def test_post_job_503_queue_full_releases_jobs_lock_before_writing_response(self):
        ana = tok("ana_503")
        orig_send = S.Handler._send
        orig_langs = S.INSTALLED_LANGS
        orig_queue = S.QUEUE
        stalled = threading.Event()
        release = threading.Event()
        lock_held = [None]

        def stalled_send(handler, code, body=b"", ctype="application/json", extra=None):
            if code == 503:
                acquired = S.JOBS_LOCK.acquire(blocking=False)
                lock_held[0] = not acquired
                if acquired:
                    S.JOBS_LOCK.release()
                stalled.set()
                release.wait(timeout=5.0)
            return orig_send(handler, code, body, ctype, extra)

        try:
            S.INSTALLED_LANGS = ("por", "eng")
            S.QUEUE = S.queue.Queue(maxsize=1)
            S.QUEUE.put_nowait({"id": "existing_q_job"})
            S.Handler._send = stalled_send

            payload = json.dumps({"fileId": "ARQUIVO_503_STALL"}).encode()
            headers = {
                "Authorization": "Bearer " + ana,
                "Content-Type": "application/json",
                "Content-Length": str(len(payload)),
            }
            with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
                fut = pool.submit(self._request, "POST", "/jobs", headers, 10.0, payload)
                self.assertTrue(stalled.wait(timeout=5.0))
                t0 = time.monotonic()
                h_status, _, h_body = self._request("GET", "/health", timeout=2.0)
                health_elapsed = time.monotonic() - t0
                release.set()
                status, resp_headers, body = fut.result(timeout=5.0)

            self.assertFalse(lock_held[0])
            self.assertEqual(h_status, 200)
            self.assertTrue(h_body.get("ok"))
            self.assertLess(health_elapsed, 0.25)
            self.assertEqual(status, 503)
            self.assertEqual(resp_headers.get("Retry-After"), "60")
            self.assertEqual(body, {"error": "queue is full, try again shortly", "error_code": "queue_full"})
            with S.JOBS_LOCK:
                self.assertEqual(S.JOBS, {})
        finally:
            S.Handler._send = orig_send
            S.INSTALLED_LANGS = orig_langs
            S.QUEUE = orig_queue
            with S.JOBS_LOCK:
                S.JOBS.clear()


class StreamingIO(unittest.TestCase):
    """Tests streaming multipart uploads, MD5 hashing, /process responses, and bounded heap memory (no OCR tools needed)."""

    def setUp(self):
        self._orig = (S.DRIVE_UPLOAD, S.TOKEN, S.log, S.ocr_pdf)
        self.tmp = tempfile.mkdtemp()

    def tearDown(self):
        S.DRIVE_UPLOAD, S.TOKEN, S.log, S.ocr_pdf = self._orig
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _start_server(self, handler_cls):
        srv = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        return srv

    def test_multipart_framing_is_byte_identical_with_exact_content_length(self):
        captured = []

        class CaptureDrive(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _capture(self, resp_obj):
                cl = self.headers.get("Content-Length")
                te = self.headers.get("Transfer-Encoding")
                ct = self.headers.get("Content-Type")
                raw = self.rfile.read(int(cl))
                captured.append((self.command, cl, te, ct, raw))
                body = json.dumps(resp_obj).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                self._capture({"id": "created_00000001", "parents": ["P1"]})

            def do_PATCH(self):
                self._capture({"id": "FILE_0001", "headRevisionId": "rev2", "md5Checksum": "deadbeef"})

        srv = self._start_server(CaptureDrive)
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{srv.server_port}/upload/drive/v3"

        for label, payload in (("multi_chunk", b"%PDF-1.4\n" + (b"0123456789abcdef" * 13000) + b"\n%%EOF"), ("empty", b"")):
            pdf_path = os.path.join(self.tmp, f"{label}.pdf")
            with open(pdf_path, "wb") as f:
                f.write(payload)

            captured.clear()
            up_resp, up_size = S.drive_upload("Doc.pdf", ["P1"], pdf_path, "tok_test")
            self.assertEqual(up_resp, {"id": "created_00000001", "parents": ["P1"]})
            self.assertEqual(up_size, len(payload))
            method, cl, te, ct, raw = captured[-1]
            self.assertEqual(method, "POST")
            self.assertIsNone(te)
            self.assertEqual(cl, str(len(raw)))
            boundary = re.search(r"boundary=([0-9a-f]{32})$", ct).group(1).encode()
            expected_meta = json.dumps({"name": "Doc.pdf", "parents": ["P1"], "mimeType": "application/pdf"}).encode()
            expected_body = (b"--" + boundary + b"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + expected_meta
                             + b"\r\n--" + boundary + b"\r\nContent-Type: application/pdf\r\n\r\n" + payload
                             + b"\r\n--" + boundary + b"--")
            self.assertEqual(raw, expected_body, label)

            captured.clear()
            props = {"ocrPrevRev": "rev1", "ocrMd5": "abc", "ocrAt": "2026-01-01"}
            rep_resp, rep_size = S.drive_replace("FILE_0001", pdf_path, "tok_test", props)
            self.assertEqual(rep_resp, {"id": "FILE_0001", "headRevisionId": "rev2", "md5Checksum": "deadbeef"})
            self.assertEqual(rep_size, len(payload))
            method, cl, te, ct, raw = captured[-1]
            self.assertEqual(method, "PATCH")
            self.assertIsNone(te)
            self.assertEqual(cl, str(len(raw)))
            boundary = re.search(r"boundary=([0-9a-f]{32})$", ct).group(1).encode()
            expected_meta = json.dumps({"appProperties": props}).encode()
            expected_body = (b"--" + boundary + b"\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + expected_meta
                             + b"\r\n--" + boundary + b"\r\nContent-Type: application/pdf\r\n\r\n" + payload
                             + b"\r\n--" + boundary + b"--")
            self.assertEqual(raw, expected_body, label)

    def test_file_md5_matches_hashlib_and_handles_empty_file(self):
        for name, data in (("empty.pdf", b""), ("multi.pdf", b"%PDF-1.4\n" + os.urandom(200_000))):
            p = os.path.join(self.tmp, name)
            with open(p, "wb") as f:
                f.write(data)
            self.assertEqual(S._file_md5(p), hashlib.md5(data).hexdigest())

    def test_process_streams_response_with_exact_headers_body_and_log(self):
        payload = b"%PDF-1.4\n" + (b"XYZ" * 70_000) + b"\n%%EOF\n"
        out_path = os.path.join(self.tmp, "streamed_out.pdf")
        with open(out_path, "wb") as f:
            f.write(payload)

        logs = []
        S.TOKEN = SERVICE_TOKEN
        S.log = lambda **kw: logs.append(kw)
        S.ocr_pdf = lambda src, work, langs, dpi, psm=None: (out_path, 3, [{"render_s": 0.1, "ocr_s": 0.25}], "overlay", 1)
        app = self._start_server(S.Handler)

        req = urllib.request.Request(
            f"http://127.0.0.1:{app.server_port}/process",
            data=b"%PDF-1.4\ninput\n%%EOF\n",
            method="POST",
            headers={"Authorization": "Bearer " + SERVICE_TOKEN},
        )
        with urllib.request.urlopen(req, timeout=20) as r:
            self.assertEqual(r.status, 200)
            self.assertEqual(r.headers.get("Content-Type"), "application/pdf")
            self.assertEqual(r.headers.get("Content-Length"), str(len(payload)))
            self.assertIsNone(r.headers.get("Transfer-Encoding"))
            self.assertEqual(r.headers.get("X-OCR-Pages"), "3")
            self.assertIsNotNone(r.headers.get("X-OCR-Seconds"))
            got = r.read()
        with S.OCR_LOCK:
            pass
        self.assertEqual(got, payload)
        ok_logs = [l for l in logs if l.get("ev") == "ok"]
        self.assertEqual(len(ok_logs), 1)
        self.assertEqual(ok_logs[0]["bytes_out"], len(payload))
        self.assertEqual(ok_logs[0]["pages"], 3)

    def test_streaming_memory_stays_bounded_under_1_mib(self):
        class DiscardDrive(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _drain(self):
                rem = int(self.headers.get("Content-Length", "0"))
                while rem > 0:
                    chunk = self.rfile.read(min(65536, rem))
                    if not chunk:
                        break
                    rem -= len(chunk)

            def do_PATCH(self):
                self._drain()
                body = b'{"id":"FILE_0001","headRevisionId":"rev2","md5Checksum":"abc"}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                self._drain()
                body = b'{"id":"created_00000001","parents":["P1"]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        drive_srv = self._start_server(DiscardDrive)
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{drive_srv.server_port}/upload/drive/v3"

        # 6 MiB payload: well above the 1 MiB ceiling so any full-file read or 3x concat fails immediately.
        big_path = os.path.join(self.tmp, "big.pdf")
        block = b"%PDF-1.4\n" + b"B" * (1024 * 1024 - 9)
        with open(big_path, "wb") as f:
            for _ in range(6):
                f.write(block)

        S.TOKEN = SERVICE_TOKEN
        S.log = lambda **kw: None
        S.ocr_pdf = lambda src, work, langs, dpi, psm=None: (big_path, 1, [{"render_s": 0.0, "ocr_s": 0.0}], "overlay", 0)
        app = self._start_server(S.Handler)

        def call_process():
            req = urllib.request.Request(
                f"http://127.0.0.1:{app.server_port}/process",
                data=b"%PDF-1.4\n%%EOF\n",
                method="POST",
                headers={"Authorization": "Bearer " + SERVICE_TOKEN},
            )
            received = 0
            with urllib.request.urlopen(req, timeout=30) as r:
                while chunk := r.read(65536):
                    received += len(chunk)
            with S.OCR_LOCK:
                pass
            self.assertEqual(received, 6 * 1024 * 1024)

        limit = 1024 * 1024  # 1 MiB
        for label, fn in (
            ("drive_replace", lambda: S.drive_replace("FILE_0001", big_path, "tok", {"ocrMd5": "x"})),
            ("drive_upload", lambda: S.drive_upload("big.pdf", ["P1"], big_path, "tok")),
            ("file_md5", lambda: S._file_md5(big_path)),
            ("process_response", call_process),
        ):
            tracemalloc.start()
            try:
                fn()
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
            self.assertLess(peak, limit, f"{label} peak heap {peak / (1024 * 1024):.2f} MiB exceeded 1 MiB")

    def test_upload_error_and_timeout_paths_raise_expected_job_error_without_fd_leak(self):
        status_map = {"status": 500, "delay": 0.0}

        class FailingDrive(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _handle(self):
                if status_map["delay"]:
                    time.sleep(status_map["delay"])
                    return
                rem = int(self.headers.get("Content-Length", "0"))
                while rem > 0:
                    chunk = self.rfile.read(min(65536, rem))
                    if not chunk:
                        break
                    rem -= len(chunk)
                self.send_response(status_map["status"])
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            do_POST = _handle
            do_PATCH = _handle

        srv = self._start_server(FailingDrive)
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{srv.server_port}/upload/drive/v3"

        pdf_path = os.path.join(self.tmp, "err.pdf")
        with open(pdf_path, "wb") as f:
            f.write(b"%PDF-1.4\n" + b"E" * 150_000)

        opened_handles = []
        real_open = open

        def tracked_open(file, *args, **kwargs):
            fh = real_open(file, *args, **kwargs)
            if os.path.abspath(str(file)) == os.path.abspath(pdf_path):
                opened_handles.append(fh)
            return fh

        orig_open = S.open if hasattr(S, "open") else None
        S.open = tracked_open
        try:
            for http_code, expected_err in ((401, "drive_auth"), (403, "drive_forbidden"), (404, "drive_not_found"), (500, "drive_error")):
                status_map["status"], status_map["delay"] = http_code, 0.0
                with self.assertRaises(S.JobError) as ctx:
                    S.drive_replace("FILE_0001", pdf_path, "tok", {"ocrMd5": "x"})
                self.assertEqual(ctx.exception.code, expected_err)
                self.assertTrue(opened_handles and all(h.closed for h in opened_handles), f"leaked handle on HTTP {http_code}")

            # Socket timeout during upload
            status_map["delay"] = 0.6
            orig_drive = S._drive

            def fast_timeout_drive(url, token, *, method="GET", data=None, headers=None, timeout=120):
                return orig_drive(url, token, method=method, data=data, headers=headers, timeout=0.15)

            S._drive = fast_timeout_drive
            try:
                with self.assertRaises(S.JobError) as ctx:
                    S.drive_upload("err.pdf", ["P1"], pdf_path, "tok")
                self.assertEqual(ctx.exception.code, "drive_unreachable")
                self.assertTrue(opened_handles and all(h.closed for h in opened_handles), "leaked handle on upload timeout")
            finally:
                S._drive = orig_drive
        finally:
            if orig_open is None:
                delattr(S, "open")
            else:
                S.open = orig_open


class DriveMultipartTests(unittest.TestCase):
    """Direct tests for drive_upload and drive_replace without requiring OCR binaries."""

    @classmethod
    def setUpClass(cls):
        cls.google = ThreadingHTTPServer(("127.0.0.1", 0), FakeGoogle)
        threading.Thread(target=cls.google.serve_forever, daemon=True).start()
        cls.old_drive_upload = S.DRIVE_UPLOAD
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{cls.google.server_port}/upload/drive/v3"
        cls.tmp = tempfile.mkdtemp()

    @classmethod
    def tearDownClass(cls):
        S.DRIVE_UPLOAD = cls.old_drive_upload
        cls.google.shutdown()
        cls.google.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        FakeGoogle.files = {}
        FakeGoogle.uploads = []
        FakeGoogle.multipart_requests = []
        FakeGoogle.next_status = None
        FakeGoogle.gate = None
        FakeGoogle.after_download = None

    def tearDown(self):
        FakeGoogle.next_status = None

    def _write_pdf(self, name, data):
        path = os.path.join(self.tmp, name)
        with open(path, "wb") as f:
            f.write(data)
        return path

    def _add_file(self, fid, data=b"%PDF-1.4\norig\n", props=None, **meta):
        m = {"id": fid, "name": "Doc.pdf", "mimeType": "application/pdf", "parents": ["FOLDER_1"], "size": str(len(data))}
        m.update(meta)
        FakeGoogle.files[fid] = {
            "meta": m,
            "data": data,
            "revisions": {"rev1": data},
            "head": "rev1",
            "pinned": set(),
            "props": dict(props or {}),
        }

    def test_drive_upload_multipart_round_trip(self):
        payload = b"%PDF-1.4\r\nstream\r\n\r\n\x00\xff\xfe\r\nendstream\r\n%%EOF"
        path = self._write_pdf("upload.pdf", payload)
        t = tok("ana")
        res, size = S.drive_upload("Relatorio (flatten).pdf", ["FOLDER_1"], path, t)
        self.assertEqual(size, len(payload))
        self.assertEqual(res["parents"], ["FOLDER_1"])
        self.assertTrue(res["id"].startswith("created_"))
        self.assertEqual(len(FakeGoogle.multipart_requests), 1)
        method, ctype, req_path = FakeGoogle.multipart_requests[0]
        self.assertEqual(method, "POST")
        self.assertRegex(ctype, r"^multipart/related; boundary=[0-9a-f]{32}$")
        self.assertIn("uploadType=multipart", req_path)
        auth, meta, pdf = FakeGoogle.uploads[0]
        self.assertEqual(auth, "Bearer " + t)
        self.assertEqual(meta, {"name": "Relatorio (flatten).pdf", "parents": ["FOLDER_1"], "mimeType": "application/pdf"})
        self.assertEqual(pdf, payload)

    def test_drive_replace_multipart_round_trip_and_none_clears_properties(self):
        self._add_file("FILE_1", props={"ocrPrevRev": "rev1", "ocrMd5": "abc", "ocrAt": "2026-01-01"})
        payload = b"%PDF-1.4\r\nupdated\r\n\r\n\x00\x80\xff\r\n%%EOF"
        path = self._write_pdf("replace.pdf", payload)
        t = tok("ana")
        cleared = {"ocrPrevRev": None, "ocrMd5": None, "ocrAt": None, "keep": "yes"}
        res, size = S.drive_replace("FILE_1", path, t, cleared)
        self.assertEqual(size, len(payload))
        self.assertEqual(res["id"], "FILE_1")
        self.assertEqual(res["headRevisionId"], "rev2")
        self.assertEqual(res["md5Checksum"], hashlib.md5(payload).hexdigest())
        self.assertEqual(len(FakeGoogle.multipart_requests), 1)
        method, ctype, req_path = FakeGoogle.multipart_requests[0]
        self.assertEqual(method, "PATCH")
        self.assertRegex(ctype, r"^multipart/related; boundary=[0-9a-f]{32}$")
        self.assertIn("/upload/drive/v3/files/FILE_1?", req_path)
        auth, meta, pdf = FakeGoogle.uploads[0]
        self.assertEqual(auth, "Bearer " + t)
        self.assertEqual(meta, {"replaced": "FILE_1", "appProperties": cleared})
        self.assertEqual(pdf, payload)
        self.assertEqual(FakeGoogle.files["FILE_1"]["props"], {"keep": "yes"})

    def test_drive_upload_propagates_http_errors(self):
        path = self._write_pdf("err_up.pdf", b"%PDF-1.4\n")
        with self.assertRaises(S.JobError) as cm:
            S.drive_upload("a.pdf", ["FOLDER_1"], path, "bad-token")
        self.assertEqual(cm.exception.code, "drive_auth")

        for status, expected in ((403, "drive_forbidden"), (404, "drive_not_found")):
            FakeGoogle.next_status = status
            with self.assertRaises(S.JobError) as cm:
                S.drive_upload("a.pdf", ["FOLDER_1"], path, tok("ana"))
            self.assertEqual(cm.exception.code, expected)

    def test_drive_replace_propagates_http_errors(self):
        self._add_file("FILE_RO", _readonly=True)
        path = self._write_pdf("err_rep.pdf", b"%PDF-1.4\n")
        with self.assertRaises(S.JobError) as cm:
            S.drive_replace("FILE_RO", path, "bad-token", {"k": "v"})
        self.assertEqual(cm.exception.code, "drive_auth")

        with self.assertRaises(S.JobError) as cm:
            S.drive_replace("FILE_RO", path, tok("ana"), {"k": "v"})
        self.assertEqual(cm.exception.code, "drive_forbidden")

        with self.assertRaises(S.JobError) as cm:
            S.drive_replace("MISSING_FILE", path, tok("ana"), {"k": "v"})
        self.assertEqual(cm.exception.code, "drive_not_found")


class TokenInfoPostTest(_ServerHarnessTestCase):
    """Verifies that /tokeninfo receives OAuth tokens in a POST form body with no query string."""

    def test_tokeninfo_receives_post_form_body_and_empty_query_string(self):
        token = tok("ana+1=2&3")
        code, _ = call(self.base, "GET", "/jobs/testjob1", token=token)
        self.assertEqual(code, 404)  # authenticated successfully, job does not exist
        self.assertEqual(len(FakeGoogle.tokeninfo_requests), 1)
        rec = FakeGoogle.tokeninfo_requests[0]
        parsed = urlparse(rec["path"])
        self.assertEqual(rec["method"], "POST")
        self.assertEqual(parsed.path, "/tokeninfo")
        self.assertEqual(parsed.query, "")
        self.assertNotIn(token, parsed.query)
        self.assertEqual(rec["content_type"], "application/x-www-form-urlencoded")
        self.assertEqual(parse_qs(rec["body"]).get("access_token"), [token])

    def test_tokeninfo_error_and_unreachable_handling_unchanged(self):
        self.assertEqual(call(self.base, "GET", "/jobs/testjob1", token="ya29.invalid-token-format-xxxx")[0], 401)
        self.assertEqual(call(self.base, "GET", "/jobs/testjob1", token=tok("ana", aud="999-wrong.apps.googleusercontent.com"))[0], 401)
        self.assertEqual(call(self.base, "GET", "/jobs/testjob1", token=tok("ana", scope="https://www.googleapis.com/auth/drive.readonly"))[0], 401)
        old = S.TOKENINFO
        S.TOKENINFO = "http://127.0.0.1:9/tokeninfo"
        try:
            self.assertEqual(call(self.base, "GET", "/jobs/testjob1", token=tok("bia"))[0], 503)
        finally:
            S.TOKENINFO = old


class FindGutterTests(unittest.TestCase):
    @staticmethod
    def _buffer(w, h, col_ink):
        """Builds a grayscale pixel buffer of size w*h where column x has col_ink[x] fraction of dark pixels."""
        dark_rows = [round(f * h) for f in col_ink]
        rows = [bytes(0 if y < dark_rows[x] else 255 for x in range(w)) for y in range(h)]
        return b"".join(rows)

    def test_quiet_gap_selects_widest_valid_gap(self):
        w, h = 200, 100
        cols = [0.0] * w
        for x in range(10, 72):
            cols[x] = 0.20
        # Narrow gap at [72, 82), text bridge at [82, 96), wider gap at [96, 124)
        for x in range(82, 96):
            cols[x] = 0.20
        for x in range(124, 190):
            cols[x] = 0.20
        cut = S.find_gutter(w, h, self._buffer(w, h, cols))
        self.assertIsNotNone(cut)
        self.assertAlmostEqual(cut, 110 / w, delta=0.02)

    def test_trailing_quiet_run_at_w_is_rejected_as_edge_touching(self):
        w, h = 200, 100
        cols = [0.0] * w
        for x in range(20, 90):
            cols[x] = 0.20
        # Trailing quiet run from ~90 to w (200) overlaps [lo, hi] but touches the right edge (r[1] == w)
        self.assertIsNone(S.find_gutter(w, h, self._buffer(w, h, cols)))

    def test_trailing_dark_run_at_w_is_rejected(self):
        w, h = 200, 100
        cols = [0.0] * w
        for x in range(20, 90):
            cols[x] = 0.20
        # Trailing dark band from 120 to w (200) is flushed at x == w and rejected by b + flank < w
        for x in range(120, w):
            cols[x] = 0.80
        cut = S.find_gutter(w, h, self._buffer(w, h, cols))
        # Dark band at [120, 200) is rejected, so the interior quiet gap [90, 120) is chosen instead
        self.assertIsNotNone(cut)
        self.assertAlmostEqual(cut, 105 / w, delta=0.02)

    def test_leading_edge_touching_quiet_gap_is_rejected(self):
        w, h = 200, 100
        cols = [0.0] * w
        # Leading quiet run from 0 to ~110 overlaps [lo, hi] but touches the left edge (r[0] == 0)
        for x in range(110, 180):
            cols[x] = 0.20
        self.assertIsNone(S.find_gutter(w, h, self._buffer(w, h, cols)))

    def test_dark_band_takes_precedence_over_wider_quiet_gap(self):
        w, h = 200, 100
        cols = [0.0] * w
        for x in range(10, 70):
            cols[x] = 0.20
        # Dark shadow band at [84, 90) with light flanks on both sides, next to a wider quiet gap [90, 130)
        for x in range(84, 90):
            cols[x] = 0.80
        for x in range(130, 190):
            cols[x] = 0.20
        cut = S.find_gutter(w, h, self._buffer(w, h, cols))
        self.assertIsNotNone(cut)
        self.assertAlmostEqual(cut, (84 + 90) / 2 / w, delta=1e-9)


class RevisionValidationTest(_ServerHarnessTestCase):
    """Regression tests for revision ID validation and Drive URL path encoding (no external OCR binaries needed)."""

    START_WORKER = True
    USE_TEMP_DIR = True
    DEFAULT_FILE_NAME = "Doc.pdf"
    DEFAULT_FILE_PARENTS = ("FOLDER_1",)

    SHARED_PDF = b"%PDF-1.4\n%shared ocr pdf\n"
    ORIG_PDF = b"%PDF-1.4\n%original pdf\n"
    CANARY_PDF = b"%PDF-1.4\n%secret canary pdf\n"

    def test_revert_rejects_traversal_and_malformed_revision_ids(self):
        malicious_revs = (
            "../../canaryTargetFileId123",
            "../canaryTargetFileId123",
            ".",
            "..",
            "rev1/extra",
            "rev1\\extra",
            "rev1?alt=media",
            "rev1#frag",
            "rev1%2f..",
            "rev1\n",
        )
        shared_md5 = hashlib.md5(self.SHARED_PDF).hexdigest()
        t = tok("ana")
        for bad_rev in malicious_revs:
            with self.subTest(bad_rev=bad_rev):
                FakeGoogle.files.clear()
                FakeGoogle.uploads.clear()
                FakeGoogle.pins.clear()
                FakeGoogle.requests.clear()
                self.add("canaryTargetFileId123", self.CANARY_PDF)
                self.add("sharedFileId123456", self.SHARED_PDF, head="rev2",
                         revisions={"rev1": self.ORIG_PDF, "rev2": self.SHARED_PDF},
                         props={"ocrPrevRev": bad_rev, "ocrMd5": shared_md5})
                code, r = call(self.base, "POST", "/jobs", {"fileId": "sharedFileId123456", "action": "revert"}, token=t)
                self.assertEqual(code, 202)
                st = self.wait(r["jobId"], t)
                self.assertEqual((st["status"], st["error"]), ("error", "revision_unavailable"))
                for method, raw_path in FakeGoogle.requests:
                    norm = posixpath.normpath(urlparse(raw_path).path)
                    self.assertNotEqual(norm, "/drive/v3/files/canaryTargetFileId123")
                    if method in ("GET", "PATCH"):
                        self.assertNotIn("/revisions/", raw_path)
                self.assertEqual(FakeGoogle.uploads, [])
                self.assertEqual(FakeGoogle.files["sharedFileId123456"]["data"], self.SHARED_PDF)

    def test_revert_accepts_valid_drive_revision_ids(self):
        shared_md5 = hashlib.md5(self.SHARED_PDF).hexdigest()
        t = tok("ana")
        for rev_id in ("1", "42", "0B_abc-123", "rev2"):
            with self.subTest(rev_id=rev_id):
                FakeGoogle.files.clear()
                FakeGoogle.uploads.clear()
                FakeGoogle.pins.clear()
                FakeGoogle.requests.clear()
                self.add("sharedFileId123456", self.SHARED_PDF, head="head1",
                         revisions={rev_id: self.ORIG_PDF, "head1": self.SHARED_PDF},
                         props={"ocrPrevRev": rev_id, "ocrMd5": shared_md5})
                FakeGoogle.files["sharedFileId123456"]["pinned"].add(rev_id)
                code, r = call(self.base, "POST", "/jobs", {"fileId": "sharedFileId123456", "action": "revert"}, token=t)
                self.assertEqual(code, 202)
                st = self.wait(r["jobId"], t)
                self.assertEqual((st["status"], st["action"]), ("done", "revert"), st)
                self.assertEqual(FakeGoogle.files["sharedFileId123456"]["data"], self.ORIG_PDF)
                self.assertEqual(FakeGoogle.files["sharedFileId123456"]["props"], {})
                self.assertEqual(FakeGoogle.files["sharedFileId123456"]["pinned"], set())

    def test_replace_skips_unpinning_malformed_old_prev_revision(self):
        self.add("canaryTargetFileId123", self.CANARY_PDF)
        self.add("sharedFileId123456", self.ORIG_PDF, head="rev1",
                 revisions={"rev1": self.ORIG_PDF},
                 props={"ocrPrevRev": "../../canaryTargetFileId123"})
        old_ocr_pdf = S.ocr_pdf

        def fake_ocr_pdf(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as f:
                f.write(self.SHARED_PDF)
            return out, 1, [], "overlay", 0

        S.ocr_pdf = fake_ocr_pdf
        try:
            t = tok("ana")
            code, r = call(self.base, "POST", "/jobs", {"fileId": "sharedFileId123456", "action": "replace"}, token=t)
            self.assertEqual(code, 202)
            st = self.wait(r["jobId"], t)
        finally:
            S.ocr_pdf = old_ocr_pdf
        self.assertEqual(st["status"], "done", st)
        self.assertEqual(FakeGoogle.pins, [("rev1", True)])
        for _, raw_path in FakeGoogle.requests:
            norm = posixpath.normpath(urlparse(raw_path).path)
            self.assertNotEqual(norm, "/drive/v3/files/canaryTargetFileId123")
            self.assertNotIn("canaryTargetFileId123", raw_path)

    def test_drive_helpers_reject_invalid_revision_ids_directly(self):
        t = tok("ana")
        dest = os.path.join(self.tmp, "dl.pdf")
        for bad_rev in ("../../canaryTargetFileId123", ".", "..", "", "rev1/foo", "rev1\\foo", "rev1?x=1", "rev1\n"):
            with self.assertRaises(S.JobError) as ctx:
                S.drive_download("sharedFileId123456", t, dest, revision=bad_rev)
            self.assertEqual(ctx.exception.code, "revision_unavailable")
            with self.assertRaises(S.JobError) as ctx:
                S.drive_revision_pin("sharedFileId123456", bad_rev, t, False)
            self.assertEqual(ctx.exception.code, "revision_unavailable")
        with self.assertRaises(S.JobError) as ctx:
            S.drive_revision_pin("sharedFileId123456", None, t, False)
        self.assertEqual(ctx.exception.code, "revision_unavailable")
        self.assertEqual(FakeGoogle.requests, [])

    def test_drive_urls_percent_encode_slashes_in_path_segments(self):
        t = tok("ana")
        pdf_path = os.path.join(self.tmp, "upload.pdf")
        with open(pdf_path, "wb") as f:
            f.write(self.ORIG_PDF)
        for fn in (
            lambda: S.drive_meta("dir/file123456", t),
            lambda: S.drive_download("dir/file123456", t, os.path.join(self.tmp, "out.pdf")),
            lambda: S.drive_download("dir/file123456", t, os.path.join(self.tmp, "out.pdf"), revision="rev1"),
            lambda: S.drive_replace("dir/file123456", pdf_path, t, {}),
            lambda: S.drive_revision_pin("dir/file123456", "rev1", t, True),
        ):
            FakeGoogle.requests.clear()
            with self.assertRaises(S.JobError) as ctx:
                fn()
            self.assertEqual(ctx.exception.code, "drive_not_found")
            self.assertEqual(len(FakeGoogle.requests), 1)
            raw_path = FakeGoogle.requests[0][1]
            self.assertIn("dir%2Ffile123456", raw_path)
            self.assertNotIn("dir/file123456", raw_path)


class LanguageSupport(unittest.TestCase):
    """Tests language discovery, /health languages, and lang validation without requiring external OCR binaries."""

    @classmethod
    def setUpClass(cls):
        cls.google = ThreadingHTTPServer(("127.0.0.1", 0), FakeGoogle)
        threading.Thread(target=cls.google.serve_forever, daemon=True).start()
        port = cls.google.server_port
        cls._saved = (S.TOKEN, S.ALLOWED_AUD, S.TOKENINFO, S.DRIVE_API, S.DRIVE_UPLOAD, S.INSTALLED_LANGS, S.log)
        S.TOKEN = SERVICE_TOKEN
        S.ALLOWED_AUD = {AUD}
        S.TOKENINFO = f"http://127.0.0.1:{port}/tokeninfo"
        S.DRIVE_API = f"http://127.0.0.1:{port}/drive/v3"
        S.DRIVE_UPLOAD = f"http://127.0.0.1:{port}/upload/drive/v3"
        S.log = lambda **kw: None
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.google.shutdown()
        cls.srv.shutdown()
        S.TOKEN, S.ALLOWED_AUD, S.TOKENINFO, S.DRIVE_API, S.DRIVE_UPLOAD, S.INSTALLED_LANGS, S.log = cls._saved

    def setUp(self):
        S.IDENT_CACHE.clear()
        S.INSTALLED_LANGS = ["ara", "eng", "heb", "por"]

    def test_installed_languages_parses_tesseract_output_and_excludes_osd(self):
        old_run = S.run
        try:
            S.run = lambda cmd, **kw: subprocess.CompletedProcess(
                cmd, 0, stdout='List of available languages in "/usr/share/tesseract-ocr/5/tessdata/" (5):\npor\neng\nosd\nara\nheb\n', stderr=""
            )
            self.assertEqual(S.installed_languages(), ["ara", "eng", "heb", "por"])
        finally:
            S.run = old_run

    def test_health_returns_cached_languages(self):
        code, body = call(self.base, "GET", "/health")
        self.assertEqual(code, 200)
        self.assertEqual(body["languages"], ["ara", "eng", "heb", "por"])
        self.assertNotIn("max_active_jobs", body)

    def test_post_job_accepts_installed_custom_lang_and_rejects_uninstalled(self):
        t = tok("lang_user")
        code, body = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_LANG_02", "lang": "ara+heb"}, token=t)
        self.assertEqual(code, 202, body)
        self.assertEqual(S.JOBS[body["jobId"]]["lang"], "ara+heb")
        # Drain the queued job so it doesn't interfere with other tests if a worker is running
        try:
            S.QUEUE.get_nowait()
            S.QUEUE.task_done()
        except Exception:
            pass
        code, body = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_LANG_02", "lang": "fra"}, token=t)
        self.assertEqual(code, 400, body)
        code, body = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_LANG_02", "lang": "por+fra"}, token=t)
        self.assertEqual(code, 400, body)


class StructuredErrorTests(_ServerHarnessTestCase):
    """Tests for structured error_details and privacy invariants (no external OCR binaries needed)."""

    START_WORKER = True
    EXTRA_SAVED_ATTRS = ("MAX_PAGES", "MAX_BYTES", "run")
    RESET_SAVED_ATTRS = ("MAX_PAGES", "MAX_BYTES", "run")
    DEFAULT_FILE_NAME = "Scan_livro.pdf"
    DEFAULT_FILE_DATA = b"%PDF-1.4\n%%EOF\n"
    DEFAULT_WAIT_TIMEOUT = 10

    def test_too_many_pages_returns_error_details_with_active_limit(self):
        self.add("FILE_PAGES_01")
        t = tok("ana")
        for limit, pages in ((60, 74), (100, 120)):
            S.MAX_PAGES = limit
            S.run = lambda cmd, _p=pages, **kw: subprocess.CompletedProcess(cmd, 0, stdout=f"Encrypted:      no\nPages:          {_p}\n", stderr="")
            code, body = self.submit(t, "FILE_PAGES_01")
            self.assertEqual(code, 202)
            st = self.wait(body["jobId"], t)
            self.assertEqual(st["status"], "error")
            self.assertEqual(st["error"], "too_many_pages")
            self.assertEqual(st["error_details"], {"pages": pages, "max_pages": limit})

    def test_too_large_via_metadata_and_download_returns_error_details(self):
        t = tok("ana")
        # 1) Metadata check in process_job
        S.MAX_BYTES = 50 * 1024 * 1024
        self.add("FILE_BIG_META_01", size=str(62 * 1024 * 1024))
        code, body = self.submit(t, "FILE_BIG_META_01")
        self.assertEqual(code, 202)
        st = self.wait(body["jobId"], t)
        self.assertEqual(st["status"], "error")
        self.assertEqual(st["error"], "too_large")
        self.assertEqual(st["error_details"], {"size_mb": 62.0, "max_mb": 50})

        # 2) Streaming download check in drive_download when metadata underreports size
        S.MAX_BYTES = 1 * 1024 * 1024
        big_data = b"%PDF-1.4\n" + (b"0" * (1536 * 1024))  # 1.5 MB
        self.add("FILE_BIG_DL_01", data=big_data, size="100")
        code, body = self.submit(t, "FILE_BIG_DL_01")
        self.assertEqual(code, 202)
        st = self.wait(body["jobId"], t)
        self.assertEqual(st["status"], "error")
        self.assertEqual(st["error"], "too_large")
        self.assertEqual(st["error_details"], {"size_mb": 1.5, "max_mb": 1})

    def test_structured_errors_and_logs_never_leak_pii_or_tokens(self):
        S.MAX_PAGES = 60
        S.run = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout="Encrypted:      no\nPages:          74\n", stderr="")
        self.add("SECRET_FILE_ID_999", name="Salario_Confidencial_Joao.pdf")
        t = tok("joao_silva")
        c1, r1 = self.submit(t, "SECRET_FILE_ID_999")
        self.assertEqual(c1, 202)
        st = self.wait(r1["jobId"], t)
        self.assertEqual(st["error"], "too_many_pages")

        combined = json.dumps(st) + json.dumps(self.logs)
        for secret in (t, "Salario_Confidencial_Joao", "SECRET_FILE_ID_999", "perm_joao_silva", "joao_silva"):
            self.assertNotIn(secret, combined)
        self.assertIsNone(S.JOBS[r1["jobId"]]["_token"])

    def test_non_detail_errors_omit_error_details(self):
        t = tok("ana")
        self.add("FILE_NOTPDF_01", mimeType="text/plain")
        st1 = self.wait(self.submit(t, "FILE_NOTPDF_01")[1]["jobId"], t)
        self.assertEqual((st1["status"], st1["error"]), ("error", "not_pdf"))
        self.assertNotIn("error_details", st1)

        self.add("FILE_NOPARENTS_01", parents=None)
        st2 = self.wait(self.submit(t, "FILE_NOPARENTS_01", action="flatten")[1]["jobId"], t)
        self.assertEqual((st2["status"], st2["error"]), ("error", "no_parents"))
        self.assertNotIn("error_details", st2)


class BatchStatusAndProgressTests(_ServerHarnessTestCase):
    START_WORKER = True
    EXTRA_SAVED_ATTRS = ("ocr_pdf",)
    RESET_SAVED_ATTRS = ("ocr_pdf",)

    def test_progress_stages_and_page_updates_in_get_and_batch_status(self):
        self.add("ARQUIVO_PROG_01")
        at_page_1 = threading.Event()
        continue_ocr = threading.Event()

        def fake_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            if prep_info is not None:
                prep_info.update(rotated=270, split=1)
            if on_progress:
                on_progress(stage="preparing")
                on_progress(stage="ocr", pages_done=0, pages_total=3)
                on_progress(stage="ocr", pages_done=1, pages_total=3)
            at_page_1.set()
            continue_ocr.wait(10)
            if on_progress:
                on_progress(stage="ocr", pages_done=3, pages_total=3)
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as f:
                f.write(b"%PDF-1.4\n%ocr result\n")
            return out, 3, [{"render_s": 0.1, "ocr_s": 0.2}] * 3, "overlay", 0

        S.ocr_pdf = fake_ocr
        t = tok("ana")
        code, r = self.submit(t, "ARQUIVO_PROG_01")
        self.assertEqual(code, 202)
        jid = r["jobId"]
        self.assertTrue(at_page_1.wait(5))

        g_code, g_st = call(self.base, "GET", f"/jobs/{jid}", token=t)
        self.assertEqual(g_code, 200)
        self.assertEqual((g_st["status"], g_st["stage"], g_st["pages_done"], g_st["pages_total"]), ("running", "ocr", 1, 3))
        self.assertNotIn("queue_pos", g_st)

        b_code, b_res = call(self.base, "POST", "/jobs/status", {"jobIds": [jid]}, token=t)
        self.assertEqual(b_code, 200)
        b_st = b_res["jobs"][jid]
        self.assertEqual((b_st["status"], b_st["stage"], b_st["pages_done"], b_st["pages_total"]), ("running", "ocr", 1, 3))

        continue_ocr.set()
        done_st = self.wait(jid, t)
        self.assertEqual((done_st["status"], done_st["pages"], done_st["rotated"], done_st["split"]), ("done", 3, 270, 1))
        self.assertEqual(done_st["stage"], "uploading")

    def test_ocr_pdf_calls_on_progress_for_each_page(self):
        tmp = tempfile.mkdtemp()
        old_run, old_has_text, old_overlay_safe, old_page_count, old_batch = (
            S.run, S.pages_with_text, S.overlay_safe, S.page_count, S.OCR_BATCH_SIZE,
        )
        events = []
        try:
            src = os.path.join(tmp, "in.pdf")
            with open(src, "wb") as f:
                f.write(b"%PDF-1.4\n")

            class Res:
                def __init__(self, stdout=""):
                    self.returncode = 0
                    self.stdout = stdout

            def fake_run(cmd, **kw):
                exe = cmd[0]
                if exe == "pdfinfo":
                    if "-box" in cmd:
                        return Res(
                            "Page 1 size: 612 x 792 pts\nPage 1 rot: 0\n"
                            "Page 1 MediaBox: 0 0 612 792\nPage 1 CropBox: 0 0 612 792\n"
                            "Page 2 size: 612 x 792 pts\nPage 2 rot: 0\n"
                            "Page 2 MediaBox: 0 0 612 792\nPage 2 CropBox: 0 0 612 792\n"
                            "Page 3 size: 612 x 792 pts\nPage 3 rot: 0\n"
                            "Page 3 MediaBox: 0 0 612 792\nPage 3 CropBox: 0 0 612 792\n"
                        )
                    if "-f" in cmd:
                        return Res(
                            "Page 1 size: 612 x 792 pts\n"
                            "Page 2 size: 612 x 792 pts\n"
                            "Page 3 size: 612 x 792 pts\n"
                        )
                    return Res("Pages:          3\nEncrypted:      no\n")
                if exe == "pdftoppm":
                    if "-singlefile" in cmd:
                        open(cmd[-1] + ".pgm", "wb").close()
                    else:
                        f_idx = int(cmd[cmd.index("-f") + 1])
                        l_idx = int(cmd[cmd.index("-l") + 1])
                        for n in range(f_idx, l_idx + 1):
                            open(f"{cmd[-1]}-{n}.pgm", "wb").close()
                    return Res()
                if exe == "tesseract":
                    open(cmd[2] + ".pdf", "wb").close()
                    return Res()
                if exe == "pdfunite":
                    open(cmd[-1], "wb").close()
                    return Res()
                if exe == "qpdf":
                    open(cmd[-1], "wb").close()
                    return Res()
                return Res()

            S.run = fake_run
            S.pages_with_text = lambda s, p: set()
            S.overlay_safe = lambda s, p, **kw: True
            S.page_count = lambda p: 3
            S.OCR_BATCH_SIZE = 1

            S.ocr_pdf(
                src, tmp, "por+eng", 300, action="replace",
                on_progress=lambda **kw: events.append(kw),
            )
            self.assertEqual(
                events,
                [
                    {"stage": "ocr", "pages_done": 0, "pages_total": 3},
                    {"stage": "ocr", "pages_done": 1, "pages_total": 3},
                    {"stage": "ocr", "pages_done": 2, "pages_total": 3},
                    {"stage": "ocr", "pages_done": 3, "pages_total": 3},
                ],
            )
        finally:
            S.run, S.pages_with_text, S.overlay_safe, S.page_count, S.OCR_BATCH_SIZE = (
                old_run, old_has_text, old_overlay_safe, old_page_count, old_batch,
            )
            shutil.rmtree(tmp, ignore_errors=True)

    def _run_mocked_upgrade_ocr_pdf(
        self,
        *,
        total_pages,
        existing_texts,
        replaceable,
        suspects,
        better_pages,
        batch_size=1,
    ):
        tmp = tempfile.mkdtemp()
        events = []
        prep_info = {}
        try:
            src = os.path.join(tmp, "in.pdf")
            with open(src, "wb") as f:
                f.write(b"%PDF-1.4\n")

            class Res:
                def __init__(self, stdout=""):
                    self.returncode = 0
                    self.stdout = stdout

            box_stdout = "".join(
                f"Page {n} size: 612 x 792 pts\nPage {n} rot: 0\n"
                f"Page {n} MediaBox: 0 0 612 792\nPage {n} CropBox: 0 0 612 792\n"
                for n in range(1, total_pages + 1)
            )
            size_stdout = "".join(
                f"Page {n} size: 612 x 792 pts\n"
                for n in range(1, total_pages + 1)
            )

            def fake_run(cmd, **kw):
                exe = cmd[0]
                if exe == "pdfinfo":
                    if "-box" in cmd:
                        return Res(box_stdout)
                    if "-f" in cmd:
                        return Res(size_stdout)
                    return Res(f"Pages:          {total_pages}\nEncrypted:      no\n")
                if exe == "pdftoppm":
                    if "-singlefile" in cmd:
                        open(cmd[-1] + ".pgm", "wb").close()
                    else:
                        f_idx = int(cmd[cmd.index("-f") + 1])
                        l_idx = int(cmd[cmd.index("-l") + 1])
                        for n in range(f_idx, l_idx + 1):
                            open(f"{cmd[-1]}-{n}.pgm", "wb").close()
                    return Res()
                if exe == "tesseract":
                    open(cmd[2] + ".pdf", "wb").close()
                    return Res()
                if exe in ("pdfunite", "qpdf"):
                    open(cmd[-1], "wb").close()
                    return Res()
                return Res()

            def fake_extract_page_texts(pdf_path, count):
                if pdf_path == src:
                    return dict(existing_texts)
                return {i: f"candidate text page {i} with rich ocr content" for i in range(1, count + 1)}

            def fake_is_suspicious(text, **kw):
                return text in {existing_texts[n] for n in suspects}

            def fake_is_better(old_text, new_text):
                return old_text in {existing_texts[n] for n in better_pages}

            def fake_strip(in_pdf, out_pdf, pages_to_strip):
                open(out_pdf, "wb").close()
                return True

            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "extract_page_texts", side_effect=fake_extract_page_texts),
                mock.patch.object(S, "overlay_safe", return_value=True),
                mock.patch.object(S, "page_count", return_value=total_pages),
                mock.patch.object(S, "prepare_pdf", return_value=(src, {})),
                mock.patch.object(
                    S._ReplaceableOcrInspector,
                    "is_replaceable",
                    side_effect=lambda n: n in set(replaceable),
                ),
                mock.patch.object(S, "is_suspicious_ocr_text", side_effect=fake_is_suspicious),
                mock.patch.object(S, "is_ocr_significantly_better", side_effect=fake_is_better),
                mock.patch.object(S, "strip_invisible_text_from_pages", side_effect=fake_strip),
                mock.patch.object(S.shutil, "which", return_value="/usr/bin/qpdf"),
                mock.patch.object(S, "OCR_BATCH_SIZE", batch_size),
            ):
                S.ocr_pdf(
                    src, tmp, "por+eng", 300, action="replace", prep_info=prep_info,
                    on_progress=lambda **kw: events.append(kw),
                )
            return events, prep_info
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    def test_ocr_pdf_upgrade_suspects_only_progress(self):
        existing = {
            1: "suspect weak ocr text on page one",
            2: "suspect weak ocr text on page two",
            3: "clean existing searchable text on page three",
        }
        events, prep_info = self._run_mocked_upgrade_ocr_pdf(
            total_pages=3,
            existing_texts=existing,
            replaceable={1, 2, 3},
            suspects={1, 2},
            better_pages={1, 2},
        )
        ocr_events = [e for e in events if e.get("stage") == "ocr"]
        self.assertEqual(
            ocr_events,
            [
                {"stage": "ocr", "pages_done": 0, "pages_total": 2},
                {"stage": "ocr", "pages_done": 1, "pages_total": 2},
                {"stage": "ocr", "pages_done": 2, "pages_total": 2},
            ],
        )
        self.assertEqual(prep_info["upgraded"], 2)

    def test_ocr_pdf_upgrade_suspects_and_missing_pages_progress_is_monotonic(self):
        existing = {
            1: "suspect weak ocr text on page one",
            2: "",
            3: "suspect weak ocr text on page three",
            4: "",
        }
        events, prep_info = self._run_mocked_upgrade_ocr_pdf(
            total_pages=4,
            existing_texts=existing,
            replaceable={1, 3},
            suspects={1, 3},
            better_pages={1, 3},
        )
        ocr_events = [e for e in events if e.get("stage") == "ocr"]
        self.assertEqual(
            ocr_events,
            [
                {"stage": "ocr", "pages_done": 0, "pages_total": 4},
                {"stage": "ocr", "pages_done": 1, "pages_total": 4},
                {"stage": "ocr", "pages_done": 2, "pages_total": 4},
                {"stage": "ocr", "pages_done": 3, "pages_total": 4},
                {"stage": "ocr", "pages_done": 4, "pages_total": 4},
            ],
        )
        self.assertEqual(prep_info["upgraded"], 2)

    def test_ocr_pdf_upgrade_probe_and_remaining_progress(self):
        existing = {
            n: f"existing replaceable ocr text on page {n} with enough characters"
            for n in range(1, 6)
        }
        events, prep_info = self._run_mocked_upgrade_ocr_pdf(
            total_pages=5,
            existing_texts=existing,
            replaceable={1, 2, 3, 4, 5},
            suspects=set(),
            better_pages={1, 2, 3, 4, 5},
        )
        ocr_events = [e for e in events if e.get("stage") == "ocr"]
        self.assertEqual(
            ocr_events,
            [
                {"stage": "ocr", "pages_done": 0, "pages_total": 3},
                {"stage": "ocr", "pages_done": 1, "pages_total": 3},
                {"stage": "ocr", "pages_done": 2, "pages_total": 3},
                {"stage": "ocr", "pages_done": 3, "pages_total": 3},
                {"stage": "ocr", "pages_done": 3, "pages_total": 5},
                {"stage": "ocr", "pages_done": 4, "pages_total": 5},
                {"stage": "ocr", "pages_done": 5, "pages_total": 5},
            ],
        )
        for ev in ocr_events:
            self.assertGreater(ev["pages_total"], 0)
            self.assertLessEqual(ev["pages_done"], ev["pages_total"])
        self.assertEqual(prep_info["upgraded"], 5)

    def test_ocr_pdf_upgrade_probe_no_winners_emits_probe_progress(self):
        existing = {
            n: f"existing good ocr text on page {n} with enough characters"
            for n in range(1, 6)
        }
        events = []
        with self.assertRaises(S.PdfRejected) as ctx:
            tmp = tempfile.mkdtemp()
            try:
                src = os.path.join(tmp, "in.pdf")
                with open(src, "wb") as f:
                    f.write(b"%PDF-1.4\n")

                class Res:
                    def __init__(self, stdout=""):
                        self.returncode = 0
                        self.stdout = stdout

                box_stdout = "".join(
                    f"Page {n} size: 612 x 792 pts\nPage {n} rot: 0\n"
                    f"Page {n} MediaBox: 0 0 612 792\nPage {n} CropBox: 0 0 612 792\n"
                    for n in range(1, 6)
                )

                def fake_run(cmd, **kw):
                    exe = cmd[0]
                    if exe == "pdfinfo":
                        if "-box" in cmd:
                            return Res(box_stdout)
                        return Res("Pages:          5\nEncrypted:      no\n")
                    if exe == "pdftoppm":
                        f_idx = int(cmd[cmd.index("-f") + 1])
                        l_idx = int(cmd[cmd.index("-l") + 1])
                        for n in range(f_idx, l_idx + 1):
                            open(f"{cmd[-1]}-{n}.pgm", "wb").close()
                        return Res()
                    if exe == "tesseract":
                        open(cmd[2] + ".pdf", "wb").close()
                        return Res()
                    return Res()

                with (
                    mock.patch.object(S, "run", side_effect=fake_run),
                    mock.patch.object(
                        S, "extract_page_texts",
                        side_effect=lambda p, c: dict(existing) if p == src else dict.fromkeys(range(1, c + 1), "same text"),
                    ),
                    mock.patch.object(S, "overlay_safe", return_value=True),
                    mock.patch.object(S, "prepare_pdf", return_value=(src, {})),
                    mock.patch.object(
                        S._ReplaceableOcrInspector,
                        "is_replaceable",
                        side_effect=lambda n: n in {1, 2, 3, 4, 5},
                    ),
                    mock.patch.object(S, "is_suspicious_ocr_text", return_value=False),
                    mock.patch.object(S, "is_ocr_significantly_better", return_value=False),
                    mock.patch.object(S.shutil, "which", return_value="/usr/bin/qpdf"),
                    mock.patch.object(S, "OCR_BATCH_SIZE", 1),
                ):
                    S.ocr_pdf(
                        src, tmp, "por+eng", 300, action="replace", prep_info={},
                        on_progress=lambda **kw: events.append(kw),
                    )
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
        self.assertEqual(ctx.exception.code, "already_searchable")
        ocr_events = [e for e in events if e.get("stage") == "ocr"]
        self.assertEqual(
            ocr_events,
            [
                {"stage": "ocr", "pages_done": 0, "pages_total": 3},
                {"stage": "ocr", "pages_done": 1, "pages_total": 3},
                {"stage": "ocr", "pages_done": 2, "pages_total": 3},
                {"stage": "ocr", "pages_done": 3, "pages_total": 3},
            ],
        )

    def test_overlay_unavailable_rejects_before_prepare_pdf_and_preparing_stage(self):
        tmp = tempfile.mkdtemp()
        old_run, old_prepare = S.run, S.prepare_pdf
        calls = []
        events = []
        prepare_called = False
        try:
            src = os.path.join(tmp, "mismatched.pdf")
            with open(src, "wb") as f:
                f.write(b"%PDF-1.4\n")

            def fake_run(cmd, **kw):
                calls.append(list(cmd))
                exe = cmd[0]
                if exe == "pdfinfo":
                    if "-box" in cmd:
                        return subprocess.CompletedProcess(
                            cmd, 0,
                            stdout=(
                                "Page 1 size: 1000 x 600 pts\nPage 1 rot: 0\n"
                                "Page 1 MediaBox: 0 0 1000 600\nPage 1 CropBox: 10 10 990 590\n"
                            ),
                            stderr="",
                        )
                    return subprocess.CompletedProcess(cmd, 0, stdout="Pages:          1\nEncrypted:      no\n", stderr="")
                if exe == "pdftotext":
                    return subprocess.CompletedProcess(cmd, 0, stdout="\x0c", stderr="")
                raise AssertionError(f"unexpected subprocess before overlay_unavailable rejection: {cmd}")

            def fail_prepare(*args, **kwargs):
                nonlocal prepare_called
                prepare_called = True
                raise AssertionError("prepare_pdf must not run when overlay_safe is False")

            S.run = fake_run
            S.prepare_pdf = fail_prepare
            with self.assertRaises(S.PdfRejected) as ctx:
                S.ocr_pdf(
                    src, tmp, "por+eng", 300, action="replace", prep_info={},
                    on_progress=lambda **kw: events.append(kw),
                )
            self.assertEqual(ctx.exception.code, "overlay_unavailable")
            self.assertFalse(prepare_called)
            self.assertEqual(events, [])
            self.assertEqual([c[0] for c in calls], ["pdfinfo", "pdfinfo", "pdftotext"])

            # Error precedence: already_searchable still wins over overlay_unavailable.
            calls.clear()
            events.clear()
            orig_fake = fake_run

            def searchable_run(cmd, **kw):
                if cmd[0] == "pdftotext":
                    calls.append(list(cmd))
                    return subprocess.CompletedProcess(
                        cmd, 0, stdout="This page already has plenty of searchable text.\x0c", stderr="",
                    )
                return orig_fake(cmd, **kw)

            S.run = searchable_run
            with self.assertRaises(S.PdfRejected) as ctx:
                S.ocr_pdf(
                    src, tmp, "por+eng", 300, action="replace", prep_info={},
                    on_progress=lambda **kw: events.append(kw),
                )
            self.assertEqual(ctx.exception.code, "already_searchable")
            self.assertFalse(prepare_called)
            self.assertEqual(events, [])
        finally:
            S.run, S.prepare_pdf = old_run, old_prepare
            shutil.rmtree(tmp, ignore_errors=True)

    def test_upright_actions_run_at_most_two_pdfinfo_calls_on_src(self):
        tmp = tempfile.mkdtemp()
        old_run, old_detect, old_page_count = S.run, S.detect_rotation, S.page_count
        try:
            src = os.path.join(tmp, "upright.pdf")
            with open(src, "wb") as f:
                f.write(b"%PDF-1.4\n")

            for action, prep_info in (("replace", {}), ("auto", None), ("flatten", None)):
                work = os.path.join(tmp, f"w_{action}")
                os.makedirs(work, exist_ok=True)
                pdfinfo_src_calls = []

                def fake_run(cmd, _calls=pdfinfo_src_calls, **kw):
                    exe = cmd[0]
                    if exe == "pdfinfo":
                        if src in cmd:
                            _calls.append(list(cmd))
                        if "-box" in cmd:
                            return subprocess.CompletedProcess(
                                cmd, 0,
                                stdout=(
                                    "Page 1 size: 612 x 792 pts\nPage 1 rot: 0\n"
                                    "Page 1 MediaBox: 0 0 612 792\nPage 1 CropBox: 0 0 612 792\n"
                                ),
                                stderr="",
                            )
                        return subprocess.CompletedProcess(cmd, 0, stdout="Pages:          1\nEncrypted:      no\n", stderr="")
                    if exe == "pdftotext":
                        return subprocess.CompletedProcess(cmd, 0, stdout="\x0c", stderr="")
                    if exe == "pdftoppm":
                        f_idx = int(cmd[cmd.index("-f") + 1])
                        l_idx = int(cmd[cmd.index("-l") + 1])
                        for n in range(f_idx, l_idx + 1):
                            open(f"{cmd[-1]}-{n}.pgm", "wb").close()
                        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                    if exe == "tesseract":
                        open(cmd[2] + ".pdf", "wb").close()
                        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                    if exe == "qpdf":
                        open(cmd[-1], "wb").close()
                        return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

                S.run = fake_run
                S.detect_rotation = lambda s, w, p: 0
                S.page_count = lambda p: 1

                S.ocr_pdf(src, work, "por+eng", 300, action=action, prep_info=prep_info)
                self.assertEqual(len(pdfinfo_src_calls), 2, (action, pdfinfo_src_calls))
        finally:
            S.run, S.detect_rotation, S.page_count = old_run, old_detect, old_page_count
            shutil.rmtree(tmp, ignore_errors=True)

    def test_prepare_pdf_reuses_src_sizes_when_upright_and_queries_rotated_pdf(self):
        tmp = tempfile.mkdtemp()
        old_run, old_detect, old_sizes, old_page_count = S.run, S.detect_rotation, S.page_sizes, S.page_count
        queried = []
        try:
            src = os.path.join(tmp, "in.pdf")
            with open(src, "wb") as f:
                f.write(b"%PDF-1.4\n")

            S.page_sizes = lambda p, n: (queried.append(p), [(612.0, 792.0)])[1]
            S.detect_rotation = lambda s, w, p: 0
            work1 = os.path.join(tmp, "w1")
            os.makedirs(work1)
            cur, cuts = S.prepare_pdf(src, work1, 1, {}, src_sizes=[(612.0, 792.0)])
            self.assertEqual((cur, cuts), (src, {}))
            self.assertEqual(queried, [])

            # When rotation creates rotated.pdf, displayed dimensions swap and page_sizes must query rotated.pdf.
            S.detect_rotation = lambda s, w, p: 90
            S.page_count = lambda p: 1

            def fake_qpdf(cmd, **kw):
                if cmd[0] == "qpdf":
                    open(cmd[-1], "wb").close()
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            S.run = fake_qpdf
            work2 = os.path.join(tmp, "w2")
            os.makedirs(work2)
            cur2, cuts2 = S.prepare_pdf(src, work2, 1, {}, src_sizes=[(792.0, 612.0)])
            expected_rotated = os.path.join(work2, "rotated.pdf")
            self.assertEqual((cur2, cuts2), (expected_rotated, {}))
            self.assertEqual(queried, [expected_rotated])
        finally:
            S.run, S.detect_rotation, S.page_sizes, S.page_count = old_run, old_detect, old_sizes, old_page_count
            shutil.rmtree(tmp, ignore_errors=True)

    def test_validate_page_sizes_rejects_failed_or_incomplete_pdfinfo_box(self):
        old_run = S.run
        try:
            S.run = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, stdout="", stderr="err")
            with self.assertRaises(S.PdfRejected) as ctx:
                S.validate_page_sizes("dummy.pdf", 1, S.DPI)
            self.assertEqual(ctx.exception.code, "invalid_pdf")

            S.run = lambda cmd, **kw: subprocess.CompletedProcess(
                cmd, 0, stdout="Page 1 MediaBox: 0 0 612 792\nPage 1 CropBox: 0 0 612 792\n", stderr="",
            )
            with self.assertRaises(S.PdfRejected) as ctx:
                S.validate_page_sizes("dummy.pdf", 1, S.DPI)
            self.assertEqual(ctx.exception.code, "invalid_pdf")
        finally:
            S.run = old_run

    def test_page_sizes_and_validate_page_sizes_apply_pdf_rotation(self):
        sample = "\n".join([
            "Page    1 size:  595.28 x 841.89 pts (A4)",
            "Page    1 rot:   90",
            "Page    1 MediaBox:     0.00     0.00   595.28   841.89",
            "Page    1 CropBox:      0.00     0.00   595.28   841.89",
            "Page    2 size:  500.00 x 800.00 pts",
            "Page    2 rot:   270",
            "Page    2 MediaBox:     0.00     0.00   500.00   800.00",
            "Page    2 CropBox:      0.00     0.00   500.00   800.00",
            "Page    3 size:  600.00 x 800.00 pts",
            "Page    3 rot:   180",
            "Page    3 MediaBox:     0.00     0.00   600.00   800.00",
            "Page    3 CropBox:      0.00     0.00   600.00   800.00",
            "Page    4 size:  612.00 x 792.00 pts",
            "Page    4 rot:   0",
            "Page    4 MediaBox:     0.00     0.00   612.00   792.00",
            "Page    4 CropBox:      0.00     0.00   612.00   792.00",
            "Page    5 size:  400.00 x 600.00 pts",
            "Page    5 MediaBox:     0.00     0.00   400.00   600.00",
            "Page    5 CropBox:      0.00     0.00   400.00   600.00",
        ])
        expected = [
            (841.89, 595.28),
            (800.00, 500.00),
            (600.00, 800.00),
            (612.00, 792.00),
            (400.00, 600.00),
        ]
        old_run = S.run
        try:
            S.run = lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, stdout=sample, stderr="")
            self.assertEqual(S.page_sizes("dummy.pdf", 5), expected)
            sizes, box_out = S.validate_page_sizes("dummy.pdf", 5, S.DPI)
            self.assertEqual(sizes, expected)
            self.assertEqual(box_out, sample)
        finally:
            S.run = old_run

    def test_revert_job_sets_reverting_stage(self):
        orig = b"%PDF-1.4\n%original\n"
        ocr_bytes = b"%PDF-1.4\n%ocr\n"
        self.add("ARQUIVO_REV_01", data=ocr_bytes)
        f = FakeGoogle.files["ARQUIVO_REV_01"]
        f["revisions"]["rev_orig"] = orig
        f["props"] = {"ocrPrevRev": "rev_orig", "ocrMd5": hashlib.md5(ocr_bytes).hexdigest(), "ocrAt": "2026-10-18"}
        job = {"id": "revjob12345", "_file_id": "ARQUIVO_REV_01", "action": "revert"}
        work = tempfile.mkdtemp()
        try:
            meta = S.drive_meta("ARQUIVO_REV_01", tok("ana"))
            S.revert_job(job, meta, tok("ana"), work)
            self.assertEqual(job["stage"], "reverting")
            self.assertEqual(job["result_id"], "ARQUIVO_REV_01")
            self.assertEqual(f["data"], orig)
        finally:
            shutil.rmtree(work, ignore_errors=True)

    def test_queue_position_for_multiple_queued_jobs(self):
        self.add("ARQUIVO_Q_01")
        FakeGoogle.gate = threading.Event()

        def fast_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as fh:
                fh.write(b"%PDF-1.4\n%ok\n")
            return out, 1, [{"render_s": 0.01, "ocr_s": 0.01}], "full", 0

        S.ocr_pdf = fast_ocr
        running_jobs = []
        for idx in range(S.OCR_WORKERS):
            t_run = tok(f"u_run_{idx}")
            jid_run = self.submit(t_run, "ARQUIVO_Q_01", action="flatten")[1]["jobId"]
            running_jobs.append((jid_run, t_run))
        # Wait until all OCR workers have picked up jobs and reached downloading stage
        end = time.time() + 5
        for jid_run, t_run in running_jobs:
            while time.time() < end:
                _, st_run = call(self.base, "GET", f"/jobs/{jid_run}", token=t_run)
                if st_run.get("status") == "running" and st_run.get("stage") == "downloading":
                    break
                time.sleep(0.02)
            self.assertEqual((st_run["status"], st_run["stage"]), ("running", "downloading"))
            self.assertNotIn("queue_pos", st_run)

        t2, t3 = tok("u2"), tok("u3")
        jid2 = self.submit(t2, "ARQUIVO_Q_01", action="flatten")[1]["jobId"]
        jid3 = self.submit(t3, "ARQUIVO_Q_01", action="flatten")[1]["jobId"]

        _, st2 = call(self.base, "GET", f"/jobs/{jid2}", token=t2)
        _, b3 = call(self.base, "POST", "/jobs/status", {"jobIds": [jid3]}, token=t3)
        self.assertEqual((st2["status"], st2["queue_pos"]), ("queued", 1))
        self.assertEqual((b3["jobs"][jid3]["status"], b3["jobs"][jid3]["queue_pos"]), ("queued", 2))

        FakeGoogle.gate.set()
        for jid, t in (*running_jobs, (jid2, t2), (jid3, t3)):
            self.assertEqual(self.wait(jid, t)["status"], "done")

    def test_batch_status_ownership_isolation_and_expired_jobs(self):
        self.add("ARQUIVO_ISO_01")

        def fast_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as fh:
                fh.write(b"%PDF-1.4\n%ok\n")
            return out, 1, [{"render_s": 0.01, "ocr_s": 0.01}], "full", 0

        S.ocr_pdf = fast_ocr
        ana, bia = tok("ana"), tok("bia")
        ana_jid = self.submit(ana, "ARQUIVO_ISO_01", action="flatten")[1]["jobId"]
        bia_jid = self.submit(bia, "ARQUIVO_ISO_01", action="flatten")[1]["jobId"]
        self.wait(ana_jid, ana)
        self.wait(bia_jid, bia)

        code, res = call(self.base, "POST", "/jobs/status", {"jobIds": [ana_jid, bia_jid, "missing_job_1"]}, token=ana)
        self.assertEqual(code, 200)
        self.assertEqual(res["jobs"][ana_jid]["status"], "done")
        self.assertEqual(res["jobs"][bia_jid], {"status": "expired"})
        self.assertEqual(res["jobs"]["missing_job_1"], {"status": "expired"})

        # Simulate TTL expiration of ana's job
        with S.JOBS_LOCK:
            S.JOBS[ana_jid]["created"] -= S.JOB_TTL + 10
        code2, res2 = call(self.base, "POST", "/jobs/status", {"jobIds": [ana_jid]}, token=ana)
        self.assertEqual(code2, 200)
        self.assertEqual(res2["jobs"][ana_jid], {"status": "expired"})

    def test_batch_status_validation_and_auth_errors(self):
        t = tok("ana")
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": []}, token=None)[0], 401)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": []}, token="short")[0], 401)

        code, res = call(self.base, "POST", "/jobs/status", {"jobIds": []}, token=t)
        self.assertEqual((code, res), (200, {"jobs": {}}))

        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": "not_a_list"}, token=t)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": ["../bad"]}, token=t)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": [f"job_{i:06d}" for i in range(11)]}, token=t)[0], 400)

        old = S.TOKENINFO
        S.TOKENINFO = "http://127.0.0.1:9/tokeninfo"
        try:
            self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": ["job_000001"]}, token=tok("fresh_user"))[0], 503)
        finally:
            S.TOKENINFO = old

    def test_progress_and_batch_status_preserve_privacy(self):
        self.add("ARQUIVO_PRIV_01", name="SegredoConfidencial.pdf")

        def fast_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            if on_progress:
                on_progress(stage="ocr", pages_done=1, pages_total=1)
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as fh:
                fh.write(b"%PDF-1.4\n%ok\n")
            return out, 1, [{"render_s": 0.01, "ocr_s": 0.01}], "full", 0

        S.ocr_pdf = fast_ocr
        t = tok("carlos")
        jid = self.submit(t, "ARQUIVO_PRIV_01", action="flatten")[1]["jobId"]
        self.wait(jid, t)
        code, res = call(self.base, "POST", "/jobs/status", {"jobIds": [jid]}, token=t)
        self.assertEqual(code, 200)
        dumped = json.dumps(res) + json.dumps(self.logs)
        for secret in (t, "SegredoConfidencial", "perm_carlos", "carlos"):
            self.assertNotIn(secret, dumped)


class OcrLockAndRevertLaneTests(_ServerHarnessTestCase):
    """Regression tests for CPU-scoped OCR_LOCK, dedicated revert lane, per-lane queue_pos, and /health."""

    START_WORKER = True
    SERVER_FACTORY = S.BoundedHTTPServer
    SERVER_KWARGS: ClassVar[dict[str, object]] = {"max_workers": 16, "socket_timeout": 15.0}
    EXTRA_SAVED_ATTRS = ("INSTALLED_LANGS", "ocr_pdf", "drive_replace", "drive_download")
    RESET_SAVED_ATTRS = ("ocr_pdf", "drive_replace", "drive_download")
    DEFAULT_SUBMIT_EXTRA: ClassVar[dict[str, object]] = {"lang": "eng"}
    DEFAULT_WAIT_INTERVAL = 0.02

    def setUp(self):
        super().setUp()
        S.INSTALLED_LANGS = ["eng", "por"]

    @staticmethod
    def _fast_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
        out = os.path.join(work, "out.pdf")
        with open(out, "wb") as fh:
            fh.write(b"%PDF-1.4\n%fast_ocr\n")
        return out, 1, [{"render_s": 0.01, "ocr_s": 0.01}], "full", 0

    def add(self, fid, data=b"%PDF-1.4\n%fake\n", revertable=False, orig=b"%PDF-1.4\n%orig\n"):
        revisions = {"rev1": data}
        pinned = set()
        props = {}
        if revertable:
            revisions["rev0"] = orig
            pinned.add("rev0")
            props = {"ocrPrevRev": "rev0", "ocrMd5": hashlib.md5(data).hexdigest(), "ocrAt": "2026-12-18"}
        return super().add(fid, data, name=fid + ".pdf", revisions=revisions, pinned=pinned, props=props)

    def _post_process(self, pdf_bytes=b"%PDF-1.4\n%sync\n", query="lang=eng"):
        req = urllib.request.Request(
            f"{self.base}/process?{query}",
            method="POST",
            data=pdf_bytes,
            headers={"Authorization": "Bearer " + SERVICE_TOKEN, "Content-Type": "application/pdf"},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}")

    def test_revert_completes_without_waiting_for_active_ocr_job(self):
        ocr_started = threading.Event()
        ocr_calls = 0
        ocr_done = threading.Event()

        def slow_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            nonlocal ocr_calls
            ocr_calls += 1
            ocr_started.set()
            time.sleep(1.5)
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as fh:
                fh.write(b"%PDF-1.4\n%ocr_done\n")
            ocr_done.set()
            return out, 1, [{"render_s": 0.01, "ocr_s": 1.5}], "full", 0

        S.ocr_pdf = slow_ocr
        orig = b"%PDF-1.4\n%original_before_ocr\n"
        self.add("FILE_OCR_SLOW_01")
        self.add("FILE_REV_FAST_01", revertable=True, orig=orig)
        t_ocr, t_rev = tok("ocr_user"), tok("rev_user")

        c_ocr, r_ocr = self.submit(t_ocr, "FILE_OCR_SLOW_01", action="flatten")
        self.assertEqual(c_ocr, 202)
        self.assertTrue(ocr_started.wait(5), "OCR job did not enter ocr_pdf")

        t0 = time.monotonic()
        c_rev, r_rev = self.submit(t_rev, "FILE_REV_FAST_01", action="revert")
        self.assertEqual(c_rev, 202)
        st_rev = self.wait(r_rev["jobId"], t_rev, timeout=5)
        rev_elapsed = time.monotonic() - t0

        self.assertEqual(st_rev["status"], "done")
        self.assertFalse(ocr_done.is_set(), "revert should finish before the 1.5s OCR job completes")
        self.assertLess(rev_elapsed, 1.0)
        self.assertEqual(ocr_calls, 1, "revert must not invoke or contend on ocr_pdf")
        self.assertEqual(FakeGoogle.files["FILE_REV_FAST_01"]["data"], orig)

        st_ocr = self.wait(r_ocr["jobId"], t_ocr, timeout=10)
        self.assertEqual(st_ocr["status"], "done")
        self.assertEqual(call(self.base, "GET", "/health")[1]["busy"], False)

    def test_process_succeeds_during_drive_download_replace_and_revert_stalls(self):
        S.ocr_pdf = self._fast_ocr

        # 1. Async OCR job stalled in drive_download -> /process succeeds, /health busy=True
        dl_gate = threading.Event()
        FakeGoogle.gate = dl_gate
        self.add("FILE_STALL_DL_01")
        t1 = tok("u_dl")
        jid1 = self.submit(t1, "FILE_STALL_DL_01", action="flatten")[1]["jobId"]
        end = time.time() + 5
        while time.time() < end:
            _, st = call(self.base, "GET", f"/jobs/{jid1}", token=t1)
            if st.get("status") == "running" and st.get("stage") == "downloading":
                time.sleep(0.05)
                break
            time.sleep(0.01)
        self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
        code_dl, body_dl = self._post_process()
        self.assertEqual(code_dl, 200, body_dl)
        dl_gate.set()
        FakeGoogle.gate = None
        self.assertEqual(self.wait(jid1, t1)["status"], "done")

        # 2. Async replace job stalled in drive_replace -> /process succeeds, /health busy=True
        replace_entered = threading.Event()
        replace_gate = threading.Event()
        orig_replace = self._saved["drive_replace"]

        def gated_replace(*args, **kwargs):
            replace_entered.set()
            replace_gate.wait(10)
            return orig_replace(*args, **kwargs)

        S.drive_replace = gated_replace
        self.add("FILE_STALL_UP_01")
        t2 = tok("u_up")
        jid2 = self.submit(t2, "FILE_STALL_UP_01", action="replace")[1]["jobId"]
        self.assertTrue(replace_entered.wait(5), "replace job did not enter drive_replace")
        self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
        code_up, body_up = self._post_process()
        self.assertEqual(code_up, 200, body_up)
        replace_gate.set()
        self.assertEqual(self.wait(jid2, t2)["status"], "done")

        # 3. Revert job stalled in drive_replace -> /process succeeds, /health busy=True
        replace_entered.clear()
        replace_gate.clear()
        self.add("FILE_STALL_REV_01", revertable=True)
        t3 = tok("u_rev")
        jid3 = self.submit(t3, "FILE_STALL_REV_01", action="revert")[1]["jobId"]
        self.assertTrue(replace_entered.wait(5), "revert job did not enter drive_replace")
        self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
        code_rev, body_rev = self._post_process()
        self.assertEqual(code_rev, 200, body_rev)
        replace_gate.set()
        self.assertEqual(self.wait(jid3, t3)["status"], "done")
        S.drive_replace = orig_replace

        # 4. Async OCR job actively inside ocr_pdf() -> /process MUST still return 503
        ocr_entered = threading.Event()
        ocr_gate = threading.Event()

        def gated_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            ocr_entered.set()
            ocr_gate.wait(10)
            return self._fast_ocr(src, work, langs, dpi, psm, overlay, action, prep_info, on_progress)

        S.ocr_pdf = gated_ocr
        self.add("FILE_IN_OCR_01")
        t4 = tok("u_in_ocr")
        jid4 = self.submit(t4, "FILE_IN_OCR_01", action="flatten")[1]["jobId"]
        self.assertTrue(ocr_entered.wait(5), "job did not enter ocr_pdf")
        self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
        code_busy, body_busy = self._post_process()
        self.assertEqual(code_busy, 503, body_busy)
        ocr_gate.set()
        self.assertEqual(self.wait(jid4, t4)["status"], "done")

        # 5. Idle health check
        health = call(self.base, "GET", "/health")[1]
        self.assertEqual((health["busy"], health["queued"]), (False, 0))

    def test_slow_process_body_read_and_response_write_do_not_hold_ocr_lock_but_report_busy(self):
        S.ocr_pdf = self._fast_ocr

        # 1. Slow /process client body read does not block concurrent /process
        part1, part2 = b"%PDF-1.4\n%slow_", b"body\n"
        conn = http.client.HTTPConnection("127.0.0.1", self.srv.server_port, timeout=15)
        conn.putrequest("POST", "/process?lang=eng")
        conn.putheader("Authorization", "Bearer " + SERVICE_TOKEN)
        conn.putheader("Content-Type", "application/pdf")
        conn.putheader("Content-Length", str(len(part1) + len(part2)))
        conn.endheaders()
        conn.send(part1)
        end = time.time() + 5
        while time.time() < end and not call(self.base, "GET", "/health")[1]["busy"]:
            time.sleep(0.01)
        self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])

        code_conc, body_conc = self._post_process()
        self.assertEqual(code_conc, 200, body_conc)

        conn.send(part2)
        resp = conn.getresponse()
        self.assertEqual(resp.status, 200)
        resp.read()
        conn.close()

        # 2. Slow /process response write keeps /health busy=True while OCR_LOCK is already free
        send_entered = threading.Event()
        send_gate = threading.Event()
        orig_send_file = S.Handler._send_file
        gated_once = {"armed": True}

        def gated_send_file(handler_self, code, f, size, ctype="application/pdf", extra=None):
            if code == 200 and ctype == "application/pdf" and gated_once["armed"]:
                gated_once["armed"] = False
                send_entered.set()
                send_gate.wait(10)
            return orig_send_file(handler_self, code, f, size, ctype, extra)

        S.Handler._send_file = gated_send_file
        try:
            with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
                fut1 = pool.submit(self._post_process)
                self.assertTrue(send_entered.wait(5), "first /process did not reach response write")
                self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
                code2, body2 = self._post_process()
                self.assertEqual(code2, 200, body2)
                send_gate.set()
                code1, body1 = fut1.result(timeout=10)
                self.assertEqual(code1, 200, body1)
        finally:
            send_gate.set()
            S.Handler._send_file = orig_send_file

        end = time.time() + 2
        while time.time() < end:
            health = call(self.base, "GET", "/health")[1]
            if not health["busy"] and health["queued"] == 0:
                break
            time.sleep(0.01)
        self.assertEqual((health["busy"], health["queued"]), (False, 0))

    def test_per_lane_queue_pos_health_queued_total_and_revert_queue_isolation(self):
        S.ocr_pdf = self._fast_ocr
        ocr_dl_lock = threading.Lock()
        ocr_dl_count = 0
        ocr_dl_entered = threading.Event()
        ocr_dl_gate = threading.Event()
        rev_dl_entered = threading.Event()
        rev_dl_gate = threading.Event()
        orig_dl = self._saved["drive_download"]

        def gated_dl(file_id, token, dest, revision=None):
            nonlocal ocr_dl_count
            if revision is not None:
                rev_dl_entered.set()
                rev_dl_gate.wait(10)
            else:
                with ocr_dl_lock:
                    ocr_dl_count += 1
                    if ocr_dl_count >= S.OCR_WORKERS:
                        ocr_dl_entered.set()
                ocr_dl_gate.wait(10)
            return orig_dl(file_id, token, dest, revision=revision)

        S.drive_download = gated_dl
        self.add("FILE_LANE_OCR_01")
        self.add("FILE_LANE_REV_01", revertable=True)
        self.add("FILE_LANE_REV_02", revertable=True)
        self.add("FILE_LANE_REV_03", revertable=True)

        # Start OCR_WORKERS running OCR jobs and 1 running revert job
        running_ocr = []
        for idx in range(S.OCR_WORKERS):
            t_run = tok(f"lo_run_{idx}")
            jid_run = self.submit(t_run, "FILE_LANE_OCR_01", action="flatten")[1]["jobId"]
            running_ocr.append((jid_run, t_run))
        t_o2, t_o3 = tok("lo2"), tok("lo3")
        t_r1, t_r2, t_r3 = tok("lr1"), tok("lr2"), tok("lr3")
        r1 = self.submit(t_r1, "FILE_LANE_REV_01", action="revert")[1]["jobId"]
        self.assertTrue(ocr_dl_entered.wait(5))
        self.assertTrue(rev_dl_entered.wait(5))

        # Queue 2 OCR jobs and 2 revert jobs
        c_o2, res_o2 = self.submit(t_o2, "FILE_LANE_OCR_01", action="flatten")
        c_o3, res_o3 = self.submit(t_o3, "FILE_LANE_OCR_01", action="flatten")
        c_r2, res_r2 = self.submit(t_r2, "FILE_LANE_REV_02", action="revert")
        c_r3, res_r3 = self.submit(t_r3, "FILE_LANE_REV_03", action="revert")
        self.assertEqual((c_o2, c_o3, c_r2, c_r3), (202, 202, 202, 202))
        self.assertEqual((res_o2["queued"], res_o3["queued"]), (1, 2))
        self.assertEqual((res_r2["queued"], res_r3["queued"]), (1, 2))

        # /health reports busy=True and queued=4 (sum of both queues)
        health = call(self.base, "GET", "/health")[1]
        self.assertEqual((health["busy"], health["queued"]), (True, 4))

        # GET /jobs/<id> and POST /jobs/status compute queue_pos per lane
        _, st_o2 = call(self.base, "GET", f"/jobs/{res_o2['jobId']}", token=t_o2)
        _, st_o3 = call(self.base, "GET", f"/jobs/{res_o3['jobId']}", token=t_o3)
        _, st_r2 = call(self.base, "GET", f"/jobs/{res_r2['jobId']}", token=t_r2)
        _, st_r3 = call(self.base, "GET", f"/jobs/{res_r3['jobId']}", token=t_r3)
        self.assertEqual((st_o2["queue_pos"], st_o3["queue_pos"]), (1, 2))
        self.assertEqual((st_r2["queue_pos"], st_r3["queue_pos"]), (1, 2))

        _, batch_r2 = call(self.base, "POST", "/jobs/status", {"jobIds": [res_r2["jobId"]]}, token=t_r2)
        _, batch_r3 = call(self.base, "POST", "/jobs/status", {"jobIds": [res_r3["jobId"]]}, token=t_r3)
        self.assertEqual(batch_r2["jobs"][res_r2["jobId"]]["queue_pos"], 1)
        self.assertEqual(batch_r3["jobs"][res_r3["jobId"]]["queue_pos"], 2)

        # Release both gates and verify all jobs finish cleanly
        ocr_dl_gate.set()
        rev_dl_gate.set()
        for jid, t in (*running_ocr, (res_o2["jobId"], t_o2), (res_o3["jobId"], t_o3),
                       (r1, t_r1), (res_r2["jobId"], t_r2), (res_r3["jobId"], t_r3)):
            self.assertEqual(self.wait(jid, t)["status"], "done")

        health_idle = call(self.base, "GET", "/health")[1]
        self.assertEqual((health_idle["busy"], health_idle["queued"]), (False, 0))

    def test_full_ocr_queue_does_not_block_revert(self):
        S.ocr_pdf = self._fast_ocr
        ocr_gate = threading.Event()
        FakeGoogle.gate = ocr_gate
        self.add("FILE_FULL_OCR_01")
        self.add("FILE_FULL_REV_01", revertable=True)

        # Fill OCR queue completely (OCR_WORKERS running + QUEUE_MAX queued)
        ana = tok("full_o_single")
        ocr_jobs = []
        for _ in range(S.QUEUE_MAX + S.OCR_WORKERS + 1):
            c, r = self.submit(ana, "FILE_FULL_OCR_01", action="flatten")
            if c == 202:
                ocr_jobs.append((r["jobId"], ana))
            else:
                self.assertEqual(c, 503)
                break
        else:
            self.fail("expected OCR queue to fill and return 503")

        # Even with OCR queue full, a revert job from the same user is accepted and finishes immediately
        c_rev, r_rev = self.submit(ana, "FILE_FULL_REV_01", action="revert")
        self.assertEqual(c_rev, 202, r_rev)
        self.assertEqual(self.wait(r_rev["jobId"], ana, timeout=5)["status"], "done")

        ocr_gate.set()
        FakeGoogle.gate = None
        for jid, t in ocr_jobs:
            self.assertEqual(self.wait(jid, t)["status"], "done")

    def test_ocr_workers_config_clamping_and_idempotent_start_worker(self):
        self.assertEqual(S._parse_ocr_workers("2"), 2)
        self.assertEqual(S._parse_ocr_workers("1"), 1)
        self.assertEqual(S._parse_ocr_workers("4"), 4)
        self.assertEqual(S._parse_ocr_workers("0"), S.OCR_WORKERS_MIN)
        self.assertEqual(S._parse_ocr_workers("-5"), S.OCR_WORKERS_MIN)
        self.assertEqual(S._parse_ocr_workers("99"), S.OCR_WORKERS_MAX)
        self.assertEqual(S._parse_ocr_workers("invalid"), 2)
        self.assertEqual(S._parse_ocr_workers(None), 2)

        live_ocr = [t.name for t in threading.enumerate() if t.name.startswith("ocr-worker")]
        live_rev = [t.name for t in threading.enumerate() if t.name == "revert-worker"]
        self.assertEqual(len(live_ocr), S.OCR_WORKERS)
        self.assertEqual(len(live_rev), 1)

        orig_started = S._WORKERS_STARTED
        orig_workers = S.OCR_WORKERS
        orig_thread = S.threading.Thread
        created = []

        class FakeThread:
            def __init__(self, target=None, name=None, daemon=None):
                self.target = target
                self.name = name
                self.daemon = daemon
                self.started = False
                created.append(self)

            def start(self):
                self.started = True

        try:
            S.threading.Thread = FakeThread
            for configured, expected_ocr in ((3, 3), (0, S.OCR_WORKERS_MIN), (10, S.OCR_WORKERS_MAX)):
                created.clear()
                S._WORKERS_STARTED = False
                S.OCR_WORKERS = configured
                S.start_worker()
                S.start_worker()  # second call must be a no-op under _WORKERS_LOCK
                ocr_threads = [t for t in created if t.target is S.worker]
                rev_threads = [t for t in created if t.target is S.revert_worker]
                self.assertEqual(len(ocr_threads), expected_ocr)
                self.assertEqual([t.name for t in ocr_threads], [f"ocr-worker-{i}" for i in range(1, expected_ocr + 1)])
                self.assertEqual(len(rev_threads), 1)
                self.assertEqual(rev_threads[0].name, "revert-worker")
                self.assertTrue(all(t.daemon and t.started for t in created))
        finally:
            S.threading.Thread = orig_thread
            S.OCR_WORKERS = orig_workers
            S._WORKERS_STARTED = orig_started

    def test_second_worker_overlaps_drive_download_and_replace_stalls_and_cleans_up(self):
        S.ocr_pdf = self._fast_ocr
        orig_dl = self._saved["drive_download"]
        orig_replace = self._saved["drive_replace"]
        orig_mkdtemp = S.tempfile.mkdtemp
        work_dirs = []

        def tracked_mkdtemp(*args, **kwargs):
            d = orig_mkdtemp(*args, **kwargs)
            work_dirs.append(d)
            return d

        S.tempfile.mkdtemp = tracked_mkdtemp
        try:
            # 1. Job 0 blocks in drive_download(); job 1 downloads, runs OCR, and finishes immediately
            slow_dl_entered = threading.Event()
            slow_dl_gate = threading.Event()

            def selective_dl(file_id, token, dest, revision=None):
                if file_id == "FILE_SLOW_DL_01":
                    slow_dl_entered.set()
                    slow_dl_gate.wait(10)
                return orig_dl(file_id, token, dest, revision=revision)

            S.drive_download = selective_dl
            self.add("FILE_SLOW_DL_01")
            self.add("FILE_FAST_DL_01")
            t_slow, t_fast = tok("u_slow_dl"), tok("u_fast_dl")

            jid_slow = self.submit(t_slow, "FILE_SLOW_DL_01", action="flatten")[1]["jobId"]
            self.assertTrue(slow_dl_entered.wait(5), "slow download did not start")

            jid_fast = self.submit(t_fast, "FILE_FAST_DL_01", action="flatten")[1]["jobId"]
            st_fast = self.wait(jid_fast, t_fast, timeout=5)
            self.assertEqual(st_fast["status"], "done")
            self.assertFalse(slow_dl_gate.is_set(), "fast job must finish while slow job is still downloading")

            slow_dl_gate.set()
            self.assertEqual(self.wait(jid_slow, t_slow, timeout=5)["status"], "done")
            S.drive_download = orig_dl

            # 2. Job 0 blocks in drive_replace(); job 1 downloads, runs OCR, and finishes immediately
            slow_rep_entered = threading.Event()
            slow_rep_gate = threading.Event()

            def selective_replace(file_id, path, token, app_properties):
                if file_id == "FILE_SLOW_REP_01":
                    slow_rep_entered.set()
                    slow_rep_gate.wait(10)
                return orig_replace(file_id, path, token, app_properties)

            S.drive_replace = selective_replace
            self.add("FILE_SLOW_REP_01")
            self.add("FILE_FAST_REP_01")
            t_rep_slow, t_rep_fast = tok("u_slow_rep"), tok("u_fast_rep")

            jid_rep_slow = self.submit(t_rep_slow, "FILE_SLOW_REP_01", action="replace")[1]["jobId"]
            self.assertTrue(slow_rep_entered.wait(5), "slow replace did not start")

            jid_rep_fast = self.submit(t_rep_fast, "FILE_FAST_REP_01", action="flatten")[1]["jobId"]
            st_rep_fast = self.wait(jid_rep_fast, t_rep_fast, timeout=5)
            self.assertEqual(st_rep_fast["status"], "done")
            self.assertFalse(slow_rep_gate.is_set(), "fast job must finish while slow job is still uploading")

            slow_rep_gate.set()
            self.assertEqual(self.wait(jid_rep_slow, t_rep_slow, timeout=5)["status"], "done")
            S.drive_replace = orig_replace

            # 3. Failing job also clears token and cleans up its temporary work directory
            t_fail = tok("u_fail_cleanup")
            jid_fail = self.submit(t_fail, "FILE_MISSING_999", action="flatten")[1]["jobId"]
            st_fail = self.wait(jid_fail, t_fail, timeout=5)
            self.assertEqual(st_fail["status"], "error")

            with S.JOBS_LOCK:
                for jid in (jid_slow, jid_fast, jid_rep_slow, jid_rep_fast, jid_fail):
                    self.assertIsNone(S.JOBS[jid]["_token"])
            self.assertGreaterEqual(len(work_dirs), 5)
            for d in work_dirs:
                self.assertFalse(os.path.exists(d), f"temporary work dir was not cleaned up: {d}")
        finally:
            S.tempfile.mkdtemp = orig_mkdtemp

    def test_ocr_lock_serializes_concurrent_ocr_pdf_across_workers(self):
        orig_dl = self._saved["drive_download"]
        dl_barrier = threading.Barrier(2, timeout=5)
        state_lock = threading.Lock()
        in_flight = 0
        max_in_flight = 0

        def synced_dl(file_id, token, dest, revision=None):
            res = orig_dl(file_id, token, dest, revision=revision)
            dl_barrier.wait()
            return res

        def counting_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            nonlocal in_flight, max_in_flight
            with state_lock:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
            try:
                self.assertTrue(call(self.base, "GET", "/health")[1]["busy"])
                time.sleep(0.15)
                return self._fast_ocr(src, work, langs, dpi, psm, overlay, action, prep_info, on_progress)
            finally:
                with state_lock:
                    in_flight -= 1

        S.drive_download = synced_dl
        S.ocr_pdf = counting_ocr
        self.add("FILE_LOCK_01")
        self.add("FILE_LOCK_02")
        t1, t2 = tok("u_lock_1"), tok("u_lock_2")
        jid1 = self.submit(t1, "FILE_LOCK_01", action="flatten")[1]["jobId"]
        jid2 = self.submit(t2, "FILE_LOCK_02", action="flatten")[1]["jobId"]

        self.assertEqual(self.wait(jid1, t1, timeout=10)["status"], "done")
        self.assertEqual(self.wait(jid2, t2, timeout=10)["status"], "done")
        self.assertEqual(max_in_flight, 1, "OCR_LOCK must limit concurrent ocr_pdf() calls to 1")
        health = call(self.base, "GET", "/health")[1]
        self.assertEqual((health["busy"], health["queued"]), (False, 0))

    def test_two_workers_finish_multi_job_batch_faster_than_single_worker(self):
        orig_dl = self._saved["drive_download"]
        orig_upload = S.drive_upload
        state_lock = threading.Lock()
        in_flight = 0
        max_in_flight = 0
        dl_s, ocr_s, up_s = 0.08, 0.10, 0.08

        def timed_dl(file_id, token, dest, revision=None):
            time.sleep(dl_s)
            return orig_dl(file_id, token, dest, revision=revision)

        def timed_ocr(src, work, langs, dpi, psm=None, overlay=True, action="auto", prep_info=None, on_progress=None):
            nonlocal in_flight, max_in_flight
            with state_lock:
                in_flight += 1
                max_in_flight = max(max_in_flight, in_flight)
            try:
                time.sleep(ocr_s)
                return self._fast_ocr(src, work, langs, dpi, psm, overlay, action, prep_info, on_progress)
            finally:
                with state_lock:
                    in_flight -= 1

        def timed_upload(name, parents, path, token):
            time.sleep(up_s)
            return orig_upload(name, parents, path, token)

        S.drive_download = timed_dl
        S.ocr_pdf = timed_ocr
        S.drive_upload = timed_upload
        try:
            self.add("FILE_BENCH_01")
            # 1-worker serial baseline: submit 4 jobs sequentially
            t0_serial = time.monotonic()
            for i in range(4):
                t = tok(f"u_ser_{i}")
                jid = self.submit(t, "FILE_BENCH_01", action="flatten")[1]["jobId"]
                self.assertEqual(self.wait(jid, t, timeout=10)["status"], "done")
            serial_elapsed = time.monotonic() - t0_serial

            # 2-worker bounded pool: submit 4 jobs concurrently
            t0_pool = time.monotonic()
            pool_jobs = []
            for i in range(4):
                t = tok(f"u_pool_{i}")
                jid = self.submit(t, "FILE_BENCH_01", action="flatten")[1]["jobId"]
                pool_jobs.append((jid, t))
            for jid, t in pool_jobs:
                self.assertEqual(self.wait(jid, t, timeout=10)["status"], "done")
            pool_elapsed = time.monotonic() - t0_pool

            self.assertEqual(max_in_flight, 1)
            self.assertLess(
                pool_elapsed,
                serial_elapsed * 0.80,
                f"expected 2-worker pool ({pool_elapsed:.2f}s) to beat 1-worker serial ({serial_elapsed:.2f}s) by >20%",
            )
        finally:
            S.drive_upload = orig_upload


class CheckDimsTests(unittest.TestCase):
    def test_check_dims_attaches_page_detail_on_page_too_large(self):
        cases = [
            (0, 792, 300, 1),
            (612, -10, 300, 2),
            (S.MAX_PAGE_PT + 1, 792, 300, 3),
            (612, S.MAX_PAGE_PT + 1, 300, 4),
            (S.MAX_PAGE_PT, S.MAX_PAGE_PT, 600, 5),
        ]
        for w, h, dpi, page_idx in cases:
            with self.subTest(w=w, h=h, dpi=dpi, page_idx=page_idx):
                with self.assertRaises(S.PdfRejected) as ctx:
                    S._check_dims(w, h, dpi, page_idx)
                self.assertEqual(ctx.exception.code, "page_too_large")
                self.assertEqual(ctx.exception.details, {"page": page_idx})


class CountingFakeGoogle(FakeGoogle):
    tokeninfo_calls = 0
    about_calls = 0

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/tokeninfo":
            CountingFakeGoogle.tokeninfo_calls += 1
        elif path == "/drive/v3/about":
            CountingFakeGoogle.about_calls += 1
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/tokeninfo":
            CountingFakeGoogle.tokeninfo_calls += 1
        return super().do_POST()


class BatchJobApiTests(_ServerHarnessTestCase):
    """Unit and regression tests for POST /jobs/status and POST /jobs/batch (no OCR binaries required)."""

    GOOGLE_HANDLER = CountingFakeGoogle
    EXTRA_SAVED_ATTRS = ("QUEUE", "QUEUE_MAX", "INSTALLED_LANGS")

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        S.INSTALLED_LANGS = ("por", "eng", "ara", "heb")

    def setUp(self):
        super().setUp()
        CountingFakeGoogle.tokeninfo_calls = 0
        CountingFakeGoogle.about_calls = 0
        S.QUEUE_MAX = 5
        S.QUEUE = S.queue.Queue(maxsize=S.QUEUE_MAX)

    def test_batch_status_polls_10_jobs_with_single_identify_and_isolates_foreign_and_pruned(self):
        ana, bia = tok("ana"), tok("bia")
        ana_key = S.identify(ana)
        bia_key = S.identify(bia)
        now = time.time()
        with S.JOBS_LOCK:
            S.JOBS["job_q_001"] = {"id": "job_q_001", "status": "queued", "created": now, "action": "replace", "_user": ana_key}
            S.JOBS["job_r_002"] = {"id": "job_r_002", "status": "running", "created": now - 5, "started": now - 2, "action": "replace", "_user": ana_key}
            S.JOBS["job_d_003"] = {"id": "job_d_003", "status": "done", "created": now - 20, "started": now - 15, "finished": now - 1,
                                   "action": "replace", "pages": 3, "rotated": 90, "split": 1, "result_id": "FILE_RES_0003", "_user": ana_key}
            S.JOBS["job_e_004"] = {"id": "job_e_004", "status": "error", "error": "invalid_pdf", "created": now - 10, "action": "flatten", "_user": ana_key}
            S.JOBS["job_d_005"] = {"id": "job_d_005", "status": "done", "created": now - 12, "action": "revert", "result_id": "FILE_RES_0005", "_user": ana_key}
            S.JOBS["job_d_006"] = {"id": "job_d_006", "status": "done", "created": now - 14, "action": "flatten", "result_id": "FILE_RES_0006", "_user": ana_key}
            S.JOBS["job_d_007"] = {"id": "job_d_007", "status": "done", "created": now - 16, "action": "replace", "result_id": "FILE_RES_0007", "_user": ana_key}
            # Pruned job (older than JOB_TTL and finished)
            S.JOBS["job_old_08"] = {"id": "job_old_08", "status": "done", "created": now - S.JOB_TTL - 60, "action": "replace", "_user": ana_key}
            # Another user's job
            S.JOBS["job_bia_09"] = {"id": "job_bia_09", "status": "done", "created": now - 5, "action": "replace", "result_id": "SECRET_FILE_9", "_user": bia_key}
            S.IDENT_CACHE.clear()
        CountingFakeGoogle.tokeninfo_calls = 0
        CountingFakeGoogle.about_calls = 0

        ids = ["job_q_001", "job_r_002", "job_d_003", "job_e_004", "job_d_005",
               "job_d_006", "job_d_007", "job_old_08", "job_bia_09", "job_miss10"]
        code, body = call(self.base, "POST", "/jobs/status", {"jobIds": ids}, token=ana)
        self.assertEqual(code, 200)
        self.assertEqual(CountingFakeGoogle.tokeninfo_calls, 1)
        self.assertEqual(CountingFakeGoogle.about_calls, 1)

        jobs = body["jobs"]
        self.assertEqual(set(jobs.keys()), set(ids))
        self.assertEqual(jobs["job_q_001"]["status"], "queued")
        self.assertEqual(jobs["job_r_002"]["status"], "running")
        self.assertEqual(jobs["job_d_003"]["status"], "done")
        self.assertEqual(jobs["job_d_003"]["pages"], 3)
        self.assertEqual(jobs["job_e_004"]["error"], "invalid_pdf")
        # Pruned, foreign, and missing jobs return identical expired status with no data leakage
        self.assertEqual(jobs["job_old_08"], {"status": "expired"})
        self.assertEqual(jobs["job_bia_09"], {"status": "expired"})
        self.assertEqual(jobs["job_miss10"], {"status": "expired"})
        self.assertNotIn("SECRET_FILE_9", json.dumps(body))

        # Backward compatibility: GET /jobs/<id> still works
        self.assertEqual(call(self.base, "GET", "/jobs/job_d_003", token=ana)[0], 200)
        self.assertEqual(call(self.base, "GET", "/jobs/job_bia_09", token=ana)[0], 404)

    def test_batch_status_validation_and_auth(self):
        ana = tok("ana")
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": ["job_0001"]}, token=None)[0], 401)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": []}, token=ana), (200, {"jobs": {}}))
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": "not_a_list"}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": [f"job_{i:04d}" for i in range(11)]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": ["../bad"]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/status", ["not_a_dict"], token=ana)[0], 400)

        old = S.TOKENINFO
        S.IDENT_CACHE.clear()
        S.TOKENINFO = "http://127.0.0.1:9/tokeninfo"
        try:
            self.assertEqual(call(self.base, "POST", "/jobs/status", {"jobIds": ["job_0001"]}, token=ana)[0], 503)
        finally:
            S.TOKENINFO = old

    def test_batch_submit_10_items_invokes_identify_once_and_enforces_queue_max(self):
        ana = tok("ana")
        items = [{"fileId": f"ARQUIVO_BATCH_{i:02d}", "action": "replace", "lang": "por+eng"} for i in range(10)]
        code, body = call(self.base, "POST", "/jobs/batch", {"items": items}, token=ana)
        self.assertEqual(code, 200)
        self.assertEqual(CountingFakeGoogle.tokeninfo_calls, 1)
        self.assertEqual(CountingFakeGoogle.about_calls, 1)

        results = body["results"]
        self.assertEqual(len(results), 10)
        self.assertEqual([r["http"] for r in results], [202] * S.QUEUE_MAX + [503] * (10 - S.QUEUE_MAX))
        self.assertTrue(all(r["status"] == "queued" and r.get("jobId") for r in results[:S.QUEUE_MAX]))
        self.assertTrue(all(r["status"] == "error" and r["error_code"] == "queue_full" for r in results[S.QUEUE_MAX:]))
        self.assertEqual(S.QUEUE.qsize(), S.QUEUE_MAX)
        self.assertEqual(len(S.JOBS), S.QUEUE_MAX)

    def test_batch_submit_enforces_queue_max_saturation(self):
        S.QUEUE_MAX = 3
        S.QUEUE = S.queue.Queue(maxsize=3)
        ana = tok("ana")
        items = [{"fileId": f"ARQUIVO_QUEUE_{i:02d}", "action": "replace"} for i in range(5)]
        code, body = call(self.base, "POST", "/jobs/batch", {"items": items}, token=ana)
        self.assertEqual(code, 200)
        self.assertEqual([r["http"] for r in body["results"]], [202, 202, 202, 503, 503])
        self.assertEqual(S.QUEUE.qsize(), 3)
        self.assertEqual(len(S.JOBS), 3)

    def test_batch_submit_invalid_payloads_and_privacy(self):
        ana = tok("ana")
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_0001"}]}, token=None)[0], 401)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": []}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": f"ARQUIVO_00{i:02d}"} for i in range(11)]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": ["not_a_dict"]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "../bad"}]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_0001", "action": "delete"}]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_0001", "lang": "../x"}]}, token=ana)[0], 400)
        self.assertEqual(call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_0001", "psm": "99"}]}, token=ana)[0], 400)
        self.assertEqual(S.QUEUE.qsize(), 0)
        # Ensure no tokens, file IDs, or user identifiers leak into logs
        code, body = call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_SECRET_99"}]}, token=ana)
        self.assertEqual(code, 200)
        jid = body["results"][0]["jobId"]
        call(self.base, "POST", "/jobs/status", {"jobIds": [jid]}, token=ana)
        log_dump = json.dumps(self.logs)
        for secret in (ana, "ARQUIVO_SECRET_99", "perm_ana", "ana"):
            self.assertNotIn(secret, log_dump)

    def _call_with_headers(self, path, body, token):
        req = urllib.request.Request(
            self.base + path,
            method="POST",
            data=json.dumps(body).encode(),
            headers={"Authorization": "Bearer " + token},
        )
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return r.status, json.loads(r.read() or b"{}"), dict(r.headers.items())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read() or b"{}"), dict(e.headers.items())

    def test_single_and_batch_validation_and_normalization_parity(self):
        ana = tok("ana")
        # Missing fileId / non-dict payloads keep endpoint-specific error messages
        for bad_item in ("not_a_dict", {}):
            c_single, b_single = call(self.base, "POST", "/jobs", bad_item, token=ana)
            c_batch, b_batch = call(self.base, "POST", "/jobs/batch", {"items": [bad_item]}, token=ana)
            self.assertEqual((c_single, b_single), (400, {"error": "invalid JSON: fileId is required", "error_code": "missing_file_id"}))
            self.assertEqual((c_batch, b_batch), (400, {"error": "invalid item: fileId is required", "error_code": "missing_file_id"}))

        # Shared validation rules return identical 400 error strings and error_code values
        cases = [
            ({"fileId": 12345}, "invalid fileId", "invalid_file_id"),
            ({"fileId": "../bad"}, "invalid fileId", "invalid_file_id"),
            ({"fileId": "ARQUIVO_0001", "lang": "../x"}, "invalid lang or psm", "invalid_lang_or_psm"),
            ({"fileId": "ARQUIVO_0001", "psm": 99}, "invalid lang or psm", "invalid_lang_or_psm"),
            ({"fileId": "ARQUIVO_0001", "lang": "fra"}, "unsupported language", "unsupported_language"),
            ({"fileId": "ARQUIVO_0001", "action": "delete"}, "invalid action: use replace, flatten or revert", "invalid_action"),
        ]
        for payload, expected_err, expected_code in cases:
            with self.subTest(payload=payload):
                c_single, b_single = call(self.base, "POST", "/jobs", payload, token=ana)
                c_batch, b_batch = call(self.base, "POST", "/jobs/batch", {"items": [payload]}, token=ana)
                self.assertEqual((c_single, b_single), (400, {"error": expected_err, "error_code": expected_code}))
                self.assertEqual((c_batch, b_batch), (400, {"error": expected_err, "error_code": expected_code}))

        # Normalization parity: defaults, lang whitespace -> '+', psm int -> str
        S.QUEUE_MAX = 10
        S.QUEUE = S.queue.Queue(maxsize=10)
        norm_payloads = [
            {"fileId": "ARQUIVO_NORM_01"},
            {"fileId": "ARQUIVO_NORM_02", "lang": "por eng", "psm": 6, "action": "flatten"},
        ]
        expected_fields = [
            ("por+eng", None, "replace"),
            ("por+eng", "6", "flatten"),
        ]
        for payload, expected in zip(norm_payloads, expected_fields, strict=True):
            c_s, b_s = call(self.base, "POST", "/jobs", payload, token=ana)
            c_b, b_b = call(self.base, "POST", "/jobs/batch", {"items": [payload]}, token=ana)
            self.assertEqual(c_s, 202)
            self.assertEqual(c_b, 200)
            self.assertEqual(b_b["results"][0]["http"], 202)
            with S.JOBS_LOCK:
                j_s = S.JOBS[b_s["jobId"]]
                j_b = S.JOBS[b_b["results"][0]["jobId"]]
            self.assertEqual((j_s["lang"], j_s["psm"], j_s["action"]), expected)
            self.assertEqual((j_b["lang"], j_b["psm"], j_b["action"]), expected)

    def test_single_and_batch_queue_full_503_and_retry_after_parity(self):
        ana = tok("ana")
        S.QUEUE_MAX = 2
        S.QUEUE = S.queue.Queue(maxsize=2)
        for i in range(2):
            c, _ = call(self.base, "POST", "/jobs", {"fileId": f"ARQUIVO_Q_{i:02d}"}, token=ana)
            self.assertEqual(c, 202)

        c_s, b_s, h_s = self._call_with_headers("/jobs", {"fileId": "ARQUIVO_Q_99"}, token=ana)
        c_b, b_b, _ = self._call_with_headers("/jobs/batch", {"items": [{"fileId": "ARQUIVO_Q_99"}]}, token=ana)
        self.assertEqual(c_s, 503)
        self.assertEqual(h_s.get("Retry-After"), "60")
        self.assertEqual(b_s, {"error": "queue is full, try again shortly", "error_code": "queue_full"})
        self.assertEqual(c_b, 200)
        self.assertEqual(b_b["results"][0], {
            "fileId": "ARQUIVO_Q_99",
            "http": 503,
            "status": "error",
            "error": "queue is full, try again shortly",
            "error_code": "queue_full",
        })


@unittest.skipUnless(HAVE_TOOLS, "tesseract, poppler or ImageMagick missing")
class LocalizationAndErrorCodeTests(unittest.TestCase):
    """Verifies structured error_code responses across HTTP errors and localized flatten filename suffixes."""

    @classmethod
    def setUpClass(cls):
        S.ALLOWED_AUD = {AUD}
        S.TOKEN = SERVICE_TOKEN
        cls.google = ThreadingHTTPServer(("127.0.0.1", 0), FakeGoogle)
        threading.Thread(target=cls.google.serve_forever, daemon=True).start()
        g = f"http://127.0.0.1:{cls.google.server_port}"
        S.TOKENINFO = g + "/tokeninfo"
        S.DRIVE_API = g + "/drive/v3"
        S.DRIVE_UPLOAD = g + "/upload/drive/v3"
        _ensure_worker()
        cls.srv = ThreadingHTTPServer(("127.0.0.1", 0), S.Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.srv.server_port}"
        cls.tmp = tempfile.mkdtemp()
        cls.pdf = os.path.join(cls.tmp, "scan.pdf")
        synthetic_pdf(cls.pdf)
        with open(cls.pdf, "rb") as f:
            cls.scan_pdf = f.read()

    @classmethod
    def tearDownClass(cls):
        cls.srv.shutdown()
        cls.srv.server_close()
        cls.google.shutdown()
        cls.google.server_close()
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self._orig_queue_max = S.QUEUE_MAX
        self._orig_limiter = S.IP_LIMITER
        self._orig_installed = S.INSTALLED_LANGS
        S.INSTALLED_LANGS = ("por", "eng")
        FakeGoogle.files, FakeGoogle.uploads, FakeGoogle.gate, FakeGoogle.after_download = {}, [], None, None
        FakeGoogle.pins = []
        FakeGoogle.requests = []
        FakeGoogle.tokeninfo_requests = []
        with S.JOBS_LOCK:
            S.JOBS.clear()
            S.IDENT_CACHE.clear()
            S.IDENT_NEG_CACHE.clear()
        S.IP_LIMITER.clear()
        while not S.QUEUE.empty():
            try:
                S.QUEUE.get_nowait()
                S.QUEUE.task_done()
            except S.queue.Empty:
                break

    def tearDown(self):
        S.QUEUE_MAX = self._orig_queue_max
        S.IP_LIMITER = self._orig_limiter
        S.INSTALLED_LANGS = self._orig_installed

    def _wait_job(self, jid, token):
        deadline = time.time() + 60
        while time.time() < deadline:
            c, b = call(self.base, "GET", f"/jobs/{jid}", token=token)
            if c == 200 and b["status"] in ("done", "error"):
                return b
            time.sleep(0.05)
        self.fail(f"job {jid} did not finish")

    def _post_process(self, path, data, token):
        req = urllib.request.Request(
            self.base + path,
            method="POST",
            data=data,
            headers={"Authorization": "Bearer " + token, "Content-Type": "application/pdf"},
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                return resp.status, json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def test_http_error_responses_include_error_code_and_legacy_error(self):
        ana = tok("ana")
        # 401 unauthorized (missing/invalid Bearer token)
        c401, b401 = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_0001"}, token="short")
        self.assertEqual(c401, 401)
        self.assertEqual(b401["error_code"], "unauthorized")
        self.assertEqual(b401["error"], "unauthorized")

        # 401 unauthorized on /process
        c_proc_401, b_proc_401 = self._post_process("/process", b"%PDF-1.4", token="wrong-token")
        self.assertEqual(c_proc_401, 401)
        self.assertEqual(b_proc_401["error_code"], "unauthorized")
        self.assertEqual(b_proc_401["error"], "unauthorized")

        # 400 unsupported_language on /jobs and /process
        c_lang, b_lang = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_0001", "lang": "fra"}, token=ana)
        self.assertEqual(c_lang, 400)
        self.assertEqual(b_lang["error_code"], "unsupported_language")
        self.assertEqual(b_lang["error"], "unsupported language")

        c_plang, b_plang = self._post_process("/process?lang=fra", b"%PDF-1.4", token=S.TOKEN)
        self.assertEqual(c_plang, 400)
        self.assertEqual(b_plang["error_code"], "unsupported_language")
        self.assertEqual(b_plang["error"], "unsupported language")

        # 429 rate_limited from IP limiter
        S.IP_LIMITER = S.IPRateLimiter(burst=1, rate=0.01)
        c_ok, _ = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_0001"}, token="short")
        self.assertEqual(c_ok, 401)
        c_rl, b_rl = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_0001"}, token="short")
        self.assertEqual(c_rl, 429)
        self.assertEqual(b_rl["error_code"], "rate_limited")
        self.assertEqual(b_rl["error"], "too many requests, try again shortly")
        S.IP_LIMITER = self._orig_limiter

        # 503 queue_full on /jobs and /jobs/batch
        orig_queue = S.QUEUE
        full_q = S.queue.Queue(maxsize=1)
        full_q.put_nowait({"id": "placeholder"})
        S.QUEUE = full_q
        try:
            c_q, b_q = call(self.base, "POST", "/jobs", {"fileId": "ARQUIVO_QFULL_1"}, token=ana)
            self.assertEqual(c_q, 503)
            self.assertEqual(b_q["error_code"], "queue_full")
            self.assertEqual(b_q["error"], "queue is full, try again shortly")

            c_qb, b_qb = call(self.base, "POST", "/jobs/batch", {"items": [{"fileId": "ARQUIVO_QFULL_2"}]}, token=ana)
            self.assertEqual(c_qb, 200)
            self.assertEqual(b_qb["results"][0]["http"], 503)
            self.assertEqual(b_qb["results"][0]["error_code"], "queue_full")
            self.assertEqual(b_qb["results"][0]["error"], "queue is full, try again shortly")
        finally:
            S.QUEUE = orig_queue

    def test_flatten_suffix_defaults_to_english_and_localizes_for_pt_br(self):
        ana = tok("ana")
        for fid in ("FILE_FLAT_EN_1", "FILE_FLAT_PT_1", "FILE_FLAT_FB_1"):
            FakeGoogle.files[fid] = {
                "meta": {
                    "id": fid,
                    "name": "Relatorio.pdf",
                    "mimeType": "application/pdf",
                    "size": str(len(self.scan_pdf)),
                    "parents": ["FOLDER_1"],
                },
                "data": self.scan_pdf,
                "revisions": {"rev1": self.scan_pdf},
                "head": "rev1",
                "pinned": set(),
                "props": {},
            }

        # Default (omitted uiLang) -> " (flatten).pdf"
        c1, b1 = call(self.base, "POST", "/jobs", {"fileId": "FILE_FLAT_EN_1", "action": "flatten", "lang": "por+eng"}, token=ana)
        self.assertEqual(c1, 202)
        st1 = self._wait_job(b1["jobId"], ana)
        self.assertEqual(st1["status"], "done", st1)
        self.assertEqual(FakeGoogle.uploads[-1][1]["name"], "Relatorio (flatten).pdf")

        # Explicit pt-BR -> " (achatado).pdf"
        c2, b2 = call(
            self.base,
            "POST",
            "/jobs",
            {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": "pt-BR"},
            token=ana,
        )
        self.assertEqual(c2, 202)
        st2 = self._wait_job(b2["jobId"], ana)
        self.assertEqual(st2["status"], "done", st2)
        self.assertEqual(FakeGoogle.uploads[-1][1]["name"], "Relatorio (achatado).pdf")

        # Batch submission with explicit pt-BR, normalized variants, unknown locale, and None.
        # Keep each batch within QUEUE_MAX (default 5) so queuing cannot race with the worker.
        batch_cases = (
            (
                [
                    {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": "pt-BR"},
                    {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": "pt"},
                    {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": "pt-br"},
                ],
                [
                    "Relatorio (achatado).pdf",
                    "Relatorio (achatado).pdf",
                    "Relatorio (achatado).pdf",
                ],
            ),
            (
                [
                    {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": "pt_BR"},
                    {"fileId": "FILE_FLAT_FB_1", "action": "flatten", "lang": "por+eng", "uiLang": "fr"},
                    {"fileId": "FILE_FLAT_FB_1", "action": "flatten", "lang": "por+eng", "uiLang": None},
                ],
                [
                    "Relatorio (achatado).pdf",
                    "Relatorio (flatten).pdf",
                    "Relatorio (flatten).pdf",
                ],
            ),
        )
        for items, expected_names in batch_cases:
            c3, b3 = call(
                self.base,
                "POST",
                "/jobs/batch",
                {"items": items},
                token=ana,
            )
            self.assertEqual(c3, 200)
            for item in b3["results"]:
                self.assertEqual(item["http"], 202, item)
                st = self._wait_job(item["jobId"], ana)
                self.assertEqual(st["status"], "done", st)
            recent_names = [u[1]["name"] for u in FakeGoogle.uploads[-len(items):]]
            self.assertCountEqual(recent_names, expected_names)

        # Single /jobs with normalized variants and explicit None
        for ui_lang, expected_name in (
            ("pt", "Relatorio (achatado).pdf"),
            ("pt-br", "Relatorio (achatado).pdf"),
            ("pt_BR", "Relatorio (achatado).pdf"),
            ("fr", "Relatorio (flatten).pdf"),
            (None, "Relatorio (flatten).pdf"),
        ):
            c_var, b_var = call(
                self.base,
                "POST",
                "/jobs",
                {"fileId": "FILE_FLAT_PT_1", "action": "flatten", "lang": "por+eng", "uiLang": ui_lang},
                token=ana,
            )
            self.assertEqual(c_var, 202)
            st_var = self._wait_job(b_var["jobId"], ana)
            self.assertEqual(st_var["status"], "done", st_var)
            self.assertEqual(FakeGoogle.uploads[-1][1]["name"], expected_name)


class UiLangNormalizationTests(unittest.TestCase):
    def test_normalize_ui_lang_variants_and_fallbacks(self):
        for variant in ("pt", "PT", "  pt  ", "pt-br", "PT-BR", "pt-BR", "pt_BR", "pt_br", " pt_BR "):
            self.assertEqual(S._normalize_ui_lang(variant), "pt-BR", repr(variant))
        for fallback in ("en", "en-US", "fr", "pt-PT", "", "   ", None, 123, ["pt-BR"]):
            self.assertEqual(S._normalize_ui_lang(fallback), "en", repr(fallback))


class LazyPageInspectionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ocr_lazy_inspect_")

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    @staticmethod
    def _add_font(writer):
        from pypdf.generic import DictionaryObject, NameObject

        return writer._add_object(DictionaryObject({
            NameObject("/Type"): NameObject("/Font"),
            NameObject("/Subtype"): NameObject("/Type1"),
            NameObject("/BaseFont"): NameObject("/Helvetica"),
        }))

    @staticmethod
    def _add_image(writer):
        from pypdf.generic import DecodedStreamObject, NameObject, NumberObject

        img = DecodedStreamObject()
        img[NameObject("/Type")] = NameObject("/XObject")
        img[NameObject("/Subtype")] = NameObject("/Image")
        img[NameObject("/Width")] = NumberObject(1)
        img[NameObject("/Height")] = NumberObject(1)
        img[NameObject("/ColorSpace")] = NameObject("/DeviceGray")
        img[NameObject("/BitsPerComponent")] = NumberObject(8)
        img.set_data(b"\xff")
        return writer._add_object(img)

    def _build_mixed_pdf(self, path, page_kinds):
        """Creates a PDF where each entry in page_kinds is 'scanned' or 'digital'."""
        from pypdf import PdfWriter
        from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject

        writer = PdfWriter()
        font_ref = self._add_font(writer)
        img_ref = self._add_image(writer)
        for idx, kind in enumerate(page_kinds, 1):
            page = writer.add_blank_page(width=612, height=792)
            stream = DecodedStreamObject()
            if kind == "scanned":
                page[NameObject("/Resources")] = DictionaryObject({
                    NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
                    NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref}),
                })
                stream.set_data(
                    f"q 612 0 0 792 0 0 cm /Im1 Do Q\nq BT 3 Tr /F1 12 Tf 72 700 Td (Scanned page {idx}) Tj ET Q\n"
                    .encode("latin-1")
                )
            else:
                page[NameObject("/Resources")] = DictionaryObject({
                    NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
                })
                stream.set_data(
                    f"q BT 0 Tr /F1 12 Tf 72 700 Td (Born digital page {idx}) Tj ET Q\n".encode("latin-1")
                )
            page[NameObject("/Contents")] = writer._add_object(stream)
        with open(path, "wb") as f:
            writer.write(f)

    def test_analyze_content_stream_short_circuits_on_visible_text_and_nested_forms(self):
        from unittest import mock

        from pypdf import PdfWriter
        from pypdf.generic import (
            ArrayObject,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
        )

        writer = PdfWriter()
        font_ref = self._add_font(writer)

        # Page 1: 4 Form XObjects where /Fm1 has visible text; /Fm2../Fm4 must not be traversed.
        p1 = writer.add_blank_page(width=612, height=792)
        xobjs = DictionaryObject()
        draw_ops = []
        for idx in range(1, 5):
            form = DecodedStreamObject()
            form[NameObject("/Type")] = NameObject("/XObject")
            form[NameObject("/Subtype")] = NameObject("/Form")
            form[NameObject("/BBox")] = ArrayObject([
                NumberObject(0), NumberObject(0), NumberObject(612), NumberObject(792),
            ])
            form[NameObject("/Resources")] = DictionaryObject({
                NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            })
            form.set_data(f"q BT 0 Tr /F1 12 Tf 72 700 Td (Form {idx} visible text) Tj ET Q\n".encode("latin-1"))
            name = NameObject(f"/Fm{idx}")
            xobjs[name] = writer._add_object(form)
            draw_ops.append(f"q /Fm{idx} Do Q")
        p1[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): xobjs,
        })
        s1 = DecodedStreamObject()
        s1.set_data(("\n".join(draw_ops) + "\n").encode("latin-1"))
        p1[NameObject("/Contents")] = writer._add_object(s1)

        # Page 2: direct visible text before Form XObjects; zero Form XObjects should be entered.
        p2 = writer.add_blank_page(width=612, height=792)
        p2[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): xobjs,
        })
        s2 = DecodedStreamObject()
        s2.set_data(b"q BT 0 Tr /F1 12 Tf 72 700 Td (Direct visible) Tj ET Q\nq /Fm1 Do /Fm2 Do Q\n")
        p2[NameObject("/Contents")] = writer._add_object(s2)

        pdf_path = os.path.join(self.tmp, "nested_forms.pdf")
        with open(pdf_path, "wb") as f:
            writer.write(f)

        orig_analyze = S._analyze_content_stream
        calls_p1 = 0

        def count_p1(*args, **kwargs):
            nonlocal calls_p1
            calls_p1 += 1
            return orig_analyze(*args, **kwargs)

        with mock.patch.object(S, "_analyze_content_stream", side_effect=count_p1):
            self.assertFalse(S._ReplaceableOcrInspector(pdf_path).is_replaceable(1))
        self.assertEqual(calls_p1, 2)

        calls_p2 = 0

        def count_p2(*args, **kwargs):
            nonlocal calls_p2
            calls_p2 += 1
            return orig_analyze(*args, **kwargs)

        with mock.patch.object(S, "_analyze_content_stream", side_effect=count_p2):
            self.assertFalse(S._ReplaceableOcrInspector(pdf_path).is_replaceable(2))
        self.assertEqual(calls_p2, 1)

    def test_partial_ocr_only_inspects_suspect_pages_and_opens_reader_once(self):
        from unittest import mock

        import pypdf

        n = 20
        pdf_path = os.path.join(self.tmp, "partial_20.pdf")
        self._build_mixed_pdf(pdf_path, ["scanned"] * n)

        clean_text = " ".join(["primeira pagina laranja com texto bastante limpo e legivel"] * 8)
        garbled_text = "l!1~ @# x9! _^% k0# |l1! ~@# z8* q$% w&* v4#"
        texts = dict.fromkeys(range(1, n + 1), clean_text)
        texts[5] = garbled_text

        orig_reader = pypdf.PdfReader
        orig_analyze = S._analyze_content_stream
        reader_opens = 0
        analyze_calls = 0

        def tracked_reader(*args, **kwargs):
            nonlocal reader_opens
            reader_opens += 1
            return orig_reader(*args, **kwargs)

        def tracked_analyze(*args, **kwargs):
            nonlocal analyze_calls
            analyze_calls += 1
            return orig_analyze(*args, **kwargs)

        fake_info = mock.Mock(returncode=0, stdout=f"Pages:          {n}\nEncrypted:      no\n")
        ocr_pages_called = []

        def fake_ocr(_src, _work, page_list, *_args, **_kwargs):
            ocr_pages_called.append(list(page_list))
            return [], {p: f"p{p}" for p in page_list}, [], 0

        with (
            mock.patch.object(pypdf, "PdfReader", side_effect=tracked_reader),
            mock.patch.object(S, "_analyze_content_stream", side_effect=tracked_analyze),
            mock.patch.object(S, "run", return_value=fake_info),
            mock.patch.object(S, "validate_page_sizes", return_value=([(612.0, 792.0)] * n, "")),
            mock.patch.object(S, "extract_page_texts", return_value=texts),
            mock.patch.object(S, "overlay_safe", return_value=True),
            mock.patch.object(S, "_ocr_pages_to_text_pdfs", side_effect=fake_ocr),
            mock.patch.object(S, "_extract_batch_page_texts", return_value={5: garbled_text}),
        ):
            with self.assertRaises(S.PdfRejected) as ctx:
                S._ocr_pdf(pdf_path, self.tmp, "por+eng", 300, psm=3, overlay=True, action="replace")
        self.assertEqual(ctx.exception.code, "already_searchable")
        self.assertEqual(reader_opens, 1)
        self.assertEqual(analyze_calls, 1)
        self.assertEqual(ocr_pages_called, [[5]])

    def test_missing_pages_without_suspects_never_opens_pdf_reader(self):
        from unittest import mock

        import pypdf

        n = 10
        pdf_path = os.path.join(self.tmp, "missing_10.pdf")
        self._build_mixed_pdf(pdf_path, ["scanned"] * n)

        clean_text = " ".join(["primeira pagina laranja com texto bastante limpo e legivel"] * 8)
        texts = {i: (clean_text if i <= 8 else "") for i in range(1, n + 1)}

        reader_opens = 0
        analyze_calls = 0

        def fail_reader(*_args, **_kwargs):
            nonlocal reader_opens
            reader_opens += 1
            raise AssertionError("PdfReader should not be opened when no suspects exist and missing_pages is non-empty")

        def fail_analyze(*_args, **_kwargs):
            nonlocal analyze_calls
            analyze_calls += 1
            raise AssertionError("_analyze_content_stream should not be called")

        fake_info = mock.Mock(returncode=0, stdout=f"Pages:          {n}\nEncrypted:      no\n")

        class _StopAfterUpgradeCheck(Exception):
            pass

        with (
            mock.patch.object(pypdf, "PdfReader", side_effect=fail_reader),
            mock.patch.object(S, "_analyze_content_stream", side_effect=fail_analyze),
            mock.patch.object(S, "run", return_value=fake_info),
            mock.patch.object(S, "validate_page_sizes", return_value=([(612.0, 792.0)] * n, "")),
            mock.patch.object(S, "extract_page_texts", return_value=texts),
            mock.patch.object(S, "overlay_safe", return_value=True),
            mock.patch.object(S, "_ocr_pages_to_text_pdfs", side_effect=_StopAfterUpgradeCheck),
        ):
            with self.assertRaises(_StopAfterUpgradeCheck):
                S._ocr_pdf(pdf_path, self.tmp, "por+eng", 300, psm=3, overlay=True, action="replace")
        self.assertEqual(reader_opens, 0)
        self.assertEqual(analyze_calls, 0)

    def test_clean_searchable_pdf_probes_at_most_three_pages_when_no_improvement(self):
        from unittest import mock

        import pypdf

        n = 20
        pdf_path = os.path.join(self.tmp, "clean_20.pdf")
        self._build_mixed_pdf(pdf_path, ["scanned"] * n)

        clean_text = " ".join(["primeira pagina laranja com texto bastante limpo e legivel"] * 8)
        texts = dict.fromkeys(range(1, n + 1), clean_text)

        orig_reader = pypdf.PdfReader
        orig_analyze = S._analyze_content_stream
        reader_opens = 0
        analyze_calls = 0

        def tracked_reader(*args, **kwargs):
            nonlocal reader_opens
            reader_opens += 1
            return orig_reader(*args, **kwargs)

        def tracked_analyze(*args, **kwargs):
            nonlocal analyze_calls
            analyze_calls += 1
            return orig_analyze(*args, **kwargs)

        fake_info = mock.Mock(returncode=0, stdout=f"Pages:          {n}\nEncrypted:      no\n")
        ocr_pages_called = []

        def fake_ocr(_src, _work, page_list, *_args, **_kwargs):
            ocr_pages_called.append(list(page_list))
            return [], {p: f"p{p}" for p in page_list}, [], 0

        with (
            mock.patch.object(pypdf, "PdfReader", side_effect=tracked_reader),
            mock.patch.object(S, "_analyze_content_stream", side_effect=tracked_analyze),
            mock.patch.object(S, "run", return_value=fake_info),
            mock.patch.object(S, "validate_page_sizes", return_value=([(612.0, 792.0)] * n, "")),
            mock.patch.object(S, "extract_page_texts", return_value=texts),
            mock.patch.object(S, "overlay_safe", return_value=True),
            mock.patch.object(S, "_ocr_pages_to_text_pdfs", side_effect=fake_ocr),
            mock.patch.object(
                S, "_extract_batch_page_texts", side_effect=lambda m: dict.fromkeys(m, clean_text),
            ),
        ):
            with self.assertRaises(S.PdfRejected) as ctx:
                S._ocr_pdf(pdf_path, self.tmp, "por+eng", 300, psm=3, overlay=True, action="replace")
        self.assertEqual(ctx.exception.code, "already_searchable")
        self.assertEqual(reader_opens, 1)
        self.assertEqual(analyze_calls, 3)
        self.assertEqual(len(ocr_pages_called), 1)
        self.assertEqual(len(ocr_pages_called[0]), 3)

    def test_mixed_document_probe_fallback_and_cached_remaining_inspection(self):
        from unittest import mock

        import pypdf

        # Pages 1-2 are born-digital cover pages; pages 3-10 are replaceable scanned pages.
        kinds = ["digital", "digital"] + ["scanned"] * 8
        n = len(kinds)
        pdf_path = os.path.join(self.tmp, "mixed_10.pdf")
        self._build_mixed_pdf(pdf_path, kinds)

        base_text = " ".join(["texto antigo razoavel com algumas palavras simples"] * 6)
        better_text = " ".join(["primeira pagina laranja com texto muito limpo completo e legivel"] * 20)
        texts = dict.fromkeys(range(1, n + 1), base_text)

        orig_reader = pypdf.PdfReader
        orig_analyze = S._analyze_content_stream
        reader_opens = 0
        analyze_calls = 0

        def tracked_reader(*args, **kwargs):
            nonlocal reader_opens
            reader_opens += 1
            return orig_reader(*args, **kwargs)

        def tracked_analyze(*args, **kwargs):
            nonlocal analyze_calls
            analyze_calls += 1
            return orig_analyze(*args, **kwargs)

        fake_info = mock.Mock(returncode=0, stdout=f"Pages:          {n}\nEncrypted:      no\n")
        ocr_batches = []
        stripped_pages = []

        def fake_ocr(_src, _work, page_list, *_args, **_kwargs):
            ocr_batches.append(list(page_list))
            return [], {p: f"p{p}" for p in page_list}, [], 0

        def fake_strip(_src, _dst, pages_to_strip):
            stripped_pages.extend(pages_to_strip)
            return False  # cleanly abort upgrade after recording upgraded pages

        with (
            mock.patch.object(pypdf, "PdfReader", side_effect=tracked_reader),
            mock.patch.object(S, "_analyze_content_stream", side_effect=tracked_analyze),
            mock.patch.object(S, "run", return_value=fake_info),
            mock.patch.object(S, "validate_page_sizes", return_value=([(612.0, 792.0)] * n, "")),
            mock.patch.object(S, "extract_page_texts", return_value=texts),
            mock.patch.object(S, "overlay_safe", return_value=True),
            mock.patch.object(S, "_ocr_pages_to_text_pdfs", side_effect=fake_ocr),
            mock.patch.object(
                S, "_extract_batch_page_texts", side_effect=lambda m: dict.fromkeys(m, better_text),
            ),
            mock.patch.object(S, "strip_invisible_text_from_pages", side_effect=fake_strip),
        ):
            with self.assertRaises(S.PdfRejected) as ctx:
                S._ocr_pdf(pdf_path, self.tmp, "por+eng", 300, psm=3, overlay=True, action="replace")
        self.assertEqual(ctx.exception.code, "already_searchable")
        self.assertEqual(reader_opens, 1)
        # Each of the 10 pages was inspected at most once (cache prevented re-parsing).
        self.assertEqual(analyze_calls, 10)
        # Initial probe [1, 5, 10] hits born-digital page 1, skips born-digital page 2, picks page 3.
        self.assertEqual(ocr_batches[0], [3, 5, 10])
        # After probe wins, only remaining replaceable pages [4, 6, 7, 8, 9] are OCR'd.
        self.assertEqual(ocr_batches[1], [4, 6, 7, 8, 9])
        # Born-digital pages 1 and 2 are never stripped.
        self.assertEqual(sorted(stripped_pages), [3, 4, 5, 6, 7, 8, 9, 10])

    def test_text_mode_helper_handles_q_underflow_and_invalid_tr(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ContentStream,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
        )

        # Direct state-machine checks: q/Q nesting, Q underflow fallback to 0, and invalid Tr operands.
        ops = [
            ([3], b"Tr"),
            ([], b"q"),
            ([0], b"Tr"),
            ([], b"Q"),        # restores 3
            ([b"bad"], b"Tr"), # ValueError -> ignored, stays 3
            ([None], b"Tr"),   # TypeError -> ignored, stays 3
            ([], b"Tr"),       # empty operands -> ignored, stays 3
            ([b"invis"], b"Tj"),
            ([], b"Q"),        # stack underflow -> resets to 0
            ([], b"Q"),        # repeated underflow -> stays 0
            ([b"vis"], b"Tj"),
        ]
        modes = [(op, tr) for _operands, op, tr in S._iter_ops_with_text_mode(ops)]
        self.assertEqual(
            modes,
            [
                (b"Tr", 3),
                (b"q", 3),
                (b"Tr", 0),
                (b"Q", 3),
                (b"Tr", 3),
                (b"Tr", 3),
                (b"Tr", 3),
                (b"Tj", 3),
                (b"Q", 0),
                (b"Q", 0),
                (b"Tj", 0),
            ],
        )

        # Verify _analyze_content_stream and _strip_invisible_ops agree on Q underflow and invalid Tr.
        writer = PdfWriter()
        font_ref = self._add_font(writer)
        img_ref = self._add_image(writer)

        # Page 1: invalid Tr after 3 Tr keeps text invisible (both analysis and stripping agree).
        p1 = writer.add_blank_page(width=612, height=792)
        p1[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref}),
        })
        s1 = DecodedStreamObject()
        s1.set_data(b"q /Im1 Do Q\n3 Tr /bad Tr BT /F1 12 Tf (Hidden OCR) Tj ET\n")
        p1[NameObject("/Contents")] = writer._add_object(s1)

        # Page 2: Q underflow resets mode to 0, making subsequent text visible (neither replaceable nor stripped).
        p2 = writer.add_blank_page(width=612, height=792)
        p2[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref}),
        })
        s2 = DecodedStreamObject()
        s2.set_data(b"q /Im1 Do Q\n3 Tr Q BT /F1 12 Tf (Visible after underflow) Tj ET\n")
        p2[NameObject("/Contents")] = writer._add_object(s2)

        pdf_path = os.path.join(self.tmp, "tr_edge_cases.pdf")
        with open(pdf_path, "wb") as f:
            writer.write(f)

        reader = PdfReader(pdf_path)
        self.assertEqual(
            S._analyze_content_stream(reader.pages[0].get_contents(), reader.pages[0].get("/Resources"), reader, set()),
            (True, False, True),
        )
        self.assertEqual(
            S._analyze_content_stream(reader.pages[1].get_contents(), reader.pages[1].get("/Resources"), reader, set()),
            (True, True, False),
        )

        cs1 = ContentStream(reader.pages[0].get_contents(), reader)
        self.assertTrue(S._strip_invisible_ops(cs1))
        self.assertNotIn(b"Tj", [op for _operands, op in cs1.operations])

        cs2 = ContentStream(reader.pages[1].get_contents(), reader)
        self.assertFalse(S._strip_invisible_ops(cs2))
        self.assertIn(b"Tj", [op for _operands, op in cs2.operations])

    def test_form_xobject_cycle_terminates_in_analysis_and_stripping(self):
        from pypdf import PdfReader, PdfWriter
        from pypdf.generic import (
            ArrayObject,
            ContentStream,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
        )

        # Helper edge cases: non-dict resources, non-Form XObjects, and duplicate Form claims.
        self.assertIsNone(S._get_resource_xobjects(None))
        self.assertIsNone(S._get_resource_xobjects({}))
        self.assertIsNone(S._get_resource_xobjects({"/XObject": "not-a-dict"}))
        visited = set()
        self.assertFalse(S._claim_form_xobject("not-a-dict", visited))
        self.assertFalse(S._claim_form_xobject({"/Subtype": "/Image"}, visited))
        fake_form = {"/Subtype": "/Form"}
        self.assertTrue(S._claim_form_xobject(fake_form, visited))
        self.assertFalse(S._claim_form_xobject(fake_form, visited))

        # Build a cyclic Form XObject graph: page -> /Fm1 (image + /Fm2) -> /Fm2 (3 Tr OCR + /Fm1).
        writer = PdfWriter()
        font_ref = self._add_font(writer)
        img_ref = self._add_image(writer)
        bbox = ArrayObject([NumberObject(0), NumberObject(0), NumberObject(612), NumberObject(792)])

        fm1 = DecodedStreamObject()
        fm1[NameObject("/Type")] = NameObject("/XObject")
        fm1[NameObject("/Subtype")] = NameObject("/Form")
        fm1[NameObject("/BBox")] = bbox
        fm1.set_data(b"q /Im1 Do /Fm2 Do Q\n")

        fm2 = DecodedStreamObject()
        fm2[NameObject("/Type")] = NameObject("/XObject")
        fm2[NameObject("/Subtype")] = NameObject("/Form")
        fm2[NameObject("/BBox")] = bbox
        fm2.set_data(b"q BT 3 Tr /F1 12 Tf 10 10 Td (Cyclic OCR) Tj ET /Fm1 Do Q\n")

        fm1_ref = writer._add_object(fm1)
        fm2_ref = writer._add_object(fm2)

        fm1[NameObject("/Resources")] = DictionaryObject({
            NameObject("/XObject"): DictionaryObject({
                NameObject("/Im1"): img_ref,
                NameObject("/Fm2"): fm2_ref,
            }),
        })
        fm2[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): fm1_ref}),
        })

        page = writer.add_blank_page(width=612, height=792)
        page[NameObject("/Resources")] = DictionaryObject({
            NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): fm1_ref}),
        })
        page_stream = DecodedStreamObject()
        page_stream.set_data(b"q /Fm1 Do Q\n")
        page[NameObject("/Contents")] = writer._add_object(page_stream)

        pdf_path = os.path.join(self.tmp, "cyclic_forms.pdf")
        with open(pdf_path, "wb") as f:
            writer.write(f)

        reader = PdfReader(pdf_path)
        self.assertEqual(
            S._analyze_content_stream(
                reader.pages[0].get_contents(),
                reader.pages[0].get("/Resources"),
                reader,
                set(),
            ),
            (True, False, True),
        )
        self.assertTrue(S._is_page_replaceable_ocr(reader, 1))

        strip_writer = PdfWriter()
        strip_writer.append(reader)
        strip_res = strip_writer.pages[0].get("/Resources")
        self.assertTrue(S._strip_form_xobjects(strip_res, strip_writer, set()))

        # Confirm the invisible text inside /Fm2 was removed without infinite recursion.
        fm1_after = S._get_resource_xobjects(strip_res)["/Fm1"].get_object()
        fm2_after = S._get_resource_xobjects(fm1_after.get("/Resources"))["/Fm2"].get_object()
        fm2_ops = [op for _operands, op in ContentStream(fm2_after, strip_writer).operations]
        self.assertNotIn(b"Tj", fm2_ops)
        self.assertIn(b"Do", fm2_ops)

    def test_born_digital_probe_fallback_caps_inspection_and_skips_content_stream_parse(self):
        from unittest import mock

        import pypdf
        from pypdf import PdfWriter
        from pypdf.generic import (
            ContentStream,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
        )

        n = 100
        pdf_path = os.path.join(self.tmp, "born_digital_100.pdf")
        writer = PdfWriter()
        font_ref = self._add_font(writer)
        for idx in range(1, n + 1):
            page = writer.add_blank_page(width=612, height=792)
            page[NameObject("/Resources")] = DictionaryObject({
                NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            })
            stream = DecodedStreamObject()
            stream.set_data(f"q BT /F1 12 Tf 72 700 Td (Born digital page {idx}) Tj ET Q\n".encode("latin-1"))
            page[NameObject("/Contents")] = writer._add_object(stream)
        with open(pdf_path, "wb") as f:
            writer.write(f)

        clean_text = " ".join(["documento digital limpo com texto perfeitamente legivel e estruturado"] * 12)
        texts = dict.fromkeys(range(1, n + 1), clean_text)
        fake_info = mock.Mock(returncode=0, stdout=f"Pages:          {n}\nEncrypted:      no\n")

        orig_reader = pypdf.PdfReader
        orig_analyze = S._analyze_content_stream
        orig_cs = ContentStream
        reader_opens = 0
        analyze_calls = 0
        cs_calls = 0

        def tracked_reader(*args, **kwargs):
            nonlocal reader_opens
            reader_opens += 1
            return orig_reader(*args, **kwargs)

        def tracked_analyze(*args, **kwargs):
            nonlocal analyze_calls
            analyze_calls += 1
            return orig_analyze(*args, **kwargs)

        def tracked_cs(*args, **kwargs):
            nonlocal cs_calls
            cs_calls += 1
            return orig_cs(*args, **kwargs)

        with (
            mock.patch.object(pypdf, "PdfReader", side_effect=tracked_reader),
            mock.patch.object(S, "_analyze_content_stream", side_effect=tracked_analyze),
            mock.patch("pypdf.generic.ContentStream", side_effect=tracked_cs),
            mock.patch.object(S, "run", return_value=fake_info),
            mock.patch.object(S, "validate_page_sizes", return_value=([(612.0, 792.0)] * n, "")),
            mock.patch.object(S, "extract_page_texts", return_value=texts),
            mock.patch.object(S, "overlay_safe", return_value=True),
        ):
            with self.assertRaises(S.PdfRejected) as ctx:
                S._ocr_pdf(pdf_path, self.tmp, "por+eng", 300, psm=3, overlay=True, action="replace")
        self.assertEqual(ctx.exception.code, "already_searchable")
        self.assertEqual(reader_opens, 1)
        self.assertEqual(analyze_calls, S.PROBE_INSPECT_MAX)
        self.assertEqual(cs_calls, 0)

    def test_precheck_falls_through_for_literal_tr_and_form_xobjects(self):
        from unittest import mock

        from pypdf import PdfWriter
        from pypdf.generic import (
            ArrayObject,
            ContentStream,
            DecodedStreamObject,
            DictionaryObject,
            NameObject,
            NumberObject,
        )

        writer = PdfWriter()
        font_ref = self._add_font(writer)
        img_ref = self._add_image(writer)

        # Page 1: born-digital text containing literal "Tr" substring (must fall through and return False).
        p1 = writer.add_blank_page(width=612, height=792)
        p1[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
        })
        s1 = DecodedStreamObject()
        s1.set_data(b"q BT /F1 12 Tf 72 700 Td (Translation report) Tj ET Q\n")
        p1[NameObject("/Contents")] = writer._add_object(s1)

        # Page 2: outer stream has no "Tr", but a Form XObject contains the invisible OCR text and image.
        p2 = writer.add_blank_page(width=612, height=792)
        form = DecodedStreamObject()
        form[NameObject("/Type")] = NameObject("/XObject")
        form[NameObject("/Subtype")] = NameObject("/Form")
        form[NameObject("/BBox")] = ArrayObject([
            NumberObject(0), NumberObject(0), NumberObject(612), NumberObject(792),
        ])
        form[NameObject("/Resources")] = DictionaryObject({
            NameObject("/Font"): DictionaryObject({NameObject("/F1"): font_ref}),
            NameObject("/XObject"): DictionaryObject({NameObject("/Im1"): img_ref}),
        })
        form.set_data(b"q 612 0 0 792 0 0 cm /Im1 Do Q\nq BT 3 Tr /F1 12 Tf 72 700 Td (OCR) Tj ET Q\n")
        p2[NameObject("/Resources")] = DictionaryObject({
            NameObject("/XObject"): DictionaryObject({NameObject("/Fm1"): writer._add_object(form)}),
        })
        s2 = DecodedStreamObject()
        s2.set_data(b"q /Fm1 Do Q\n")
        p2[NameObject("/Contents")] = writer._add_object(s2)

        pdf_path = os.path.join(self.tmp, "precheck_fallthrough.pdf")
        with open(pdf_path, "wb") as f:
            writer.write(f)

        orig_cs = ContentStream
        cs_calls = 0

        def tracked_cs(*args, **kwargs):
            nonlocal cs_calls
            cs_calls += 1
            return orig_cs(*args, **kwargs)

        inspector = S._ReplaceableOcrInspector(pdf_path)
        with mock.patch("pypdf.generic.ContentStream", side_effect=tracked_cs):
            self.assertFalse(inspector.is_replaceable(1))
            self.assertEqual(cs_calls, 1)
            self.assertTrue(inspector.is_replaceable(2))
            self.assertEqual(cs_calls, 3)  # outer page stream + Form XObject stream


class DetectRotationTests(unittest.TestCase):
    """Unit tests for detect_rotation early-exit strict majority voting (no external OCR binaries needed)."""

    @staticmethod
    def _osd_stdout(outcome):
        if outcome is None:
            return "Orientation in degrees: 0\nRotate: 0\nOrientation confidence: 0.50\n"
        return f"Orientation in degrees: {outcome}\nRotate: {outcome}\nOrientation confidence: {S.OSD_MIN_CONF + 1.0:.2f}\n"

    def _run_with_outcomes(self, pages, outcomes, fail_pages=()):
        """Runs S.detect_rotation with mocked S.run returning the given outcome per sampled page."""
        sampled = S.sample_pages(pages)
        outcome_by_page = dict(zip(sampled, outcomes, strict=True))
        fail_set = set(fail_pages)
        calls = []
        orig_run = S.run

        def fake_run(cmd, **kw):
            calls.append(list(cmd))
            if cmd[0] == "pdftoppm":
                page_num = int(cmd[cmd.index("-f") + 1])
                if page_num in fail_set:
                    return subprocess.CompletedProcess(cmd, 1, "", "render error")
                with open(cmd[-1] + ".pgm", "wb") as fh:
                    fh.write(b"P5\n1 1\n255\n\x00")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if cmd[0] == "tesseract":
                m = re.search(r"osd(\d{4})\.pgm$", cmd[1])
                assert m is not None
                page_num = int(m.group(1))
                return subprocess.CompletedProcess(cmd, 0, self._osd_stdout(outcome_by_page[page_num]), "")
            raise AssertionError(f"unexpected subprocess command: {cmd}")

        with tempfile.TemporaryDirectory() as work:
            S.run = fake_run
            try:
                result = S.detect_rotation("/fake/input.pdf", work, pages)
            finally:
                S.run = orig_run
            leftover = [f for f in os.listdir(work) if f.endswith(".pgm")]
        return result, calls, leftover

    def test_early_exit_after_three_matching_votes(self):
        for pages in (5, 20):
            expected_pages = S.sample_pages(pages)[:3]
            for angle in (0, 90, 180, 270):
                with self.subTest(pages=pages, angle=angle):
                    result, calls, leftover = self._run_with_outcomes(pages, [angle, angle, angle, (angle + 90) % 360, (angle + 180) % 360])
                    self.assertEqual(result, angle)
                    pdftoppm_calls = [c for c in calls if c[0] == "pdftoppm"]
                    tesseract_calls = [c for c in calls if c[0] == "tesseract"]
                    self.assertEqual(len(pdftoppm_calls), 3)
                    self.assertEqual(len(tesseract_calls), 3)
                    self.assertEqual([int(c[c.index("-f") + 1]) for c in pdftoppm_calls], expected_pages)
                    self.assertEqual(leftover, [])

    def test_early_exit_after_two_abstentions_and_two_matching_votes(self):
        for angle in (0, 90, 180, 270):
            with self.subTest(angle=angle):
                result, calls, leftover = self._run_with_outcomes(5, [None, None, angle, angle, (angle + 90) % 360])
                self.assertEqual(result, angle)
                self.assertEqual(sum(1 for c in calls if c[0] == "pdftoppm"), 4)
                self.assertEqual(sum(1 for c in calls if c[0] == "tesseract"), 4)
                self.assertEqual(leftover, [])

    def test_split_votes_evaluate_all_five_pages(self):
        result, calls, leftover = self._run_with_outcomes(5, [90, 0, 90, 0, 90])
        self.assertEqual(result, 90)
        self.assertEqual(sum(1 for c in calls if c[0] == "pdftoppm"), 5)
        self.assertEqual(sum(1 for c in calls if c[0] == "tesseract"), 5)
        self.assertEqual(leftover, [])

        tie_result, tie_calls, tie_leftover = self._run_with_outcomes(5, [90, 0, 90, 0, None])
        self.assertEqual(tie_result, 0)
        self.assertEqual(sum(1 for c in tie_calls if c[0] == "pdftoppm"), 5)
        self.assertEqual(sum(1 for c in tie_calls if c[0] == "tesseract"), 5)
        self.assertEqual(tie_leftover, [])

    def test_exhaustive_equivalence_across_all_vote_and_abstention_sequences(self):
        def reference_full_vote(outcomes):
            votes = [v for v in outcomes if v is not None]
            if not votes:
                return 0
            rot, count = collections.Counter(votes).most_common(1)[0]
            return rot if rot and count * 2 > len(votes) else 0

        alphabet = (None, 0, 90, 180, 270)
        orig_run = S.run
        with tempfile.TemporaryDirectory() as work:
            for num_pages in range(1, 6):
                sampled = S.sample_pages(num_pages)
                for seq in itertools.product(alphabet, repeat=num_pages):
                    outcome_by_page = dict(zip(sampled, seq, strict=True))

                    def fake_run(cmd, _outcomes=outcome_by_page, **kw):
                        if cmd[0] == "pdftoppm":
                            with open(cmd[-1] + ".pgm", "wb") as fh:
                                fh.write(b"")
                            return subprocess.CompletedProcess(cmd, 0, "", "")
                        m = re.search(r"osd(\d{4})\.pgm$", cmd[1])
                        assert m is not None
                        return subprocess.CompletedProcess(cmd, 0, self._osd_stdout(_outcomes[int(m.group(1))]), "")

                    S.run = fake_run
                    try:
                        actual = S.detect_rotation("/fake/input.pdf", work, num_pages)
                    finally:
                        S.run = orig_run
                    expected = reference_full_vote(seq)
                    self.assertEqual(actual, expected, f"mismatch for pages={num_pages} seq={seq}")

    def test_pdftoppm_error_skips_page_and_timeout_propagates(self):
        # Page 1 fails pdftoppm, pages 2 and 3 abstain, pages 4 and 5 agree on 270 -> returns 270
        result, calls, leftover = self._run_with_outcomes(5, [90, None, None, 270, 270], fail_pages=(1,))
        self.assertEqual(result, 270)
        self.assertEqual(sum(1 for c in calls if c[0] == "pdftoppm"), 5)
        self.assertEqual(sum(1 for c in calls if c[0] == "tesseract"), 4)
        self.assertEqual(leftover, [])

        # TimeoutExpired from tesseract propagates out of detect_rotation
        orig_run = S.run

        def timeout_run(cmd, **kw):
            if cmd[0] == "pdftoppm":
                with open(cmd[-1] + ".pgm", "wb") as fh:
                    fh.write(b"")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            raise subprocess.TimeoutExpired(cmd, timeout=1)

        with tempfile.TemporaryDirectory() as work:
            S.run = timeout_run
            try:
                with self.assertRaises(subprocess.TimeoutExpired):
                    S.detect_rotation("/fake/input.pdf", work, 5)
            finally:
                S.run = orig_run


class CreatedElsewhereTests(unittest.TestCase):
    """Tests that flatten created_elsewhere preserves created file ID and upload metrics."""

    def _run_created_elsewhere(self, upload_resp):
        job = {
            "id": "job_ce_1",
            "_file_id": "SRC_FILE_1",
            "_token": "tok_test",
            "action": "flatten",
            "lang": "por+eng",
            "ui_lang": "en",
            "status": "running",
            "created": time.time() - 5,
            "started": time.time() - 2,
        }

        def fake_download(_file_id, _token, dest):
            with open(dest, "wb") as fh:
                fh.write(b"%PDF-1.4\n%%EOF\n")
            return 16

        def fake_ocr(src, work, _lang, _dpi, _psm, **_kw):
            out = os.path.join(work, "out.pdf")
            with open(out, "wb") as fh:
                fh.write(b"%PDF-1.4\nout\n%%EOF\n")
            return out, 1, [1], "full", 0

        with (
            unittest.mock.patch.object(
                S,
                "resolve_drive_pdf_target",
                return_value=("SRC_FILE_1", {"name": "Scan.pdf", "mimeType": "application/pdf", "size": "16", "parents": ["FOLDER_1"]}),
            ),
            unittest.mock.patch.object(S, "drive_download", side_effect=fake_download),
            unittest.mock.patch.object(S, "ocr_pdf", side_effect=fake_ocr),
            unittest.mock.patch.object(S, "drive_upload", return_value=(upload_resp, 4321)),
        ):
            with self.assertRaises(S.JobError) as cm:
                S.process_job(job)
        self.assertEqual(cm.exception.code, "created_elsewhere")
        with S.JOBS_LOCK:
            job["status"] = "error"
            job["error"] = cm.exception.code
            job["finished"] = time.time()
            pub = S._public_state_locked(job)
        return job, pub

    def test_created_elsewhere_preserves_result_id_and_upload_metrics(self):
        job, pub = self._run_created_elsewhere({"id": "CREATED_COPY_123", "parents": ["MY_DRIVE_ROOT"]})
        self.assertEqual(job.get("result_id"), "CREATED_COPY_123")
        self.assertEqual(job.get("bytes_out"), 4321)
        self.assertIsInstance(job.get("upload_s"), float)
        self.assertEqual(pub["status"], "error")
        self.assertEqual(pub["error"], "created_elsewhere")
        self.assertEqual(pub["result_id"], "CREATED_COPY_123")
        self.assertEqual(pub["bytes_out"], 4321)
        self.assertIn("upload_s", pub)

    def test_created_elsewhere_without_id_omits_result_id(self):
        job, pub = self._run_created_elsewhere({"parents": ["MY_DRIVE_ROOT"]})
        self.assertNotIn("result_id", job)
        self.assertEqual(job.get("bytes_out"), 4321)
        self.assertIn("upload_s", job)
        self.assertEqual(pub["status"], "error")
        self.assertEqual(pub["error"], "created_elsewhere")
        self.assertNotIn("result_id", pub)
        self.assertEqual(pub["bytes_out"], 4321)


class TestApplySpreadSplits(unittest.TestCase):
    def test_empty_cuts_returns_input_unchanged(self):
        orig_rewrite = S.rewrite_pages
        called = False

        def fail_rewrite(*args, **kwargs):
            nonlocal called
            called = True
            raise AssertionError("rewrite_pages should not be called when cuts is empty")

        prep_info = {"rotated": 0, "split": 0}
        S.rewrite_pages = fail_rewrite
        try:
            with tempfile.TemporaryDirectory() as work:
                out, pages = S._apply_spread_splits("/fake/in.pdf", work, 3, {}, prep_info)
        finally:
            S.rewrite_pages = orig_rewrite

        self.assertFalse(called)
        self.assertEqual((out, pages), ("/fake/in.pdf", 3))
        self.assertEqual(prep_info["split"], 0)

    def test_successful_split_updates_output_pages_and_prep_info(self):
        orig_rewrite = S.rewrite_pages
        orig_page_count = S.page_count
        seen = {}

        def fake_rewrite(src, dst, cuts):
            seen["args"] = (src, dst, cuts)

        def fake_page_count(path):
            seen["counted"] = path
            return 5

        prep_info = {"rotated": 0, "split": 0}
        cuts = {1: 0.5, 3: 0.48}
        S.rewrite_pages = fake_rewrite
        S.page_count = fake_page_count
        try:
            with tempfile.TemporaryDirectory() as work:
                expected_split = os.path.join(work, "split.pdf")
                out, pages = S._apply_spread_splits("/fake/in.pdf", work, 3, cuts, prep_info)
        finally:
            S.rewrite_pages = orig_rewrite
            S.page_count = orig_page_count

        self.assertEqual(seen["args"], ("/fake/in.pdf", expected_split, cuts))
        self.assertEqual(seen["counted"], expected_split)
        self.assertEqual((out, pages), (expected_split, 5))
        self.assertEqual(prep_info["split"], 2)

    def test_page_count_mismatch_logs_prep_error_and_falls_back(self):
        orig_rewrite = S.rewrite_pages
        orig_page_count = S.page_count
        orig_log = S.log
        logs = []

        S.rewrite_pages = lambda src, dst, cuts: None
        S.page_count = lambda path: 3  # expected 4 for 3 pages + 1 cut
        S.log = lambda **kw: logs.append(kw)
        prep_info = {"rotated": 0, "split": 0}
        try:
            with tempfile.TemporaryDirectory() as work:
                out, pages = S._apply_spread_splits("/fake/in.pdf", work, 3, {1: 0.5}, prep_info)
        finally:
            S.rewrite_pages = orig_rewrite
            S.page_count = orig_page_count
            S.log = orig_log

        self.assertEqual((out, pages), ("/fake/in.pdf", 3))
        self.assertEqual(prep_info["split"], 0)
        self.assertEqual(logs, [{"ev": "prep_error", "step": "split", "type": "RuntimeError"}])

    def test_rewrite_exception_logs_prep_error_and_falls_back(self):
        orig_rewrite = S.rewrite_pages
        orig_log = S.log
        logs = []

        def boom(src, dst, cuts):
            raise ValueError("corrupt page tree")

        S.rewrite_pages = boom
        S.log = lambda **kw: logs.append(kw)
        prep_info = {"rotated": 0, "split": 0}
        try:
            with tempfile.TemporaryDirectory() as work:
                out, pages = S._apply_spread_splits("/fake/in.pdf", work, 2, {1: 0.5}, prep_info)
        finally:
            S.rewrite_pages = orig_rewrite
            S.log = orig_log

        self.assertEqual((out, pages), ("/fake/in.pdf", 2))
        self.assertEqual(prep_info["split"], 0)
        self.assertEqual(logs, [{"ev": "prep_error", "step": "split", "type": "ValueError"}])

    def test_timeout_expired_propagates_without_logging_prep_error(self):
        orig_rewrite = S.rewrite_pages
        orig_log = S.log
        logs = []

        def slow_rewrite(src, dst, cuts):
            raise subprocess.TimeoutExpired(["qpdf"], timeout=1)

        S.rewrite_pages = slow_rewrite
        S.log = lambda **kw: logs.append(kw)
        prep_info = {"rotated": 0, "split": 0}
        try:
            with tempfile.TemporaryDirectory() as work:
                with self.assertRaises(subprocess.TimeoutExpired):
                    S._apply_spread_splits("/fake/in.pdf", work, 2, {1: 0.5}, prep_info)
        finally:
            S.rewrite_pages = orig_rewrite
            S.log = orig_log

        self.assertEqual(prep_info["split"], 0)
        self.assertEqual(logs, [])


class TestDecoupledOcrBatching(unittest.TestCase):
    """Verifies _ocr_pages_to_text_pdfs decouples Tesseract batching from contiguous pdftoppm runs."""

    def _run_batching_scenario(self, page_nums, batch_size=8):
        lock = threading.Lock()
        calls = []
        list_contents = {}
        timeouts = {}
        progress = []
        rendered_ranges = []
        orig_run = S.run
        orig_batch = S.OCR_BATCH_SIZE

        with tempfile.TemporaryDirectory() as work:
            def fake_run(cmd, env=None, timeout=None):
                with lock:
                    calls.append((list(cmd), env))
                if cmd[0] == "pdftoppm":
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    with lock:
                        rendered_ranges.append((start, end))
                    base = cmd[-1]
                    for n in range(start, end + 1):
                        with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                            fh.write(b"P5\n1 1\n255\n\x00")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[0] == "tesseract":
                    list_path = cmd[1]
                    out_base = cmd[2]
                    batch_idx = int(os.path.basename(out_base)[1:])
                    with open(list_path) as fh:
                        entries = [line.strip() for line in fh if line.strip()]
                    with lock:
                        timeouts[batch_idx] = timeout
                        list_contents[batch_idx] = entries
                    page_ids = []
                    for entry in entries:
                        m = re.search(r"-(\d+)\.pgm$", entry)
                        self.assertIsNotNone(m)
                        page_ids.append(int(m.group(1)))
                    with open(out_base + ".pdf", "wb") as fh:
                        fh.write(",".join(map(str, page_ids)).encode())
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[0] == "pdftotext":
                    pdf_path = cmd[1]
                    with open(pdf_path, "rb") as fh:
                        ids = fh.read().decode().split(",")
                    stdout = "".join(f"page-{pid}\x0c" for pid in ids)
                    return subprocess.CompletedProcess(cmd, 0, stdout, "")
                raise AssertionError(f"unexpected command: {cmd}")

            S.run = fake_run
            S.OCR_BATCH_SIZE = batch_size
            try:
                parts, page_map, per_page, done_pages = S._ocr_pages_to_text_pdfs(
                    "/fake/input.pdf",
                    work,
                    page_nums,
                    "eng",
                    300,
                    "3",
                    True,
                    {"OMP_THREAD_LIMIT": "1"},
                    "b",
                    on_progress=lambda **kw: progress.append(kw),
                    done_offset=0,
                    total_pages=len(page_nums),
                )
                extracted = S._extract_batch_page_texts(page_map)
                leftover_pgms = [f for f in os.listdir(work) if f.endswith(".pgm") or f.endswith(".txt")]
            finally:
                S.run = orig_run
                S.OCR_BATCH_SIZE = orig_batch

        return {
            "calls": calls,
            "parts": parts,
            "page_map": page_map,
            "per_page": per_page,
            "done_pages": done_pages,
            "extracted": extracted,
            "list_contents": list_contents,
            "timeouts": timeouts,
            "progress": progress,
            "rendered_ranges": rendered_ranges,
            "leftover_pgms": leftover_pgms,
        }

    def test_noncontiguous_pages_batch_counts_and_page_map_indices(self):
        scenarios = [
            ("probe_3", [60, 1, 31], 3),
            ("suspect_16", [i * 3 + 1 for i in range(16)], 16),
            ("alternating_30", [i * 2 + 1 for i in range(30)], 30),
            ("mixed_runs", [1, 2, 5, 6, 10], 3),
        ]
        batch_size = 8
        for name, pages, expected_pdftoppm in scenarios:
            with self.subTest(scenario=name):
                res = self._run_batching_scenario(pages, batch_size=batch_size)
                expected_batches = math.ceil(len(pages) / batch_size)
                pdftoppm_calls = [c for c, _ in res["calls"] if c[0] == "pdftoppm"]
                tesseract_calls = [c for c, _ in res["calls"] if c[0] == "tesseract"]
                pdftotext_calls = [c for c, _ in res["calls"] if c[0] == "pdftotext"]

                self.assertEqual(len(pdftoppm_calls), expected_pdftoppm)
                self.assertEqual(len(tesseract_calls), expected_batches)
                self.assertEqual(len(pdftotext_calls), expected_batches)
                self.assertEqual(len(res["parts"]), expected_batches)
                self.assertEqual(res["done_pages"], len(pages))
                self.assertEqual(res["leftover_pgms"], [])

                # Verify pdftoppm only rendered requested pages (no skipped pages)
                rendered_pages = []
                for start, end in res["rendered_ranges"]:
                    rendered_pages.extend(range(start, end + 1))
                sorted_pages = sorted(pages)
                self.assertEqual(sorted(rendered_pages), sorted_pages)

                # Verify ascending page order in listfiles, exact page_map indices, and extracted text
                for batch_idx, batch_start in enumerate(range(0, len(sorted_pages), batch_size)):
                    batch_pages = sorted_pages[batch_start:batch_start + batch_size]
                    expected_pdf = res["parts"][batch_idx]
                    list_page_nums = [int(re.search(r"-(\d+)\.pgm$", p).group(1)) for p in res["list_contents"][batch_idx]]
                    self.assertEqual(list_page_nums, batch_pages)
                    self.assertAlmostEqual(
                        res["timeouts"][batch_idx],
                        S.CMD_TIMEOUT * max(1.0, len(batch_pages) / 4.0),
                    )
                    for offset, page_num in enumerate(batch_pages, 1):
                        self.assertEqual(res["page_map"][page_num], (expected_pdf, offset))
                        self.assertEqual(res["extracted"][page_num], f"page-{page_num}")

                # Verify progress updates after each batch
                self.assertEqual(len(res["progress"]), expected_batches)
                self.assertEqual(res["progress"][-1]["pages_done"], len(pages))

    def test_second_render_subrange_failure_cleans_up_all_pgms(self):
        orig_run = S.run
        orig_batch = S.OCR_BATCH_SIZE
        render_attempts = 0

        with tempfile.TemporaryDirectory() as work:
            def fake_run(cmd, env=None, timeout=None):
                nonlocal render_attempts
                if cmd[0] == "pdftoppm":
                    render_attempts += 1
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    base = cmd[-1]
                    if render_attempts == 1:
                        for n in range(start, end + 1):
                            with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                                fh.write(b"P5\n1 1\n255\n\x00")
                        return subprocess.CompletedProcess(cmd, 0, "", "")
                    # Second sub-range writes a partial file and fails with non-zero rc
                    with open(f"{base}-{start:02d}.pgm", "wb") as fh:
                        fh.write(b"P5\n1 1\n255\n\x00")
                    return subprocess.CompletedProcess(cmd, 1, "", "render error")
                raise AssertionError(f"unexpected command after pdftoppm failure: {cmd}")

            S.run = fake_run
            S.OCR_BATCH_SIZE = 8
            try:
                with self.assertRaisesRegex(RuntimeError, "pdftoppm failed"):
                    S._ocr_pages_to_text_pdfs(
                        "/fake/input.pdf",
                        work,
                        [1, 2, 5, 6],
                        "eng",
                        300,
                        "3",
                        True,
                        {"OMP_THREAD_LIMIT": "1"},
                        "c",
                    )
                self.assertEqual(render_attempts, 2)
                self.assertEqual(os.listdir(work), [])
            finally:
                S.run = orig_run
                S.OCR_BATCH_SIZE = orig_batch


class TestParallelOcrBatches(unittest.TestCase):
    """Verifies bounded parallel batch execution, deterministic ordering, and failure cleanup."""

    def test_parse_ocr_parallel_batches_bounds_and_defaults(self):
        # Single-core hosts always default and cap to 1
        self.assertEqual(S._parse_ocr_parallel_batches(None, cpu_count=1), 1)
        self.assertEqual(S._parse_ocr_parallel_batches("", cpu_count=1), 1)
        self.assertEqual(S._parse_ocr_parallel_batches("4", cpu_count=1), 1)
        self.assertEqual(S._parse_ocr_parallel_batches("invalid", cpu_count=1), 1)

        # Multi-core hosts default to min(OCR_PARALLEL_BATCHES_MAX, cpu_count) and clamp configured values
        self.assertEqual(S._parse_ocr_parallel_batches(None, cpu_count=2), 2)
        self.assertEqual(S._parse_ocr_parallel_batches(None, cpu_count=8), S.OCR_PARALLEL_BATCHES_MAX)
        self.assertEqual(S._parse_ocr_parallel_batches("1", cpu_count=4), 1)
        self.assertEqual(S._parse_ocr_parallel_batches("2", cpu_count=4), 2)
        self.assertEqual(S._parse_ocr_parallel_batches("0", cpu_count=4), S.OCR_PARALLEL_BATCHES_MIN)
        self.assertEqual(S._parse_ocr_parallel_batches("-3", cpu_count=4), S.OCR_PARALLEL_BATCHES_MIN)
        self.assertEqual(S._parse_ocr_parallel_batches("99", cpu_count=2), 2)
        self.assertEqual(S._parse_ocr_parallel_batches("99", cpu_count=8), S.OCR_PARALLEL_BATCHES_MAX)
        self.assertEqual(S._parse_ocr_parallel_batches("invalid", cpu_count=3), 3)

    def test_parallel_batches_execute_concurrently_and_preserve_order_when_out_of_order(self):
        state_lock = threading.Lock()
        in_flight = 0
        max_in_flight = 0
        tess_envs = []
        completion_order = []
        progress = []
        # Barrier proves two tesseract batches overlap concurrently; serial execution deadlocks/fails here.
        concurrency_barrier = threading.Barrier(2, timeout=5.0)
        batch1_done = threading.Event()

        with tempfile.TemporaryDirectory() as work:
            def fake_run(cmd, env=None, timeout=None):
                nonlocal in_flight, max_in_flight
                if cmd[0] == "pdftoppm":
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    base = cmd[-1]
                    for n in range(start, end + 1):
                        with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                            fh.write(b"P5\n1 1\n255\n\x00")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[0] == "tesseract":
                    list_path = cmd[1]
                    out_base = cmd[2]
                    batch_idx = int(os.path.basename(out_base)[1:])
                    with open(list_path) as fh:
                        entries = [line.strip() for line in fh if line.strip()]
                    page_ids = [int(re.search(r"-(\d+)\.pgm$", entry).group(1)) for entry in entries]
                    with state_lock:
                        tess_envs.append(env)
                        in_flight += 1
                        max_in_flight = max(max_in_flight, in_flight)
                    try:
                        if batch_idx in (0, 1):
                            concurrency_barrier.wait()
                        if batch_idx == 0:
                            # Force batch 0 to finish AFTER batch 1 to verify out-of-order reassembly.
                            self.assertTrue(batch1_done.wait(timeout=5.0))
                        with open(out_base + ".pdf", "wb") as fh:
                            fh.write(",".join(map(str, page_ids)).encode())
                        with state_lock:
                            completion_order.append(batch_idx)
                        if batch_idx == 1:
                            batch1_done.set()
                        return subprocess.CompletedProcess(cmd, 0, "", "")
                    finally:
                        with state_lock:
                            in_flight -= 1
                if cmd[0] == "pdftotext":
                    with open(cmd[1], "rb") as fh:
                        ids = fh.read().decode().split(",")
                    return subprocess.CompletedProcess(cmd, 0, "".join(f"page-{pid}\x0c" for pid in ids), "")
                raise AssertionError(f"unexpected command: {cmd}")

            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "OCR_BATCH_SIZE", 4),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 2),
            ):
                parts, page_map, per_page, done_pages = S._ocr_pages_to_text_pdfs(
                    "/fake/input.pdf",
                    work,
                    list(range(1, 13)),
                    "eng",
                    300,
                    "3",
                    True,
                    {"OMP_THREAD_LIMIT": "1"},
                    "c",
                    on_progress=lambda **kw: progress.append(kw),
                    done_offset=0,
                    total_pages=12,
                )
                extracted = S._extract_batch_page_texts(page_map)
                leftovers = [f for f in os.listdir(work) if f.endswith(".pgm") or f.endswith(".txt")]

        self.assertGreaterEqual(max_in_flight, 2, "expected concurrent execution across >= 2 batches")
        self.assertLess(completion_order.index(1), completion_order.index(0))
        self.assertEqual([os.path.basename(p) for p in parts], ["c0000.pdf", "c0001.pdf", "c0002.pdf"])
        self.assertEqual(len(per_page), 3)
        self.assertEqual(done_pages, 12)
        self.assertEqual(leftovers, [])
        self.assertEqual(len(tess_envs), 3)
        self.assertTrue(all(e and e.get("OMP_THREAD_LIMIT") == "1" for e in tess_envs))
        for page_num in range(1, 13):
            expected_batch = (page_num - 1) // 4
            expected_offset = ((page_num - 1) % 4) + 1
            self.assertEqual(page_map[page_num], (parts[expected_batch], expected_offset))
            self.assertEqual(extracted[page_num], f"page-{page_num}")
        # Progress updates must be strictly monotonically increasing and reach total_pages.
        done_seq = [ev["pages_done"] for ev in progress]
        self.assertEqual(done_seq, [4, 8, 12])

    def test_sequential_path_avoids_thread_pool_overhead(self):
        with tempfile.TemporaryDirectory() as work:
            def fake_run(cmd, env=None, timeout=None):
                if cmd[0] == "pdftoppm":
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    base = cmd[-1]
                    for n in range(start, end + 1):
                        with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                            fh.write(b"P5\n1 1\n255\n\x00")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[0] == "tesseract":
                    with open(cmd[2] + ".pdf", "wb") as fh:
                        fh.write(b"%PDF-1.4\n")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                raise AssertionError(f"unexpected command: {cmd}")

            # 1) OCR_PARALLEL_BATCHES=1 with multiple batches must not instantiate ThreadPoolExecutor
            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "OCR_BATCH_SIZE", 2),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 1),
                mock.patch.object(
                    S.concurrent.futures,
                    "ThreadPoolExecutor",
                    side_effect=AssertionError("ThreadPoolExecutor must not be used when OCR_PARALLEL_BATCHES=1"),
                ),
            ):
                parts, page_map, per_page, done_pages = S._ocr_pages_to_text_pdfs(
                    "/fake/input.pdf", work, [1, 2, 3, 4], "eng", 300, "3", True, {"OMP_THREAD_LIMIT": "1"}, "s",
                )
            self.assertEqual(len(parts), 2)
            self.assertEqual(len(page_map), 4)
            self.assertEqual(len(per_page), 2)
            self.assertEqual(done_pages, 4)

            # 2) OCR_PARALLEL_BATCHES=2 with only one batch must also bypass ThreadPoolExecutor
            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "OCR_BATCH_SIZE", 8),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 2),
                mock.patch.object(
                    S.concurrent.futures,
                    "ThreadPoolExecutor",
                    side_effect=AssertionError("ThreadPoolExecutor must not be used for a single batch"),
                ),
            ):
                parts_one, _, _, done_one = S._ocr_pages_to_text_pdfs(
                    "/fake/input.pdf", work, [1, 2, 3], "eng", 300, "3", True, {"OMP_THREAD_LIMIT": "1"}, "o",
                )
            self.assertEqual(len(parts_one), 1)
            self.assertEqual(done_one, 3)

    def test_parallel_batch_failure_cancels_pending_and_cleans_up_temp_files(self):
        lock = threading.Lock()
        started_batches = []
        both_started = threading.Barrier(2, timeout=5.0)

        with tempfile.TemporaryDirectory() as work:
            def fake_run(cmd, env=None, timeout=None):
                if cmd[0] == "pdftoppm":
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    base = cmd[-1]
                    for n in range(start, end + 1):
                        with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                            fh.write(b"P5\n1 1\n255\n\x00")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                if cmd[0] == "tesseract":
                    out_base = cmd[2]
                    batch_idx = int(os.path.basename(out_base)[1:])
                    with lock:
                        started_batches.append(batch_idx)
                    if batch_idx in (0, 1):
                        both_started.wait()
                    if batch_idx == 0:
                        return subprocess.CompletedProcess(cmd, 1, "", "boom")
                    time.sleep(0.05)
                    with open(out_base + ".pdf", "wb") as fh:
                        fh.write(b"%PDF-1.4\n")
                    return subprocess.CompletedProcess(cmd, 0, "", "")
                raise AssertionError(f"unexpected command: {cmd}")

            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "OCR_BATCH_SIZE", 2),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 2),
            ):
                with self.assertRaisesRegex(RuntimeError, "tesseract failed"):
                    S._ocr_pages_to_text_pdfs(
                        "/fake/input.pdf",
                        work,
                        list(range(1, 9)),  # 4 batches of 2 pages
                        "eng",
                        300,
                        "3",
                        True,
                        {"OMP_THREAD_LIMIT": "1"},
                        "f",
                    )
            leftovers = [f for f in os.listdir(work) if f.endswith(".pgm") or f.endswith(".txt")]

        self.assertEqual(leftovers, [])
        self.assertLess(len(started_batches), 4, "pending batches should be cancelled after a batch failure")

    def test_parallel_batch_timeout_cleans_up_partial_pgms_and_surfaces_ocr_timeout(self):
        lock = threading.Lock()
        started_batches = []
        both_started = threading.Barrier(2, timeout=5.0)

        with tempfile.TemporaryDirectory() as work:
            src = os.path.join(work, "in.pdf")
            with open(src, "wb") as fh:
                fh.write(b"%PDF-1.4\n")

            class Res:
                def __init__(self, stdout="", returncode=0):
                    self.returncode = returncode
                    self.stdout = stdout

            box_stdout = "".join(
                f"Page {n} size: 612 x 792 pts\nPage {n} rot: 0\n"
                f"Page {n} MediaBox: 0 0 612 792\nPage {n} CropBox: 0 0 612 792\n"
                for n in range(1, 9)
            )

            def fake_run(cmd, env=None, timeout=None):
                exe = cmd[0]
                if exe == "pdfinfo":
                    if "-box" in cmd:
                        return Res(box_stdout)
                    return Res("Pages:          8\nEncrypted:      no\n")
                if exe == "pdftoppm":
                    start = int(cmd[cmd.index("-f") + 1])
                    end = int(cmd[cmd.index("-l") + 1])
                    base = cmd[-1]
                    batch_idx = int(os.path.basename(base).split("_")[0][2:])
                    with lock:
                        started_batches.append(batch_idx)
                    # Always write a partial PGM before timing out to verify cleanup
                    for n in range(start, end + 1):
                        with open(f"{base}-{n:02d}.pgm", "wb") as fh:
                            fh.write(b"P5\n1 1\n255\n\x00")
                    if batch_idx in (0, 1):
                        both_started.wait()
                    if batch_idx == 1:
                        raise subprocess.TimeoutExpired(cmd, timeout or 1)
                    time.sleep(0.05)
                    return Res()
                if exe == "tesseract":
                    with open(cmd[2] + ".pdf", "wb") as fh:
                        fh.write(b"%PDF-1.4\n")
                    return Res()
                return Res()

            with (
                mock.patch.object(S, "run", side_effect=fake_run),
                mock.patch.object(S, "pages_with_text", return_value=set()),
                mock.patch.object(S, "overlay_safe", return_value=True),
                mock.patch.object(S, "OCR_BATCH_SIZE", 2),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 2),
            ):
                with self.assertRaises(S.PdfRejected) as ctx:
                    S.ocr_pdf(src, work, "eng", 300, action="replace")
            leftovers = [f for f in os.listdir(work) if f.endswith(".pgm") or f.endswith(".txt")]

        self.assertEqual(ctx.exception.code, "ocr_timeout")
        self.assertEqual(leftovers, [])
        self.assertLess(len(started_batches), 4, "pending batches should be cancelled after timeout")

    def test_real_multipage_pdf_parallel_preserves_page_order_and_text_alignment(self):
        # Build a 16-page synthetic scanned PDF (4 batches of 4 pages) with unique markers per page.
        markers = [f"Chapter {idx}" for idx in range(1, 17)]
        with tempfile.TemporaryDirectory() as tmp:
            page_pdfs = []
            for idx, marker in enumerate(markers, 1):
                p_pdf = os.path.join(tmp, f"p{idx:02d}.pdf")
                subprocess.run(
                    [
                        "convert", "-size", "700x300", "xc:white",
                        "-font", "DejaVu-Sans", "-pointsize", "42", "-fill", "black",
                        "-gravity", "Center", "-annotate", "+0+0", f"{marker}\nhello world",
                        "-units", "PixelsPerInch", "-density", "150", p_pdf,
                    ],
                    check=True,
                )
                page_pdfs.append(p_pdf)
            src = os.path.join(tmp, "doc16.pdf")
            subprocess.run(["qpdf", "--empty", "--pages", *page_pdfs, "--", src], check=True)

            work_serial = os.path.join(tmp, "w1")
            work_parallel = os.path.join(tmp, "w2")
            os.makedirs(work_serial)
            os.makedirs(work_parallel)

            with (
                mock.patch.object(S, "OCR_BATCH_SIZE", 4),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 1),
            ):
                t0 = time.monotonic()
                out1, pages1, _, mode1, skipped1 = S.ocr_pdf(src, work_serial, "eng", 150, action="replace")
                serial_s = time.monotonic() - t0

            with (
                mock.patch.object(S, "OCR_BATCH_SIZE", 4),
                mock.patch.object(S, "OCR_PARALLEL_BATCHES", 2),
            ):
                t1 = time.monotonic()
                out2, pages2, _, mode2, skipped2 = S.ocr_pdf(src, work_parallel, "eng", 150, action="replace")
                parallel_s = time.monotonic() - t1

            self.assertEqual((pages1, mode1, skipped1), (16, "overlay", 0))
            self.assertEqual((pages2, mode2, skipped2), (16, "overlay", 0))

            texts1 = S.extract_page_texts(out1, 16)
            texts2 = S.extract_page_texts(out2, 16)
            for idx, marker in enumerate(markers, 1):
                self.assertIn(marker, texts1[idx])
                self.assertIn(marker, texts2[idx])
                self.assertEqual(texts1[idx], texts2[idx])

            if (os.cpu_count() or 1) >= 2:
                self.assertLess(
                    parallel_s,
                    serial_s,
                    f"expected OCR_PARALLEL_BATCHES=2 ({parallel_s:.2f}s) < OCR_PARALLEL_BATCHES=1 ({serial_s:.2f}s)",
                )


class ShortcutTrashTests(_ServerHarnessTestCase):
    START_WORKER = True
    EXTRA_SAVED_ATTRS = ("INSTALLED_LANGS",)

    def setUp(self):
        super().setUp()
        S.INSTALLED_LANGS = ["eng", "por"]

    def _add_shortcut(self, shortcut_id, target_id, **extra_meta):
        return self.add(
            shortcut_id,
            name="Shortcut.pdf",
            parents=["OCR_FOLDER_1"],
            mimeType=S.SHORTCUT_MIME,
            data=b"",
            shortcutDetails={"targetId": target_id, "targetMimeType": "application/pdf"},
            **extra_meta,
        )

    def test_shortcut_id_validation_on_single_and_batch_routes(self):
        t = tok("ana")
        for bad in ("short", "", "../bad_id_1234", "has space 1234", 12345, ["SHORTCUT_0001"]):
            code, body = self.submit(t, "TARGET_PDF_0001", shortcutId=bad)
            self.assertEqual(code, 400, f"expected 400 for shortcutId={bad!r}, got {code}: {body}")
            self.assertEqual(body.get("error_code"), "invalid_shortcut_id")

            bcode, bbody = call(
                self.base,
                "POST",
                "/jobs/batch",
                {"items": [{"fileId": "TARGET_PDF_0001", "shortcutId": bad}]},
                token=t,
            )
            self.assertEqual(bcode, 400, f"expected 400 on batch for shortcutId={bad!r}")
            self.assertEqual(bbody.get("error_code"), "invalid_shortcut_id")

        # Omitted or null shortcutId is valid
        with mock.patch.object(S, "process_job", return_value=None):
            c_none, b_none = self.submit(t, "TARGET_PDF_0001", shortcutId=None)
            self.assertEqual(c_none, 202, b_none)
            st = self.wait(b_none["jobId"], t)
            self.assertEqual(st["status"], "done")
            self.assertNotIn("shortcut_trashed", st)

    def test_replace_and_flatten_trash_verified_shortcut_on_done_and_keep_target(self):
        t = tok("ana")
        self.add("TARGET_PDF_0001")
        self._add_shortcut("SHORTCUT_OK_0001", "TARGET_PDF_0001")
        self._add_shortcut("SHORTCUT_OK_0002", "TARGET_PDF_0001")

        with mock.patch.object(S, "process_job", return_value=None):
            # replace via /jobs
            c1, b1 = self.submit(t, "TARGET_PDF_0001", action="replace", shortcutId="SHORTCUT_OK_0001")
            self.assertEqual(c1, 202, b1)
            st1 = self.wait(b1["jobId"], t)
            self.assertEqual(st1["status"], "done")
            self.assertIs(st1["shortcut_trashed"], True)
            self.assertTrue(FakeGoogle.files["SHORTCUT_OK_0001"]["meta"].get("trashed"))
            self.assertFalse(FakeGoogle.files["TARGET_PDF_0001"]["meta"].get("trashed"))

            # flatten via /jobs/batch
            c2, b2 = call(
                self.base,
                "POST",
                "/jobs/batch",
                {"items": [{"fileId": "TARGET_PDF_0001", "action": "flatten", "shortcutId": "SHORTCUT_OK_0002"}]},
                token=t,
            )
            self.assertEqual(c2, 200, b2)
            st2 = self.wait(b2["results"][0]["jobId"], t)
            self.assertEqual(st2["status"], "done")
            self.assertIs(st2["shortcut_trashed"], True)
            self.assertTrue(FakeGoogle.files["SHORTCUT_OK_0002"]["meta"].get("trashed"))

        patch_paths = [p for m, p in FakeGoogle.requests if m == "PATCH" and p.startswith("/drive/v3/files/")]
        self.assertIn("/drive/v3/files/SHORTCUT_OK_0001?supportsAllDrives=true", patch_paths)
        self.assertIn("/drive/v3/files/SHORTCUT_OK_0002?supportsAllDrives=true", patch_paths)
        self.assertNotIn("SHORTCUT_OK_0001", json.dumps(self.logs))
        self.assertNotIn("SHORTCUT_OK_0002", json.dumps(self.logs))

    def test_revert_failed_and_canceled_jobs_never_trash_shortcut(self):
        t = tok("ana")
        self.add("TARGET_PDF_0001")
        self._add_shortcut("SHORTCUT_NO_0001", "TARGET_PDF_0001")

        # 1. revert must not trash
        with mock.patch.object(S, "process_job", return_value=None):
            c_rev, b_rev = self.submit(t, "TARGET_PDF_0001", action="revert", shortcutId="SHORTCUT_NO_0001")
            self.assertEqual(c_rev, 202, b_rev)
            st_rev = self.wait(b_rev["jobId"], t)
            self.assertEqual(st_rev["status"], "done")
            self.assertNotIn("shortcut_trashed", st_rev)
            self.assertEqual(FakeGoogle.trashed, [])

        # 2. failed OCR job must not trash
        with mock.patch.object(S, "process_job", side_effect=S.JobError("already_searchable")):
            c_err, b_err = self.submit(t, "TARGET_PDF_0001", action="replace", shortcutId="SHORTCUT_NO_0001")
            self.assertEqual(c_err, 202, b_err)
            st_err = self.wait(b_err["jobId"], t)
            self.assertEqual((st_err["status"], st_err["error"]), ("error", "already_searchable"))
            self.assertEqual(FakeGoogle.trashed, [])

        # 3. canceled job must not trash
        def _mark_canceled(job):
            with S.JOBS_LOCK:
                job["status"] = "canceled"

        with mock.patch.object(S, "process_job", side_effect=_mark_canceled):
            c_can, b_can = self.submit(t, "TARGET_PDF_0001", action="replace", shortcutId="SHORTCUT_NO_0001")
            self.assertEqual(c_can, 202, b_can)
            jid = b_can["jobId"]
            deadline = time.time() + 5
            while time.time() < deadline:
                with S.JOBS_LOCK:
                    if S.JOBS[jid].get("finished"):
                        break
                time.sleep(0.02)
            self.assertEqual(S.JOBS[jid]["status"], "canceled")
            self.assertEqual(FakeGoogle.trashed, [])

    def test_non_shortcut_id_is_verified_and_never_trashed(self):
        t = tok("ana")
        self.add("REGULAR_PDF_0001", mimeType="application/pdf")

        with mock.patch.object(S, "process_job", return_value=None):
            c, b = self.submit(t, "REGULAR_PDF_0001", action="replace", shortcutId="REGULAR_PDF_0001")
            self.assertEqual(c, 202, b)
            st = self.wait(b["jobId"], t)
            self.assertEqual(st["status"], "done")
            self.assertIs(st["shortcut_trashed"], False)
            self.assertEqual(FakeGoogle.trashed, [])
            self.assertFalse(FakeGoogle.files["REGULAR_PDF_0001"]["meta"].get("trashed"))
            patch_paths = [p for m, p in FakeGoogle.requests if m == "PATCH"]
            self.assertEqual(patch_paths, [])
            self.assertTrue(
                any(ev.get("ev") == "shortcut_trash_skipped" and ev.get("reason") == "not_shortcut" for ev in self.logs)
            )

    def test_403_404_and_network_errors_on_shortcut_trash_do_not_fail_completed_job(self):
        t = tok("ana")
        self.add("TARGET_PDF_0001")
        self._add_shortcut("SHORTCUT_403_001", "TARGET_PDF_0001", _patch_status=403)
        self._add_shortcut("SHORTCUT_NET_001", "TARGET_PDF_0001")

        with mock.patch.object(S, "process_job", return_value=None):
            # 403 on PATCH
            c403, b403 = self.submit(t, "TARGET_PDF_0001", action="replace", shortcutId="SHORTCUT_403_001")
            self.assertEqual(c403, 202, b403)
            st403 = self.wait(b403["jobId"], t)
            self.assertEqual(st403["status"], "done")
            self.assertIs(st403["shortcut_trashed"], False)
            self.assertTrue(
                any(ev.get("ev") == "shortcut_trash_failed" and ev.get("reason") == "drive_forbidden" for ev in self.logs)
            )

            # 404 on metadata GET (shortcut not found)
            c404, b404 = self.submit(t, "TARGET_PDF_0001", action="replace", shortcutId="SHORTCUT_404_001")
            self.assertEqual(c404, 202, b404)
            st404 = self.wait(b404["jobId"], t)
            self.assertEqual(st404["status"], "done")
            self.assertIs(st404["shortcut_trashed"], False)
            self.assertTrue(
                any(ev.get("ev") == "shortcut_trash_skipped" and ev.get("reason") == "drive_not_found" for ev in self.logs)
            )

            # Network error during shortcut trashing
            real_drive = S._drive

            def _flaky_drive(url, token, **kw):
                if "SHORTCUT_NET_001" in url:
                    raise S.JobError("drive_unreachable")
                return real_drive(url, token, **kw)

            with mock.patch.object(S, "_drive", side_effect=_flaky_drive):
                cnet, bnet = self.submit(t, "TARGET_PDF_0001", action="flatten", shortcutId="SHORTCUT_NET_001")
                self.assertEqual(cnet, 202, bnet)
                stnet = self.wait(bnet["jobId"], t)
                self.assertEqual(stnet["status"], "done")
                self.assertIs(stnet["shortcut_trashed"], False)
                self.assertTrue(
                    any(ev.get("ev") == "shortcut_trash_skipped" and ev.get("reason") == "drive_unreachable" for ev in self.logs)
                )

        # Privacy check: none of the shortcut IDs appear in logs
        logs_json = json.dumps(self.logs)
        for sid in ("SHORTCUT_403_001", "SHORTCUT_404_001", "SHORTCUT_NET_001"):
            self.assertNotIn(sid, logs_json)


class _CountingTLSHTTPServer(ThreadingHTTPServer):
    """Local HTTP/1.1 server with optional TLS that counts accepted connections/handshakes."""

    allow_reuse_address = True
    daemon_threads = True
    block_on_close = False

    def __init__(self, server_address, RequestHandlerClass, ssl_context=None):
        super().__init__(server_address, RequestHandlerClass)
        self._ssl_context = ssl_context
        self._count_lock = threading.Lock()
        self.handshakes = 0
        self.active_sockets = []

    def handle_error(self, request, client_address):
        pass

    def get_request(self):
        conn, addr = super().get_request()
        if self._ssl_context is not None:
            conn = self._ssl_context.wrap_socket(conn, server_side=True)
        with self._count_lock:
            self.handshakes += 1
            self.active_sockets.append(conn)
        return conn, addr

    def close_active_sockets(self):
        with self._count_lock:
            socks = list(self.active_sockets)
            self.active_sockets.clear()
        for sock in socks:
            try:
                sock.shutdown(2)
            except OSError:
                pass
            try:
                sock.close()
            except OSError:
                pass


def _generate_self_signed_cert(tmp_dir):
    cert_path = os.path.join(tmp_dir, "cert.pem")
    key_path = os.path.join(tmp_dir, "key.pem")
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "rsa:2048",
            "-keyout",
            key_path,
            "-out",
            cert_path,
            "-days",
            "1",
            "-nodes",
            "-subj",
            "/CN=127.0.0.1",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
        ],
        check=True,
        capture_output=True,
    )
    return cert_path, key_path


class HTTPConnectionPoolTests(unittest.TestCase):
    """Tests for bounded stdlib HTTPConnectionPool, TLS reuse, stale-socket retry, and leak prevention."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.cert_path, cls.key_path = _generate_self_signed_cert(cls.tmp)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self._servers = []
        self._pools = []
        self._saved = {
            "HTTP_POOL": S.HTTP_POOL,
            "DRIVE_API": S.DRIVE_API,
            "DRIVE_UPLOAD": S.DRIVE_UPLOAD,
            "TOKENINFO": S.TOKENINFO,
            "ALLOWED_AUD": S.ALLOWED_AUD,
            "MAX_BYTES": S.MAX_BYTES,
        }
        S.ALLOWED_AUD = {AUD}
        with S.JOBS_LOCK:
            S.IDENT_CACHE.clear()
            S.IDENT_NEG_CACHE.clear()

    def tearDown(self):
        for pool in self._pools:
            pool.close_all()
        for srv in self._servers:
            srv.close_active_sockets()
            srv.shutdown()
            srv.server_close()
        for k, v in self._saved.items():
            setattr(S, k, v)
        with S.JOBS_LOCK:
            S.IDENT_CACHE.clear()
            S.IDENT_NEG_CACHE.clear()

    def _make_ssl_contexts(self):
        server_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server_ctx.load_cert_chain(certfile=self.cert_path, keyfile=self.key_path)
        client_ctx = ssl.create_default_context(cafile=self.cert_path)
        return server_ctx, client_ctx

    def _start_server(self, handler_cls, *, use_tls=False):
        server_ctx = None
        client_ctx = None
        if use_tls:
            server_ctx, client_ctx = self._make_ssl_contexts()
        srv = _CountingTLSHTTPServer(("127.0.0.1", 0), handler_cls, ssl_context=server_ctx)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self._servers.append(srv)
        return srv, client_ctx

    def _install_pool(self, *, max_idle=8, idle_ttl=45.0, ssl_context=None):
        pool = S.HTTPConnectionPool(max_idle_per_origin=max_idle, idle_ttl=idle_ttl, ssl_context=ssl_context)
        self._pools.append(pool)
        S.HTTP_POOL = pool
        return pool

    def test_tls_keepalive_reuses_single_connection_across_drive_and_identify(self):
        pdf_bytes = b"%PDF-1.4\n%keepalive\n"

        class KeepAliveGoogle(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            disable_nagle_algorithm = True
            request_count = 0

            def log_message(self, *a):
                pass

            def _reply(self, code, body, ctype="application/json"):
                self.send_response(code)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                type(self).request_count += 1
                u = urlparse(self.path)
                if u.path == "/drive/v3/about":
                    return self._reply(200, json.dumps({"user": {"permissionId": "perm_tls"}}).encode())
                if "alt=media" in u.query:
                    return self._reply(200, pdf_bytes, "application/pdf")
                return self._reply(
                    200,
                    json.dumps(
                        {
                            "id": "FILE_TLS_0001",
                            "name": "doc.pdf",
                            "mimeType": "application/pdf",
                            "size": str(len(pdf_bytes)),
                            "headRevisionId": "rev1",
                            "md5Checksum": hashlib.md5(pdf_bytes).hexdigest(),
                        }
                    ).encode(),
                )

            def do_PATCH(self):
                type(self).request_count += 1
                rem = int(self.headers.get("Content-Length", "0"))
                if rem:
                    self.rfile.read(rem)
                u = urlparse(self.path)
                if "/revisions/" in u.path:
                    return self._reply(200, json.dumps({"id": "rev1", "keepForever": True}).encode())
                return self._reply(
                    200,
                    json.dumps({"id": "FILE_TLS_0001", "headRevisionId": "rev2", "md5Checksum": "abc"}).encode(),
                )

            def do_POST(self):
                type(self).request_count += 1
                rem = int(self.headers.get("Content-Length", "0"))
                if rem:
                    self.rfile.read(rem)
                u = urlparse(self.path)
                if u.path == "/tokeninfo":
                    return self._reply(
                        200,
                        json.dumps({"aud": AUD, "scope": DRIVE_FILE, "expires_in": "3600"}).encode(),
                    )
                return self._reply(200, json.dumps({"id": "CREATED_001", "parents": ["P1"]}).encode())

        srv, client_ctx = self._start_server(KeepAliveGoogle, use_tls=True)
        pool = self._install_pool(max_idle=4, idle_ttl=45.0, ssl_context=client_ctx)
        base = f"https://127.0.0.1:{srv.server_port}"
        S.TOKENINFO = f"{base}/tokeninfo"
        S.DRIVE_API = f"{base}/drive/v3"
        S.DRIVE_UPLOAD = f"{base}/upload/drive/v3"

        t = tok("tlsuser")
        h = hashlib.sha256(t.encode()).hexdigest()

        # Cold auth (2 HTTPS calls: tokeninfo + Drive about) + 20 simulated 7-call replace jobs = 142 HTTPS requests
        user_key = S._identify_upstream(t, h)
        self.assertEqual(len(user_key), 16)

        src_pdf = os.path.join(self.tmp, "upload_tls.pdf")
        with open(src_pdf, "wb") as f:
            f.write(pdf_bytes)
        dst_pdf = os.path.join(self.tmp, "download_tls.pdf")

        for _ in range(20):
            S.drive_meta("FILE_TLS_0001", t)
            S.drive_download("FILE_TLS_0001", t, dst_pdf)
            S.drive_meta("FILE_TLS_0001", t)
            S.drive_revision_pin("FILE_TLS_0001", "rev1", t, True)
            S.drive_replace("FILE_TLS_0001", src_pdf, t, {"ocrMd5": "abc"})
            S.drive_revision_pin("FILE_TLS_0001", "rev1", t, False)
            S.drive_meta("FILE_TLS_0001", t)

        self.assertEqual(KeepAliveGoogle.request_count, 142)
        self.assertEqual(srv.handshakes, 1, f"expected 1 TLS handshake, got {srv.handshakes}")
        self.assertEqual(pool.idle_count(), 1)

    def test_cross_thread_reuse_and_bounded_idle_limit(self):
        barrier = threading.Barrier(6, timeout=10)

        class BarrierHandler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"
            use_barrier = False

            def log_message(self, *a):
                pass

            def do_GET(self):
                if type(self).use_barrier:
                    barrier.wait()
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv, client_ctx = self._start_server(BarrierHandler, use_tls=True)
        pool = self._install_pool(max_idle=2, idle_ttl=45.0, ssl_context=client_ctx)
        url = f"https://127.0.0.1:{srv.server_port}/drive/v3/files/FILE_0001"
        t = tok("threaduser")

        # Warm on thread A, reuse on thread B
        def _call_once():
            with S._drive(url, t) as r:
                self.assertEqual(json.loads(r.read()), {"ok": True})

        t1 = threading.Thread(target=_call_once, name="http-1")
        t1.start()
        t1.join(10)
        self.assertEqual(srv.handshakes, 1)
        self.assertEqual(pool.idle_count(), 1)

        t2 = threading.Thread(target=_call_once, name="ocr-worker-1")
        t2.start()
        t2.join(10)
        self.assertEqual(srv.handshakes, 1, "worker thread should reuse connection warmed by http thread")
        self.assertEqual(pool.idle_count(), 1)

        # 6 concurrent requests with max_idle=2 must cap idle sockets at 2
        BarrierHandler.use_barrier = True
        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            futs = [ex.submit(_call_once) for _ in range(6)]
            for fut in futs:
                fut.result(timeout=10)

        self.assertEqual(srv.handshakes, 6)
        self.assertLessEqual(pool.idle_count(), 2)
        self.assertEqual(pool.idle_count(), 2)

    def test_idle_ttl_eviction_prune_jobs_and_close_all(self):
        class SimpleKeepAlive(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv, _ = self._start_server(SimpleKeepAlive, use_tls=False)
        pool = self._install_pool(max_idle=4, idle_ttl=0.08)
        url = f"http://127.0.0.1:{srv.server_port}/drive/v3/files/FILE_TTL"
        t = tok("ttluser")

        with S._drive(url, t) as r:
            r.read()
        self.assertEqual(pool.idle_count(), 1)
        self.assertEqual(srv.handshakes, 1)

        # Wait past TTL and verify prune_jobs evicts expired idle sockets
        time.sleep(0.12)
        S.prune_jobs()
        self.assertEqual(pool.idle_count(), 0)

        # Next request opens a fresh connection; close_all empties it
        with S._drive(url, t) as r:
            r.read()
        self.assertEqual(srv.handshakes, 2)
        self.assertEqual(pool.idle_count(), 1)

        pool.close_all()
        self.assertEqual(pool.idle_count(), 0)

    def test_stale_pooled_socket_retries_once_cleanly_for_replayable_requests(self):
        class StaleKeepAlive(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def _reply(self, code, body):
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                u = urlparse(self.path)
                if u.path == "/drive/v3/about":
                    return self._reply(200, json.dumps({"user": {"permissionId": "perm_stale"}}).encode())
                return self._reply(200, json.dumps({"id": "FILE_STALE"}).encode())

            def do_POST(self):
                rem = int(self.headers.get("Content-Length", "0"))
                if rem:
                    self.rfile.read(rem)
                return self._reply(
                    200,
                    json.dumps({"aud": AUD, "scope": DRIVE_FILE, "expires_in": "3600"}).encode(),
                )

        srv, _ = self._start_server(StaleKeepAlive, use_tls=False)
        pool = self._install_pool(max_idle=4, idle_ttl=45.0)
        base = f"http://127.0.0.1:{srv.server_port}"
        S.TOKENINFO = f"{base}/tokeninfo"
        S.DRIVE_API = f"{base}/drive/v3"
        t = tok("staleuser")

        # 1. Warm an idle connection via _drive
        with S._drive(f"{S.DRIVE_API}/files/FILE_STALE", t) as r:
            self.assertEqual(json.loads(r.read())["id"], "FILE_STALE")
        self.assertEqual(srv.handshakes, 1)
        self.assertEqual(pool.idle_count(), 1)

        # Force-close the server-side socket while idle in the pool
        srv.close_active_sockets()
        time.sleep(0.05)

        # Replayable GET should detect stale socket, retry once on fresh socket, and succeed
        with S._drive(f"{S.DRIVE_API}/files/FILE_STALE", t) as r:
            self.assertEqual(json.loads(r.read())["id"], "FILE_STALE")
        self.assertEqual(srv.handshakes, 2)
        self.assertEqual(pool.idle_count(), 1)

        # 2. Close server-side socket again, then call _identify_upstream (POST tokeninfo + GET about)
        srv.close_active_sockets()
        time.sleep(0.05)

        h = hashlib.sha256(t.encode()).hexdigest()
        key = S._identify_upstream(t, h)
        self.assertEqual(len(key), 16)
        self.assertEqual(srv.handshakes, 3)

    def test_early_abort_download_and_multipart_timeout_discard_connections_without_fd_leak(self):
        state = {"stall_upload": False}

        class AbortAndTimeoutServer(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_GET(self):
                u = urlparse(self.path)
                if "alt=media" in u.query:
                    payload = b"X" * (256 * 1024)
                    self.send_response(200)
                    self.send_header("Content-Type", "application/pdf")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    try:
                        self.wfile.write(payload)
                        self.wfile.flush()
                    except OSError:
                        pass
                    return
                body = b'{"ok":true}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                if state["stall_upload"]:
                    time.sleep(0.5)
                    return
                rem = int(self.headers.get("Content-Length", "0"))
                if rem:
                    self.rfile.read(rem)
                body = b'{"id":"UP_1","parents":["P1"]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        srv, _ = self._start_server(AbortAndTimeoutServer, use_tls=False)
        pool = self._install_pool(max_idle=4, idle_ttl=45.0)
        base = f"http://127.0.0.1:{srv.server_port}"
        S.DRIVE_API = f"{base}/drive/v3"
        S.DRIVE_UPLOAD = f"{base}/upload/drive/v3"
        S.MAX_BYTES = 100 * 1024  # smaller than 256 KiB payload
        t = tok("abortuser")

        # 1. Early-abort download raises too_large and must NOT return connection to pool
        dst = os.path.join(self.tmp, "aborted.pdf")
        with self.assertRaises(S.JobError) as ctx:
            S.drive_download("BIG_FILE_0001", t, dst)
        self.assertEqual(ctx.exception.code, "too_large")
        self.assertEqual(pool.idle_count(), 0, "aborted download socket must not be returned to pool")

        # Subsequent request opens a fresh connection cleanly
        with S._drive(f"{S.DRIVE_API}/files/SMALL_FILE_0001", t) as r:
            self.assertEqual(json.loads(r.read()), {"ok": True})
        self.assertEqual(srv.handshakes, 2)
        self.assertEqual(pool.idle_count(), 1)

        # 2. Multipart upload timeout must discard connection and close local PDF handle
        pdf_path = os.path.join(self.tmp, "timeout_upload.pdf")
        with open(pdf_path, "wb") as f:
            f.write(b"%PDF-1.4\n" + b"T" * 150_000)

        opened_handles = []
        real_open = open

        def tracked_open(file, *args, **kwargs):
            fh = real_open(file, *args, **kwargs)
            if os.path.abspath(str(file)) == os.path.abspath(pdf_path):
                opened_handles.append(fh)
            return fh

        state["stall_upload"] = True
        orig_open = getattr(S, "open", None)
        orig_drive = S._drive
        S.open = tracked_open
        S._drive = lambda url, token, *, method="GET", data=None, headers=None, timeout=120: orig_drive(
            url, token, method=method, data=data, headers=headers, timeout=0.15
        )
        try:
            with self.assertRaises(S.JobError) as ctx:
                S.drive_upload("timeout.pdf", ["P1"], pdf_path, t)
            self.assertEqual(ctx.exception.code, "drive_unreachable")
            self.assertTrue(opened_handles and all(h.closed for h in opened_handles), "leaked PDF handle on timeout")
            self.assertEqual(pool.idle_count(), 0, "timed-out upload socket must not be returned to pool")
        finally:
            S._drive = orig_drive
            if orig_open is None:
                delattr(S, "open")
            else:
                S.open = orig_open


if __name__ == "__main__":
    unittest.main()

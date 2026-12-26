#!/usr/bin/env python3
"""Privacy-safe daily aggregates of Drive OCR journal metrics for Stitch."""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
from collections.abc import Iterable
from pathlib import Path
import re
import subprocess
import sys
from typing import Any

DATA_SOURCE = "drive-ocr-addon.service-metrics"
WINDOW_DAYS = 30
_ERROR_CODE = re.compile(r"^[A-Z][A-Z0-9_]{0,63}$")
_STATUSES = {"ok", "error", "skipped", "busy", "queued", "cancelled"}
_MODES = {"ocr", "copy", "skip"}


def utc_now() -> dt.datetime:
    return dt.datetime.now(dt.timezone.utc)


def _date(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc).date().isoformat()


def _empty_bucket() -> dict[str, Any]:
    return {"events": {}, "jobs": {}, "errors": {}, "pages": 0, "bytes_in": 0,
            "bytes_out": 0, "ocr_s": 0.0, "total_s": 0.0, "modes": {}}


def _count(mapping: dict[str, int], key: str) -> None:
    mapping[key] = mapping.get(key, 0) + 1


def parse_journal(lines: Iterable[str]) -> dict[str, dict[str, Any]]:
    """Parse journal JSON-lines; retain only allowlisted aggregate metrics."""
    buckets: dict[str, dict[str, Any]] = {}
    for line in lines:
        try:
            record = json.loads(line)
            if not isinstance(record, dict) or not isinstance(record.get("MESSAGE"), str):
                continue
            event = json.loads(record["MESSAGE"])
        except (json.JSONDecodeError, TypeError):
            continue
        if not isinstance(event, dict) or not isinstance(event.get("ev"), str):
            continue
        day = _date(event.get("t"))
        if day is None:
            continue
        bucket = buckets.setdefault(day, _empty_bucket())
        ev = event["ev"]
        if not ev or len(ev) > 64:
            continue
        _count(bucket["events"], ev)
        if ev != "job":
            continue
        status = event.get("status")
        if isinstance(status, str) and status in _STATUSES:
            _count(bucket["jobs"], status)
        error = event.get("error")
        if isinstance(error, str) and _ERROR_CODE.fullmatch(error):
            _count(bucket["errors"], error)
        mode = event.get("mode")
        if isinstance(mode, str) and mode in _MODES:
            _count(bucket["modes"], mode)
        for field in ("pages", "bytes_in", "bytes_out"):
            value = event.get(field)
            if isinstance(value, int) and not isinstance(value, bool) and value >= 0:
                bucket[field] += value
        for field in ("ocr_s", "total_s"):
            value = event.get(field)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
                bucket[field] += float(value)
    return buckets


def _valid_bucket(bucket: Any) -> bool:
    if not isinstance(bucket, dict):
        return False
    keys = {"events", "jobs", "errors", "pages", "bytes_in", "bytes_out", "ocr_s", "total_s", "modes"}
    if set(bucket) != keys:
        return False
    return all(isinstance(bucket[k], dict) and all(isinstance(n, int) and not isinstance(n, bool) and n >= 0 for n in bucket[k].values())
               for k in ("events", "jobs", "errors", "modes")) and all(
                   isinstance(bucket[k], (int, float)) and not isinstance(bucket[k], bool) and bucket[k] >= 0
                   for k in ("pages", "bytes_in", "bytes_out", "ocr_s", "total_s"))


def merge_state(state: Any, incoming: dict[str, dict[str, Any]], today: dt.date,
                covered_days: Iterable[str] | None = None) -> dict[str, Any]:
    """Replace covered input dates, merge remaining dates, and prune expiry."""
    state = state if isinstance(state, dict) else {}
    old = state.get("buckets", {})
    old = old if isinstance(old, dict) else {}
    lower = today - dt.timedelta(days=WINDOW_DAYS - 1)
    coverage = set(incoming) if covered_days is None else set(covered_days)
    merged = {day: bucket for day, bucket in old.items()
              if isinstance(day, str) and day not in coverage
              and _date(day + "T00:00:00+00:00") is not None
              and lower.isoformat() <= day <= today.isoformat() and _valid_bucket(bucket)}
    for day, bucket in incoming.items():
        if lower.isoformat() <= day <= today.isoformat() and _valid_bucket(bucket):
            merged[day] = bucket
    return {"buckets": dict(sorted(merged.items())),
            "context_id": state.get("context_id") if isinstance(state.get("context_id"), str) else None,
            "refreshed_at": state.get("refreshed_at") if isinstance(state.get("refreshed_at"), str) else None}


def expire_context(state: Any, today: dt.date) -> dict[str, Any]:
    """Return normalized state containing only daily buckets in rolling window."""
    return merge_state(state, {}, today)


def build_payload(buckets: dict[str, dict[str, Any]], now: dt.datetime) -> dict[str, Any]:
    expiry = now.astimezone(dt.timezone.utc) + dt.timedelta(days=WINDOW_DAYS)
    return {"dataSource": DATA_SOURCE,
            "description": "Daily aggregate counts and numeric totals from Drive OCR service journals. Contains no raw journal events or identifiers.",
            "data": {"aggregation": "daily", "windowDays": WINDOW_DAYS, "daily": buckets},
            "annotations": {"aggregation": "daily", "window": "rolling 30-day"},
            "expireTime": expiry.isoformat().replace("+00:00", "Z")}


def default_state_path() -> Path:
    root = os.environ.get("XDG_STATE_HOME")
    return Path(root).expanduser() / "drive-ocr-stitch-metrics/state.json" if root else Path.home() / ".local/state/drive-ocr-stitch-metrics/state.json"


def read_state(path: Path) -> dict[str, Any]:
    try:
        with path.open(encoding="utf-8") as stream:
            value = json.load(stream)
        return value if isinstance(value, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, OSError):
        return {}


def write_state(path: Path, state: dict[str, Any]) -> None:
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    temporary = path.with_name(path.name + ".tmp")
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as stream:
        json.dump(state, stream, sort_keys=True, separators=(",", ":"))
        stream.write("\n")
    os.chmod(temporary, 0o600)
    os.replace(temporary, path)


def _context_id(output: str) -> str | None:
    try:
        value = json.loads(output)
    except json.JSONDecodeError:
        return None
    if isinstance(value, dict):
        for key in ("contextId", "context_id", "id"):
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()
        for key in ("context", "data", "result"):
            candidate = value.get(key)
            if isinstance(candidate, dict):
                found = _context_id(json.dumps(candidate))
                if found:
                    return found
    return None


def stitch_call(payload: dict[str, Any], context_id: str | None, stitch_bin: str,
                send: bool, runner=subprocess.run) -> str | None:
    operation = ["create", "context"] if context_id is None else ["edit", "context", context_id]
    base = [stitch_bin, *operation, "--json", json.dumps(payload, separators=(",", ":"))]
    runner([*base, "--dry-run"], check=True, capture_output=True, text=True)
    if not send:
        return context_id
    live = runner(base, check=True, capture_output=True, text=True)
    result_id = _context_id(live.stdout) if context_id is None else context_id
    if not result_id:
        raise RuntimeError("Stitch succeeded but returned no context id")
    return result_id


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--send", action="store_true", help="dry-run, then create/edit the Stitch context")
    parser.add_argument("--state-file", type=Path, default=default_state_path())
    args = parser.parse_args(argv)
    now = utc_now()
    state = expire_context(read_state(args.state_file), now.date())
    incoming = parse_journal(sys.stdin)
    coverage = {(now.date() - dt.timedelta(days=offset)).isoformat() for offset in range(14)}
    merged = merge_state(state, incoming, now.date(), coverage)
    payload = build_payload(merged["buckets"], now)
    if not args.send:
        print(json.dumps(payload, sort_keys=True, indent=2))
        return 0
    binary = os.environ.get("STITCH_BIN", "stitch")
    try:
        context_id = stitch_call(payload, merged["context_id"], binary, True)
    except (subprocess.CalledProcessError, OSError, RuntimeError) as exc:
        print(f"Stitch metrics refresh failed: {exc}", file=sys.stderr)
        return 1
    merged["context_id"] = context_id
    merged["refreshed_at"] = now.isoformat().replace("+00:00", "Z")
    try:
        write_state(args.state_file, merged)
    except OSError as exc:
        print(f"Could not persist Stitch metrics state: {exc}", file=sys.stderr)
        return 1
    print(f"Refreshed Stitch context {context_id}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

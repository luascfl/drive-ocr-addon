import contextlib
import datetime as dt
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from scripts import stitch_ocr_metrics as metrics


class JournalAggregationTests(unittest.TestCase):
    def test_ignores_malformed_journal_records(self):
        lines = ["not json\n", json.dumps({"MESSAGE": "bad"}),
                 json.dumps({"MESSAGE": json.dumps({"ev": "job", "t": "bad"})}),
                 json.dumps({"MESSAGE": json.dumps([1, 2])}),
                 json.dumps({"MESSAGE": json.dumps({"ev": "job", "t": "2026-12-25T23:30:00-02:00", "status": "ok", "pages": 2})})]
        buckets = metrics.parse_journal(lines)
        self.assertEqual(list(buckets), ["2026-12-26"])
        self.assertEqual(buckets["2026-12-26"]["pages"], 2)

    def test_output_contains_only_allowlisted_aggregates(self):
        event = {"ev": "job", "t": "2026-12-26T10:00:00Z", "status": "ok", "error": "OCR_FAILED",
                 "pages": 3, "bytes_in": 11, "bytes_out": 7, "ocr_s": 1.25, "total_s": 2.5,
                 "mode": "ocr", "username": "private", "file_id": "secret", "filename": "private.pdf",
                 "email": "x@example.test", "ip": "192.0.2.1", "token": "never"}
        buckets = metrics.parse_journal([json.dumps({"MESSAGE": json.dumps(event), "HOSTNAME": "hidden"})])
        output = json.dumps(metrics.build_payload(buckets, dt.datetime(2026, 12, 26, tzinfo=dt.UTC)))
        for forbidden in ("private", "secret", "example.test", "192.0.2.1", "never", "HOSTNAME"):
            self.assertNotIn(forbidden, output)
        self.assertEqual(buckets["2026-12-26"]["jobs"], {"ok": 1})
        self.assertEqual(buckets["2026-12-26"]["errors"], {"OCR_FAILED": 1})

    def test_rerun_replaces_incoming_daily_bucket(self):
        today = dt.date(2026, 12, 26)
        prior = {"buckets": {"2026-12-26": metrics._empty_bucket()}, "context_id": "ctx"}
        new_bucket = metrics._empty_bucket()
        new_bucket["jobs"]["ok"] = 2
        merged = metrics.merge_state(prior, {"2026-12-26": new_bucket}, today)
        self.assertEqual(merged["buckets"]["2026-12-26"], new_bucket)
        self.assertEqual(metrics.merge_state(merged, {"2026-12-26": new_bucket}, today), merged)

    def test_preserves_and_cuts_off_rolling_buckets(self):
        today = dt.date(2026, 12, 26)
        state = {"buckets": {"2026-11-26": metrics._empty_bucket(), "2026-11-27": metrics._empty_bucket(),
                             "2026-12-25": metrics._empty_bucket()}, "context_id": "ctx"}
        merged = metrics.expire_context(state, today)
        self.assertEqual(list(merged["buckets"]), ["2026-11-27", "2026-12-25"])

    def test_preview_does_not_write_state(self):
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "not-created" / "state.json"
            stdout = io.StringIO()
            with patch("sys.stdin", io.StringIO("")), contextlib.redirect_stdout(stdout):
                result = metrics.main(["--state-file", str(path)])
            self.assertEqual(result, 0)
            self.assertFalse(path.exists())
            self.assertEqual(json.loads(stdout.getvalue())["dataSource"], metrics.DATA_SOURCE)

    def test_stitch_dry_run_precedes_live_send(self):
        runner = Mock(side_effect=[Mock(stdout="dry"), Mock(stdout='{"id":"new-context"}')])
        result = metrics.stitch_call({}, None, "stitch-test", True, runner)
        self.assertEqual(result, "new-context")
        self.assertEqual(runner.call_args_list[0].args[0][-1], "--dry-run")
        self.assertNotIn("--dry-run", runner.call_args_list[1].args[0])


if __name__ == "__main__":
    unittest.main()

"""Unit tests for shared OCR metric helpers in scripts/accuracy.py and CLI entrypoints.

Run: python3 -m unittest scripts.test_accuracy -v
"""
import ast
import contextlib
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import accuracy, bench_variants

REPO_ROOT = Path(__file__).resolve().parent.parent


class AccuracyMetricsTest(unittest.TestCase):
    def test_edit_distance(self):
        self.assertEqual(accuracy.edit_distance("", ""), 0)
        self.assertEqual(accuracy.edit_distance("", "abc"), 3)
        self.assertEqual(accuracy.edit_distance("abc", ""), 3)
        self.assertEqual(accuracy.edit_distance("kitten", "sitting"), 3)
        self.assertEqual(accuracy.edit_distance(["a", "b", "c"], ["a", "x", "c", "d"]), 2)

    def test_normalize_whitespace(self):
        self.assertEqual(accuracy.normalize_whitespace(""), "")
        self.assertEqual(accuracy.normalize_whitespace("   \t\n  "), "")
        self.assertEqual(accuracy.normalize_whitespace("  hello\t\n  world   "), "hello world")

    def test_calculate_cer(self):
        self.assertEqual(accuracy.calculate_cer("hello world", "hello   world\n"), 0.0)
        self.assertAlmostEqual(accuracy.calculate_cer("abcd", "abxd"), 0.25)
        self.assertEqual(accuracy.calculate_cer("", ""), 0.0)
        self.assertEqual(accuracy.calculate_cer("   \n\t ", ""), 0.0)
        self.assertEqual(accuracy.calculate_cer("", "abc"), 1.0)
        self.assertEqual(accuracy.calculate_cer("   ", "abc"), 1.0)
        self.assertEqual(accuracy.calculate_cer("abc", ""), 1.0)

    def test_calculate_wer(self):
        self.assertEqual(accuracy.calculate_wer("one two three", "one\n  two\tthree"), 0.0)
        self.assertAlmostEqual(accuracy.calculate_wer("one two three four", "one two X four"), 0.25)
        self.assertEqual(accuracy.calculate_wer("", ""), 0.0)
        self.assertEqual(accuracy.calculate_wer("   \t\n", "  "), 0.0)
        self.assertEqual(accuracy.calculate_wer("", "one"), 1.0)
        self.assertEqual(accuracy.calculate_wer("   ", "one"), 1.0)
        self.assertEqual(accuracy.calculate_wer("one two", ""), 1.0)

    def test_tokenize(self):
        self.assertEqual(accuracy.tokenize(""), [])
        self.assertEqual(accuracy.tokenize("   \n\t "), [])
        self.assertEqual(accuracy.tokenize("Hello, world! 123"), ["Hello", ",", "world", "!", "123"])
        self.assertEqual(accuracy.tokenize("ação: 10%"), ["ação", ":", "10", "%"])

    def test_bench_variants_shares_helpers_from_accuracy(self):
        self.assertIs(bench_variants.calculate_cer, accuracy.calculate_cer)
        self.assertIs(bench_variants.calculate_wer, accuracy.calculate_wer)
        self.assertIs(bench_variants.normalize_whitespace, accuracy.normalize_whitespace)
        self.assertIs(bench_variants.tokenize, accuracy.tokenize)


class ScriptCliTest(unittest.TestCase):
    def test_bench_variants_help_script_and_module(self):
        for cmd in (
            [sys.executable, "scripts/bench_variants.py", "--help"],
            [sys.executable, "-m", "scripts.bench_variants", "--help"],
        ):
            with self.subTest(cmd=cmd):
                res = subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, text=True, check=False)
                self.assertEqual(res.returncode, 0, res.stderr)
                self.assertIn("usage:", res.stdout.lower())
                self.assertIn("--variants", res.stdout)
                self.assertNotIn(".context/workflow/ralph", res.stdout)
                self.assertIn("system temp directory", res.stdout)

    def test_bench_variants_cli_validation_errors_are_english(self):
        with tempfile.TemporaryDirectory() as tmp:
            pdf = Path(tmp) / "dummy.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            empty_ref = Path(tmp) / "empty.txt"
            empty_ref.write_text("   \n\t ", encoding="utf-8")

            cases = [
                (["--pages", "invalid"], "--pages must use start-end format"),
                (["--pages", "3-1"], "Pages and DPI must be positive, and end >= start"),
                (["--pages", "0-1"], "Pages and DPI must be positive, and end >= start"),
                (["--pages", "1-1", "--dpi", "0"], "Pages and DPI must be positive, and end >= start"),
                (["--pages", "1-1", "--variants", "unknown_variant"], "Unknown variant; options:"),
                (["--pages", "1-1", "--variants", "best"], "Best variants require --best-tessdata-dir"),
                (["--pages", "1-1", "--variants", "base"], "Reference text has no tokens"),
            ]
            for extra_args, expected_msg in cases:
                with self.subTest(args=extra_args):
                    res = subprocess.run(
                        [sys.executable, "scripts/bench_variants.py", str(pdf), str(empty_ref), *extra_args],
                        cwd=REPO_ROOT,
                        capture_output=True,
                        text=True,
                        check=False,
                    )
                    self.assertEqual(res.returncode, 2, res.stderr)
                    self.assertIn(expected_msg, res.stderr)

    def test_bench_variants_work_dir_defaults_to_system_temp_and_supports_custom_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            pdf = tmp_path / "dummy.pdf"
            pdf.write_bytes(b"%PDF-1.4\n")
            ref = tmp_path / "ref.txt"
            ref.write_text("hello world\n", encoding="utf-8")

            def fake_run(cmd, *args, **kwargs):
                return subprocess.CompletedProcess(cmd, 0, stdout="hello world\n", stderr="")

            # Default --work-dir should pass dir=None to tempfile.mkdtemp
            created_dirs = []
            real_mkdtemp = tempfile.mkdtemp

            def spy_mkdtemp(*args, **kwargs):
                d = real_mkdtemp(*args, **kwargs)
                created_dirs.append((kwargs.get("dir"), Path(d)))
                return d

            with (
                mock.patch.object(sys, "argv", ["bench_variants.py", str(pdf), str(ref), "--pages", "1-1", "--variants", "base"]),
                mock.patch.object(bench_variants.subprocess, "run", side_effect=fake_run),
                mock.patch.object(bench_variants.tempfile, "mkdtemp", side_effect=spy_mkdtemp),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                bench_variants.main()

            self.assertEqual(len(created_dirs), 1)
            passed_dir, bench_dir = created_dirs[0]
            self.assertIsNone(passed_dir)
            self.assertEqual(bench_dir.parent.resolve(), Path(tempfile.gettempdir()).resolve())
            self.assertFalse(bench_dir.exists())

            # Explicit non-existent --work-dir should be created before mkdtemp
            custom_work_dir = tmp_path / "nested" / "custom_work"
            self.assertFalse(custom_work_dir.exists())
            created_dirs.clear()

            with (
                mock.patch.object(
                    sys,
                    "argv",
                    [
                        "bench_variants.py",
                        str(pdf),
                        str(ref),
                        "--pages",
                        "1-1",
                        "--variants",
                        "base",
                        "--work-dir",
                        str(custom_work_dir),
                    ],
                ),
                mock.patch.object(bench_variants.subprocess, "run", side_effect=fake_run),
                mock.patch.object(bench_variants.tempfile, "mkdtemp", side_effect=spy_mkdtemp),
                contextlib.redirect_stdout(io.StringIO()),
            ):
                bench_variants.main()

            self.assertTrue(custom_work_dir.is_dir())
            self.assertEqual(len(created_dirs), 1)
            passed_dir, bench_dir = created_dirs[0]
            self.assertEqual(passed_dir, str(custom_work_dir))
            self.assertEqual(bench_dir.parent.resolve(), custom_work_dir.resolve())
            self.assertFalse(bench_dir.exists())

    def test_accuracy_help_is_english(self):
        res = subprocess.run(
            [sys.executable, "scripts/accuracy.py", "--help"],
            cwd=REPO_ROOT,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertIn("Compute CER and WER between reference and OCR text.", res.stdout)
        self.assertNotIn("Calcula", res.stdout)

    def test_generator_script_docstrings_use_english_usage_label(self):
        expected = {
            "scripts/make_rtl_pages.py": "Usage: make_rtl_pages.py OUTDIR",
            "scripts/make_scan_like_pdf.py": "Usage: make_scan_like_pdf.py OUTDIR [SEED]",
        }
        for rel_path, usage_line in expected.items():
            with self.subTest(script=rel_path):
                source = (REPO_ROOT / rel_path).read_text(encoding="utf-8")
                docstring = ast.get_docstring(ast.parse(source))
                self.assertIsNotNone(docstring)
                self.assertIn(usage_line, docstring)
                self.assertNotIn("Uso:", docstring)

    def test_accuracy_cli_case_sensitivity(self):
        with tempfile.TemporaryDirectory() as tmp:
            ref = Path(tmp) / "ref.txt"
            ocr = Path(tmp) / "ocr.txt"
            ref.write_text("Hello, World!\n", encoding="utf-8")
            ocr.write_text("hello, world!\n", encoding="utf-8")

            res_ci = subprocess.run(
                [sys.executable, "scripts/accuracy.py", str(ref), str(ocr)],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_ci.returncode, 0, res_ci.stderr)
            self.assertIn("CER: 0.0000 (0.00%)", res_ci.stdout)
            self.assertIn("WER: 0.0000 (0.00%)", res_ci.stdout)
            self.assertIn("Token similarity (difflib): 1.0000", res_ci.stdout)

            res_cs = subprocess.run(
                [sys.executable, "scripts/accuracy.py", str(ref), str(ocr), "--case-sensitive"],
                cwd=REPO_ROOT,
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res_cs.returncode, 0, res_cs.stderr)
            self.assertNotIn("CER: 0.0000", res_cs.stdout)
            self.assertNotIn("WER: 0.0000", res_cs.stdout)
            self.assertNotIn("Token similarity (difflib): 1.0000", res_cs.stdout)


if __name__ == "__main__":
    unittest.main()

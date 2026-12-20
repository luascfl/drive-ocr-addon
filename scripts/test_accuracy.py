"""Unit tests for shared OCR metric helpers in scripts/accuracy.py and CLI entrypoints.

Run: python3 -m unittest scripts.test_accuracy -v
"""
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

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

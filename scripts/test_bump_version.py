"""Offline unit tests for scripts/bump_version.py."""

from __future__ import annotations

import subprocess
import tempfile
import unittest
from pathlib import Path

from scripts import bump_version as bv


def _git(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=repo,
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def _init_mini_repo(root: Path, version: str = "0.1.5") -> str:
    (root / "server").mkdir(parents=True)
    (root / "addon").mkdir(parents=True)
    (root / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    (root / "server" / "ocr_server.py").write_text(
        f'VERSION = "{version}"  # keep equal to VERSION\n',
        encoding="utf-8",
    )
    (root / "addon" / "Code.gs").write_text(
        f"var OCR_VERSION = '{version}';\n",
        encoding="utf-8",
    )
    (root / "CHANGELOG.md").write_text(
        f"# Changelog\n\n## [{version}] - 2026-10-18\n\n### Fixed\n- Initial release.\n",
        encoding="utf-8",
    )
    _git(root, "init", "-b", "main")
    _git(root, "config", "user.name", "Test User")
    _git(root, "config", "user.email", "test@example.com")
    _git(root, "add", ".")
    _git(root, "commit", "-m", "chore: initial release")
    return _git(root, "rev-parse", "HEAD")


class BumpVersionHelpersTest(unittest.TestCase):
    def test_increment_patch_version(self) -> None:
        self.assertEqual(bv.increment_patch_version("0.1.5"), "0.1.6")
        self.assertEqual(bv.increment_patch_version("1.2.9\n"), "1.2.10")
        for bad in ("", "1.2", "v1.2.3", "1.2.3-rc1", "a.b.c"):
            with self.assertRaises(ValueError):
                bv.increment_patch_version(bad)

    def test_update_server_version_preserves_comment_and_checks_match(self) -> None:
        source = 'VERSION = "0.1.5"  # keep equal to VERSION\nother = 1\n'
        updated = bv.update_server_version(source, "0.1.5", "0.1.6")
        self.assertEqual(updated, 'VERSION = "0.1.6"  # keep equal to VERSION\nother = 1\n')
        with self.assertRaises(ValueError):
            bv.update_server_version(source, "0.1.4", "0.1.6")

    def test_update_addon_version_checks_match(self) -> None:
        source = "var OCR_VERSION = '0.1.5';\n"
        self.assertEqual(bv.update_addon_version(source, "0.1.5", "0.1.6"), "var OCR_VERSION = '0.1.6';\n")
        with self.assertRaises(ValueError):
            bv.update_addon_version(source, "0.1.4", "0.1.6")

    def test_update_changelog_inserts_before_first_release_and_is_idempotent(self) -> None:
        source = "# Changelog\n\nIntro text.\n## [0.1.5] - 2026-10-18\n\n### Fixed\n- Old.\n"
        updated = bv.update_changelog(source, "0.1.6", "2026-12-20", ["Add batch API", "Fix contrast"])
        self.assertIn("## [0.1.6] - 2026-12-20\n\n### Changed\n- Add batch API\n- Fix contrast\n\n## [0.1.5]", updated)
        self.assertEqual(bv.update_changelog(updated, "0.1.6", "2026-12-21", ["Other"]), updated)

        fallback = bv.update_changelog(source, "0.1.6", "2026-12-20", [])
        self.assertIn("- Automated patch release.", fallback)


class BumpVersionCliTest(unittest.TestCase):
    def test_check_passes_when_aligned_and_fails_on_drift(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_mini_repo(root, "0.1.5")
            self.assertEqual(bv.main(["--root", str(root), "--check"]), 0)

            (root / "addon" / "Code.gs").write_text("var OCR_VERSION = '0.1.4';\n", encoding="utf-8")
            self.assertEqual(bv.main(["--root", str(root), "--check"]), 1)

            (root / "addon" / "Code.gs").write_text("var OCR_VERSION = '0.1.5';\n", encoding="utf-8")
            (root / "CHANGELOG.md").write_text("# Changelog\n", encoding="utf-8")
            self.assertEqual(bv.main(["--root", str(root), "--check"]), 1)

    def test_if_unchanged_since_bumps_and_records_commit_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before_sha = _init_mini_repo(root, "0.1.5")
            (root / "server" / "ocr_server.py").write_text(
                'VERSION = "0.1.5"  # keep equal to VERSION\n# change\n',
                encoding="utf-8",
            )
            _git(root, "add", ".")
            _git(root, "commit", "-m", "fix(server): handle timeout cleanly")

            rc = bv.main([
                "--root",
                str(root),
                "--if-unchanged-since",
                before_sha,
                "--date",
                "2026-12-20",
            ])
            self.assertEqual(rc, 0)
            self.assertEqual((root / "VERSION").read_text(encoding="utf-8"), "0.1.6\n")
            self.assertIn('VERSION = "0.1.6"  # keep equal to VERSION', (root / "server" / "ocr_server.py").read_text(encoding="utf-8"))
            self.assertEqual((root / "addon" / "Code.gs").read_text(encoding="utf-8"), "var OCR_VERSION = '0.1.6';\n")
            changelog = (root / "CHANGELOG.md").read_text(encoding="utf-8")
            self.assertIn("## [0.1.6] - 2026-12-20", changelog)
            self.assertIn("- fix(server): handle timeout cleanly", changelog)
            self.assertEqual(bv.verify_versions(root), "0.1.6")

    def test_if_unchanged_since_skips_when_already_bumped(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            before_sha = _init_mini_repo(root, "0.1.5")
            bv.apply_version_update(root, "0.1.5", "0.2.0", "2026-12-20", ["Manual minor release."])
            _git(root, "add", ".")
            _git(root, "commit", "-m", "release: 0.2.0")

            rc = bv.main(["--root", str(root), "--if-unchanged-since", before_sha])
            self.assertEqual(rc, 0)
            self.assertEqual((root / "VERSION").read_text(encoding="utf-8"), "0.2.0\n")

    def test_set_updates_explicit_version(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            _init_mini_repo(root, "0.1.5")
            rc = bv.main(["--root", str(root), "--set", "0.2.0", "--date", "2026-12-20"])
            self.assertEqual(rc, 0)
            self.assertEqual(bv.verify_versions(root), "0.2.0")
            self.assertIn("## [0.2.0] - 2026-12-20", (root / "CHANGELOG.md").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()

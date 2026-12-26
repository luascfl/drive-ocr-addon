"""Offline unit tests for scripts/bump_version.py."""

from __future__ import annotations

import os
import re
import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import NamedTuple

from scripts import bump_version as bv

REPO_ROOT = Path(__file__).resolve().parent.parent
WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "bump-version.yml"
RELEASE_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "release.yml"
DEPLOY_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "deploy.yml"
CI_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "ci.yml"
LINT_WORKFLOW_PATH = REPO_ROOT / ".github" / "workflows" / "lint.yml"
BUMP_SCRIPT_PATH = REPO_ROOT / "scripts" / "bump_version.py"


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


class _WorkflowFixture(NamedTuple):
    bare_dir: Path
    work_dir: Path
    other_dir: Path
    github_output: Path
    test_update_log: Path
    before_sha: str
    trigger_sha: str


def _extract_bump_run_script(workflow: str) -> str:
    bump_match = re.search(r"^  bump:\n([\s\S]*?)^  publish-release:\n", workflow, re.MULTILINE)
    if not bump_match:
        raise AssertionError("Expected bump job before publish-release job in bump-version.yml")
    run_match = re.search(
        r"^        run:\s*\|\n((?:          [^\n]*\n|\n)+)",
        bump_match.group(1),
        re.MULTILINE,
    )
    if not run_match:
        raise AssertionError("Expected multiline run: | block in bump job")
    return re.sub(r"^          ", "", run_match.group(1), flags=re.MULTILINE)


def _extract_release_publish_script(workflow: str) -> str:
    publish_match = re.search(r"^  publish:\n([\s\S]*)$", workflow, re.MULTILINE)
    if not publish_match:
        raise AssertionError("Expected publish job in release.yml")
    step_match = re.search(
        r"^      - name: Tag and publish GitHub Release\n([\s\S]*)$",
        publish_match.group(1),
        re.MULTILINE,
    )
    if not step_match:
        raise AssertionError("Expected 'Tag and publish GitHub Release' step in release.yml")
    run_match = re.search(
        r"^        run:\s*\|\n((?:          [^\n]*\n|\n)+)",
        step_match.group(1),
        re.MULTILINE,
    )
    if not run_match:
        raise AssertionError("Expected multiline run: | block in release publish step")
    return re.sub(r"^          ", "", run_match.group(1), flags=re.MULTILINE)


def _setup_workflow_fixture(root: Path, version: str = "0.1.5") -> _WorkflowFixture:
    bare_dir = root / "origin.git"
    work_dir = root / "work"
    other_dir = root / "other"
    github_output = root / "github_output.txt"
    test_update_log = root / "test_update.log"
    github_output.write_text("", encoding="utf-8")

    subprocess.run(["git", "init", "--bare", "-b", "main", str(bare_dir)], check=True, capture_output=True, text=True)
    subprocess.run(["git", "clone", str(bare_dir), str(work_dir)], check=True, capture_output=True, text=True)
    _git(work_dir, "config", "user.name", "Test User")
    _git(work_dir, "config", "user.email", "test@example.com")

    (work_dir / "server").mkdir(parents=True)
    (work_dir / "addon").mkdir(parents=True)
    (work_dir / "scripts").mkdir(parents=True)
    (work_dir / "deploy").mkdir(parents=True)

    shutil.copy2(BUMP_SCRIPT_PATH, work_dir / "scripts" / "bump_version.py")
    test_update_stub = work_dir / "deploy" / "test_update.sh"
    test_update_stub.write_text(
        "#!/usr/bin/env bash\n"
        "set -euo pipefail\n"
        "test -f VERSION\n"
        'if [ -n "${TEST_UPDATE_LOG:-}" ]; then\n'
        '  printf "ran\\n" >> "$TEST_UPDATE_LOG"\n'
        "fi\n",
        encoding="utf-8",
    )
    test_update_stub.chmod(0o755)

    (work_dir / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    (work_dir / "server" / "ocr_server.py").write_text(
        f'VERSION = "{version}"  # keep equal to VERSION\n',
        encoding="utf-8",
    )
    (work_dir / "addon" / "Code.gs").write_text(
        f"var OCR_VERSION = '{version}';\n",
        encoding="utf-8",
    )
    (work_dir / "CHANGELOG.md").write_text(
        f"# Changelog\n\n## [{version}] - 2026-10-18\n\n### Fixed\n- Initial release.\n",
        encoding="utf-8",
    )

    _git(work_dir, "add", ".")
    _git(work_dir, "commit", "-m", "chore: initial release")
    _git(work_dir, "push", "-u", "origin", "main")
    before_sha = _git(work_dir, "rev-parse", "HEAD")

    (work_dir / "server" / "ocr_server.py").write_text(
        f'VERSION = "{version}"  # keep equal to VERSION\n# runtime change\n',
        encoding="utf-8",
    )
    _git(work_dir, "add", "server/ocr_server.py")
    _git(work_dir, "commit", "-m", "feat(server): improve ocr pipeline")
    _git(work_dir, "push", "origin", "main")
    trigger_sha = _git(work_dir, "rev-parse", "HEAD")

    # Detach work_dir at trigger_sha to match actions/checkout
    _git(work_dir, "checkout", "--detach", trigger_sha)

    subprocess.run(["git", "clone", str(bare_dir), str(other_dir)], check=True, capture_output=True, text=True)
    _git(other_dir, "config", "user.name", "Other User")
    _git(other_dir, "config", "user.email", "other@example.com")

    return _WorkflowFixture(
        bare_dir=bare_dir,
        work_dir=work_dir,
        other_dir=other_dir,
        github_output=github_output,
        test_update_log=test_update_log,
        before_sha=before_sha,
        trigger_sha=trigger_sha,
    )


def _run_bump_script(
    script: str,
    cwd: Path,
    *,
    env_overrides: dict[str, str],
) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env.update(env_overrides)
    return subprocess.run(
        ["bash", "-eo", "pipefail", "-c", script],
        cwd=cwd,
        env=env,
        check=False,
        capture_output=True,
        text=True,
    )


def _read_github_outputs(path: Path) -> dict[str, str]:
    outputs: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        if "=" in line:
            key, value = line.split("=", 1)
            outputs[key] = value
    return outputs


def _bare_git(bare_dir: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", "--git-dir", str(bare_dir), *args],
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def _write_executable_shim(shim_dir: Path, name: str, body: str) -> Path:
    shim_dir.mkdir(parents=True, exist_ok=True)
    shim_path = shim_dir / name
    shim_path.write_text(body, encoding="utf-8")
    shim_path.chmod(shim_path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return shim_path


def _write_git_shim(shim_dir: Path, body: str) -> Path:
    return _write_executable_shim(shim_dir, "git", body)


class BumpVersionWorkflowTest(unittest.TestCase):
    def test_workflow_guardrails_and_script_structure(self) -> None:
        workflow = WORKFLOW_PATH.read_text(encoding="utf-8")

        before_jobs = workflow.split("jobs:", 1)[0]
        self.assertRegex(before_jobs, r"(?m)^permissions:\n  contents: read$")
        self.assertNotRegex(before_jobs, r"contents:\s*write")
        self.assertNotRegex(before_jobs, r"id-token:\s*write")
        self.assertNotRegex(before_jobs, r"attestations:\s*write")
        self.assertRegex(
            before_jobs,
            r"(?m)^concurrency:\n  group: bump-version-main\n  cancel-in-progress: false$",
        )
        self.assertRegex(
            before_jobs,
            r"(?m)^    paths:\n"
            r"      - server/ocr_server\.py\n"
            r"      - addon/Code\.gs\n"
            r"      - addon/appsscript\.json\n"
            r"      - web/\*\*\n"
            r"      - deploy/setup\.sh\n"
            r"      - deploy/update\.sh\n"
            r"      - deploy/push-addon\.sh\n"
            r"      - deploy/dotenv-helpers\.sh\n"
            r"      - deploy/i18n\.sh\n"
            r"      - deploy/init-self-host\.sh\n"
            r"  workflow_dispatch:$",
        )
        paths_block_match = re.search(
            r"(?m)^    paths:\n((?:      - [^\n]+\n)+)",
            before_jobs,
        )
        self.assertIsNotNone(paths_block_match)
        assert paths_block_match is not None
        push_paths = set(re.findall(r"(?m)^      - ([^\n]+)$", paths_block_match.group(1)))
        deploy_scripts = sorted((REPO_ROOT / "deploy").glob("*.sh"))
        self.assertGreater(len(deploy_scripts), 0)
        expected_deploy_paths = {
            f"deploy/{script.name}"
            for script in deploy_scripts
            if not script.name.startswith("test_")
        }
        excluded_deploy_test_paths = {
            f"deploy/{script.name}"
            for script in deploy_scripts
            if script.name.startswith("test_")
        }
        self.assertTrue(
            expected_deploy_paths.issubset(push_paths),
            f"Missing runtime deploy scripts in bump-version.yml on.push.paths: "
            f"{sorted(expected_deploy_paths - push_paths)}",
        )
        self.assertTrue(
            push_paths.isdisjoint(excluded_deploy_test_paths),
            f"Test-only deploy scripts must not appear in bump-version.yml on.push.paths: "
            f"{sorted(push_paths & excluded_deploy_test_paths)}",
        )

        verify_match = re.search(r"^  verify:\n([\s\S]*?)^  lint:\n", workflow, re.MULTILINE)
        lint_match = re.search(r"^  lint:\n([\s\S]*?)^  bump:\n", workflow, re.MULTILINE)
        bump_match = re.search(r"^  bump:\n([\s\S]*?)^  publish-release:\n", workflow, re.MULTILINE)
        release_match = re.search(r"^  publish-release:\n([\s\S]*?)^  deploy:\n", workflow, re.MULTILINE)
        deploy_match = re.search(r"^  deploy:\n([\s\S]*)$", workflow, re.MULTILINE)
        self.assertIsNotNone(verify_match)
        self.assertIsNotNone(lint_match)
        self.assertIsNotNone(bump_match)
        self.assertIsNotNone(release_match)
        self.assertIsNotNone(deploy_match)
        assert verify_match and lint_match and bump_match and release_match and deploy_match

        skip_guard = r"if: \"!startsWith\(github\.event\.head_commit\.message, 'chore: bump version'\)\""
        self.assertRegex(verify_match.group(1), skip_guard)
        self.assertRegex(lint_match.group(1), skip_guard)

        bump_block = bump_match.group(1)
        self.assertRegex(bump_block, r"(?m)^    needs: \[verify, lint\]$")
        self.assertRegex(bump_block, r"(?m)^    permissions:\n      contents: write\n(?!      )")
        self.assertNotRegex(bump_block, r"id-token:\s*write")
        self.assertNotRegex(bump_block, r"attestations:\s*write")
        self.assertRegex(bump_block, skip_guard)
        self.assertRegex(
            bump_block,
            r"(?m)^    outputs:\n"
            r"      version: \$\{\{ steps\.commit\.outputs\.version \}\}\n"
            r"      target_sha: \$\{\{ steps\.commit\.outputs\.target_sha \}\}\n"
            r"      verified: \$\{\{ steps\.commit\.outputs\.verified \}\}\n"
            r"      should_release: \$\{\{ steps\.commit\.outputs\.should_release \}\}$",
        )
        self.assertRegex(bump_block, r"(?m)^\s+fetch-depth: 0$")
        self.assertRegex(bump_block, r"(?m)^        id: commit$")
        self.assertRegex(
            bump_block,
            r"(?m)^        env:\n"
            r"          EVENT_NAME: \$\{\{ github\.event_name \}\}\n"
            r"          BEFORE_SHA: \$\{\{ github\.event\.before \}\}\n"
            r"          VERIFIED_SHA: \$\{\{ github\.sha \}\}$",
        )

        release_block = release_match.group(1)
        self.assertRegex(release_block, r"(?m)^    needs: bump$")
        self.assertRegex(
            release_block,
            r"(?m)^    if: needs\.bump\.outputs\.should_release == 'true' && needs\.bump\.outputs\.version != '' && needs\.bump\.outputs\.target_sha != ''$",
        )
        self.assertRegex(
            release_block,
            r"(?m)^    permissions:\n      contents: write\n      id-token: write\n      attestations: write\n(?!      )",
        )
        self.assertRegex(release_block, r"(?m)^    uses: \./\.github/workflows/release\.yml$")
        self.assertRegex(release_block, r"(?m)^\s+version: \$\{\{ needs\.bump\.outputs\.version \}\}$")
        self.assertRegex(release_block, r"(?m)^\s+target_sha: \$\{\{ needs\.bump\.outputs\.target_sha \}\}$")
        self.assertRegex(
            release_block,
            r"(?m)^\s+verified: \$\{\{ needs\.bump\.outputs\.verified == 'true' \}\}$",
        )
        self.assertNotRegex(release_block, r"(?m)^\s+verified:\s*true$")

        deploy_block = deploy_match.group(1)
        self.assertRegex(deploy_block, r"(?m)^    needs: bump$")
        self.assertRegex(deploy_block, r"(?m)^\s+ref: \$\{\{ needs\.bump\.outputs\.target_sha \}\}$")
        self.assertRegex(
            deploy_block,
            r"(?m)^\s+verified: \$\{\{ needs\.bump\.outputs\.verified == 'true' \}\}$",
        )
        self.assertNotRegex(deploy_block, r"(?m)^\s+verified:\s*true$")

        # No run: block interpolates ${{ github.event.* }} or ${{ needs.* }} directly
        run_blocks = re.findall(r"^        run:[^\n]*(?:\n          [^\n]*|\n)*", workflow, re.MULTILINE)
        self.assertGreater(len(run_blocks), 0)
        for block in run_blocks:
            self.assertNotRegex(block, r"\$\{\{\s*github\.event\.")
            self.assertNotRegex(block, r"\$\{\{\s*needs\.")

        bump_script = _extract_bump_run_script(workflow)
        syntax = subprocess.run(
            ["bash", "-n"],
            input=bump_script,
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(syntax.returncode, 0, f"bump run script failed bash -n: {syntax.stderr}")

        self.assertRegex(bump_script, r"\bMAX_ATTEMPTS=5\b")
        self.assertRegex(bump_script, r'RETRY_DELAY_SECONDS="\$\{RETRY_DELAY_SECONDS:-2\}"')
        self.assertRegex(bump_script, r'for\s+attempt\s+in\s+\$\(seq 1 "\$MAX_ATTEMPTS"\)')
        self.assertIn("git fetch origin main", bump_script)
        self.assertIn('FETCHED_SHA="$(git rev-parse FETCH_HEAD)"', bump_script)
        self.assertIn("git reset --hard FETCH_HEAD", bump_script)
        self.assertIn('if [ -n "${VERIFIED_SHA:-}" ] && [ "$FETCHED_SHA" = "$VERIFIED_SHA" ]; then', bump_script)
        self.assertIn('if [ "$EVENT_NAME" = "workflow_dispatch" ]; then', bump_script)
        self.assertIn("python3 scripts/bump_version.py", bump_script)
        self.assertIn('python3 scripts/bump_version.py --if-unchanged-since "$BEFORE_SHA"', bump_script)
        self.assertIn("if git diff --quiet VERSION server/ocr_server.py addon/Code.gs CHANGELOG.md; then", bump_script)
        self.assertIn("python3 scripts/bump_version.py --check", bump_script)
        self.assertIn("python3 -m py_compile server/ocr_server.py scripts/bump_version.py", bump_script)
        self.assertIn("bash deploy/test_update.sh", bump_script)
        self.assertIn("git add VERSION server/ocr_server.py addon/Code.gs CHANGELOG.md", bump_script)
        self.assertIn('git commit -m "chore: bump version to ${NEXT_VERSION} [skip ci]"', bump_script)
        self.assertIn("if git push origin HEAD:main; then", bump_script)
        self.assertIn('git ls-remote --tags origin "refs/tags/v${VERSION}"', bump_script)
        self.assertIn('echo "version=${VERSION}"', bump_script)
        self.assertIn('echo "target_sha=${TARGET_SHA}"', bump_script)
        self.assertIn('echo "verified=${VERIFIED}"', bump_script)
        self.assertIn('echo "should_release=${SHOULD_RELEASE}"', bump_script)
        self.assertIn('sleep "$RETRY_DELAY_SECONDS"', bump_script)
        self.assertRegex(bump_script, r'if \[ "\$DONE" != "true" \]; then[\s\S]*?exit 1\nfi')

        # Never force-push
        self.assertNotRegex(bump_script, r"git push[^\n]*(--force|--force-with-lease|\s-f\b|\+HEAD:main)")

        # Ordering: fetch -> reset -> bump -> diff -> check -> py_compile -> test_update -> commit -> push
        ordered_markers = [
            "git fetch origin main",
            "git reset --hard FETCH_HEAD",
            'python3 scripts/bump_version.py --if-unchanged-since "$BEFORE_SHA"',
            "git diff --quiet VERSION server/ocr_server.py addon/Code.gs CHANGELOG.md",
            "python3 scripts/bump_version.py --check",
            "python3 -m py_compile server/ocr_server.py scripts/bump_version.py",
            "bash deploy/test_update.sh",
            'git commit -m "chore: bump version to ${NEXT_VERSION} [skip ci]"',
            "git push origin HEAD:main",
        ]
        positions = [bump_script.index(marker) for marker in ordered_markers]
        self.assertEqual(positions, sorted(positions), "Expected strict fetch -> reset -> bump -> validate -> commit -> push order")

    def test_workflow_emits_verified_true_when_fetch_head_matches_verified_sha(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.before_sha,
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                    "TEST_UPDATE_LOG": str(fixture.test_update_log),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected success, stderr: {result.stderr}")
            self.assertIn("Pushed version bump 0.1.6 on attempt 1/5.", result.stdout)
            self.assertEqual(fixture.test_update_log.read_text(encoding="utf-8").splitlines(), ["ran"])

            remote_head = _bare_git(fixture.bare_dir, "rev-parse", "main")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:VERSION"), "0.1.6")
            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.1.6")
            self.assertEqual(outputs.get("target_sha"), remote_head)
            self.assertEqual(outputs.get("verified"), "true")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_emits_verified_true_on_clean_no_bump_exit(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            bv.apply_version_update(fixture.other_dir, "0.1.5", "0.2.0", "2026-12-20", ["Manual release."])
            _git(fixture.other_dir, "add", ".")
            _git(fixture.other_dir, "commit", "-m", "release: 0.2.0")
            _git(fixture.other_dir, "push", "origin", "main")
            manual_release_sha = _bare_git(fixture.bare_dir, "rev-parse", "main")

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.trigger_sha,
                    "VERIFIED_SHA": manual_release_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected clean skip, stderr: {result.stderr}")
            self.assertIn("No version bump needed.", result.stdout)

            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.2.0")
            self.assertEqual(outputs.get("target_sha"), manual_release_sha)
            self.assertEqual(outputs.get("verified"), "true")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_skips_release_when_version_tag_already_exists(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            bv.apply_version_update(fixture.other_dir, "0.1.5", "0.2.0", "2026-12-20", ["Manual release."])
            _git(fixture.other_dir, "add", ".")
            _git(fixture.other_dir, "commit", "-m", "release: 0.2.0")
            _git(fixture.other_dir, "push", "origin", "main")
            manual_release_sha = _bare_git(fixture.bare_dir, "rev-parse", "main")
            _git(fixture.other_dir, "tag", "-a", "v0.2.0", manual_release_sha, "-m", "Release v0.2.0")
            _git(fixture.other_dir, "push", "origin", "refs/tags/v0.2.0")

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.trigger_sha,
                    "VERIFIED_SHA": manual_release_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected clean skip, stderr: {result.stderr}")
            self.assertIn("No version bump needed.", result.stdout)
            self.assertIn("Tag v0.2.0 already exists; skipping release.", result.stdout)

            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.2.0")
            self.assertEqual(outputs.get("target_sha"), manual_release_sha)
            self.assertEqual(outputs.get("verified"), "true")
            self.assertEqual(outputs.get("should_release"), "false")

    def test_workflow_syncs_concurrent_non_runtime_merge(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            (fixture.other_dir / "NOTES.md").write_text("concurrent docs PR\n", encoding="utf-8")
            _git(fixture.other_dir, "add", "NOTES.md")
            _git(fixture.other_dir, "commit", "-m", "docs: add release notes")
            _git(fixture.other_dir, "push", "origin", "main")

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.before_sha,
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                    "TEST_UPDATE_LOG": str(fixture.test_update_log),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected success, stderr: {result.stderr}")
            self.assertIn("Pushed version bump 0.1.6 on attempt 1/5.", result.stdout)
            self.assertEqual(fixture.test_update_log.read_text(encoding="utf-8").splitlines(), ["ran"])

            remote_head = _bare_git(fixture.bare_dir, "rev-parse", "main")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:VERSION"), "0.1.6")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:NOTES.md"), "concurrent docs PR")
            self.assertEqual(
                _bare_git(fixture.bare_dir, "log", "-1", "--format=%s", "main"),
                "chore: bump version to 0.1.6 [skip ci]",
            )
            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.1.6")
            self.assertEqual(outputs.get("target_sha"), remote_head)
            self.assertEqual(outputs.get("verified"), "false")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_skips_when_concurrent_merge_already_bumped_version(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            bv.apply_version_update(fixture.other_dir, "0.1.5", "0.1.6", "2026-12-20", ["Concurrent release."])
            _git(fixture.other_dir, "add", ".")
            _git(fixture.other_dir, "commit", "-m", "chore: bump version to 0.1.6 [skip ci]")
            _git(fixture.other_dir, "push", "origin", "main")
            head_before = _bare_git(fixture.bare_dir, "rev-parse", "main")

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.before_sha,
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected clean skip, stderr: {result.stderr}")
            self.assertIn("No version bump needed.", result.stdout)

            head_after = _bare_git(fixture.bare_dir, "rev-parse", "main")
            self.assertEqual(head_after, head_before)
            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.1.6")
            self.assertEqual(outputs.get("target_sha"), head_before)
            self.assertEqual(outputs.get("verified"), "false")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_retries_transient_non_fast_forward_push_rejection(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        real_git = shutil.which("git")
        self.assertIsNotNone(real_git)
        assert real_git is not None

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = _setup_workflow_fixture(root)
            shim_dir = root / "bin"
            marker_file = root / "raced-once"
            _write_git_shim(
                shim_dir,
                "#!/usr/bin/env bash\n"
                f'if [ "$1" = "push" ] && [ ! -f "{marker_file}" ]; then\n'
                f'  touch "{marker_file}"\n'
                f'  printf "race commit\\n" > "{fixture.other_dir}/RACE.md"\n'
                f'  "{real_git}" -C "{fixture.other_dir}" add RACE.md\n'
                f'  "{real_git}" -C "{fixture.other_dir}" commit -m "chore: concurrent push during bump" >/dev/null\n'
                f'  "{real_git}" -C "{fixture.other_dir}" push origin main >/dev/null 2>&1\n'
                "fi\n"
                f'exec "{real_git}" "$@"\n',
            )

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "PATH": f"{shim_dir}:{os.environ['PATH']}",
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.before_sha,
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                    "TEST_UPDATE_LOG": str(fixture.test_update_log),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected retry success, stderr: {result.stderr}")
            self.assertIn("Push attempt 1/5 failed; retrying", result.stderr)
            self.assertIn("Pushed version bump 0.1.6 on attempt 2/5.", result.stdout)
            self.assertEqual(len(fixture.test_update_log.read_text(encoding="utf-8").splitlines()), 2)

            remote_head = _bare_git(fixture.bare_dir, "rev-parse", "main")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:VERSION"), "0.1.6")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:RACE.md"), "race commit")
            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.1.6")
            self.assertEqual(outputs.get("target_sha"), remote_head)
            self.assertEqual(outputs.get("verified"), "false")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_dispatch_bumps_after_concurrent_merge(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            fixture = _setup_workflow_fixture(Path(tmp))

            bv.apply_version_update(fixture.other_dir, "0.1.5", "0.1.6", "2026-12-20", ["Prior release."])
            _git(fixture.other_dir, "add", ".")
            _git(fixture.other_dir, "commit", "-m", "chore: bump version to 0.1.6 [skip ci]")
            _git(fixture.other_dir, "push", "origin", "main")

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "EVENT_NAME": "workflow_dispatch",
                    "BEFORE_SHA": "",
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected workflow_dispatch success, stderr: {result.stderr}")
            self.assertIn("Pushed version bump 0.1.7 on attempt 1/5.", result.stdout)

            remote_head = _bare_git(fixture.bare_dir, "rev-parse", "main")
            self.assertEqual(_bare_git(fixture.bare_dir, "show", "main:VERSION"), "0.1.7")
            outputs = _read_github_outputs(fixture.github_output)
            self.assertEqual(outputs.get("version"), "0.1.7")
            self.assertEqual(outputs.get("target_sha"), remote_head)
            self.assertEqual(outputs.get("verified"), "false")
            self.assertEqual(outputs.get("should_release"), "true")

    def test_workflow_fails_clearly_when_push_retries_exhausted(self) -> None:
        bump_script = _extract_bump_run_script(WORKFLOW_PATH.read_text(encoding="utf-8"))
        real_git = shutil.which("git")
        self.assertIsNotNone(real_git)
        assert real_git is not None

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = _setup_workflow_fixture(root)
            head_before = _bare_git(fixture.bare_dir, "rev-parse", "main")
            shim_dir = root / "bin"
            _write_git_shim(
                shim_dir,
                "#!/usr/bin/env bash\n"
                'if [ "$1" = "push" ]; then\n'
                '  echo "simulated non-fast-forward rejection" >&2\n'
                "  exit 1\n"
                "fi\n"
                f'exec "{real_git}" "$@"\n',
            )

            result = _run_bump_script(
                bump_script,
                fixture.work_dir,
                env_overrides={
                    "PATH": f"{shim_dir}:{os.environ['PATH']}",
                    "EVENT_NAME": "push",
                    "BEFORE_SHA": fixture.before_sha,
                    "VERIFIED_SHA": fixture.trigger_sha,
                    "RETRY_DELAY_SECONDS": "0",
                    "GITHUB_OUTPUT": str(fixture.github_output),
                },
            )
            self.assertEqual(result.returncode, 1)
            self.assertIn("Push attempt 4/5 failed; retrying", result.stderr)
            self.assertIn("Failed to push bumped version after 5 attempts.", result.stderr)
            self.assertEqual(_bare_git(fixture.bare_dir, "rev-parse", "main"), head_before)
            outputs = _read_github_outputs(fixture.github_output)
            self.assertNotIn("version", outputs)
            self.assertNotIn("target_sha", outputs)
            self.assertNotIn("verified", outputs)
            self.assertNotIn("should_release", outputs)

    def test_release_workflow_guardrails_and_reusable_contract(self) -> None:
        release_wf = RELEASE_WORKFLOW_PATH.read_text(encoding="utf-8")

        before_jobs = release_wf.split("jobs:", 1)[0]
        self.assertRegex(before_jobs, r"(?m)^permissions:\n  contents: read$")
        self.assertNotRegex(before_jobs, r"contents:\s*write")
        self.assertNotRegex(before_jobs, r"id-token:\s*write")
        self.assertNotRegex(before_jobs, r"attestations:\s*write")
        self.assertRegex(before_jobs, r"(?m)^  push:\n    tags:\n      - 'v\*\.\*\.\*'$")
        self.assertRegex(before_jobs, r"(?m)^  workflow_call:\n    inputs:$")
        self.assertRegex(before_jobs, r"(?m)^      version:$")
        self.assertRegex(before_jobs, r"(?m)^      target_sha:$")
        self.assertRegex(before_jobs, r"(?m)^      verified:$")
        self.assertRegex(before_jobs, r"(?m)^concurrency:\n  group: release-[^\n]+\n  cancel-in-progress: false$")

        self.assertRegex(
            release_wf,
            r"(?m)^  ci:\n"
            r"    if: \$\{\{ inputs\.verified != true \}\}\n"
            r"    uses: \./\.github/workflows/ci\.yml\n"
            r"    with:\n"
            r"      ref: \$\{\{ inputs\.target_sha \|\| github\.sha \}\}$",
        )
        self.assertRegex(
            release_wf,
            r"(?m)^  lint:\n"
            r"    if: \$\{\{ inputs\.verified != true \}\}\n"
            r"    uses: \./\.github/workflows/lint\.yml\n"
            r"    with:\n"
            r"      ref: \$\{\{ inputs\.target_sha \|\| github\.sha \}\}$",
        )

        publish_match = re.search(r"^  publish:\n([\s\S]*)$", release_wf, re.MULTILINE)
        self.assertIsNotNone(publish_match)
        assert publish_match
        publish_block = publish_match.group(1)
        self.assertRegex(publish_block, r"(?m)^    needs: \[verify, ci, lint\]$")
        self.assertRegex(
            publish_block,
            r"(?m)^    permissions:\n      contents: write\n      id-token: write\n      attestations: write\n(?!      )",
        )
        self.assertRegex(publish_block, r"uses: actions/attest-build-provenance@[0-9a-f]{40}")

        checkout_with_ref = re.findall(
            r"uses: actions/checkout@[0-9a-f]{40}[^\n]*\n"
            r"        with:\n"
            r"          ref: \$\{\{ inputs\.target_sha \|\| github\.sha \}\}",
            release_wf,
        )
        self.assertEqual(len(re.findall(r"uses: actions/checkout@", release_wf)), 2)
        self.assertEqual(len(checkout_with_ref), 2)

        # Every external GitHub Action in release.yml is pinned to a 40-char commit SHA
        for action_ref in re.findall(r"^\s*-?\s*uses:\s*([^\s.][^\s]*)", release_wf, re.MULTILINE):
            self.assertRegex(action_ref, r"@[0-9a-f]{40}$")

        # No run: block interpolates ${{ github.event.* }}, ${{ needs.* }}, or ${{ inputs.* }} directly
        run_blocks = re.findall(r"^        run:[^\n]*(?:\n          [^\n]*|\n)*", release_wf, re.MULTILINE)
        self.assertGreater(len(run_blocks), 0)
        for block in run_blocks:
            self.assertNotRegex(block, r"\$\{\{\s*github\.event\.")
            self.assertNotRegex(block, r"\$\{\{\s*needs\.")
            self.assertNotRegex(block, r"\$\{\{\s*inputs\.")

        publish_script = _extract_release_publish_script(release_wf)
        syntax = subprocess.run(
            ["bash", "-n"],
            input=publish_script,
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(syntax.returncode, 0, f"release publish script failed bash -n: {syntax.stderr}")

    def test_release_publish_script_creates_annotated_tag_and_release_when_missing(self) -> None:
        publish_script = _extract_release_publish_script(RELEASE_WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = _setup_workflow_fixture(root)
            dist_dir = fixture.work_dir / "dist"
            dist_dir.mkdir()
            (dist_dir / "ocr_server.py").write_text("# server\n", encoding="utf-8")
            (dist_dir / "SHA256SUMS").write_text("deadbeef  ocr_server.py\n", encoding="utf-8")

            gh_log = root / "gh.log"
            shim_dir = root / "bin"
            _write_executable_shim(
                shim_dir,
                "gh",
                "#!/usr/bin/env bash\n"
                f'printf "%s\\n" "$*" >> "{gh_log}"\n'
                'if [ "$1" = "release" ] && [ "$2" = "view" ]; then\n'
                "  exit 1\n"
                "fi\n"
                "exit 0\n",
            )

            result = _run_bump_script(
                publish_script,
                fixture.work_dir,
                env_overrides={
                    "PATH": f"{shim_dir}:{os.environ['PATH']}",
                    "GH_TOKEN": "test-token",
                    "RELEASE_TAG": "v0.1.5",
                    "TARGET_SHA": fixture.trigger_sha,
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected publish success, stderr: {result.stderr}")
            self.assertEqual(_bare_git(fixture.bare_dir, "cat-file", "-t", "refs/tags/v0.1.5"), "tag")
            self.assertEqual(_bare_git(fixture.bare_dir, "rev-list", "-n", "1", "refs/tags/v0.1.5"), fixture.trigger_sha)
            self.assertEqual(
                _bare_git(fixture.bare_dir, "tag", "-l", "--format=%(contents:subject)", "v0.1.5"),
                "Release v0.1.5",
            )
            gh_calls = gh_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(
                gh_calls,
                [
                    "release view v0.1.5",
                    f"release create v0.1.5 dist/ocr_server.py dist/SHA256SUMS --target {fixture.trigger_sha} --title v0.1.5 --generate-notes",
                ],
            )

    def test_release_publish_script_is_idempotent_when_tag_and_release_exist(self) -> None:
        publish_script = _extract_release_publish_script(RELEASE_WORKFLOW_PATH.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            fixture = _setup_workflow_fixture(root)
            _git(fixture.other_dir, "tag", "-a", "v0.1.5", fixture.trigger_sha, "-m", "Existing tag")
            _git(fixture.other_dir, "push", "origin", "refs/tags/v0.1.5")
            existing_tag_oid = _bare_git(fixture.bare_dir, "rev-parse", "refs/tags/v0.1.5")

            dist_dir = fixture.work_dir / "dist"
            dist_dir.mkdir()
            (dist_dir / "ocr_server.py").write_text("# server\n", encoding="utf-8")
            (dist_dir / "SHA256SUMS").write_text("deadbeef  ocr_server.py\n", encoding="utf-8")

            gh_log = root / "gh.log"
            shim_dir = root / "bin"
            _write_executable_shim(
                shim_dir,
                "gh",
                "#!/usr/bin/env bash\n"
                f'printf "%s\\n" "$*" >> "{gh_log}"\n'
                "exit 0\n",
            )

            result = _run_bump_script(
                publish_script,
                fixture.work_dir,
                env_overrides={
                    "PATH": f"{shim_dir}:{os.environ['PATH']}",
                    "GH_TOKEN": "test-token",
                    "RELEASE_TAG": "v0.1.5",
                    "TARGET_SHA": fixture.trigger_sha,
                },
            )
            self.assertEqual(result.returncode, 0, f"Expected idempotent publish success, stderr: {result.stderr}")
            self.assertEqual(_bare_git(fixture.bare_dir, "rev-parse", "refs/tags/v0.1.5"), existing_tag_oid)
            gh_calls = gh_log.read_text(encoding="utf-8").splitlines()
            self.assertEqual(
                gh_calls,
                [
                    "release view v0.1.5",
                    "release upload v0.1.5 dist/ocr_server.py dist/SHA256SUMS --clobber",
                ],
            )

    def test_deploy_ci_and_lint_workflows_forward_ref(self) -> None:
        deploy_wf = DEPLOY_WORKFLOW_PATH.read_text(encoding="utf-8")
        ci_wf = CI_WORKFLOW_PATH.read_text(encoding="utf-8")
        lint_wf = LINT_WORKFLOW_PATH.read_text(encoding="utf-8")

        self.assertRegex(
            deploy_wf,
            r"(?m)^  ci:\n"
            r"    if: \$\{\{ inputs\.verified != true \}\}\n"
            r"    uses: \./\.github/workflows/ci\.yml\n"
            r"    with:\n"
            r"      ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}$",
        )
        self.assertRegex(
            deploy_wf,
            r"(?m)^  lint:\n"
            r"    if: \$\{\{ inputs\.verified != true \}\}\n"
            r"    uses: \./\.github/workflows/lint\.yml\n"
            r"    with:\n"
            r"      ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}$",
        )

        ref_input_pattern = (
            r"(?m)^  workflow_call:\n"
            r"    inputs:\n"
            r"      ref:\n"
            r"        description: [^\n]+\n"
            r"        required: false\n"
            r"        type: string\n"
            r"        default: ''$"
        )
        self.assertRegex(ci_wf, ref_input_pattern)
        self.assertRegex(lint_wf, ref_input_pattern)

        checkout_with_ref_pattern = (
            r"uses: actions/checkout@[0-9a-f]{40}[^\n]*\n"
            r"        with:\n"
            r"          ref: \$\{\{ inputs\.ref \|\| github\.sha \}\}"
        )
        ci_checkouts = re.findall(r"uses: actions/checkout@", ci_wf)
        ci_checkouts_with_ref = re.findall(checkout_with_ref_pattern, ci_wf)
        self.assertEqual(len(ci_checkouts), 6, "Expected six jobs with actions/checkout in ci.yml")
        self.assertEqual(
            len(ci_checkouts_with_ref),
            6,
            "Expected every actions/checkout in ci.yml to forward inputs.ref || github.sha",
        )

        lint_checkouts = re.findall(r"uses: actions/checkout@", lint_wf)
        lint_checkouts_with_ref = re.findall(checkout_with_ref_pattern, lint_wf)
        self.assertEqual(len(lint_checkouts), 1, "Expected one actions/checkout in lint.yml")
        self.assertEqual(
            len(lint_checkouts_with_ref),
            1,
            "Expected actions/checkout in lint.yml to forward inputs.ref || github.sha",
        )


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Check or bump the synchronized release version across drive-ocr-addon."""

from __future__ import annotations

import argparse
import datetime as dt
import re
import subprocess
import sys
from pathlib import Path

SEMVER_RE = re.compile(r"^(\d+)\.(\d+)\.(\d+)$")
ALL_ZEROS_SHA_RE = re.compile(r"^0+$")
BUMP_COMMIT_PREFIX = "chore: bump version"
CHANGELOG_HEADING_RE = re.compile(r"^## \[", re.MULTILINE)
DEFAULT_ROOT = Path(__file__).resolve().parent.parent


def read_version_from_text(text: str) -> str:
    """Strip and validate a semantic X.Y.Z version string."""
    version = text.strip()
    if not SEMVER_RE.fullmatch(version):
        raise ValueError(f"Expected semantic version X.Y.Z, got: {version!r}")
    return version


def increment_patch_version(version: str) -> str:
    """Return version with its patch component incremented by one."""
    match = SEMVER_RE.fullmatch(version.strip())
    if not match:
        raise ValueError(f"Expected semantic version X.Y.Z, got: {version!r}")
    major, minor, patch = (int(part) for part in match.groups())
    return f"{major}.{minor}.{patch + 1}"


def update_server_version(source: str, expected_current: str, next_version: str) -> str:
    """Update VERSION = "<expected_current>" in server/ocr_server.py while keeping trailing comments."""
    read_version_from_text(expected_current)
    read_version_from_text(next_version)
    pattern = re.compile(
        rf'^(VERSION = "){re.escape(expected_current)}("(?:\s|#|$))',
        re.MULTILINE,
    )
    matches = list(pattern.finditer(source))
    if len(matches) != 1:
        raise ValueError(
            f"Expected exactly 1 server VERSION assignment for {expected_current!r}, found {len(matches)}."
        )
    return pattern.sub(rf"\g<1>{next_version}\g<2>", source, count=1)


def update_addon_version(source: str, expected_current: str, next_version: str) -> str:
    """Update var OCR_VERSION = '<expected_current>'; in addon/Code.gs."""
    read_version_from_text(expected_current)
    read_version_from_text(next_version)
    pattern = re.compile(
        rf"^(var OCR_VERSION = '){re.escape(expected_current)}(';)[ \t]*$",
        re.MULTILINE,
    )
    matches = list(pattern.finditer(source))
    if len(matches) != 1:
        raise ValueError(
            f"Expected exactly 1 add-on OCR_VERSION assignment for {expected_current!r}, found {len(matches)}."
        )
    return pattern.sub(rf"\g<1>{next_version}\g<2>", source, count=1)


def update_changelog(
    source: str,
    next_version: str,
    release_date: str,
    summary_lines: list[str] | None = None,
) -> str:
    """Insert a changelog section for next_version before the first existing release heading."""
    read_version_from_text(next_version)
    if f"## [{next_version}]" in source:
        return source

    cleaned = [line.strip() for line in (summary_lines or []) if line.strip()]
    bullets = cleaned or ["Automated patch release."]
    entry_lines = [
        f"## [{next_version}] - {release_date}",
        "",
        "### Changed",
        *(f"- {bullet}" for bullet in bullets),
    ]
    entry = "\n".join(entry_lines)

    match = CHANGELOG_HEADING_RE.search(source)
    if match:
        prefix = source[: match.start()].rstrip("\n")
        suffix = source[match.start() :]
        if prefix:
            return f"{prefix}\n\n{entry}\n\n{suffix}"
        return f"{entry}\n\n{suffix}"

    stripped = source.rstrip("\n")
    if stripped:
        return f"{stripped}\n\n{entry}\n"
    return f"{entry}\n"


def _paths(root: Path) -> tuple[Path, Path, Path, Path]:
    return (
        root / "VERSION",
        root / "server" / "ocr_server.py",
        root / "addon" / "Code.gs",
        root / "CHANGELOG.md",
    )


def verify_versions(root: Path) -> str:
    """Verify VERSION, server/ocr_server.py, addon/Code.gs, and CHANGELOG.md agree."""
    version_path, server_path, addon_path, changelog_path = _paths(root)
    version = read_version_from_text(version_path.read_text(encoding="utf-8"))
    server_source = server_path.read_text(encoding="utf-8")
    addon_source = addon_path.read_text(encoding="utf-8")
    changelog_source = changelog_path.read_text(encoding="utf-8")

    server_pattern = re.compile(rf'^VERSION = "{re.escape(version)}"(?:\s|#|$)', re.MULTILINE)
    addon_pattern = re.compile(rf"^var OCR_VERSION = '{re.escape(version)}';\s*$", re.MULTILINE)

    if not server_pattern.search(server_source):
        raise ValueError(f"server/ocr_server.py VERSION does not match VERSION ({version}).")
    if not addon_pattern.search(addon_source):
        raise ValueError(f"addon/Code.gs OCR_VERSION does not match VERSION ({version}).")
    if f"## [{version}]" not in changelog_source:
        raise ValueError(f"CHANGELOG.md is missing an entry for ## [{version}].")
    return version


def _read_version_at_ref(root: Path, git_ref: str) -> str | None:
    if not git_ref or ALL_ZEROS_SHA_RE.fullmatch(git_ref):
        return None
    proc = subprocess.run(
        ["git", "show", f"{git_ref}:VERSION"],
        cwd=root,
        check=False,
        capture_output=True,
        text=True,
    )
    if proc.returncode != 0:
        return None
    try:
        return read_version_from_text(proc.stdout)
    except ValueError:
        return None


def collect_commit_summaries(root: Path, since_ref: str | None, limit: int = 10) -> list[str]:
    """Collect recent non-merge commit subjects for the generated changelog entry."""
    rev_range: str | None = None
    if since_ref and not ALL_ZEROS_SHA_RE.fullmatch(since_ref):
        rev_range = f"{since_ref}..HEAD"
    else:
        tag_proc = subprocess.run(
            ["git", "describe", "--tags", "--abbrev=0", "--match", "v*.*.*"],
            cwd=root,
            check=False,
            capture_output=True,
            text=True,
        )
        if tag_proc.returncode == 0 and tag_proc.stdout.strip():
            rev_range = f"{tag_proc.stdout.strip()}..HEAD"

    cmd = ["git", "log", "--no-merges", "--pretty=format:%s"]
    if rev_range:
        cmd.append(rev_range)
    else:
        cmd.extend(["-n", str(limit)])

    proc = subprocess.run(cmd, cwd=root, check=False, capture_output=True, text=True)
    if proc.returncode != 0:
        return []

    seen: set[str] = set()
    summaries: list[str] = []
    for raw_line in proc.stdout.splitlines():
        line = raw_line.strip()
        if not line or line.lower().startswith(BUMP_COMMIT_PREFIX):
            continue
        if line in seen:
            continue
        seen.add(line)
        summaries.append(line)
        if len(summaries) >= limit:
            break
    return summaries


def apply_version_update(
    root: Path,
    current_version: str,
    next_version: str,
    release_date: str,
    summary_lines: list[str] | None = None,
) -> None:
    """Write next_version to all four tracked version files and verify consistency."""
    version_path, server_path, addon_path, changelog_path = _paths(root)
    server_updated = update_server_version(
        server_path.read_text(encoding="utf-8"),
        current_version,
        next_version,
    )
    addon_updated = update_addon_version(
        addon_path.read_text(encoding="utf-8"),
        current_version,
        next_version,
    )
    changelog_updated = update_changelog(
        changelog_path.read_text(encoding="utf-8"),
        next_version,
        release_date,
        summary_lines=summary_lines,
    )

    version_path.write_text(f"{next_version}\n", encoding="utf-8")
    server_path.write_text(server_updated, encoding="utf-8")
    addon_path.write_text(addon_updated, encoding="utf-8")
    changelog_path.write_text(changelog_updated, encoding="utf-8")
    verify_versions(root)


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=DEFAULT_ROOT,
        help="Repository root directory (defaults to parent of scripts/).",
    )
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--check",
        action="store_true",
        help="Verify VERSION, server, add-on, and CHANGELOG.md agree.",
    )
    mode.add_argument(
        "--if-unchanged-since",
        metavar="GIT_REF",
        help="Bump patch version only when VERSION matches the version at GIT_REF.",
    )
    mode.add_argument(
        "--set",
        dest="set_version",
        metavar="X.Y.Z",
        help="Set an explicit semantic version across all tracked files.",
    )
    parser.add_argument(
        "--date",
        dest="release_date",
        default=dt.datetime.now(dt.UTC).date().isoformat(),
        help="Release date for CHANGELOG.md (YYYY-MM-DD, defaults to UTC today).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    root = args.root.resolve()

    try:
        if args.check:
            version = verify_versions(root)
            print(f"Version verified: {version}")
            return 0

        version_path = root / "VERSION"
        current_version = read_version_from_text(version_path.read_text(encoding="utf-8"))

        if args.if_unchanged_since is not None:
            previous_version = _read_version_at_ref(root, args.if_unchanged_since)
            if previous_version is None:
                print(f"Skipping bump: unable to read VERSION at {args.if_unchanged_since}.")
                return 0
            if previous_version != current_version:
                print(f"Version already bumped ({previous_version} -> {current_version}); skipping.")
                return 0
            next_version = increment_patch_version(current_version)
            summaries = collect_commit_summaries(root, args.if_unchanged_since)
        elif args.set_version is not None:
            next_version = read_version_from_text(args.set_version)
            if next_version == current_version:
                verify_versions(root)
                print(f"Version already set to {current_version}; skipping.")
                return 0
            summaries = collect_commit_summaries(root, None)
        else:
            next_version = increment_patch_version(current_version)
            summaries = collect_commit_summaries(root, None)

        apply_version_update(
            root=root,
            current_version=current_version,
            next_version=next_version,
            release_date=args.release_date,
            summary_lines=summaries,
        )
        print(f"Bumped version: {current_version} -> {next_version}")
        return 0
    except (OSError, ValueError) as exc:
        print(f"bump_version: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

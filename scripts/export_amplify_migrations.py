#!/usr/bin/env python3
"""Export the app's numbered migrations as Amplify-compatible PostgreSQL SQL.

The numbered source files remain authoritative for the control-plane runner.
This exporter creates a PostgreSQL-only, timestamp-named projection under the
repo-root ``migrations/`` directory, which Amplify scans. Do not edit generated
files directly: Amplify tracks each applied filename and checksum.
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
SOURCE_DIR = REPO_ROOT / "control_plane_migrations"
OUTPUT_DIR = REPO_ROOT / "migrations"
if str(REPO_ROOT / "src") not in sys.path:
    sys.path.insert(0, str(REPO_ROOT / "src"))

# Stable UTC epoch for the initial import of app migration versions 001–018.
# Incrementing by the app's numeric version preserves deterministic ordering.
_EXPORT_EPOCH = datetime(2026, 12, 21, 4, 47, 0, tzinfo=timezone.utc)
_SOURCE_NAME_RE = re.compile(r"^(\d{3})_([A-Za-z0-9][A-Za-z0-9_-]*)\.sql$")
_SQLITE_UPSERT_HEAD_RE = re.compile(
    r"^\s*INSERT\s+OR\s+IGNORE\s+INTO\s+settings\b", re.IGNORECASE
)
_SQLITE_UPSERT_RE = re.compile(r"^\s*INSERT\s+OR\s+(?:IGNORE|REPLACE)\s+INTO\b", re.IGNORECASE)
_APP_DIRECTIVE_RE = re.compile(r"(?im)^\s*--\s*@(only|requires-table|foreign-keys):")
_FOREIGN_KEYS_DIRECTIVE_RE = re.compile(
    r"(?im)^[ \t]*--[ \t]*@foreign-keys:[ \t]*off[ \t]*(?:\r?\n)?"
)


def _replace_real_type(sql: str) -> str:
    """Match the app runner's REAL -> DOUBLE PRECISION PostgreSQL adaptation.

    SQL literals, quoted identifiers, comments, and dollar-quoted bodies are
    copied verbatim so a matching word in data or an identifier is untouched.
    """
    out: list[str] = []
    i = 0
    n = len(sql)
    while i < n:
        ch = sql[i]
        if ch in ("'", '"'):
            quote = ch
            start = i
            i += 1
            while i < n:
                if sql[i] == quote:
                    if i + 1 < n and sql[i + 1] == quote:
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            out.append(sql[start:i])
            continue
        if sql.startswith("--", i):
            end = sql.find("\n", i)
            if end < 0:
                end = n
            out.append(sql[i:end])
            i = end
            continue
        if sql.startswith("/*", i):
            end = sql.find("*/", i + 2)
            end = n if end < 0 else end + 2
            out.append(sql[i:end])
            i = end
            continue
        if ch == "$":
            tag_match = re.match(r"\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$", sql[i:])
            if tag_match:
                tag = tag_match.group(0)
                end = sql.find(tag, i + len(tag))
                end = n if end < 0 else end + len(tag)
                out.append(sql[i:end])
                i = end
                continue
        token_match = re.match(r"[A-Za-z_][A-Za-z0-9_$]*", sql[i:])
        if token_match:
            token = token_match.group(0)
            out.append("DOUBLE PRECISION" if token.upper() == "REAL" else token)
            i += len(token)
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def _rewrite_sqlite_upsert(sql: str) -> str:
    """Convert the one app-allowlisted SQLite upsert to PostgreSQL syntax."""
    if not _SQLITE_UPSERT_HEAD_RE.match(sql):
        if _SQLITE_UPSERT_RE.match(sql):
            raise ValueError("unsupported SQLite INSERT OR ... statement in app migration")
        return sql
    if re.search(r"\bON\s+CONFLICT\b", sql, re.IGNORECASE):
        raise ValueError("settings upsert already contains ON CONFLICT")
    rewritten = _SQLITE_UPSERT_HEAD_RE.sub("INSERT INTO settings", sql, count=1).rstrip()
    if rewritten.endswith(";"):
        rewritten = rewritten[:-1].rstrip()
    return rewritten + " ON CONFLICT DO NOTHING;"


def _export_filename(version: str, description: str) -> str:
    timestamp = _EXPORT_EPOCH + timedelta(seconds=int(version))
    return f"{timestamp.strftime('%Y%m%d%H%M%S')}_{version}_{description}.sql"


def build_exports(source_dir: Path = SOURCE_DIR) -> dict[str, str]:
    """Return generated filename -> SQL text, ordered by app migration version."""
    from ai_bridge.control import migrations

    if not source_dir.is_dir():
        raise FileNotFoundError(f"App migration source directory not found: {source_dir}")

    sources: list[tuple[int, str, Path]] = []
    for path in source_dir.glob("*.sql"):
        match = _SOURCE_NAME_RE.fullmatch(path.name)
        if match:
            sources.append((int(match.group(1)), match.group(2), path))
        elif not path.name.startswith("down_"):
            raise ValueError(f"Unexpected app migration filename: {path.name}")
    sources.sort(key=lambda item: item[0])
    versions = [version for version, _description, _path in sources]
    if not versions or versions != list(range(1, len(versions) + 1)):
        raise ValueError(f"Forward app migration versions must be contiguous from 001; found {versions}")

    exports: dict[str, str] = {}
    for version, description, path in sources:
        source = _FOREIGN_KEYS_DIRECTIVE_RE.sub("", path.read_text(encoding="utf-8"))
        statements: list[str] = []
        for statement in migrations._split_statements(source):
            only = statement["only"]
            if only == "sqlite":
                continue
            if only not in (None, "postgres"):
                raise ValueError(f"Unknown migration dialect directive {only!r} in {path.name}")
            sql = _replace_real_type(statement["sql"].strip())
            sql = _rewrite_sqlite_upsert(sql)
            if _SQLITE_UPSERT_RE.match(sql):
                raise ValueError(f"SQLite upsert leaked into PostgreSQL export from {path.name}")
            if not sql:
                continue
            if not sql.endswith(";"):
                sql += ";"
            statements.append(sql)
        if not statements:
            raise ValueError(f"Migration {path.name} yielded no PostgreSQL statements")

        timestamped_name = _export_filename(f"{version:03d}", description)
        header = (
            f"-- Generated from control_plane_migrations/{path.name}; do not edit directly.\n"
            f"-- App migration version {version:03d}; Amplify tracks this filename and checksum.\n\n"
        )
        rendered = header + "\n\n".join(statements).rstrip() + "\n"
        if _APP_DIRECTIVE_RE.search(rendered):
            raise ValueError(f"App-only migration directive leaked into {timestamped_name}")
        if re.search(r"\bREAL\b", rendered, re.IGNORECASE):
            raise ValueError(f"REAL type leaked into PostgreSQL export {timestamped_name}")
        exports[timestamped_name] = rendered
    return exports


def sync_exports(output_dir: Path = OUTPUT_DIR, *, check: bool = False) -> None:
    """Write missing exports, or verify the checked-in projection without mutation."""
    expected = build_exports()
    if check and not output_dir.is_dir():
        raise RuntimeError(f"Amplify migration export directory is missing: {output_dir}")
    if not check:
        output_dir.mkdir(parents=True, exist_ok=True)
    existing = {path.name for path in output_dir.glob("*.sql")}
    expected_names = set(expected)
    extra = sorted(existing - expected_names)
    missing = sorted(expected_names - existing)
    if extra:
        raise RuntimeError(
            "Unexpected SQL files in Amplify migration directory; preserve migration history "
            f"and reconcile explicitly: {extra}"
        )
    if check and missing:
        raise RuntimeError(f"Amplify migration export is incomplete; missing: {missing}")

    changed: list[str] = []
    for name, content in expected.items():
        path = output_dir / name
        if path.exists():
            if path.read_text(encoding="utf-8") != content:
                raise RuntimeError(
                    f"Refusing to rewrite {path}; Amplify tracks applied filenames/checksums. "
                    "Create a new migration or explicitly review migration history."
                )
            continue
        if check:
            continue
        path.write_text(content, encoding="utf-8", newline="\n")
        changed.append(name)
    if check:
        print(f"Amplify migration export verified: {len(expected)} files")
    else:
        print(f"Amplify migration export created: {len(changed)} files; {len(expected)} total")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check", action="store_true", help="verify the checked-in export without writing files"
    )
    args = parser.parse_args(argv)
    sync_exports(check=args.check)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

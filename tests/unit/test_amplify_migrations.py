from __future__ import annotations

import re

import pytest

from ai_bridge.control import migrations
from scripts import export_amplify_migrations as exporter


def test_export_has_amplify_names_and_preserves_app_order():
    exports = exporter.build_exports()
    names = list(exports)
    assert len(names) == 18
    assert all(re.fullmatch(r"\d{14}_\d{3}_[A-Za-z0-9][A-Za-z0-9_-]*\.sql", name) for name in names)
    app_versions = [int(re.search(r"_(\d{3})_", name).group(1)) for name in names]
    assert app_versions == list(range(1, 19))
    assert not any("down_" in name for name in names)
    assert migrations.MIGRATIONS_DIR.name == "control_plane_migrations"


def test_export_contains_only_postgres_safe_forward_sql():
    exports = exporter.build_exports()
    rendered = "\n".join(exports.values())
    assert "@only:" not in rendered
    assert "@requires-table:" not in rendered
    assert "@foreign-keys:" not in rendered
    assert not re.search(r"\bINSERT\s+OR\s+(?:IGNORE|REPLACE)\b", rendered, re.IGNORECASE)
    assert not re.search(r"\bREAL\b", rendered, re.IGNORECASE)
    assert not re.search(r"\bAUTOINCREMENT\b", rendered, re.IGNORECASE)

    upsert = next(sql for name, sql in exports.items() if "_011_" in name)
    assert "INSERT INTO settings (key, value)" in upsert
    assert "ON CONFLICT DO NOTHING" in upsert

    migration_015 = next(sql for name, sql in exports.items() if "_015_" in name)
    assert "ALTER TABLE tasks ADD CONSTRAINT" in migration_015
    assert "CREATE TABLE tasks_new" not in migration_015
    assert "DROP TABLE tasks" not in migration_015


def test_real_type_conversion_leaves_literals_and_identifiers_unchanged():
    sql = "CREATE TABLE t (value REAL, label TEXT DEFAULT 'REAL', \"REAL\" TEXT); -- REAL\n"
    converted = exporter._replace_real_type(sql)
    assert "value DOUBLE PRECISION" in converted
    assert "DEFAULT 'REAL'" in converted
    assert '"REAL" TEXT' in converted
    assert "-- REAL" in converted


def test_export_sync_is_idempotent_and_refuses_checksum_changes(tmp_path):
    exporter.sync_exports(tmp_path)
    exporter.sync_exports(tmp_path, check=True)
    first = sorted(tmp_path.glob("*.sql"))[0]
    first.write_text(first.read_text(encoding="utf-8") + "-- altered\n", encoding="utf-8")
    with pytest.raises(RuntimeError, match="Refusing to rewrite"):
        exporter.sync_exports(tmp_path)


def test_check_mode_does_not_accept_missing_or_extra_files(tmp_path):
    with pytest.raises(RuntimeError, match="incomplete"):
        exporter.sync_exports(tmp_path, check=True)
    exporter.sync_exports(tmp_path)
    (tmp_path / "untracked.sql").write_text("SELECT 1;\n", encoding="utf-8")
    with pytest.raises(RuntimeError, match="Unexpected SQL files"):
        exporter.sync_exports(tmp_path, check=True)

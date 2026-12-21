"""Focused regression tests for Stage 1 audit-chain integrity."""

from __future__ import annotations

import pytest

from ai_bridge.control import db


def _write_audit(conn, *, tenant: str = "tenant-a", result: str = "ok", trace_id: str = "trace-a") -> None:
    db.audit(
        conn,
        tenant=tenant,
        actor="operator",
        device_id="device-a",
        tool="run_task",
        args={"command": "status"},
        decision="allowed",
        result=result,
        trace_id=trace_id,
    )


def test_audit_chain_hashes_tenant_result_and_trace_id(tmp_path):
    conn = db.connect(db_path=tmp_path / "audit.db")
    try:
        _write_audit(conn)
        assert db.verify_audit_chain(conn) == {
            "ok": True,
            "checked": 1,
            "broken_at": None,
            "legacy_rows": 0,
        }
    finally:
        conn.close()


@pytest.mark.parametrize(
    ("column", "replacement"),
    [("tenant", "tenant-b"), ("result", "tampered"), ("trace_id", "trace-b")],
)
def test_audit_chain_detects_mutated_metadata(tmp_path, column, replacement):
    conn = db.connect(db_path=tmp_path / "audit.db")
    try:
        _write_audit(conn)
        conn.execute(f"UPDATE audit SET {column} = ? WHERE id = 1", (replacement,))
        report = db.verify_audit_chain(conn)
        assert report["ok"] is False
        assert report["checked"] == 1
        assert report["broken_at"] == 1
    finally:
        conn.close()


def test_audit_chain_accepts_both_historical_hash_formats(tmp_path):
    conn = db.connect(db_path=tmp_path / "audit.db")
    try:
        zero = "0" * 64
        ts1, ts2 = 100.0, 101.0
        args1, args2 = '{"old":"db05"}', '{"old":"row-id"}'
        # Historical DB-05 payload: no row id, tenant, result, or trace ID.
        first_hash = db._audit_entry_hash(
            db._audit_payload_legacy_current(
                zero, ts1, "operator", "device-a", "old_tool", args1, "allowed"
            )
        )
        conn.execute(
            "INSERT INTO audit (id, ts, tenant, actor, device_id, tool, args_json, decision, "
            "result, trace_id, prev_hash, entry_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (41, ts1, "legacy-tenant", "operator", "device-a", "old_tool", args1,
             "allowed", "historical result", "historical trace", zero, first_hash),
        )

        # Earlier pre-DB-05 payload: row id is included in the hash.
        second_hash = db._audit_entry_hash(
            db._audit_payload_legacy(
                first_hash, 42, ts2, "operator", "device-a", "old_tool", args2, "denied"
            )
        )
        conn.execute(
            "INSERT INTO audit (id, ts, tenant, actor, device_id, tool, args_json, decision, "
            "result, trace_id, prev_hash, entry_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            (42, ts2, "another-legacy-tenant", "operator", "device-a", "old_tool", args2,
             "denied", "historical result", "historical trace", first_hash, second_hash),
        )

        # New records can follow either legacy format without breaking continuity.
        _write_audit(conn, tenant="tenant-new", result="new result", trace_id="trace-new")
        report = db.verify_audit_chain(conn)
        assert report == {
            "ok": True,
            "checked": 3,
            "broken_at": None,
            "legacy_rows": 2,
        }
    finally:
        conn.close()

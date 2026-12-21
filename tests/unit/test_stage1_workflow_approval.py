"""Stage 1 regression tests for tenant- and workflow-bound approvals."""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi.testclient import TestClient

from ai_bridge.control.app import create_app
from ai_bridge.control.db import connect
from ai_bridge.control.task_service import verify_workflow_approval

ADMIN = "test-admin-token-stage1"


def make_client(monkeypatch, tmp_path):
    for key in (
        "AI_BRIDGE_ENABLE_LEGACY_ADMIN_TOKEN",
        "AI_BRIDGE_ADMIN_TOKEN",
        "AI_BRIDGE_ALLOW_LOCAL_EXECUTION",
        "AI_BRIDGE_CSRF_DISABLED",
    ):
        monkeypatch.delenv(key, raising=False)
    app = create_app(admin_token=ADMIN, db_path=str(tmp_path / "control.db"))
    return TestClient(app, raise_server_exceptions=False), app


def add_approved_workflow_approval(conn, approval_id: str, tenant: str = "default"):
    now = time.time()
    conn.execute(
        "INSERT INTO approvals "
        "(id, task_id, tool, reason, status, created_at, decided_by, expires_at, "
        "decided_at, policy_version, tenant) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        (
            approval_id,
            None,
            "execute_workflow",
            "admin approved whole workflow",
            "approved",
            now,
            "admin",
            now + 3600,
            now,
            0,
            tenant,
        ),
    )
    conn.commit()


def test_verifier_requires_tenant_and_binds_approval_to_one_workflow(monkeypatch, tmp_path):
    _client, app = make_client(monkeypatch, tmp_path)
    conn = app.state.conn
    add_approved_workflow_approval(conn, "approval-one")

    assert verify_workflow_approval(conn, "approval-one") is False
    assert verify_workflow_approval(
        conn, "approval-one", workflow_id="wf-1", tenant="another-tenant"
    ) is False

    assert verify_workflow_approval(
        conn, "approval-one", workflow_id="wf-1", tenant="default"
    ) is True
    assert verify_workflow_approval(
        conn, "approval-one", workflow_id="wf-1", tenant="default"
    ) is True
    assert verify_workflow_approval(
        conn, "approval-one", workflow_id="wf-2", tenant="default"
    ) is False


def test_workflow_route_rejects_cross_tenant_and_reused_approval(monkeypatch, tmp_path):
    client, app = make_client(monkeypatch, tmp_path)
    conn = app.state.conn
    add_approved_workflow_approval(conn, "approval-default")
    add_approved_workflow_approval(conn, "approval-other-tenant", tenant="tenant-b")
    headers = {"X-Admin-Token": ADMIN}
    body = {"name": "bound workflow", "steps": [{"action": "list_devices", "args": {}}]}

    accepted = client.post(
        "/api/workflows",
        json={**body, "workflow_approval_id": "approval-default"},
        headers=headers,
    )
    assert accepted.status_code == 200, accepted.text
    workflow_id = accepted.json()["workflow_id"]

    replay = client.post(
        "/api/workflows",
        json={**body, "workflow_approval_id": "approval-default"},
        headers=headers,
    )
    assert replay.status_code == 400, replay.text
    assert conn.execute(
        "SELECT COUNT(*) FROM workflows WHERE id=?", (workflow_id,)
    ).fetchone()[0] == 1

    cross_tenant = client.post(
        "/api/workflows",
        json={**body, "workflow_approval_id": "approval-other-tenant"},
        headers=headers,
    )
    assert cross_tenant.status_code == 400, cross_tenant.text
    assert conn.execute(
        "SELECT value FROM settings WHERE key=?",
        ("workflow_approval_binding.approval-other-tenant",),
    ).fetchone() is None


def test_workflow_approval_does_not_replace_tier4_step_approval(monkeypatch, tmp_path):
    client, app = make_client(monkeypatch, tmp_path)
    conn = app.state.conn
    add_approved_workflow_approval(conn, "approval-tier4")

    response = client.post(
        "/api/workflows",
        json={
            "name": "tier4 requires its own approval",
            "steps": [{"action": "write_pc_file", "args": {"path": "blocked.txt", "content": "x"}}],
            "workflow_approval_id": "approval-tier4",
        },
        headers={"X-Admin-Token": ADMIN},
    )
    assert response.status_code == 200, response.text
    workflow_id = response.json()["workflow_id"]

    deadline = time.time() + 3
    workflow = None
    while time.time() < deadline:
        workflow = conn.execute(
            "SELECT status FROM workflows WHERE id=?", (workflow_id,)
        ).fetchone()
        if workflow and workflow["status"] == "waiting_approval":
            break
        time.sleep(0.05)

    assert workflow is not None and workflow["status"] == "waiting_approval"
    pending = conn.execute(
        "SELECT tool, status FROM approvals WHERE tenant='default' AND tool='write_pc_file'"
    ).fetchone()
    assert pending is not None
    assert pending["status"] == "pending"


def test_workflow_approval_binding_rolls_back_with_failed_creation(monkeypatch, tmp_path):
    _client, app = make_client(monkeypatch, tmp_path)
    conn = app.state.conn
    add_approved_workflow_approval(conn, "approval-rollback")

    with pytest.raises(RuntimeError, match="simulate workflow insert failure"):
        with conn.transaction():
            assert verify_workflow_approval(
                conn,
                "approval-rollback",
                workflow_id="wf-rolled-back",
                tenant="default",
            ) is True
            raise RuntimeError("simulate workflow insert failure")

    assert conn.execute(
        "SELECT value FROM settings WHERE key=?",
        ("workflow_approval_binding.approval-rollback",),
    ).fetchone() is None


def test_concurrent_workflow_approval_claim_is_single_use(monkeypatch, tmp_path):
    _client, app = make_client(monkeypatch, tmp_path)
    db_path = tmp_path / "control.db"
    add_approved_workflow_approval(app.state.conn, "approval-concurrent")
    conn_a = connect(db_path=db_path)
    conn_b = connect(db_path=db_path)
    barrier = threading.Barrier(2)

    def claim(conn, workflow_id):
        barrier.wait(timeout=5)
        with conn.transaction():
            return verify_workflow_approval(
                conn,
                "approval-concurrent",
                workflow_id=workflow_id,
                tenant="default",
            )

    try:
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(claim, conn_a, "wf-concurrent-a")
            second = pool.submit(claim, conn_b, "wf-concurrent-b")
            results = [first.result(timeout=10), second.result(timeout=10)]

        assert sorted(results) == [False, True]
        binding = app.state.conn.execute(
            "SELECT value FROM settings WHERE key=?",
            ("workflow_approval_binding.approval-concurrent",),
        ).fetchone()
        assert json.loads(binding["value"])["workflow_id"] in {
            "wf-concurrent-a",
            "wf-concurrent-b",
        }
    finally:
        conn_a.close()
        conn_b.close()

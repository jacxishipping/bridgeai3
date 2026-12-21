from __future__ import annotations

import time

from fastapi.testclient import TestClient

from ai_bridge.control.agent_memory import append_memory_chunk, query_agent_memory
from ai_bridge.control.app import create_app

ADMIN = "stage1-admin-token"


def _create_user(client: TestClient, username: str, password: str, role: str, tenant: str) -> None:
    response = client.post(
        "/api/auth/users",
        json={"username": username, "password": password, "role": role, "tenant": tenant},
        headers={"X-Admin-Token": ADMIN},
    )
    assert response.status_code == 200, response.text


def _session_headers(client: TestClient, username: str = "alice", password: str = "pw123456") -> dict[str, str]:
    login = client.post("/api/auth/login", json={"username": username, "password": password})
    assert login.status_code == 200, login.text
    token = login.json()["session_token"]
    csrf = client.get("/api/auth/csrf-token", headers={"X-Session-Token": token})
    assert csrf.status_code == 200, csrf.text
    return {"X-Session-Token": token, "X-CSRF-Token": csrf.json()["csrf_token"]}


def test_custom_agent_and_memory_routes_are_tenant_scoped(monkeypatch, tmp_path):
    monkeypatch.delenv("AI_BRIDGE_ENABLE_LEGACY_ADMIN_TOKEN", raising=False)
    monkeypatch.delenv("AI_BRIDGE_ADMIN_TOKEN", raising=False)
    app = create_app(admin_token=ADMIN, db_path=tmp_path / "control.db")
    client = TestClient(app, raise_server_exceptions=False)

    device = client.post(
        "/api/devices/enroll",
        json={"name": "Default device", "hostname": "default-host", "os": "linux"},
        headers={"X-Admin-Token": ADMIN},
    )
    assert device.status_code == 200, device.text
    foreign_device_id = device.json()["device_id"]

    now = time.time()
    conn = app.state.conn
    conn.execute(
        "INSERT INTO custom_agents (id, name, instruction, tenant, next_run_at, created_at, updated_at) "
        "VALUES (?,?,?,?,?,?,?)",
        ("agent-default-only", "Default agent", "Private objective", "default", now, now, now),
    )
    conn.execute(
        "INSERT INTO agent_runs (id, agent_id, tenant, status, started_at) VALUES (?,?,?,?,?)",
        ("run-default-only", "agent-default-only", "default", "completed", now),
    )
    conn.commit()
    append_memory_chunk(conn, "agent-default-only", "private memory", tenant="default")

    _create_user(client, "alice", "pw123456", role="admin", tenant="acme")
    headers = _session_headers(client)

    listing = client.get("/api/agents", headers=headers)
    assert listing.status_code == 200, listing.text
    assert listing.json()["agents"] == []
    assert client.get("/api/agents?tenant=default", headers=headers).status_code == 403

    assert client.get("/api/agents/agent-default-only/runs", headers=headers).status_code == 404
    assert client.get("/api/agents/agent-default-only/memory/chunks", headers=headers).status_code == 404
    assert client.post("/api/agents/agent-default-only/run", headers=headers).status_code == 404
    assert client.post(
        "/api/agents/agent-default-only/ask",
        json={"prompt": "read this"},
        headers=headers,
    ).status_code == 404
    assert client.post(
        "/api/agents/agent-default-only/memory/chunks",
        json={"content": "inject"},
        headers=headers,
    ).status_code == 404
    assert client.patch(
        "/api/agents/agent-default-only",
        json={"memory": "overwrite"},
        headers=headers,
    ).status_code == 404
    assert client.delete("/api/agents/agent-default-only", headers=headers).status_code == 404

    # Agent creation cannot bind a default-tenant device into the acme tenant.
    create = client.post(
        "/api/agents",
        json={"name": "Cross-tenant", "instruction": "test", "provider": "ollama", "device_ids": [foreign_device_id]},
        headers=headers,
    )
    assert create.status_code == 400, create.text
    assert "Device not found" in create.text

    assert [chunk["content"] for chunk in query_agent_memory(conn, "agent-default-only", tenant="default")] == ["private memory"]
    assert query_agent_memory(conn, "agent-default-only", tenant="acme") == []

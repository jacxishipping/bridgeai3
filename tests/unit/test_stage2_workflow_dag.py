"""Stage 2 regression tests for workflow DAG scheduling and pause/resume."""
from __future__ import annotations

import json
import importlib
import threading
import time

import pytest
from fastapi.testclient import TestClient

from ai_bridge.control.app import create_app
from ai_bridge.control.workflow_dag import (
    WorkflowDAGError,
    normalize_workflow_steps,
    topological_order,
)

ADMIN = "test-stage2-workflow-admin"
HEADERS = {"X-Admin-Token": ADMIN}


def _make_client(tmp_path):
    app = create_app(admin_token=ADMIN, db_path=tmp_path / "control.db")
    return TestClient(app, raise_server_exceptions=False), app


def _wait_for_status(client: TestClient, workflow_id: str, final_statuses: set[str], timeout: float = 8.0):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        response = client.get(f"/api/workflows/{workflow_id}", headers=HEADERS)
        assert response.status_code == 200, response.text
        last = response.json()
        if last["status"] in final_statuses:
            return last
        time.sleep(0.03)
    raise AssertionError(f"Workflow did not reach {final_statuses}; last status was {last and last['status']!r}.")


def test_normalize_workflow_steps_preserves_legacy_order_and_sorts_dag():
    legacy = normalize_workflow_steps([
        {"action": "list_devices"},
        {"action": "get_system_info"},
    ])
    assert [step["step_id"] for step in legacy] == ["step_1", "step_2"]
    assert legacy[0]["depends_on"] == []
    assert legacy[1]["depends_on"] == ["step_1"]

    dag = normalize_workflow_steps([
        {"step_id": "child", "action": "list_devices", "depends_on": ["root"]},
        {"step_id": "root", "action": "list_devices", "depends_on": []},
        {"step_id": "free", "action": "list_devices", "depends_on": []},
    ])
    assert topological_order(dag) == [1, 0, 2]


def test_normalize_workflow_steps_rejects_unknown_duplicate_and_cyclic_dependencies():
    with pytest.raises(WorkflowDAGError, match="unknown step"):
        normalize_workflow_steps([
            {"step_id": "a", "action": "list_devices", "depends_on": ["missing"]},
        ])
    with pytest.raises(WorkflowDAGError, match="Duplicate"):
        normalize_workflow_steps([
            {"step_id": "same", "action": "list_devices", "depends_on": []},
            {"step_id": "same", "action": "list_devices", "depends_on": []},
        ])
    with pytest.raises(WorkflowDAGError, match="cycle"):
        normalize_workflow_steps([
            {"step_id": "a", "action": "list_devices", "depends_on": ["b"]},
            {"step_id": "b", "action": "list_devices", "depends_on": ["a"]},
        ])


def test_workflow_submission_rejects_invalid_dependency_graph_without_storing_it(tmp_path):
    client, app = _make_client(tmp_path)
    invalid_graphs = [
        [{"step_id": "a", "action": "list_devices", "depends_on": ["missing"]}],
        [
            {"step_id": "a", "action": "list_devices", "depends_on": ["b"]},
            {"step_id": "b", "action": "list_devices", "depends_on": ["a"]},
        ],
    ]
    with client:
        for steps in invalid_graphs:
            response = client.post("/api/workflows", json={"steps": steps}, headers=HEADERS)
            assert response.status_code == 400, response.text
        assert app.state.conn.execute("SELECT COUNT(*) FROM workflows").fetchone()[0] == 0


def test_workflow_worker_executes_steps_only_after_dependencies(tmp_path):
    client, _app = _make_client(tmp_path)
    steps = [
        {"step_id": "child", "action": "list_devices", "args": {}, "depends_on": ["root"]},
        {"step_id": "root", "action": "list_devices", "args": {}, "depends_on": []},
        {"step_id": "free", "action": "list_devices", "args": {}, "depends_on": []},
    ]
    with client:
        response = client.post(
            "/api/workflows",
            json={"name": "DAG order", "steps": steps, "max_retries": 0},
            headers=HEADERS,
        )
        assert response.status_code == 200, response.text
        workflow_id = response.json()["workflow_id"]
        workflow = _wait_for_status(client, workflow_id, {"completed", "failed"})
        assert workflow["status"] == "completed", workflow
        assert [result["step_id"] for result in workflow["results"]] == ["root", "child", "free"]
        assert [result["index"] for result in workflow["results"]] == [2, 1, 3]


def test_paused_workflow_resumes_from_saved_results_and_keeps_execution_policy(tmp_path):
    client, app = _make_client(tmp_path)
    workflow_id = "stage2-paused-resume"
    now = time.time()
    steps = [
        {"step_id": "done", "action": "list_devices", "args": {}, "depends_on": []},
        {"step_id": "pending", "action": "list_devices", "args": {}, "depends_on": ["done"]},
    ]
    saved_results = [{
        "index": 1,
        "step_id": "done",
        "depends_on": [],
        "action": "list_devices",
        "status": "completed",
        "result": {"ok": True},
        "duration_seconds": 0.0,
    }]
    conn = app.state.conn
    conn.execute(
        "INSERT INTO workflows (id, name, tenant, device_id, steps_json, status, current_step, total_steps, "
        "results_json, stop_on_failure, max_retries, created_at, updated_at) "
        "VALUES (?, ?, 'default', 'local', ?, 'running', 1, 2, ?, ?, ?, ?, ?)",
        (workflow_id, "Paused workflow", json.dumps(steps), json.dumps(saved_results), False, 0, now, now),
    )
    conn.commit()

    with client:
        paused = client.post(f"/api/workflows/{workflow_id}/pause", headers=HEADERS)
        assert paused.status_code == 200, paused.text
        assert paused.json()["status"] == "paused"
        assert client.post(f"/api/workflows/{workflow_id}/pause", headers=HEADERS).json()["status"] == "paused"
        assert client.delete(f"/api/workflows/{workflow_id}", headers=HEADERS).status_code == 409

        resumed = client.post(f"/api/workflows/{workflow_id}/resume", headers=HEADERS)
        assert resumed.status_code == 200, resumed.text
        assert resumed.json()["status"] == "running"
        final = _wait_for_status(client, workflow_id, {"completed", "failed"})
        assert final["status"] == "completed", final
        assert [result["step_id"] for result in final["results"]] == ["done", "pending"]
        assert [result["status"] for result in final["results"]] == ["completed", "completed"]
        assert final["stop_on_failure"] in (False, 0)
        assert final["max_retries"] == 0


def test_pause_rejects_workflows_waiting_for_approval(tmp_path):
    client, app = _make_client(tmp_path)
    workflow_id = "stage2-waiting-approval"
    now = time.time()
    conn = app.state.conn
    conn.execute(
        "INSERT INTO workflows (id, name, tenant, steps_json, status, total_steps, created_at, updated_at) "
        "VALUES (?, ?, 'default', ?, 'waiting_approval', 1, ?, ?)",
        (workflow_id, "Approval workflow", json.dumps([{"action": "list_devices"}]), now, now),
    )
    conn.commit()
    with client:
        response = client.post(f"/api/workflows/{workflow_id}/pause", headers=HEADERS)
        assert response.status_code == 409
        assert "waiting for step approval" in response.json()["detail"]


def test_background_scheduler_runs_workflow_with_valid_json_args(tmp_path, monkeypatch):
    app_module = importlib.import_module("ai_bridge.control.app")
    real_time = time

    class _FastTime:
        def __getattr__(self, name):
            return getattr(real_time, name)

        def sleep(self, _seconds):
            real_time.sleep(0.01)

    monkeypatch.setattr(app_module, "time", _FastTime())
    client, app = _make_client(tmp_path)
    steps = [{"step_id": "scheduled-root", "action": "list_devices", "args": {}, "depends_on": []}]
    now = time.time()

    with client:
        app.state.conn.execute(
            "INSERT INTO schedules (id, name, tenant, device_id, interval_seconds, tool, args_json, next_run_at, enabled, created_at) "
            "VALUES (?, ?, 'default', 'local', 60, '__workflow__', ?, 0, 1, ?)",
            ("stage2-background-schedule", "Stage2 Background DAG", json.dumps({"name": "Stage2 Scheduled DAG", "steps": steps}), now),
        )
        app.state.conn.commit()

        deadline = time.time() + 6.0
        workflow = None
        while time.time() < deadline:
            row = app.state.conn.execute(
                "SELECT * FROM workflows WHERE name='Stage2 Scheduled DAG' ORDER BY created_at DESC LIMIT 1"
            ).fetchone()
            if row:
                workflow = dict(row)
                if workflow["status"] in {"completed", "failed"}:
                    break
            time.sleep(0.02)

        assert workflow is not None, "background scheduler did not create a workflow from valid JSON args"
        assert workflow["status"] == "completed", workflow
        assert json.loads(workflow["results_json"])[0]["step_id"] == "scheduled-root"


def test_custom_agent_workflow_enforces_dependencies_and_records_retry_policy(tmp_path, monkeypatch):
    import urllib.request

    from ai_bridge.control import custom_agents

    client, app = _make_client(tmp_path)
    with client:
        conn = app.state.conn
        conn.execute(
            "INSERT INTO settings (key, value) VALUES ('ai_openai_key', 'sk-stage2-test') "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value"
        )
        conn.execute(
            "INSERT INTO devices (id, name, hostname, os, tenant, token_hash, status, created_at) "
            "VALUES ('stage2-agent-device', 'Stage2 Device', 'stage2', 'linux', 'default', 'hash', 'online', ?)",
            (time.time(),),
        )
        conn.commit()
        created = client.post(
            "/api/agents",
            headers=HEADERS,
            json={
                "name": "Stage2 DAG Agent",
                "instruction": "Run the given workflow.",
                "provider": "openai",
                "device_ids": ["stage2-agent-device"],
                "enabled": True,
            },
        )
        assert created.status_code == 200, created.text
        agent_id = created.json()["agent"]["id"]

        workflow_steps = [
            {"step_id": "dependent", "action": "should_not_run", "args": {}, "depends_on": ["failure"]},
            {"step_id": "failure", "action": "test_failure", "args": {}, "depends_on": []},
            {"step_id": "independent", "action": "test_success", "args": {}, "depends_on": []},
        ]
        call_count = {"value": 0}
        class _FakeHttpResp:
            def __init__(self, payload):
                self.payload = payload

            def read(self):
                return json.dumps(self.payload).encode("utf-8")

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        def fake_urlopen(_req, timeout=90):
            call_count["value"] += 1
            if call_count["value"] == 1:
                message = {
                    "role": "assistant",
                    "content": "",
                    "tool_calls": [{
                        "id": "stage2-agent-workflow",
                        "type": "function",
                        "function": {
                            "name": "agent_run_workflow",
                            "arguments": json.dumps({
                                "name": "Stage2 Custom Agent DAG",
                                "stop_on_failure": False,
                                "steps": workflow_steps,
                            }),
                        },
                    }],
                }
            else:
                message = {"role": "assistant", "content": "DONE"}
            return _FakeHttpResp({"choices": [{"message": message}]})

        monkeypatch.setattr(urllib.request, "urlopen", fake_urlopen)
        executed = []

        def fake_tool_executor(action, _args, _device_id, _tenant="default", _actor="agent"):
            executed.append(action)
            if action == "test_failure":
                raise RuntimeError("simulated step failure")
            return {"ok": True, "action": action}

        agent = dict(conn.execute("SELECT * FROM custom_agents WHERE id=?", (agent_id,)).fetchone())
        result = custom_agents.execute_agent(conn, agent, fake_tool_executor, user_prompt="Run the DAG")

        assert result["response"] == "DONE"
        assert executed == ["test_failure", "test_success"]
        workflow_tool = next(
            tool["function"] for tool in custom_agents._AGENT_NATIVE_TOOLS
            if tool.get("function", {}).get("name") == "agent_run_workflow"
        )
        step_properties = workflow_tool["parameters"]["properties"]["steps"]["items"]["properties"]
        assert "step_id" in step_properties and "depends_on" in step_properties

        saved = dict(conn.execute("SELECT * FROM workflows WHERE name='Stage2 Custom Agent DAG'").fetchone())
        results = json.loads(saved["results_json"])
        assert saved["status"] == "failed"
        assert saved["max_retries"] == 0
        assert [item["status"] for item in results] == ["failed", "blocked", "completed"]
        assert results[1]["step_id"] == "dependent"


def test_pause_live_workflow_worker_at_step_boundary(tmp_path, monkeypatch):
    app_module = importlib.import_module("ai_bridge.control.app")
    step_started = threading.Event()
    release_step = threading.Event()

    def blocking_dispatch(action, args, **kwargs):
        step_started.set()
        assert release_step.wait(5.0), "test did not release the in-flight workflow step"
        return {"ok": True, "action": action}

    monkeypatch.setattr(app_module, "dispatch", blocking_dispatch)
    client, _app = _make_client(tmp_path)
    steps = [
        {"step_id": "in-flight", "action": "get_system_info", "args": {}, "depends_on": []},
        {"step_id": "after-pause", "action": "get_system_info", "args": {}, "depends_on": ["in-flight"]},
    ]

    with client:
        created = client.post(
            "/api/workflows",
            json={"name": "Live Pause", "steps": steps, "max_retries": 0},
            headers=HEADERS,
        )
        assert created.status_code == 200, created.text
        workflow_id = created.json()["workflow_id"]
        assert step_started.wait(5.0), "workflow worker did not enter its first live step"

        try:
            paused = client.post(f"/api/workflows/{workflow_id}/pause", headers=HEADERS)
            assert paused.status_code == 200, paused.text
        finally:
            release_step.set()

        deadline = time.time() + 5.0
        final = None
        while time.time() < deadline:
            final = client.get(f"/api/workflows/{workflow_id}", headers=HEADERS).json()
            if (
                final["status"] == "paused"
                and len(final["results"]) == 1
                and final["results"][0]["status"] == "completed"
            ):
                break
            time.sleep(0.03)

        assert final is not None
        assert final["status"] == "paused"
        assert [item["step_id"] for item in final["results"]] == ["in-flight"]
        assert final["results"][0]["status"] == "completed"

from __future__ import annotations

import threading
import time
import json

from ai_bridge.control.workflow_runtime import BoundedStepExecutor, configured_max_parallel_steps, run_ready_dag


def _entry(index, step, status, error=None):
    return {
        "index": index + 1,
        "step_id": step["step_id"],
        "depends_on": list(step.get("depends_on") or []),
        "device_id": step.get("device_id", "local"),
        "status": status,
        "error": error,
        "result": None,
    }


def _run(steps, execute_step, **kwargs):
    snapshots = []
    get_status = kwargs.pop("get_status", lambda: "running")
    return run_ready_dag(
        steps,
        get_status=get_status,
        persist=lambda results, current_step: snapshots.append((list(results), current_step)),
        execute_step=execute_step,
        entry_factory=_entry,
        **kwargs,
    )


def test_configured_parallel_limit_is_bounded():
    assert configured_max_parallel_steps("3") == 3
    assert configured_max_parallel_steps("99") == 8
    assert configured_max_parallel_steps("0") == 1
    assert configured_max_parallel_steps("invalid") == 4


def test_executor_enforces_global_and_per_device_limits():
    executor = BoundedStepExecutor(max_workers=2)
    release = threading.Event()
    started = threading.Event()

    def wait_for_release():
        started.set()
        assert release.wait(3)
        return "done"

    first = executor.try_submit("local", wait_for_release)
    assert first is not None
    assert started.wait(2)
    assert executor.try_submit("local", lambda: "same device") is None
    second = executor.try_submit("device-b", wait_for_release)
    assert second is not None
    assert executor.try_submit("device-c", lambda: "over limit") is None
    release.set()
    assert first.result(timeout=3) == "done"
    assert second.result(timeout=3) == "done"
    executor.shutdown()


def test_ready_dag_runs_independent_roots_concurrently_and_child_after_dependencies():
    executor = BoundedStepExecutor(max_workers=2)
    roots_started = 0
    roots_lock = threading.Lock()
    both_roots_started = threading.Event()
    release_roots = threading.Event()
    completed: set[str] = set()
    completion_lock = threading.Lock()
    max_active = 0
    active = 0
    child_started_after_roots = []

    steps = [
        {"step_id": "root-a", "depends_on": [], "device_id": "device-a"},
        {"step_id": "root-b", "depends_on": [], "device_id": "device-b"},
        {"step_id": "join", "depends_on": ["root-a", "root-b"], "device_id": "device-c"},
    ]

    def execute(index, step, entry, _prepared, _snapshot):
        nonlocal roots_started, active, max_active
        step_id = step["step_id"]
        with completion_lock:
            active += 1
            max_active = max(max_active, active)
        try:
            if step_id.startswith("root"):
                with roots_lock:
                    roots_started += 1
                    if roots_started == 2:
                        both_roots_started.set()
                assert release_roots.wait(3)
                with completion_lock:
                    completed.add(step_id)
            else:
                with completion_lock:
                    child_started_after_roots.append(completed == {"root-a", "root-b"})
            return {**entry, "status": "completed", "result": {"step": step_id}}
        finally:
            with completion_lock:
                active -= 1

    result_holder = {}
    runner = threading.Thread(
        target=lambda: result_holder.setdefault("result", _run(steps, execute, executor=executor)),
        daemon=True,
    )
    runner.start()
    assert both_roots_started.wait(3), "independent roots did not overlap"
    release_roots.set()
    runner.join(4)
    executor.shutdown()

    assert not runner.is_alive()
    assert result_holder["result"]["ok"] is True
    assert [item["step_id"] for item in result_holder["result"]["results"]] == ["root-a", "root-b", "join"]
    assert max_active == 2
    assert child_started_after_roots == [True]


def test_approval_step_is_a_barrier_before_any_ready_step_starts():
    executor = BoundedStepExecutor(max_workers=2)
    approval_waiting = threading.Event()
    approve_now = threading.Event()
    executed: list[str] = []
    steps = [
        {"step_id": "needs-approval", "depends_on": [], "device_id": "device-a"},
        {"step_id": "independent", "depends_on": [], "device_id": "device-b"},
    ]

    def prepare(index, step):
        approval_waiting.set()
        assert approve_now.wait(3)
        return {"approved": True, "approval_id": "approved"}

    def execute(index, step, entry, prepared, _snapshot):
        executed.append(step["step_id"])
        assert prepared["approved"]
        return {**entry, "status": "completed"}

    result_holder = {}
    runner = threading.Thread(
        target=lambda: result_holder.setdefault(
            "result",
            _run(
                steps,
                execute,
                executor=executor,
                prepare_step=prepare,
                requires_approval=lambda index, step: step["step_id"] == "needs-approval",
            ),
        ),
        daemon=True,
    )
    runner.start()
    assert approval_waiting.wait(2)
    time.sleep(0.05)
    assert executed == []
    approve_now.set()
    runner.join(4)
    executor.shutdown()

    assert not runner.is_alive()
    assert result_holder["result"]["ok"] is True
    assert set(executed) == {"needs-approval", "independent"}


def test_pause_drains_in_flight_steps_without_starting_pending_steps():
    executor = BoundedStepExecutor(max_workers=1)
    status = {"value": "running"}
    started = threading.Event()
    release = threading.Event()
    executed: list[str] = []
    steps = [
        {"step_id": "in-flight", "depends_on": [], "device_id": "device-a"},
        {"step_id": "pending", "depends_on": [], "device_id": "device-b"},
    ]

    def execute(index, step, entry, _prepared, _snapshot):
        executed.append(step["step_id"])
        started.set()
        assert release.wait(3)
        return {**entry, "status": "completed"}

    result_holder = {}
    runner = threading.Thread(
        target=lambda: result_holder.setdefault(
            "result",
            _run(steps, execute, executor=executor, get_status=lambda: status["value"]),
        ),
        daemon=True,
    )
    runner.start()
    assert started.wait(2)
    status["value"] = "paused"
    release.set()
    runner.join(4)
    executor.shutdown()

    assert not runner.is_alive()
    assert result_holder["result"]["status"] == "paused"
    assert executed == ["in-flight"]
    assert [item["step_id"] for item in result_holder["result"]["results"]] == ["in-flight"]


def test_pause_during_preparation_prevents_dispatch():
    executor = BoundedStepExecutor(max_workers=1)
    status = {"value": "running"}
    preparing = threading.Event()
    release_preparation = threading.Event()
    executed: list[str] = []
    steps = [{"step_id": "prepared-but-not-started", "depends_on": [], "device_id": "device-a"}]

    def prepare(_index, _step):
        preparing.set()
        assert release_preparation.wait(3)
        return {"prepared": True}

    def execute(index, step, entry, _prepared, _snapshot):
        executed.append(step["step_id"])
        return {**entry, "status": "completed"}

    result_holder = {}
    runner = threading.Thread(
        target=lambda: result_holder.setdefault(
            "result",
            _run(steps, execute, executor=executor, get_status=lambda: status["value"], prepare_step=prepare),
        ),
        daemon=True,
    )
    runner.start()
    assert preparing.wait(2)
    status["value"] = "paused"
    release_preparation.set()
    runner.join(4)
    executor.shutdown()

    assert not runner.is_alive()
    assert result_holder["result"]["status"] == "paused"
    assert executed == []
    assert result_holder["result"]["results"] == []


def test_stop_on_failure_drains_active_work_blocks_descendants_and_skips_unstarted_independent_steps():
    executor = BoundedStepExecutor(max_workers=2)
    roots_started = threading.Event()
    release = threading.Event()
    starts: set[str] = set()
    lock = threading.Lock()
    steps = [
        {"step_id": "failure", "depends_on": [], "device_id": "device-a"},
        {"step_id": "in-flight", "depends_on": [], "device_id": "device-b"},
        {"step_id": "child", "depends_on": ["failure"], "device_id": "device-c"},
        {"step_id": "not-started", "depends_on": [], "device_id": "device-d"},
    ]

    def execute(index, step, entry, _prepared, _snapshot):
        with lock:
            starts.add(step["step_id"])
            if {"failure", "in-flight"}.issubset(starts):
                roots_started.set()
        assert release.wait(3)
        if step["step_id"] == "failure":
            return {**entry, "status": "failed", "error": "simulated"}
        return {**entry, "status": "completed"}

    result_holder = {}
    runner = threading.Thread(
        target=lambda: result_holder.setdefault(
            "result", _run(steps, execute, executor=executor, stop_on_failure=True)
        ),
        daemon=True,
    )
    runner.start()
    assert roots_started.wait(2)
    release.set()
    runner.join(4)
    executor.shutdown()

    assert not runner.is_alive()
    assert result_holder["result"]["ok"] is False
    results = {item["step_id"]: item["status"] for item in result_holder["result"]["results"]}
    assert results == {"failure": "failed", "in-flight": "completed", "child": "blocked", "not-started": "skipped"}
    assert starts == {"failure", "in-flight"}


def test_continue_on_failure_runs_independent_branch_and_blocks_dependent_branch():
    executor = BoundedStepExecutor(max_workers=2)
    steps = [
        {"step_id": "failure", "depends_on": [], "device_id": "device-a"},
        {"step_id": "child", "depends_on": ["failure"], "device_id": "device-b"},
        {"step_id": "independent", "depends_on": [], "device_id": "device-c"},
    ]
    executed: list[str] = []

    def execute(index, step, entry, _prepared, _snapshot):
        executed.append(step["step_id"])
        if step["step_id"] == "failure":
            return {**entry, "status": "failed", "error": "simulated"}
        return {**entry, "status": "completed"}

    result = _run(steps, execute, executor=executor, stop_on_failure=False)
    executor.shutdown()

    statuses = {item["step_id"]: item["status"] for item in result["results"]}
    assert statuses == {"failure": "failed", "child": "blocked", "independent": "completed"}
    assert "child" not in executed


def test_supervisor_goal_plan_does_not_add_artificial_serial_dependencies(tmp_path):
    from ai_bridge.control.app import create_app
    from ai_bridge.control.supervisor import plan_goal_dag

    app = create_app(admin_token="stage3-plan-test", db_path=tmp_path / "stage3.db")
    plan = plan_goal_dag(
        app.state.conn,
        goal="Inspect the repository and verify the environment",
        profile="code",
        device_id="local",
        tenant="default",
    )

    assert len(plan["steps"]) >= 2
    assert all(step["depends_on"] == [] for step in plan["steps"])
    assert all("_upstream_context" not in step["args"] for step in plan["steps"])
    app.state.conn.close()


def test_auto_supervisor_handoff_fans_out_by_default(tmp_path):
    from ai_bridge.control.app import create_app
    from ai_bridge.control.supervisor import run_supervisor_handoff_enqueue

    app = create_app(admin_token="stage3-handoff-test", db_path=tmp_path / "stage3-handoff.db")
    conn = app.state.conn
    now = time.time()
    conn.execute(
        "INSERT INTO devices (id, name, hostname, os, token_hash, created_at, status, last_seen) "
        "VALUES ('stage3-device', 'test', 'test', 'Linux', 'x', ?, 'online', ?)",
        (now, now),
    )
    conn.commit()

    result = run_supervisor_handoff_enqueue(
        conn,
        device_id="stage3-device",
        tenant="default",
        goal="Review repository code and run tests",
        profile="auto",
    )

    assert result["mode"] == "fanout"
    assert len(result["queued"]) == result["total_steps"] >= 2
    for item in result["queued"]:
        row = conn.execute("SELECT args_json FROM tasks WHERE id=?", (item["task_id"],)).fetchone()
        args = json.loads(row["args_json"])
        assert args["_mode"] == "fanout"
    conn.close()

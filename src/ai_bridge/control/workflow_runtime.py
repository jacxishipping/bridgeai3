"""Bounded, per-process execution support for independent workflow steps."""
from __future__ import annotations

import os
import threading
import time
from concurrent.futures import ALL_COMPLETED, FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from typing import Any, Callable

from .workflow_dag import topological_order

DEFAULT_MAX_PARALLEL_STEPS = 4
HARD_MAX_PARALLEL_STEPS = 8


def configured_max_parallel_steps(value: str | None = None) -> int:
    """Return the validated per-process workflow worker limit."""
    raw = os.environ.get("AI_BRIDGE_WORKFLOW_MAX_PARALLEL", "") if value is None else value
    try:
        requested = int(raw) if str(raw).strip() else DEFAULT_MAX_PARALLEL_STEPS
    except (TypeError, ValueError):
        requested = DEFAULT_MAX_PARALLEL_STEPS
    return max(1, min(HARD_MAX_PARALLEL_STEPS, requested))


class BoundedStepExecutor:
    """A bounded worker pool that never runs two steps for one device at once.

    The capacity semaphore is acquired before queuing work, so the executor's
    internal queue cannot grow beyond the configured active-step bound. Device
    lanes are process-local; run_ready_dag can add a shared database lock when
    workflows execute against a multi-worker PostgreSQL deployment.
    """

    def __init__(self, max_workers: int | None = None) -> None:
        self.max_workers = configured_max_parallel_steps() if max_workers is None else max(1, min(HARD_MAX_PARALLEL_STEPS, int(max_workers)))
        self._pool = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="workflow-step")
        self._capacity = threading.BoundedSemaphore(self.max_workers)
        self._lock_guard = threading.Lock()
        self._device_locks: dict[str, threading.Semaphore] = {}
        self._worker_state = threading.local()
        self._closed = False

    @staticmethod
    def _device_key(device_id: str | None) -> str:
        return (str(device_id or "local").strip() or "local")

    def is_worker_thread(self) -> bool:
        return bool(getattr(self._worker_state, "active", False))

    def current_worker_device(self) -> str | None:
        return getattr(self._worker_state, "device_id", None)

    def run_inline(self, device_id: str | None, function: Callable[[], Any]) -> Any:
        """Run nested work synchronously without submitting into the same pool."""
        if not self.is_worker_thread():
            return function()
        key = self._device_key(device_id)
        if self.current_worker_device() == key:
            return function()
        with self._lock_guard:
            device_lock = self._device_locks.setdefault(key, threading.Semaphore(1))
        device_lock.acquire()
        try:
            return function()
        finally:
            device_lock.release()

    def try_submit(self, device_id: str | None, function: Callable[[], Any]) -> Future[Any] | None:
        """Submit if both a global slot and the device lane are available."""
        if self._closed or not self._capacity.acquire(blocking=False):
            return None
        key = self._device_key(device_id)
        with self._lock_guard:
            device_lock = self._device_locks.setdefault(key, threading.Semaphore(1))
        if not device_lock.acquire(blocking=False):
            self._capacity.release()
            return None

        def invoke() -> Any:
            self._worker_state.active = True
            self._worker_state.device_id = key
            try:
                return function()
            finally:
                self._worker_state.active = False
                self._worker_state.device_id = None
                device_lock.release()
                self._capacity.release()

        try:
            return self._pool.submit(invoke)
        except Exception:
            device_lock.release()
            self._capacity.release()
            raise

    def shutdown(self, wait: bool = True) -> None:
        self._closed = True
        self._pool.shutdown(wait=wait, cancel_futures=False)


WORKFLOW_STEP_EXECUTOR = BoundedStepExecutor()


def try_submit_step(device_id: str | None, function: Callable[[], Any]) -> Future[Any] | None:
    """Submit a workflow step to the process-wide bounded executor."""
    return WORKFLOW_STEP_EXECUTOR.try_submit(device_id, function)


class StepPreparationError(RuntimeError):
    """Raised by a prepare hook when a step cannot be approved or started."""


def run_ready_dag(
    steps: list[dict[str, Any]],
    *,
    initial_results: list[dict[str, Any]] | None = None,
    stop_on_failure: bool = True,
    get_status: Callable[[], str],
    persist: Callable[[list[dict[str, Any]], int], None],
    execute_step: Callable[[int, dict[str, Any], dict[str, Any], Any, list[dict[str, Any]]], dict[str, Any]],
    prepare_step: Callable[[int, dict[str, Any]], Any] | None = None,
    requires_approval: Callable[[int, dict[str, Any]], bool] | None = None,
    entry_factory: Callable[[int, dict[str, Any], str, str | None], dict[str, Any]] | None = None,
    device_for_step: Callable[[dict[str, Any]], str | None] | None = None,
    executor: BoundedStepExecutor | None = None,
    shared_device_lock: Callable[[str], Any] | None = None,
) -> dict[str, Any]:
    """Execute dependency-ready steps with bounded, per-device concurrency.

    ``prepare_step`` is called by the coordinator, never by a worker. Approval
    gates can therefore stop scheduling at a workflow-wide barrier. ``persist``
    is also coordinator-only; workers return their result and do not race to
    overwrite the shared workflow checkpoint. ``shared_device_lock``, when
    supplied, adds cross-process serialization around each device's action.
    """
    executor = executor or WORKFLOW_STEP_EXECUTOR
    prepare_step = prepare_step or (lambda _idx, _step: None)
    requires_approval = requires_approval or (lambda _idx, _step: False)
    device_for_step = device_for_step or (lambda step: str(step.get("device_id") or "local"))
    steps_by_id = {str(step["step_id"]): step for step in steps}
    order = topological_order(steps)
    result_by_step: dict[str, dict[str, Any]] = {}

    def result_step_id(result: dict[str, Any]) -> str | None:
        step_id = result.get("step_id")
        if isinstance(step_id, str) and step_id in steps_by_id:
            return step_id
        try:
            index = int(result.get("index") or 0) - 1
        except (TypeError, ValueError):
            index = -1
        if not 0 <= index < len(steps):
            try:
                index = int(result.get("step"))
            except (TypeError, ValueError):
                index = -1
        return str(steps[index]["step_id"]) if 0 <= index < len(steps) else None

    for raw in initial_results or []:
        if not isinstance(raw, dict):
            continue
        step_id = result_step_id(raw)
        if step_id:
            result = dict(raw)
            result["step_id"] = step_id
            # A running marker cannot survive a worker restart; it is not a
            # completed checkpoint and must be eligible for a fresh attempt.
            if result.get("status") == "running":
                continue
            result_by_step[step_id] = result

    def ordered_results() -> list[dict[str, Any]]:
        return [result_by_step[str(steps[idx]["step_id"])] for idx in order if str(steps[idx]["step_id"]) in result_by_step]

    def default_entry(index: int, step: dict[str, Any], status: str, error: str | None = None) -> dict[str, Any]:
        return {
            "index": index + 1,
            "step_id": str(step["step_id"]),
            "depends_on": list(step.get("depends_on") or []),
            "name": step.get("name") or f"Step {index + 1}",
            "action": step.get("action") or step.get("tool") or "",
            "args": dict(step.get("args") or {}),
            "device_id": device_for_step(step) or "local",
            "status": status,
            "duration_seconds": 0.0,
            "result": None,
            "error": error,
        }

    make_entry = entry_factory or default_entry

    def execute_with_shared_lock(
        device_id: str,
        function: Callable[[], Any],
        *,
        already_held: bool = False,
    ) -> Any:
        if shared_device_lock is None or already_held:
            return function()
        with shared_device_lock(device_id):
            return function()

    def checkpoint() -> None:
        entries = ordered_results()
        current_step = max((int(entry.get("index") or 0) for entry in entries), default=0)
        persist(entries, current_step)

    active: dict[Future[Any], tuple[int, str, dict[str, Any]]] = {}
    prepared: dict[str, Any] = {}
    max_in_workflow = executor.max_workers
    stop_requested = False

    def terminal(entry: dict[str, Any] | None) -> bool:
        return bool(entry and entry.get("status") in {"completed", "failed", "blocked", "skipped"})

    def failed(entry: dict[str, Any] | None) -> bool:
        return bool(entry and entry.get("status") in {"failed", "blocked", "skipped"})

    def complete_future(future: Future[Any], index: int, step_id: str, running_entry: dict[str, Any]) -> None:
        try:
            result = future.result()
            if not isinstance(result, dict):
                raise TypeError("Workflow step executor must return an object result.")
            entry = dict(result)
            entry.setdefault("step_id", step_id)
            entry.setdefault("index", index + 1)
            if entry.get("status") not in {"completed", "failed", "blocked", "skipped"}:
                entry["status"] = "failed"
                entry["error"] = entry.get("error") or "Workflow step returned an invalid status."
        except Exception as exc:  # noqa: BLE001 - convert worker failures into durable step results
            entry = dict(running_entry)
            entry.update({"status": "failed", "error": str(exc), "result": None})
        result_by_step[step_id] = entry
        checkpoint()

    while True:
        current_status = str(get_status() or "")
        stop_requested = current_status in {"paused", "cancelled"}

        # Resolve failed dependency branches promptly when the workflow is
        # configured to continue independent branches.
        if not stop_requested and not (stop_on_failure and any(failed(item) for item in result_by_step.values())):
            for index in order:
                step = steps[index]
                step_id = str(step["step_id"])
                if step_id in result_by_step or any(active_step[1] == step_id for active_step in active.values()):
                    continue
                dependency_results = [result_by_step.get(str(dep)) for dep in step.get("depends_on") or []]
                if all(terminal(item) for item in dependency_results) and any(failed(item) for item in dependency_results):
                    blocked_by = [str(dep) for dep, item in zip(step.get("depends_on") or [], dependency_results) if failed(item)]
                    reason = f"Step '{step_id}' blocked because dependencies did not complete: {', '.join(blocked_by)}."
                    result_by_step[step_id] = make_entry(index, step, "blocked", reason)
                    checkpoint()

        failure_seen = any(failed(item) for item in result_by_step.values())
        if stop_on_failure and failure_seen and not stop_requested:
            if active:
                wait_policy = ALL_COMPLETED if stop_on_failure else FIRST_COMPLETED
                done, _ = wait(set(active), timeout=0.1, return_when=wait_policy)
                for future in done:
                    index, step_id, running_entry = active.pop(future)
                    complete_future(future, index, step_id, running_entry)
                continue
            for index in order:
                step = steps[index]
                step_id = str(step["step_id"])
                if step_id in result_by_step:
                    continue
                dependency_results = [result_by_step.get(str(dep)) for dep in step.get("depends_on") or []]
                failed_deps = [str(dep) for dep, item in zip(step.get("depends_on") or [], dependency_results) if failed(item)]
                if failed_deps:
                    reason = f"Step '{step_id}' blocked because dependencies did not complete: {', '.join(failed_deps)}."
                    result_by_step[step_id] = make_entry(index, step, "blocked", reason)
                else:
                    result_by_step[step_id] = make_entry(index, step, "skipped", "Not started because stop_on_failure is enabled.")
            checkpoint()
            break

        if stop_requested:
            if not active:
                break
            done, _ = wait(set(active), timeout=0.1, return_when=FIRST_COMPLETED)
            for future in done:
                index, step_id, running_entry = active.pop(future)
                complete_future(future, index, step_id, running_entry)
            continue

        ready: list[int] = []
        for index in order:
            step = steps[index]
            step_id = str(step["step_id"])
            if step_id in result_by_step or any(active_step[1] == step_id for active_step in active.values()):
                continue
            deps = [result_by_step.get(str(dep)) for dep in step.get("depends_on") or []]
            if all(item and item.get("status") == "completed" for item in deps):
                ready.append(index)

        if not ready and not active:
            pending = [index for index in order if str(steps[index]["step_id"]) not in result_by_step]
            if pending:
                # Defensive fail-closed path for an invalid/incomplete state;
                # normal DAGs have already passed topological validation.
                for index in pending:
                    step = steps[index]
                    result_by_step[str(step["step_id"])] = make_entry(index, step, "blocked", "Step could not become dependency-ready.")
                checkpoint()
            break

        approval_ready = [index for index in ready if requires_approval(index, steps[index]) and str(steps[index]["step_id"]) not in prepared]
        if approval_ready:
            if active:
                wait_policy = ALL_COMPLETED if stop_on_failure else FIRST_COMPLETED
                done, _ = wait(set(active), timeout=0.1, return_when=wait_policy)
                for future in done:
                    index, step_id, running_entry = active.pop(future)
                    complete_future(future, index, step_id, running_entry)
                continue
            index = approval_ready[0]
            step = steps[index]
            step_id = str(step["step_id"])
            try:
                prepared[step_id] = prepare_step(index, step)
            except StepPreparationError as exc:
                result_by_step[step_id] = make_entry(index, step, "failed", str(exc))
                checkpoint()
            except Exception as exc:  # noqa: BLE001
                result_by_step[step_id] = make_entry(index, step, "failed", str(exc))
                checkpoint()
            continue

        if len(active) >= max_in_workflow:
            done, _ = wait(set(active), timeout=0.1, return_when=FIRST_COMPLETED)
            for future in done:
                index, step_id, running_entry = active.pop(future)
                complete_future(future, index, step_id, running_entry)
            continue

        active_devices = {item[2] for item in active.values()}
        submitted = False
        for index in ready:
            if str(get_status() or "") in {"paused", "cancelled"}:
                stop_requested = True
                break
            if len(active) >= max_in_workflow:
                break
            step = steps[index]
            step_id = str(step["step_id"])
            device_id = str(device_for_step(step) or "local").strip() or "local"
            if device_id in active_devices:
                continue
            if step_id not in prepared:
                try:
                    prepared[step_id] = prepare_step(index, step)
                except StepPreparationError as exc:
                    result_by_step[step_id] = make_entry(index, step, "failed", str(exc))
                    checkpoint()
                    submitted = True
                    break
                except Exception as exc:  # noqa: BLE001
                    result_by_step[step_id] = make_entry(index, step, "failed", str(exc))
                    checkpoint()
                    submitted = True
                    break

            # Preparation can involve approval polling or other coordinator
            # work. Recheck after it and immediately before dispatch so a
            # pause/cancel does not start another step from the ready set.
            if str(get_status() or "") in {"paused", "cancelled"}:
                stop_requested = True
                break

            running_entry = make_entry(index, step, "running", None)
            result_by_step[step_id] = running_entry
            checkpoint()
            snapshot = ordered_results()

            def run(
                i=index,
                st=step,
                entry=dict(running_entry),
                token=prepared[step_id],
                snap=snapshot,
            ):
                return execute_step(i, st, entry, token, snap)

            if executor.is_worker_thread():
                try:
                    inherited_lock = executor.current_worker_device() == device_id
                    result = executor.run_inline(
                        device_id,
                        lambda: execute_with_shared_lock(device_id, run, already_held=inherited_lock),
                    )
                    if not isinstance(result, dict):
                        raise TypeError("Workflow step executor must return an object result.")
                    result_by_step[step_id] = dict(result)
                    result_by_step[step_id].setdefault("step_id", step_id)
                    result_by_step[step_id].setdefault("index", index + 1)
                    checkpoint()
                except Exception as exc:  # noqa: BLE001
                    result_by_step[step_id] = {**running_entry, "status": "failed", "error": str(exc), "result": None}
                    checkpoint()
                submitted = True
                break

            future = executor.try_submit(device_id, lambda: execute_with_shared_lock(device_id, run))
            if future is None:
                # No checkpoint should be left as running for a step that
                # never entered the executor.
                result_by_step.pop(step_id, None)
                checkpoint()
                continue
            active[future] = (index, step_id, device_id)
            active_devices.add(device_id)
            submitted = True

        if active:
            wait_policy = ALL_COMPLETED if stop_on_failure else FIRST_COMPLETED
            done, _ = wait(set(active), timeout=0.1, return_when=wait_policy)
            for future in done:
                index, step_id, running_entry = active.pop(future)
                complete_future(future, index, step_id, running_entry)
        elif not submitted:
            # Another workflow may currently own all process or device lanes.
            time.sleep(0.03)

    final_results = ordered_results()
    failed_entries = [item for item in final_results if failed(item)]
    return {
        "results": final_results,
        "ok": not failed_entries,
        "error": str((failed_entries[0].get("error") or "Workflow step did not complete.") if failed_entries else ""),
        "status": str(get_status() or ""),
    }

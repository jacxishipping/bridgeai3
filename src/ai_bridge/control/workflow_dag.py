"""Validation and stable scheduling helpers for workflow step DAGs."""
from __future__ import annotations

from typing import Any


class WorkflowDAGError(ValueError):
    """Raised when workflow steps do not describe a valid dependency graph."""


def normalize_workflow_steps(steps: Any) -> list[dict[str, Any]]:
    """Return workflow steps with stable IDs and explicit dependencies.

    Workflows created before dependency metadata existed were implicitly
    sequential. A missing ``depends_on`` therefore means "the previous step";
    an explicit empty list denotes a root step with no prerequisites.
    """
    if not isinstance(steps, list) or not steps:
        raise WorkflowDAGError("Workflow must contain at least one step.")

    normalized: list[dict[str, Any]] = []
    step_ids: list[str] = []
    for index, raw_step in enumerate(steps):
        if not isinstance(raw_step, dict):
            raise WorkflowDAGError(f"Workflow step {index + 1} must be an object.")
        step = dict(raw_step)
        raw_id = step.get("step_id")
        if raw_id is None:
            step_id = f"step_{index + 1}"
        elif not isinstance(raw_id, str) or not raw_id.strip():
            raise WorkflowDAGError(f"Workflow step {index + 1} has an invalid step_id.")
        else:
            step_id = raw_id.strip()
        if step_id in step_ids:
            raise WorkflowDAGError(f"Duplicate workflow step_id: '{step_id}'.")
        step["step_id"] = step_id
        step_ids.append(step_id)
        normalized.append(step)

    known_ids = set(step_ids)
    for index, step in enumerate(normalized):
        if "depends_on" not in step:
            dependencies = [step_ids[index - 1]] if index else []
        else:
            raw_dependencies = step["depends_on"]
            if not isinstance(raw_dependencies, list):
                raise WorkflowDAGError(
                    f"depends_on for step '{step_ids[index]}' must be a list of step IDs."
                )
            dependencies = []
            for dependency in raw_dependencies:
                if not isinstance(dependency, str) or not dependency.strip():
                    raise WorkflowDAGError(
                        f"depends_on for step '{step_ids[index]}' contains an invalid step ID."
                    )
                dependency = dependency.strip()
                if dependency not in dependencies:
                    dependencies.append(dependency)
        for dependency in dependencies:
            if dependency not in known_ids:
                raise WorkflowDAGError(
                    f"Step '{step_ids[index]}' depends on unknown step '{dependency}'."
                )
            if dependency == step_ids[index]:
                raise WorkflowDAGError(f"Step '{step_ids[index]}' cannot depend on itself.")
        step["depends_on"] = dependencies

    # Validate acyclicity eagerly so invalid workflows never enter the queue.
    topological_order(normalized)
    return normalized


def topological_order(steps: list[dict[str, Any]]) -> list[int]:
    """Return a stable topological order as original step indexes."""
    step_ids = [str(step["step_id"]) for step in steps]
    index_by_id = {step_id: index for index, step_id in enumerate(step_ids)}
    indegree = [0] * len(steps)
    children: list[list[int]] = [[] for _ in steps]

    for index, step in enumerate(steps):
        dependencies = step.get("depends_on", [])
        if not isinstance(dependencies, list):
            raise WorkflowDAGError(
                f"depends_on for step '{step_ids[index]}' must be a list of step IDs."
            )
        for dependency in dependencies:
            dependency_index = index_by_id.get(str(dependency))
            if dependency_index is None:
                raise WorkflowDAGError(
                    f"Step '{step_ids[index]}' depends on unknown step '{dependency}'."
                )
            if dependency_index == index:
                raise WorkflowDAGError(f"Step '{step_ids[index]}' cannot depend on itself.")
            indegree[index] += 1
            children[dependency_index].append(index)

    ready = [index for index, count in enumerate(indegree) if count == 0]
    ordered: list[int] = []
    while ready:
        current = ready.pop(0)
        ordered.append(current)
        for child in children[current]:
            indegree[child] -= 1
            if indegree[child] == 0:
                ready.append(child)
                ready.sort()

    if len(ordered) != len(steps):
        raise WorkflowDAGError("Workflow dependencies contain a cycle.")
    return ordered

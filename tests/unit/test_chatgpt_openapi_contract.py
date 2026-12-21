"""Regression checks for the ChatGPT Actions OpenAPI contract."""
from __future__ import annotations

import re
from pathlib import Path

OPENAPI = Path(__file__).resolve().parents[2] / "integrations/chatgpt/actions/openapi.yaml"


def _section(text: str, start: str, end: str) -> str:
    begin = text.index(start)
    finish = text.index(end, begin + len(start))
    return text[begin:finish]


def test_task_schema_matches_v1_task_route_defaults():
    text = OPENAPI.read_text(encoding="utf-8")
    schema = _section(text, "    CreateTask:\n", "    DecideApproval:\n")
    assert "required: [tool]" in schema
    assert "device_id:\n          type: string\n          default: local" in schema
    assert "args:\n          type: object\n          additionalProperties: true\n          default: {}" in schema
    assert "human_initiated:\n          type: boolean\n          default: false" in schema
    assert "max_attempts:" not in schema


def test_file_listing_has_no_path_filter_and_documents_route_shape():
    text = OPENAPI.read_text(encoding="utf-8")
    endpoint = _section(text, "  /api/v1/devices/{device_id}/files:\n", "  /api/devices/{device_id}/desktop/frame:\n")
    assert "name: path" not in endpoint
    assert "device_id:" in endpoint and "files:" in endpoint and "count:" in endpoint


def test_desktop_input_enum_and_frame_defaults_match_handlers():
    text = OPENAPI.read_text(encoding="utf-8")
    frame = _section(text, "  /api/devices/{device_id}/desktop/frame:\n", "  /api/devices/{device_id}/desktop/input:\n")
    assert re.search(
        r"name: scale\n\s+in: query\n\s+schema:\n\s+type: number\n\s+minimum: 0\.2\n\s+maximum: 1\n\s+default: 0\.75",
        frame,
    )
    desktop = text[text.index("    DesktopInput:\n"):]
    assert "enum: [click, double_click, triple_click, right_click, middle_click, move, scroll, type, press, hotkey]" in desktop
    assert "default: click" in desktop
    assert "key:\n          type: string" in desktop


def test_ui_element_default_matches_route():
    text = OPENAPI.read_text(encoding="utf-8")
    endpoint = _section(text, "  /api/v1/devices/{device_id}/ui-elements:\n", "  /api/v1/devices/{device_id}/files:\n")
    assert re.search(r"maximum: 200\n\s+default: 25", endpoint)

"""Windows agent config resolution: explicit control URLs must win over saved config.

Regression: ``--control-url http://127.0.0.1:8000`` matched the hard-coded
localhost fallback and was silently replaced by ``control_url`` from a saved
``agent_gui.json``, so the device token was sent to a different control plane.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
sys.path.insert(0, str(ROOT / "agents"))

agent_main = pytest.importorskip("windows.agent_main")


@pytest.fixture
def saved_gui_config(tmp_path, monkeypatch):
    home = tmp_path / "home"
    cfg_dir = home / ".ai-bridge"
    cfg_dir.mkdir(parents=True)
    (cfg_dir / "agent_gui.json").write_text(json.dumps({"control_url": "https://saved.example.com"}), encoding="utf-8")
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("APPDATA", raising=False)
    monkeypatch.delenv("ProgramData", raising=False)
    return tmp_path / "missing.token"


def test_explicit_localhost_url_is_not_overridden_by_saved_config(saved_gui_config):
    url, tok = agent_main._resolve_saved_config("http://127.0.0.1:8000", "tok-123", saved_gui_config)
    assert url == "http://127.0.0.1:8000"
    assert tok == "tok-123"


def test_explicit_remote_url_is_not_overridden_by_saved_config(saved_gui_config):
    url, _ = agent_main._resolve_saved_config("https://explicit.example.com", "tok-123", saved_gui_config)
    assert url == "https://explicit.example.com"


def test_missing_url_falls_back_to_saved_config(saved_gui_config):
    url, _ = agent_main._resolve_saved_config("", "tok-123", saved_gui_config)
    assert url == "https://saved.example.com"


def test_missing_url_without_saved_config_uses_localhost(tmp_path, monkeypatch):
    home = tmp_path / "empty-home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("APPDATA", raising=False)
    monkeypatch.delenv("ProgramData", raising=False)
    url, _ = agent_main._resolve_saved_config("", "tok-123", tmp_path / "missing.token")
    assert url == "http://127.0.0.1:8000"

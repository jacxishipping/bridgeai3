"""Global policy round-trip: every field the dashboard sends must survive.

`PolicyIn` used to declare only five fields (allow_tier3, desktop_enabled,
allowed_apps, allowed_services, note). Pydantic's default is ``extra='ignore'``,
so ``create_policy``'s ``body.model_dump()`` silently dropped
``allow_writes``, ``allow_shell``, ``allow_file_deletion``,
``allow_package_install`` and ``max_tier_unattended``.

An operator toggling "Allow Shell Execution" in the dashboard saw the change
in the pre-publish diff, published it, and the field never reached the
database. The engine then applied its own default. These tests lock the
round-trip so that cannot regress silently.
"""
from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from ai_bridge.control.app import PolicyIn, create_app

TOKEN = "adm-secret"

# The complete set the dashboard's PolicyState sends. Every one must round-trip.
FULL_POLICY = {
    "allow_writes": False,
    "allow_tier3": False,
    "allow_shell": True,
    "allow_package_install": True,
    "allow_file_deletion": True,
    "desktop_enabled": True,
    "max_tier_unattended": 3,
    "allowed_apps": ["chrome.exe", "code.exe"],
    "allowed_services": ["ssh", "docker"],
    "note": "tighten writes, open shell and services",
}

# Fields that used to be dropped by PolicyIn. Named explicitly so the test
# fails with a useful message if one is removed again.
ONCE_DROPPED = (
    "allow_writes",
    "allow_shell",
    "allow_file_deletion",
    "allow_package_install",
    "max_tier_unattended",
)


@pytest.fixture
def client(tmp_path: Path):
    app = create_app(admin_token=TOKEN, db_path=tmp_path / "control.db")
    return TestClient(app)


def _headers() -> dict:
    return {"X-Admin-Token": TOKEN}


class TestPolicyModelAcceptsEveryField:
    def test_policy_in_declares_every_round_tripped_field(self):
        fields = set(PolicyIn.model_fields)
        for key in FULL_POLICY:
            assert key in fields, f"PolicyIn is missing {key!r} — it will be dropped on save"

    def test_once_dropped_fields_are_declared(self):
        fields = set(PolicyIn.model_fields)
        for key in ONCE_DROPPED:
            assert key in fields, f"{key!r} is silently dropped by PolicyIn again"

    def test_extra_keys_are_ignored_not_fatal(self):
        # Forward compatible: a newer client sending an unknown key must not
        # 422 the whole save.
        p = PolicyIn(**{**FULL_POLICY, "some_future_field": 1})
        assert p.allow_shell is True


class TestPolicyRoundTrip:
    def test_every_field_survives_create(self, client):
        res = client.post("/api/policies", json=FULL_POLICY, headers=_headers())
        assert res.status_code == 200, res.text
        stored = res.json()["policy"]
        for key, want in FULL_POLICY.items():
            assert stored.get(key) == want, f"{key!r} did not survive create_policy"

    def test_every_field_survives_read_back(self, client):
        client.post("/api/policies", json=FULL_POLICY, headers=_headers())
        res = client.get("/api/policies", headers=_headers())
        assert res.status_code == 200
        got = res.json()["policy"]
        for key, want in FULL_POLICY.items():
            assert got.get(key) == want, f"{key!r} was lost on read-back"

    def test_environment_default_baseline_is_version_zero_then_first_save_is_version_one(
        self, client, monkeypatch
    ):
        monkeypatch.setenv("AI_BRIDGE_ALLOW_TIER3", "1")
        monkeypatch.setenv("AI_BRIDGE_DESKTOP_ENABLED", "1")

        initial = client.get("/api/policies", headers=_headers())
        assert initial.status_code == 200, initial.text
        assert initial.json() == {
            "version": 0,
            "policy": {
                "allow_tier3": True,
                "desktop_enabled": True,
                "allowed_apps": [],
                "allowed_services": [],
            },
            "note": "No versioned policy yet; environment defaults apply.",
        }

        saved = client.post("/api/policies", json=FULL_POLICY, headers=_headers())
        assert saved.status_code == 200, saved.text
        assert saved.json()["version"] == 1
        current = client.get("/api/policies", headers=_headers())
        assert current.status_code == 200
        assert current.json()["version"] == 1

    def test_once_dropped_fields_reach_the_database(self, client):
        """The regression this file exists for: the JSON in the policies
        table must actually contain the toggles, not just accept them."""
        client.post("/api/policies", json=FULL_POLICY, headers=_headers())
        res = client.get("/api/policies/history", headers=_headers())
        assert res.status_code == 200
        rows = res.json()
        assert rows, "expected at least one policy version"
        raw = rows[0]["policy_json"]
        import json as _json

        parsed = _json.loads(raw)
        for key in ONCE_DROPPED:
            assert key in parsed, f"{key!r} missing from stored policy_json: {parsed}"

    def test_update_version_round_trips(self, client):
        created = client.post("/api/policies", json=FULL_POLICY, headers=_headers()).json()
        version = created["version"]
        changed = {**FULL_POLICY, "allow_shell": False, "max_tier_unattended": 1}
        res = client.put(f"/api/policies/{version}", json=changed, headers=_headers())
        assert res.status_code == 200, res.text
        got = client.get("/api/policies", headers=_headers()).json()["policy"]
        assert got["allow_shell"] is False
        assert got["max_tier_unattended"] == 1


class TestPartialUpdateDoesNotNarrow:
    def test_unsent_optional_toggles_are_left_unset(self, client):
        """A partial POST stores only what it sent. It must not flip every
        unsent toggle to its default — that would silently narrow or widen
        a policy the caller never mentioned."""
        res = client.post(
            "/api/policies",
            json={"allow_tier3": True, "note": "tier3 on, say nothing else"},
            headers=_headers(),
        )
        assert res.status_code == 200, res.text
        stored = res.json()["policy"]
        assert stored["allow_tier3"] is True
        # Not present, because the caller did not send it.
        assert "allow_shell" not in stored
        assert "allow_package_install" not in stored
        assert "max_tier_unattended" not in stored

    def test_explicit_false_is_stored(self, client):
        # The reason the fields are Optional rather than bool=False: an
        # explicit off must be distinguishable from "never mentioned".
        res = client.post(
            "/api/policies",
            json={"allow_writes": False, "allow_shell": False},
            headers=_headers(),
        )
        stored = res.json()["policy"]
        assert stored["allow_writes"] is False
        assert stored["allow_shell"] is False


class TestPolicyRequiresAdmin:
    def test_save_is_admin_only(self, client):
        res = client.post("/api/policies", json=FULL_POLICY, headers={"X-Admin-Token": "wrong"})
        assert res.status_code in (401, 403)

    def test_read_needs_at_least_viewer(self, client):
        assert client.get("/api/policies", headers=_headers()).status_code == 200

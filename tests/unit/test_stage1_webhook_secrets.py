from __future__ import annotations

import json

import pytest
from cryptography.fernet import Fernet
from fastapi.testclient import TestClient

import ai_bridge.control.app as appmod
import ai_bridge.control.custom_agents as custom_agents
from ai_bridge.control.app import create_app
from ai_bridge.control.settings_secrets import MASKED_SECRET, PREFIX, decrypt_secret, encrypt_secret, is_encrypted, migrate_legacy_webhook_settings

ADMIN = "stage1-webhook-admin"


def _app_with_captured_failure_notifier(monkeypatch, tmp_path):
    captured = {}
    runner_class = custom_agents.AgentRunner
    original_init = runner_class.__init__

    def capture_init(self, *args, **kwargs):
        captured["notifier"] = kwargs["failure_notifier"]
        original_init(self, *args, **kwargs)

    monkeypatch.setattr(runner_class, "__init__", capture_init)
    monkeypatch.setattr(runner_class, "start", lambda self: None)
    app = appmod.create_app(admin_token=ADMIN, db_path=tmp_path / "control.db")
    return app, captured["notifier"]


def test_webhook_and_alert_credentials_are_encrypted_and_masked(monkeypatch, tmp_path):
    key = Fernet.generate_key().decode("ascii")
    monkeypatch.setenv("AI_BRIDGE_SETTINGS_SECRET_KEY", key)
    app = create_app(admin_token=ADMIN, db_path=tmp_path / "control.db")
    client = TestClient(app, raise_server_exceptions=False)
    headers = {"X-Admin-Token": ADMIN}

    webhook = "https://hooks.example.invalid/services/private-webhook-secret"
    saved = client.post("/api/settings/webhook", json={"webhook_url": webhook}, headers=headers)
    assert saved.status_code == 200, saved.text
    assert saved.json() == {"webhook_url": MASKED_SECRET, "configured": True}
    stored_webhook = app.state.conn.execute("SELECT value FROM settings WHERE key='webhook_url'").fetchone()["value"]
    assert stored_webhook.startswith(PREFIX)
    assert webhook not in stored_webhook
    assert decrypt_secret(stored_webhook) == webhook

    fetched = client.get("/api/settings/webhook", headers=headers)
    assert fetched.status_code == 200, fetched.text
    assert fetched.json() == {"webhook_url": MASKED_SECRET, "configured": True}
    kept = client.post("/api/settings/webhook", json={"webhook_url": MASKED_SECRET}, headers=headers)
    assert kept.status_code == 200, kept.text
    assert app.state.conn.execute("SELECT value FROM settings WHERE key='webhook_url'").fetchone()["value"] == stored_webhook

    alert_values = {
        "slack_webhook": "https://hooks.slack.example.invalid/private-slack-token",
        "discord_webhook": "https://discord.example.invalid/private-discord-token",
        "telegram_token": "123456:private-telegram-token",
        "telegram_chat_id": "chat-42",
        "generic_webhook": "https://alerts.example.invalid/private-generic-token",
    }
    alert_saved = client.put("/api/alerts/config", json=alert_values, headers=headers)
    assert alert_saved.status_code == 200, alert_saved.text
    stored_alerts_raw = app.state.conn.execute("SELECT value FROM settings WHERE key='alert_webhooks'").fetchone()["value"]
    stored_alerts = json.loads(stored_alerts_raw)
    for name in ("slack_webhook", "discord_webhook", "telegram_token", "generic_webhook"):
        assert is_encrypted(stored_alerts[name])
        assert alert_values[name] not in stored_alerts_raw
        assert decrypt_secret(stored_alerts[name]) == alert_values[name]

    fetched_alerts = client.get("/api/alerts/config", headers=headers)
    assert fetched_alerts.status_code == 200, fetched_alerts.text
    assert fetched_alerts.json() == {
        "slack_webhook": MASKED_SECRET,
        "discord_webhook": MASKED_SECRET,
        "telegram_chat_id": "chat-42",
        "telegram_configured": True,
        "generic_webhook": MASKED_SECRET,
    }
    preserved = {
        "slack_webhook": MASKED_SECRET,
        "discord_webhook": MASKED_SECRET,
        "telegram_token": "",
        "telegram_chat_id": "chat-42",
        "generic_webhook": MASKED_SECRET,
    }
    again = client.put("/api/alerts/config", json=preserved, headers=headers)
    assert again.status_code == 200, again.text
    assert app.state.conn.execute("SELECT value FROM settings WHERE key='alert_webhooks'").fetchone()["value"] == stored_alerts_raw


def test_custom_agent_failure_notification_decrypts_and_fails_closed(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_BRIDGE_SETTINGS_SECRET_KEY", Fernet.generate_key().decode("ascii"))
    monkeypatch.delenv("AI_BRIDGE_WEBHOOK_URL", raising=False)
    app, notify_failure = _app_with_captured_failure_notifier(monkeypatch, tmp_path)
    sent_urls = []
    monkeypatch.setattr(appmod, "send_webhook_notification", lambda url, *_args, **_kwargs: sent_urls.append(url))

    webhook = "https://hooks.example.invalid/services/agent-failure-secret"
    app.state.conn.execute(
        "INSERT INTO settings (key, value) VALUES ('webhook_url', ?)",
        (encrypt_secret(webhook),),
    )
    app.state.conn.commit()
    notify_failure({"event": "agent_failed", "agent_name": "test-agent"})
    assert sent_urls == [webhook]

    # A remaining legacy plaintext value is not sent when its key is absent.
    monkeypatch.delenv("AI_BRIDGE_SETTINGS_SECRET_KEY", raising=False)
    app.state.conn.execute(
        "UPDATE settings SET value=? WHERE key='webhook_url'",
        ("https://old.example.invalid/legacy-secret",),
    )
    app.state.conn.commit()
    notify_failure({"event": "agent_failed", "agent_name": "test-agent"})
    assert sent_urls == [webhook]


def test_legacy_plaintext_settings_migrate_and_plaintext_reads_fail_closed(monkeypatch, tmp_path):
    monkeypatch.setenv("AI_BRIDGE_SETTINGS_SECRET_KEY", Fernet.generate_key().decode("ascii"))
    app = create_app(admin_token=ADMIN, db_path=tmp_path / "control.db")
    conn = app.state.conn
    conn.execute("INSERT INTO settings (key, value) VALUES ('webhook_url', ?)", ("https://old.example.invalid/legacy-secret",))
    conn.execute(
        "INSERT INTO settings (key, value) VALUES ('alert_webhooks', ?)",
        (json.dumps({"slack_webhook": "https://old.example.invalid/slack-secret", "telegram_chat_id": "legacy-chat"}),),
    )
    conn.commit()

    result = migrate_legacy_webhook_settings(conn)
    assert result == {"migrated": 2, "pending": 0}
    webhook_stored = conn.execute("SELECT value FROM settings WHERE key='webhook_url'").fetchone()["value"]
    alerts_stored = json.loads(conn.execute("SELECT value FROM settings WHERE key='alert_webhooks'").fetchone()["value"])
    assert is_encrypted(webhook_stored)
    assert is_encrypted(alerts_stored["slack_webhook"])
    assert decrypt_secret(webhook_stored) == "https://old.example.invalid/legacy-secret"
    assert decrypt_secret(alerts_stored["slack_webhook"]) == "https://old.example.invalid/slack-secret"
    with pytest.raises(RuntimeError, match="legacy plaintext"):
        decrypt_secret("https://old.example.invalid/unmigrated-secret")

"""Encrypted-at-rest storage helpers for user-configured webhook credentials."""
from __future__ import annotations

import base64
import json
import os
import re
from typing import Any

from .secrets_backend import get_secret

KEY_NAME = "AI_BRIDGE_SETTINGS_SECRET_KEY"
PREFIX = "fernet1:"
MASKED_SECRET = "********"
_SECRET_ALERT_FIELDS = ("slack_webhook", "discord_webhook", "telegram_token", "generic_webhook")
_HEX_KEY = re.compile(r"^[0-9a-fA-F]{64}$")


def _cipher():
    """Return a Fernet cipher, failing closed when its key is unavailable."""
    try:
        from cryptography.fernet import Fernet
    except Exception as exc:  # pragma: no cover - dependency failure is deployment-specific
        raise RuntimeError("Webhook secret encryption requires the cryptography package.") from exc

    raw = (get_secret(KEY_NAME) or os.environ.get(KEY_NAME) or "").strip()
    if not raw:
        raise RuntimeError(f"{KEY_NAME} is not configured; refusing to store webhook credentials in plaintext.")
    candidate = base64.urlsafe_b64encode(bytes.fromhex(raw)) if _HEX_KEY.fullmatch(raw) else raw.encode("utf-8")
    try:
        return Fernet(candidate)
    except Exception as exc:
        raise RuntimeError(f"{KEY_NAME} is not a valid Fernet key.") from exc


def encrypt_secret(value: str) -> str:
    """Encrypt a non-empty setting; empty values remain absent."""
    if not value:
        return ""
    return PREFIX + _cipher().encrypt(value.encode("utf-8")).decode("ascii")


def decrypt_secret(value: str | None) -> str:
    """Decrypt a new-format value and fail closed on legacy plaintext."""
    raw = str(value or "")
    if not raw:
        return ""
    if not raw.startswith(PREFIX):
        raise RuntimeError("A legacy plaintext webhook credential must be encrypted before use.")
    from cryptography.fernet import InvalidToken

    try:
        return _cipher().decrypt(raw[len(PREFIX):].encode("ascii")).decode("utf-8")
    except InvalidToken as exc:
        raise RuntimeError(
            f"Cannot decrypt a stored webhook credential: {KEY_NAME} does not match its encryption key or the value is corrupt."
        ) from exc


def is_encrypted(value: Any) -> bool:
    return bool(value) and str(value).startswith(PREFIX)


def migrate_legacy_webhook_settings(conn: Any) -> dict[str, int]:
    """Encrypt legacy plaintext webhook settings in place when a key is available.

    The migration is additive and preserves the existing settings format. If
    legacy credentials exist but the key is not configured, no rows are
    changed and the caller can surface a value-free warning.
    """
    rows = conn.execute(
        "SELECT key, value FROM settings WHERE key IN ('webhook_url', 'alert_webhooks')"
    ).fetchall()
    pending = 0
    for row in rows:
        key = str(row["key"])
        raw = str(row["value"] or "")
        if key == "webhook_url":
            pending += int(bool(raw) and not is_encrypted(raw))
            continue
        try:
            config = json.loads(raw) if raw else {}
        except Exception:
            continue
        if isinstance(config, dict):
            pending += sum(bool(config.get(name)) and not is_encrypted(config.get(name)) for name in _SECRET_ALERT_FIELDS)
    if pending == 0:
        return {"migrated": 0, "pending": 0}

    cipher = _cipher()
    migrated = 0
    with conn.transaction():
        for row in rows:
            key = str(row["key"])
            raw = str(row["value"] or "")
            if key == "webhook_url":
                if raw and not is_encrypted(raw):
                    stored = PREFIX + cipher.encrypt(raw.encode("utf-8")).decode("ascii")
                    conn.execute("UPDATE settings SET value=? WHERE key=?", (stored, key))
                    migrated += 1
                continue
            try:
                config = json.loads(raw) if raw else {}
            except Exception:
                continue
            if not isinstance(config, dict):
                continue
            changed = False
            for name in _SECRET_ALERT_FIELDS:
                value = str(config.get(name) or "")
                if value and not is_encrypted(value):
                    config[name] = PREFIX + cipher.encrypt(value.encode("utf-8")).decode("ascii")
                    migrated += 1
                    changed = True
            if changed:
                conn.execute(
                    "UPDATE settings SET value=? WHERE key=?",
                    (json.dumps(config), key),
                )
    return {"migrated": migrated, "pending": max(0, pending - migrated)}

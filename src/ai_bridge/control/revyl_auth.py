"""Verification helpers for the optional Revyl Web sign-in bypass."""
from __future__ import annotations

import base64
import binascii
import hashlib
import hmac
import json
import os
import re
import time
from typing import Any
from urllib.parse import urlsplit

REVYL_APP_ORIGIN = "http://revyl-app.localhost:3000"
_JTI_PREFIX = "revyl.signin.jti."
_BASE64URL = re.compile(r"^[A-Za-z0-9_-]+$")


class RevylSignInCodeError(ValueError):
    """A Revyl sign-in code failed validation."""


def is_revyl_sign_in_enabled() -> bool:
    profile = os.environ.get("AI_BRIDGE_PROFILE", "").strip().lower()
    return (
        profile in {"preview", "test", "development"}
        and bool(os.environ.get("REVYL_SIGN_IN_SECRET", "").strip())
        and bool(os.environ.get("REVYL_TEST_USERNAME", "").strip())
    )


def _decode_segment(segment: str) -> bytes:
    if not segment or not _BASE64URL.fullmatch(segment):
        raise RevylSignInCodeError("Invalid Revyl sign-in code.")
    try:
        return base64.b64decode(
            segment + "=" * (-len(segment) % 4),
            altchars=b"-_",
            validate=True,
        )
    except (binascii.Error, ValueError) as exc:
        raise RevylSignInCodeError("Invalid Revyl sign-in code.") from exc


def _decode_json(segment: str) -> dict[str, Any]:
    try:
        value = json.loads(_decode_segment(segment))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise RevylSignInCodeError("Invalid Revyl sign-in code.") from exc
    if not isinstance(value, dict):
        raise RevylSignInCodeError("Invalid Revyl sign-in code.")
    return value


def _normalize_origin(origin: str) -> str:
    try:
        parsed = urlsplit(origin)
        port = parsed.port
    except ValueError as exc:
        raise RevylSignInCodeError("Invalid Revyl sign-in origin.") from exc

    scheme = parsed.scheme.lower()
    hostname = parsed.hostname
    if (
        scheme not in {"http", "https"}
        or not parsed.netloc
        or hostname is None
        or parsed.username is not None
        or parsed.password is not None
        or parsed.path not in {"", "/"}
        or parsed.query
        or parsed.fragment
    ):
        raise RevylSignInCodeError("Invalid Revyl sign-in origin.")

    hostname = hostname.encode("idna").decode("ascii").lower()
    if scheme == "http" and hostname not in {"localhost", "127.0.0.1", "::1"} and not hostname.endswith(".localhost"):
        raise RevylSignInCodeError("Invalid Revyl sign-in origin.")

    default_port = 443 if scheme == "https" else 80
    port_text = f":{port}" if port is not None and port != default_port else ""
    if ":" in hostname and not hostname.startswith("["):
        hostname = f"[{hostname}]"
    return f"{scheme}://{hostname}{port_text}"


def verify_revyl_sign_in_code(
    code: str,
    secret: str,
    origin: str,
    *,
    now: int | None = None,
) -> dict[str, Any]:
    parts = code.split(".")
    if len(parts) != 3 or not secret:
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")

    header = _decode_json(parts[0])
    if header.get("alg") != "HS256" or header.get("typ") not in (None, "JWT") or "crit" in header:
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")

    try:
        signed = f"{parts[0]}.{parts[1]}".encode("ascii")
    except UnicodeEncodeError as exc:
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.") from exc
    expected_signature = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).digest()
    if not hmac.compare_digest(_decode_segment(parts[2]), expected_signature):
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")

    claims = _decode_json(parts[1])
    issued_at = claims.get("iat")
    expires_at = claims.get("exp")
    jti = claims.get("jti")
    if (
        claims.get("iss") != "revyl"
        or _normalize_origin(origin) != REVYL_APP_ORIGIN
        or claims.get("aud") != REVYL_APP_ORIGIN
        or claims.get("sub") != "default"
        or isinstance(issued_at, bool)
        or not isinstance(issued_at, int)
        or isinstance(expires_at, bool)
        or not isinstance(expires_at, int)
        or expires_at - issued_at != 120
        or not isinstance(jti, str)
    ):
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")

    current_time = int(time.time()) if now is None else now
    if issued_at > current_time or expires_at <= current_time:
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")

    jti_bytes = _decode_segment(jti)
    if len(jti_bytes) != 16 or base64.urlsafe_b64encode(jti_bytes).rstrip(b"=").decode("ascii") != jti:
        raise RevylSignInCodeError("Invalid or expired Revyl sign-in code.")
    claims["jti"] = jti
    return claims


def consume_jti(conn: Any, jti: str, expires_at: int, now: float) -> bool:
    rows = conn.execute(
        "SELECT key, value FROM settings WHERE key LIKE ?",
        (_JTI_PREFIX + "%",),
    ).fetchall()
    for row in rows:
        try:
            expiry = float(row[1])
        except (TypeError, ValueError):
            continue
        if expiry <= now:
            conn.execute("DELETE FROM settings WHERE key=?", (row[0],))

    key = _JTI_PREFIX + hashlib.sha256(jti.encode("ascii")).hexdigest()
    inserted = conn.execute(
        "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
        (key, str(expires_at)),
    )
    return inserted.rowcount == 1

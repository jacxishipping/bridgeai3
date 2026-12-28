from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time

import pytest
from fastapi.testclient import TestClient

from ai_bridge.control.app import create_app
from ai_bridge.control.revyl_auth import REVYL_APP_ORIGIN, RevylSignInCodeError, verify_revyl_sign_in_code

ADMIN_TOKEN = "revyl-auth-test-admin"
SIGN_IN_SECRET = "revyl-auth-test-secret"


def _b64url(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def _signed_code(
    *,
    origin: str = REVYL_APP_ORIGIN,
    issued_at: int | None = None,
    subject: str = "default",
) -> str:
    issued_at = int(time.time()) if issued_at is None else issued_at
    header = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload = _b64url(
        json.dumps(
            {
                "iss": "revyl",
                "aud": origin,
                "sub": subject,
                "iat": issued_at,
                "exp": issued_at + 120,
                "jti": _b64url(bytes(range(16))),
            },
            separators=(",", ":"),
        ).encode()
    )
    signed = f"{header}.{payload}".encode("ascii")
    signature = hmac.new(SIGN_IN_SECRET.encode(), signed, hashlib.sha256).digest()
    return f"{header}.{payload}.{_b64url(signature)}"


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("AI_BRIDGE_PROFILE", "preview")
    monkeypatch.setenv("REVYL_SIGN_IN_SECRET", SIGN_IN_SECRET)
    monkeypatch.setenv("REVYL_TEST_USERNAME", "revyl-viewer")
    monkeypatch.delenv("RENDER", raising=False)
    monkeypatch.delenv("AI_BRIDGE_CORS_ORIGINS", raising=False)
    app = create_app(admin_token=ADMIN_TOKEN, db_path=tmp_path / "revyl-auth.db")
    with TestClient(app) as test_client:
        yield test_client
    app.state.conn.close()


def _create_viewer(client: TestClient, username: str = "revyl-viewer", role: str = "viewer") -> None:
    response = client.post(
        "/api/auth/users",
        headers={"X-Admin-Token": ADMIN_TOKEN},
        json={"username": username, "password": "test-password-only", "role": role},
    )
    assert response.status_code == 200


def test_revyl_sign_in_issues_one_time_viewer_session(client: TestClient):
    _create_viewer(client)
    code = _signed_code()
    headers = {"Origin": REVYL_APP_ORIGIN}

    response = client.post("/api/auth/revyl/sign-in", headers=headers, json={"code": code})

    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == REVYL_APP_ORIGIN
    session = response.json()
    assert session["username"] == "revyl-viewer"
    assert session["role"] == "viewer"
    assert client.get(
        "/api/auth/me",
        headers={"X-Session-Token": session["session_token"]},
    ).json()["username"] == "revyl-viewer"
    assert client.post("/api/auth/revyl/sign-in", headers=headers, json={"code": code}).status_code == 401


@pytest.mark.parametrize(
    "code",
    [
        _signed_code(origin="https://other.example"),
        _signed_code(issued_at=int(time.time()) - 121),
        _signed_code(subject="unexpected"),
    ],
)
def test_revyl_sign_in_rejects_invalid_claims(client: TestClient, code: str):
    _create_viewer(client)
    response = client.post(
        "/api/auth/revyl/sign-in",
        headers={"Origin": REVYL_APP_ORIGIN},
        json={"code": code},
    )
    assert response.status_code == 401


def test_revyl_sign_in_requires_existing_enabled_viewer(client: TestClient, monkeypatch):
    _create_viewer(client, username="revyl-admin", role="admin")
    monkeypatch.setenv("REVYL_TEST_USERNAME", "revyl-admin")

    response = client.post(
        "/api/auth/revyl/sign-in",
        headers={"Origin": REVYL_APP_ORIGIN},
        json={"code": _signed_code()},
    )

    assert response.status_code == 403


def test_revyl_sign_in_is_disabled_for_production_profile(client: TestClient, monkeypatch):
    monkeypatch.setenv("AI_BRIDGE_PROFILE", "production")

    response = client.post(
        "/api/auth/revyl/sign-in",
        headers={"Origin": REVYL_APP_ORIGIN},
        json={"code": _signed_code()},
    )

    assert response.status_code == 404


def test_revyl_sign_in_code_rejects_tampering():
    code = _signed_code()
    with pytest.raises(RevylSignInCodeError):
        verify_revyl_sign_in_code(code + "x", SIGN_IN_SECRET, REVYL_APP_ORIGIN)


def test_revyl_sign_in_code_rejects_unconfigured_origin():
    code = _signed_code(origin="https://other.example")
    with pytest.raises(RevylSignInCodeError):
        verify_revyl_sign_in_code(code, SIGN_IN_SECRET, "https://other.example")

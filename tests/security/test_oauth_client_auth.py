"""OAuth client authentication — confidential clients, scopes and role mapping.

Covers the dispatch path that lets ChatGPT Actions, Claude, Gemini and other
OAuth clients call the REST control plane, not just ``/mcp``. Before this,
a client completed the authorization-code dance and then got 401 on every
``/api/v1/*`` call because only the MCP server consulted the gateway.

Also locks the F-06-12 property: a code is never redeemable without either
PKCE S256 (public clients) or a client secret (confidential clients).

The gateway's DB path is env-overridable (AI_BRIDGE_OAUTH_DB) so tests run
against a throwaway SQLite file instead of /etc/ai-bridge-oauth.
"""
from __future__ import annotations

import base64
import hashlib
import os
import sqlite3
import sys
import tempfile
import time
from pathlib import Path

DB = Path(tempfile.mkdtemp(prefix="aibridge-oauth-clients-")) / "aibridge-test-oauth.db"
os.environ["AI_BRIDGE_OAUTH_DB"] = str(DB)
os.environ["AI_BRIDGE_ADMIN_TOKEN"] = "test-admin"
# Same value control.combined sets for the embedded single-process
# deployment: verify goes through the in-process hook, not a self-HTTP call.
os.environ["AI_BRIDGE_GATEWAY_VERIFY_URL"] = "inprocess:"
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deployment" / "oauth"))

import gateway  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from ai_bridge.device_routing import set_verify_hook, verify_oauth_identity  # noqa: E402

REDIRECT = "https://client.example/cb"


def _fresh_client():
    gateway.DB_PATH = DB
    if DB.exists():
        try:
            DB.unlink()
        except OSError:
            pass
    gateway.init_db()
    return TestClient(gateway.app, raise_server_exceptions=False)


def _pkce():
    verifier = "test-verifier-0123456789abcdef"
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest())
        .rstrip(b"=")
        .decode()
    )
    return verifier, challenge


def _register(client, *, confidential: bool, name: str = "test-app"):
    body = {
        "redirect_uris": [REDIRECT],
        "client_name": name,
        "token_endpoint_auth_method": "client_secret_post" if confidential else "none",
    }
    r = client.post("/oauth/register", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def _authorize(client, client_id, *, challenge=None, secret=None):
    data = {
        "client_id": client_id,
        "redirect_uri": REDIRECT,
        "scope": "offline_access read write",
        "state": "s",
        "code_challenge_method": "S256",
        "admin_token": "test-admin",
        "device_token": "",
        "action": "approve",
    }
    if challenge:
        data["code_challenge"] = challenge
    return client.post("/oauth/authorize", data=data, follow_redirects=False)


def _code_from(location: str) -> str:
    assert "code=" in location, location
    return location.split("code=", 1)[1].split("&", 1)[0]


def _store_token(client_id: str, raw: str, scope: str) -> None:
    now = int(time.time())
    conn = sqlite3.connect(DB)
    conn.execute(
        "INSERT INTO tokens (token_hash, kind, client_id, scope, created_at,"
        " expires_at, revoked) VALUES (?, 'access', ?, ?, ?, ?, 0)",
        (gateway.digest(raw), client_id, scope, now, now + 3600),
    )
    conn.commit()
    conn.close()


# ---------------------------------------------------------------------------
# Scope and role mapping
# ---------------------------------------------------------------------------


class TestScopeRoleMapping:
    def test_admin_scope_is_admin(self):
        assert gateway.role_for_scope("offline_access admin") == "admin"

    def test_write_and_mcp_are_operator(self):
        assert gateway.role_for_scope("offline_access write") == "operator"
        assert gateway.role_for_scope("mcp") == "operator"
        assert gateway.role_for_scope("write mcp") == "operator"

    def test_read_and_openid_are_viewer(self):
        assert gateway.role_for_scope("read") == "viewer"
        assert gateway.role_for_scope("openid offline_access") == "viewer"
        assert gateway.role_for_scope("") == "viewer"

    def test_admin_beats_write_when_both_present(self):
        assert gateway.role_for_scope("write admin") == "admin"

    def test_normalize_scope_drops_unknown_and_defaults(self):
        assert gateway.normalize_scope("read frobnicate write") == "read write"
        assert gateway.normalize_scope("") == gateway.DEFAULT_SCOPE
        assert gateway.normalize_scope("read read write") == "read write"


# ---------------------------------------------------------------------------
# Discovery advertises both client shapes
# ---------------------------------------------------------------------------


class TestDiscovery:
    def test_metadata_lists_scopes_and_auth_methods(self):
        client = _fresh_client()
        meta = client.get("/.well-known/oauth-authorization-server").json()
        for scope in ("read", "write", "admin", "mcp", "offline_access"):
            assert scope in meta["scopes_supported"]
        assert "client_secret_post" in meta["token_endpoint_auth_methods_supported"]
        assert "S256" in meta["code_challenge_methods_supported"]

    def test_path_suffix_discovery_variants_resolve(self):
        # RFC 8414 path-suffix form; MCP clients probe these.
        client = _fresh_client()
        for path in (
            "/.well-known/oauth-authorization-server",
            "/.well-known/oauth-authorization-server/mcp",
            "/.well-known/openid-configuration/mcp",
        ):
            assert client.get(path).status_code == 200, path


# ---------------------------------------------------------------------------
# PKCE stays mandatory for public clients (F-06-12 regression guard)
# ---------------------------------------------------------------------------


class TestPublicClientStillRequiresPkce:
    def test_register_public_issues_no_secret(self):
        client = _fresh_client()
        reg = _register(client, confidential=False)
        assert reg["token_endpoint_auth_method"] == "none"
        assert "client_secret" not in reg

    def test_authorize_get_without_pkce_refused(self):
        client = _fresh_client()
        cid = _register(client, confidential=False)["client_id"]
        r = client.get(
            "/oauth/authorize",
            params={
                "client_id": cid,
                "redirect_uri": REDIRECT,
                "response_type": "code",
                "scope": "read",
                "state": "s",
            },
        )
        assert r.status_code == 400
        assert "PKCE" in r.text

    def test_authorize_post_without_pkce_does_not_issue_a_code(self):
        client = _fresh_client()
        cid = _register(client, confidential=False)["client_id"]
        r = _authorize(client, cid, challenge=None)
        # Redirects with an error rather than a code.
        assert r.status_code == 302
        loc = r.headers["location"]
        assert "code=" not in loc
        assert "error=" in loc

    def test_token_exchange_without_verifier_still_refused(self):
        client = _fresh_client()
        reg = _register(client, confidential=False)
        cid = reg["client_id"]
        _, challenge = _pkce()
        r = _authorize(client, cid, challenge=challenge)
        code = _code_from(r.headers["location"])
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": cid,
            },
        )
        assert r.status_code == 400
        assert r.json()["error"] == "invalid_grant"


# ---------------------------------------------------------------------------
# Confidential clients may substitute a client secret for PKCE
# ---------------------------------------------------------------------------


class TestConfidentialClient:
    def test_register_issues_a_secret_once(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        assert reg["token_endpoint_auth_method"] == "client_secret_post"
        assert reg.get("client_secret"), "confidential registration must issue a secret"
        assert reg.get("client_secret_expires_at") == 0

        # Only a hash is stored.
        conn = sqlite3.connect(DB)
        row = conn.execute(
            "SELECT client_secret_hash FROM clients WHERE client_id=?", (reg["client_id"],)
        ).fetchone()
        conn.close()
        stored = row[0]
        assert stored
        assert stored != reg["client_secret"]
        assert stored == gateway.digest(reg["client_secret"])

    def test_authorize_without_pkce_succeeds(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        r = _authorize(client, reg["client_id"], challenge=None)
        assert r.status_code == 302, r.text
        assert "code=" in r.headers["location"]

    def test_token_exchange_without_verifier_succeeds_with_secret(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        r = _authorize(client, reg["client_id"], challenge=None)
        code = _code_from(r.headers["location"])
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": reg["client_id"],
                "client_secret": reg["client_secret"],
            },
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["access_token"]
        assert body["refresh_token"]
        assert body["token_type"] == "bearer"
        # Requested scope is honoured and normalised.
        assert "read" in body["scope"]
        assert "write" in body["scope"]

    def test_token_endpoint_auth_method_client_secret_basic(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        r = _authorize(client, reg["client_id"], challenge=None)
        code = _code_from(r.headers["location"])
        raw = f"{reg['client_id']}:{reg['client_secret']}".encode()
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": reg["client_id"],
            },
            headers={"Authorization": "Basic " + base64.b64encode(raw).decode()},
        )
        assert r.status_code == 200, r.text

    def test_wrong_secret_is_invalid_client(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        r = _authorize(client, reg["client_id"], challenge=None)
        code = _code_from(r.headers["location"])
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": reg["client_id"],
                "client_secret": "not-the-secret",
            },
        )
        assert r.status_code == 400
        assert r.json()["error"] == "invalid_client"

    def test_secret_cannot_be_reused_by_a_public_client(self):
        # A public client's code still needs its PKCE verifier; presenting
        # some other client's secret must not unlock it.
        client = _fresh_client()
        other = _register(client, confidential=True, name="other")
        pub = _register(client, confidential=False, name="public")
        _, challenge = _pkce()
        r = _authorize(client, pub["client_id"], challenge=challenge)
        code = _code_from(r.headers["location"])
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": pub["client_id"],
                "client_secret": other["client_secret"],
            },
        )
        assert r.status_code == 400
        assert r.json()["error"] == "invalid_grant"


# ---------------------------------------------------------------------------
# verify returns scope so the control plane can map the token onto a role
# ---------------------------------------------------------------------------


class TestVerifyReturnsScope:
    def test_verify_carries_scope_and_client_id(self):
        client = _fresh_client()
        reg = _register(client, confidential=True)
        r = _authorize(client, reg["client_id"], challenge=None)
        code = _code_from(r.headers["location"])
        r = client.post(
            "/oauth/token",
            data={
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": REDIRECT,
                "client_id": reg["client_id"],
                "client_secret": reg["client_secret"],
            },
        )
        access = r.json()["access_token"]
        v = client.get("/internal/verify", headers={"Authorization": f"Bearer {access}"})
        assert v.status_code == 200
        body = v.json()
        assert body["ok"] is True
        assert body["client_id"] == reg["client_id"]
        assert "read" in body["scope"]
        assert body["device_id"] in (None, "")

    def test_admin_token_verify_reports_admin_scope(self):
        client = _fresh_client()
        v = client.get("/internal/verify", headers={"Authorization": "Bearer test-admin"})
        assert v.status_code == 200
        assert v.json()["scope"] == "admin"

    def test_verify_rejects_unknown_token(self):
        client = _fresh_client()
        v = client.get("/internal/verify", headers={"Authorization": "Bearer nope"})
        assert v.status_code == 401


# ---------------------------------------------------------------------------
# The control plane accepts the gateway's token (the actual bug)
# ---------------------------------------------------------------------------


class TestControlPlaneAcceptsOAuthTokens:
    def _install_hook(self):
        """Same shape as control.combined._install_inprocess_verify."""

        def hook(bearer_token: str) -> dict:
            if gateway.admin_ok(bearer_token):
                return {"ok": True, "device_id": None, "client_id": "admin-token", "scope": "admin"}
            conn = gateway.connect()
            try:
                row = conn.execute(
                    "SELECT * FROM tokens WHERE token_hash=? AND kind='access'",
                    (gateway.digest(bearer_token),),
                ).fetchone()
                if not row or row["revoked"] or row["expires_at"] < int(time.time()):
                    raise RuntimeError("rejected")
                return {
                    "ok": True,
                    "device_id": row["device_id"] or None,
                    "client_id": row["client_id"],
                    "scope": row["scope"] or "",
                }
            finally:
                conn.close()

        set_verify_hook(hook)

    def test_oauth_token_resolves_to_an_identity(self):
        client = _fresh_client()
        self._install_hook()
        try:
            reg = _register(client, confidential=True)
            r = _authorize(client, reg["client_id"], challenge=None)
            code = _code_from(r.headers["location"])
            r = client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": REDIRECT,
                    "client_id": reg["client_id"],
                    "client_secret": reg["client_secret"],
                },
            )
            access = r.json()["access_token"]
            identity = verify_oauth_identity(access)
            assert identity is not None
            assert identity["client_id"] == reg["client_id"]
            assert gateway.role_for_scope(identity["scope"]) == "operator"
        finally:
            set_verify_hook(None)

    def test_unknown_token_is_not_an_oauth_identity(self):
        self._install_hook()
        try:
            assert verify_oauth_identity("garbage") is None
            assert verify_oauth_identity("") is None
        finally:
            set_verify_hook(None)

    def test_no_hook_returns_none_instead_of_raising(self):
        # With no gateway wired up, an unknown bearer must fall through to
        # the other auth paths and then 401 — never blow up the request.
        set_verify_hook(None)
        prev = os.environ.get("AI_BRIDGE_GATEWAY_VERIFY_URL")
        os.environ["AI_BRIDGE_GATEWAY_VERIFY_URL"] = "http://127.0.0.1:1/internal/verify"
        try:
            assert verify_oauth_identity("anything", timeout=1) is None
        finally:
            # Restore, don't delete: later tests rely on the in-process mode.
            if prev is None:
                os.environ.pop("AI_BRIDGE_GATEWAY_VERIFY_URL", None)
            else:
                os.environ["AI_BRIDGE_GATEWAY_VERIFY_URL"] = prev

    def test_write_scope_maps_to_operator_not_admin(self):
        client = _fresh_client()
        self._install_hook()
        try:
            reg = _register(client, confidential=True)
            r = _authorize(client, reg["client_id"], challenge=None)
            code = _code_from(r.headers["location"])
            access = client.post(
                "/oauth/token",
                data={
                    "grant_type": "authorization_code",
                    "code": code,
                    "redirect_uri": REDIRECT,
                    "client_id": reg["client_id"],
                    "client_secret": reg["client_secret"],
                },
            ).json()["access_token"]
            identity = verify_oauth_identity(access)
            # Never admin: the consent request asked for read/write only.
            assert gateway.role_for_scope(identity["scope"]) != "admin"
        finally:
            set_verify_hook(None)

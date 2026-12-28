import React, { useEffect, useRef, useState } from "react";
import { ShieldCheck, Sun, Moon, Wifi } from "lucide-react";
import type { ApiClient } from "../api";
import type { AuthSession, ThemeMode } from "../types";
import { Button, Chip, StatusBadge, SurfaceCard } from "../components/ui";

export function SignInView({
  api,
  theme,
  onToggleTheme,
  onSignedIn,
  onToast,
}: {
  api: ApiClient;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onSignedIn: (session: AuthSession) => void;
  onToast: (msg: string) => void;
}) {
  const [authTab, setAuthTab] = useState<"credentials" | "token">("credentials");
  const [controlUrl, setControlUrl] = useState(import.meta.env.VITE_API_URL ?? "");
  const [username, setUsername] = useState("admin");
  const [password, setPassword] = useState("");
  const [adminToken, setAdminToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<{ ok: boolean; ms?: number; text: string } | null>(null);
  const [oidcEnabled, setOidcEnabled] = useState(false);
  const revylSignInStarted = useRef(false);

  useEffect(() => {
    void api.isOidcConfigured(controlUrl).then(setOidcEnabled);
  }, [api, controlUrl]);

  useEffect(() => {
    if (window.location.pathname !== "/revyl-login" || revylSignInStarted.current) return;
    revylSignInStarted.current = true;

    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    window.history.replaceState({}, document.title, url.pathname);
    if (!code) {
      setError("Missing Revyl sign-in code.");
      return;
    }

    setBusy(true);
    void api
      .exchangeRevylSignInCode(controlUrl, code)
      .then((session) => {
        window.history.replaceState({}, document.title, "/");
        onSignedIn(session);
        onToast("Signed in via Revyl");
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "Revyl sign-in failed");
      })
      .finally(() => setBusy(false));
  }, [api, controlUrl, onSignedIn, onToast]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const oidcCode = params.get("oidc_code");
    if (!oidcCode) return;
    setBusy(true);
    api
      .exchangeOidcCode(controlUrl, oidcCode)
      .then((session) => {
        window.history.replaceState({}, document.title, window.location.pathname);
        onSignedIn(session);
        onToast("Signed in via OIDC");
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : "OIDC exchange failed");
      })
      .finally(() => setBusy(false));
  }, [api, controlUrl, onSignedIn, onToast]);

  async function handleTestEndpoint() {
    setError("");
    try {
      const res = await api.pingHealth(controlUrl);
      setProbe({
        ok: res.data.status === "ok",
        ms: res.latencyMs,
        text: `Healthy · v${res.data.version ?? "0.3.0"} · ${res.latencyMs} ms`,
      });
    } catch (err) {
      setProbe({
        ok: false,
        text: err instanceof Error ? err.message : "Unreachable",
      });
    }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      if (authTab === "credentials") {
        if (!username.trim() || !password) {
          throw new Error("Enter both username and password.");
        }
        const session = await api.loginWithPassword(controlUrl, username.trim(), password);
        onSignedIn(session);
      } else {
        if (!adminToken.trim()) {
          throw new Error("Enter a Control Plane admin token.");
        }
        const session = await api.verifyAdminToken(controlUrl, adminToken.trim());
        onSignedIn(session);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="sign-in-shell">
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div className="sidebar-mark" aria-hidden="true">
            <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
              <path d="M2 11h12" />
              <path d="M4 11V7" />
              <path d="M8 11V5" />
              <path d="M12 11V7" />
              <path d="M2 7c2-3 4-3 6 0 2 3 4 3 6 0" />
            </svg>
          </div>
          <div>
            <div style={{ fontSize: 13, fontWeight: 500 }}>AI Bridge</div>
            <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
              Control Plane Console
            </div>
          </div>
        </div>
        <Button size="sm" onClick={onToggleTheme}>
          {theme === "dark" ? <Sun size={14} /> : <Moon size={14} />}
          <span>{theme === "dark" ? "Light" : "Dark"}</span>
        </Button>
      </div>

      <div
        style={{
          flex: 1,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          padding: "28px 0",
        }}
      >
        <SurfaceCard className="modal-card" style={{ width: "100%", maxWidth: 440, padding: 26 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
            <ShieldCheck size={18} style={{ color: "var(--accent)" }} />
            <h1 className="text-balance" style={{ margin: 0, fontSize: 18, fontWeight: 500, letterSpacing: 0 }}>
              Sign in to Control Plane
            </h1>
          </div>
            <p className="text-pretty" style={{ margin: "0 0 18px", fontSize: 13, color: "var(--text-secondary)" }}>
            Authenticate to manage enrolled nodes, dispatch tasks, inspect live desktop sessions, and enforce security policy.
          </p>

          <div
            style={{
              display: "inline-flex",
              padding: 4,
              borderRadius: 8,
              gap: 4,
              background: "var(--bg-input)",
              border: "1px solid var(--border-hair)",
              marginBottom: 18,
            }}
          >
            <Chip active={authTab === "credentials"} onClick={() => setAuthTab("credentials")}>
              Credentials
            </Chip>
            <Chip active={authTab === "token"} onClick={() => setAuthTab("token")}>
              Admin Token
            </Chip>
          </div>

          <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  marginBottom: 6,
                }}
              >
                <label htmlFor="control-plane-url" style={{ fontSize: 12, fontWeight: 500 }}>Control Plane URL</label>
                <button
                  type="button"
                  onClick={handleTestEndpoint}
                  style={{
                    background: "transparent",
                    border: 0,
                    padding: 0,
                    color: "var(--accent)",
                    fontSize: 12,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Wifi size={12} /> Test /health
                </button>
              </div>
              <input
                id="control-plane-url"
                type="text"
                className="field mono"
                placeholder="Same origin (leave empty) or https://"
                value={controlUrl}
                onChange={(e) => setControlUrl(e.target.value)}
              />
              {probe && (
                <div role={probe.ok ? "status" : "alert"} aria-live={probe.ok ? "polite" : "assertive"} style={{ marginTop: 6 }}>
                  <StatusBadge status={probe.ok ? "ok" : "err"} label={probe.text} />
                </div>
              )}
            </div>

            {authTab === "credentials" ? (
              <>
                <div>
                  <label htmlFor="signin-username" style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                    Username
                  </label>
                  <input
                    id="signin-username"
                    type="text"
                    className="field"
                    value={username}
                    onChange={(e) => setUsername(e.target.value)}
                    autoComplete="username"
                  />
                </div>
                <div>
                  <label htmlFor="signin-password" style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                    Password
                  </label>
                  <input
                    id="signin-password"
                    type="password"
                    className="field"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                    placeholder="Enter operator or admin password"
                  />
                </div>
              </>
            ) : (
              <div>
                <label htmlFor="signin-admin-token" style={{ display: "block", fontSize: 12, fontWeight: 500, marginBottom: 6 }}>
                  Admin Token (<code className="mono">X-Admin-Token</code>)
                </label>
                <input
                  id="signin-admin-token"
                  type="password"
                  className="field mono"
                  value={adminToken}
                  onChange={(e) => setAdminToken(e.target.value)}
                  placeholder="Paste bootstrap or CI admin token"
                />
              </div>
            )}

            {error && (
              <div
                id="signin-error"
                role="alert"
                aria-live="assertive"
                style={{
                  padding: "9px 12px",
                  borderRadius: 8,
                  fontSize: 12,
                  background: "rgba(239,68,68,0.12)",
                  border: "1px solid rgba(239,68,68,0.28)",
                  color: "var(--err)",
                }}
              >
                {error}
              </div>
            )}

            <Button type="submit" variant="primary" disabled={busy} style={{ width: "100%", marginTop: 4 }}>
              {busy ? "Authenticating..." : "Sign In"}
            </Button>

            {oidcEnabled && (
              <Button
                type="button"
                onClick={() => {
                  const base = controlUrl.trim().replace(/\/+$/, "");
                  window.location.href = `${base}/api/auth/oidc/login`;
                }}
                style={{ width: "100%" }}
              >
                Continue with OIDC SSO
              </Button>
            )}
          </form>
        </SurfaceCard>
      </div>
    </div>
  );
}

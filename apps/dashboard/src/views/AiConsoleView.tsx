import { useCallback, useEffect, useState } from "react";
import { Bot, KeyRound, RefreshCw, Send } from "lucide-react";
import type { ApiClient } from "../api";
import { Button, Chip, StateBanner, SurfaceCard, Toggle } from "../components/ui";

type AiSettings = {
  provider: string;
  model: string;
  keys_configured: Record<string, boolean>;
  masked_keys: Record<string, string>;
  custom_base_url: string;
  custom_model: string;
  is_connected: boolean;
};

const PROVIDERS = ["openai", "anthropic", "gemini", "groq", "deepseek", "ollama", "custom"];

type ChatTurn = { role: "user" | "assistant"; content: string };

/**
 * AI console: connect a model provider and talk to the fleet-aware copilot.
 * Covers /api/settings/ai and /api/ai/chat.
 */
export function AiConsoleView({ api, onToast }: { api: ApiClient; onToast: (msg: string) => void }) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [settingsLoadState, setSettingsLoadState] = useState<"loading" | "ready" | "error">("loading");
  const [settingsLoadError, setSettingsLoadError] = useState("");
  const [provider, setProvider] = useState("openai");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [testConnection, setTestConnection] = useState(true);
  const [saving, setSaving] = useState(false);

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [sending, setSending] = useState(false);

  const apply = useCallback((s: AiSettings) => {
    setSettings(s);
    setProvider(s.provider || "openai");
    setModel(s.model || "");
    setBaseUrl(s.custom_base_url || "");
    setApiKey("");
  }, []);

  const load = useCallback(async () => {
    setSettingsLoadState("loading");
    setSettingsLoadError("");
    try {
      apply(await api.getAiSettings());
      setSettingsLoadState("ready");
    } catch (err) {
      setSettingsLoadError(err instanceof Error ? err.message : "Could not load AI settings");
      setSettingsLoadState("error");
    }
  }, [api, apply]);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    setSaving(true);
    try {
      await api.updateAiSettings({
        provider,
        model: model.trim() || undefined,
        api_key: apiKey.trim() || undefined,
        base_url: baseUrl.trim() || undefined,
        test_connection: testConnection,
      });
      onToast(`Saved ${provider} settings`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Save failed");
    } finally {
      setSaving(false);
    }
  };

  const clear = async () => {
    setSaving(true);
    try {
      await api.updateAiSettings({ provider, clear: true });
      onToast(`Cleared the ${provider} key`);
      await load();
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Clear failed");
    } finally {
      setSaving(false);
    }
  };

  const send = async () => {
    const text = chatInput.trim();
    if (!text || sending) return;
    const next: ChatTurn[] = [...turns, { role: "user", content: text }];
    setTurns(next);
    setChatInput("");
    setSending(true);
    try {
      const res = await api.aiChat({
        messages: next.map((t) => ({ role: t.role, content: t.content })),
        provider: settings?.provider,
        model: settings?.model,
      });
      const answer = res.message?.content || "(no response)";
      setTurns([...next, { role: "assistant", content: answer }]);
    } catch (err) {
      setTurns([...next, { role: "assistant", content: `Error: ${err instanceof Error ? err.message : "request failed"}` }]);
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 20 }}>
      <div>
        <h1 className="page-title">AI console</h1>
        <p className="page-sub">Connect a model provider and talk to the fleet-aware copilot.</p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(320px, 420px) 1fr", gap: 16, alignItems: "start" }}>
        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <KeyRound size={15} /> Provider
          </h2>
          {settingsLoadState === "error" && (
            <StateBanner
              kind="degraded"
              title="Provider settings unavailable"
              detail={settingsLoadError}
              action={
                <Button size="sm" onClick={() => void load()}>
                  Retry
                </Button>
              }
            />
          )}
          {settings === null ? (
            settingsLoadState === "loading" ? (
              <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>Loading provider settings…</span>
            ) : (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Settings are unavailable until they load successfully.</span>
            )
          ) : (
            <div style={{ marginTop: 10, display: "flex", flexDirection: "column", gap: 10 }}>
              {settingsLoadState === "loading" && (
                <span role="status" style={{ fontSize: 12, color: "var(--text-muted)" }}>Refreshing provider settings…</span>
              )}
              {!settings.is_connected && (
                <StateBanner
                  kind="empty"
                  title="Active provider setup needed"
                  detail={`No credentials or connection details are configured for ${settings.provider}. Add a provider key or switch to a configured provider, then save.`}
                />
              )}
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {PROVIDERS.map((p) => (
                  <Chip key={p} active={settings.keys_configured[p]} title={settings.masked_keys[p] || "not configured"}>
                    {p}
                    {settings.keys_configured[p] ? " ✓" : ""}
                  </Chip>
                ))}
              </div>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                Active provider
                <select className="field" value={provider} onChange={(e) => setProvider(e.target.value)}>
                  {PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                Model
                <input className="field mono" value={model} onChange={(e) => setModel(e.target.value)} placeholder="gpt-4o" />
              </label>
              <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                API key {settings.masked_keys[provider] ? `(current: ${settings.masked_keys[provider]})` : ""}
                <input
                  className="field mono"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder="leave blank to keep the current key"
                />
              </label>
              {(provider === "custom" || provider === "ollama") && (
                <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
                  Base URL
                  <input className="field mono" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="http://127.0.0.1:11434" />
                </label>
              )}
              <Toggle checked={testConnection} onChange={setTestConnection} label="Test the connection before saving" />
              <div style={{ display: "flex", gap: 8 }}>
                <Button size="sm" variant="primary" disabled={saving || settingsLoadState === "loading"} onClick={() => void save()}>
                  {saving ? "Saving…" : "Save"}
                </Button>
                <Button size="sm" variant="ghost" disabled={saving || settingsLoadState === "loading"} onClick={() => void load()}>
                  <RefreshCw size={13} /> {settingsLoadState === "loading" ? "Reloading…" : "Reload"}
                </Button>
                <Button size="sm" variant="danger" disabled={saving || settingsLoadState === "loading"} onClick={() => void clear()}>
                  Clear key
                </Button>
              </div>
            </div>
          )}
        </SurfaceCard>

        <SurfaceCard>
          <h2 style={{ fontSize: 14, fontWeight: 500, display: "flex", alignItems: "center", gap: 8, margin: 0 }}>
            <Bot size={15} /> Copilot chat
            {settings && (
              <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }} className="mono">
                {settings.provider}/{settings.model}
              </span>
            )}
          </h2>
          <div
            style={{
              marginTop: 10,
              minHeight: 280,
              maxHeight: 420,
              overflow: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 10,
              border: "1px solid var(--border-hair)",
              borderRadius: 8,
              padding: 10,
            }}
          >
            {turns.length === 0 && (
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                Ask about the fleet, a device, or what to do next. The copilot can call tools when the policy allows it.
              </span>
            )}
            {turns.map((t, i) => (
              <div
                key={i}
                style={{
                  alignSelf: t.role === "user" ? "flex-end" : "flex-start",
                  maxWidth: "85%",
                  background: t.role === "user" ? "var(--accent-soft, rgba(88,166,255,.12))" : "var(--surface-2, rgba(255,255,255,.04))",
                  borderRadius: 8,
                  padding: "8px 10px",
                  fontSize: 12,
                  whiteSpace: "pre-wrap",
                }}
              >
                {t.content}
              </div>
            ))}
            {sending && <span style={{ fontSize: 12, color: "var(--text-muted)" }}>Thinking…</span>}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <textarea
              className="field"
              rows={2}
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                }
              }}
              placeholder="Ask the copilot… (Enter to send, Shift+Enter for a newline)"
              style={{ flex: 1 }}
            />
            <Button variant="primary" disabled={sending || !chatInput.trim()} onClick={() => void send()}>
              <Send size={14} />
            </Button>
          </div>
        </SurfaceCard>
      </div>
    </div>
  );
}

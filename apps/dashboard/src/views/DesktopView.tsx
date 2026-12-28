import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Copy,
  Crosshair,
  Eye,
  Keyboard,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointerClick,
  Pause,
  Play,
  RefreshCw,
  Search,
  ShieldAlert,
  Volume2,
  VolumeX,
  Wifi,
} from "lucide-react";
import type { ApiClient } from "../api";
import type {
  A11yElementNode,
  A11ySnapshotResponse,
  DeviceDesktopCapabilities,
  DeviceRecord,
  MonitorDescriptor,
  PolicyState,
} from "../types";
import { Button, Chip, StateBanner, StatusBadge, SurfaceCard } from "../components/ui";
import { ArmedBanner, SessionStatePanel } from "../components/SessionState";
import {
  NSL1_MSG_CLIPBOARD,
  NSL1_MSG_CURSOR,
  NSL1_MSG_VIDEO,
  decodeNsl1CursorPayload,
  decodeNsl1Packet,
  decodeNsl1VideoPayload,
  domCodeToHidUsage,
  encodeNsl1Ack,
  encodeNsl1Click,
  encodeNsl1Key,
  encodeNsl1MouseButton,
  encodeNsl1PointerMove,
  encodeNsl1ReleaseAll,
  encodeNsl1Text,
  encodeNsl1Wheel,
  extractH264CodecFromAnnexB,
  webCodecsSupported,
} from "../nsl1";

type TransportMode = "auto" | "jpeg" | "webrtc" | "screen_relay";
type DesktopLoadState = "idle" | "loading" | "ready" | "error";

export function DesktopView({
  api,
  devices,
  onToast,
}: {
  api: ApiClient;
  devices: DeviceRecord[];
  onToast: (msg: string) => void;
}) {
  const [deviceId, setDeviceId] = useState(devices[0]?.id ?? "local");
  const [monitors, setMonitors] = useState<MonitorDescriptor[]>([]);
  const [selectedMonitor, setSelectedMonitor] = useState(0);
  const [streaming, setStreaming] = useState(false);
  const [controlArmed, setControlArmed] = useState(false);
  const [transport, setTransport] = useState<TransportMode>("auto");
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  const [frameError, setFrameError] = useState<string>("");
  const [retryCount, setRetryCount] = useState(0);
  const [globalPolicy, setGlobalPolicy] = useState<PolicyState | null>(null);
  const [globalPolicyLoadState, setGlobalPolicyLoadState] = useState<DesktopLoadState>("loading");
  const [globalPolicyLoadError, setGlobalPolicyLoadError] = useState("");
  const [deviceCaps, setDeviceCaps] = useState<DeviceDesktopCapabilities | null>(null);
  const [deviceCapsLoadState, setDeviceCapsLoadState] = useState<DesktopLoadState>("idle");
  const [deviceCapsLoadError, setDeviceCapsLoadError] = useState("");
  const [deviceCapsForDeviceId, setDeviceCapsForDeviceId] = useState<string | null>(null);
  const [monitorLoadState, setMonitorLoadState] = useState<DesktopLoadState>("loading");
  const [monitorLoadError, setMonitorLoadError] = useState("");
  const [monitorsForDeviceId, setMonitorsForDeviceId] = useState<string | null>(null);
  const [typeText, setTypeText] = useState("");
  const [hotkey, setHotkey] = useState("ctrl+c");
  const [webrtcStatus, setWebrtcStatus] = useState<string>("idle");
  const [relayStatus, setRelayStatus] = useState<string>("idle");
  const [relayFrames, setRelayFrames] = useState<number>(0);
  const [relayCursorCss, setRelayCursorCss] = useState<string | null>(null);
  const [audioTrackActive, setAudioTrackActive] = useState(false);
  const [audioMuted, setAudioMuted] = useState(true);
  const [audioBackend, setAudioBackend] = useState<string>("");
  const [remoteClipboard, setRemoteClipboard] = useState<string>("");
  const [liveVisionInstruction, setLiveVisionInstruction] = useState<string>(
    "Continuously inspect this computer screen. Report meaningful changes, errors, alerts, or task progress. Do not infer or expose secrets.",
  );
  const [liveVisionStatus, setLiveVisionStatus] = useState<string>("idle");
  const [liveVisionText, setLiveVisionText] = useState<string>("");
  const [liveVisionError, setLiveVisionError] = useState<string>("");
  const [liveVisionBusy, setLiveVisionBusy] = useState<boolean>(false);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [a11yLoading, setA11yLoading] = useState(false);
  const [a11yBusy, setA11yBusy] = useState(false);
  const [a11yError, setA11yError] = useState("");
  const [a11yInteractiveOnly, setA11yInteractiveOnly] = useState(true);
  const [a11yQuery, setA11yQuery] = useState("");
  const [a11ySnap, setA11ySnap] = useState<A11ySnapshotResponse | null>(null);
  const [hoveredNode, setHoveredNode] = useState<A11yElementNode | null>(null);
  const [selectedNode, setSelectedNode] = useState<A11yElementNode | null>(null);
  const [a11yFillText, setA11yFillText] = useState("");
  const [a11yHeaded, setA11yHeaded] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const lastObjectUrl = useRef<string | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const pcRef = useRef<RTCPeerConnection | null>(null);
  const inputDcRef = useRef<RTCDataChannel | null>(null);
  const relayWsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const relayGotKeyframeRef = useRef<boolean>(false);
  const relayCodecRef = useRef<string>("avc1.42e01f");
  const relayPendingAcksRef = useRef<Array<{ seq: number; gen: number; arrivedMs: number }>>([]);
  const relayReconnectTimerRef = useRef<number | null>(null);
  const relayStoppingRef = useRef<boolean>(false);
  const lastPointerMoveMsRef = useRef<number>(0);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const audioNextTimeRef = useRef<number>(0);
  const audioMutedRef = useRef<boolean>(true);
  const relaySeqRef = useRef<number>(1);

  useEffect(() => {
    audioMutedRef.current = audioMuted;
  }, [audioMuted]);

  const playRelayAudioPcm = useCallback((pcmB64: string, sampleRate: number, channels: number) => {
    if (audioMutedRef.current) return;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    let ctx = audioCtxRef.current;
    if (!ctx || ctx.state === "closed") {
      ctx = new AudioCtx({ sampleRate });
      audioCtxRef.current = ctx;
      audioNextTimeRef.current = 0;
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => undefined);
    }
    const bin = window.atob(pcmB64);
    const sampleCount = Math.floor(bin.length / 2);
    const frames = Math.floor(sampleCount / Math.max(1, channels));
    if (frames <= 0) return;
    const audioBuf = ctx.createBuffer(Math.max(1, channels), frames, sampleRate);
    const view = new DataView(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) view.setUint8(i, bin.charCodeAt(i));
    for (let ch = 0; ch < Math.max(1, channels); ch++) {
      const chData = audioBuf.getChannelData(ch);
      for (let f = 0; f < frames; f++) {
        const s16 = view.getInt16((f * Math.max(1, channels) + ch) * 2, true);
        chData[f] = s16 / 32768;
      }
    }
    const src = ctx.createBufferSource();
    src.buffer = audioBuf;
    src.connect(ctx.destination);
    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.015, audioNextTimeRef.current);
    // Reset jitter horizon if >250ms ahead
    const clampedStart = startAt - now > 0.25 ? now + 0.02 : startAt;
    src.start(clampedStart);
    audioNextTimeRef.current = clampedStart + audioBuf.duration;
  }, []);
  const sessionIdRef = useRef<string | null>(null);
  const seenAgentIce = useRef(0);
  const pollTimerRef = useRef<number | null>(null);
  const reconnectGraceRef = useRef<number | null>(null);
  const selectedMonitorRef = useRef(selectedMonitor);
  const policyRequestRef = useRef(0);
  const deviceCapsRequestRef = useRef(0);
  const monitorsRequestRef = useRef(0);

  useEffect(() => {
    selectedMonitorRef.current = selectedMonitor;
  }, [selectedMonitor]);

  const loadGlobalPolicy = useCallback(async () => {
    const request = ++policyRequestRef.current;
    setGlobalPolicyLoadState("loading");
    setGlobalPolicyLoadError("");
    setGlobalPolicy(null);
    try {
      const result = await api.getPolicy();
      if (request !== policyRequestRef.current) return;
      setGlobalPolicy(result.policy ?? null);
      setGlobalPolicyLoadState("ready");
    } catch (error) {
      if (request !== policyRequestRef.current) return;
      setGlobalPolicy(null);
      setGlobalPolicyLoadError(error instanceof Error ? error.message : "Policy request failed.");
      setGlobalPolicyLoadState("error");
    }
  }, [api]);

  const loadDeviceCapabilities = useCallback(async (targetDeviceId: string) => {
    const request = ++deviceCapsRequestRef.current;
    if (!targetDeviceId || targetDeviceId === "local") {
      setDeviceCaps(null);
      setDeviceCapsForDeviceId(null);
      setDeviceCapsLoadError("");
      setDeviceCapsLoadState("idle");
      return;
    }
    setDeviceCaps(null);
    setDeviceCapsForDeviceId(targetDeviceId);
    setDeviceCapsLoadError("");
    setDeviceCapsLoadState("loading");
    try {
      const capabilities = await api.getDeviceDesktopCapabilities(targetDeviceId);
      if (request !== deviceCapsRequestRef.current) return;
      if (!capabilities || typeof capabilities.interactive_input_supported !== "boolean") {
        throw new Error("Desktop capability response was incomplete.");
      }
      setDeviceCaps(capabilities);
      setDeviceCapsLoadState("ready");
    } catch (error) {
      if (request !== deviceCapsRequestRef.current) return;
      setDeviceCaps(null);
      setDeviceCapsLoadError(error instanceof Error ? error.message : "Capability request failed.");
      setDeviceCapsLoadState("error");
    }
  }, [api]);

  const loadMonitors = useCallback(async (targetDeviceId: string) => {
    const request = ++monitorsRequestRef.current;
    setMonitorsForDeviceId(targetDeviceId);
    setMonitorLoadState("loading");
    setMonitorLoadError("");
    setMonitors([]);
    try {
      const result = await api.getMonitors(targetDeviceId);
      if (request !== monitorsRequestRef.current) return;
      setMonitors(result);
      setSelectedMonitor(0);
      setMonitorLoadState("ready");
    } catch (error) {
      if (request !== monitorsRequestRef.current) return;
      setMonitors([]);
      setMonitorLoadError(error instanceof Error ? error.message : "Display request failed.");
      setMonitorLoadState("error");
    }
  }, [api]);

  const retryAuthorizationCheck = useCallback(() => {
    if (deviceId === "local") {
      void loadGlobalPolicy();
    } else {
      void loadDeviceCapabilities(deviceId);
    }
  }, [deviceId, loadGlobalPolicy, loadDeviceCapabilities]);

  useEffect(() => {
    void loadGlobalPolicy();
  }, [loadGlobalPolicy]);

  useEffect(() => {
    if (!deviceId || deviceId === "local") {
      void loadDeviceCapabilities(deviceId);
      return;
    }
    void loadDeviceCapabilities(deviceId);
  }, [deviceId, loadDeviceCapabilities]);

  const selectedDevice = useMemo(
    () => devices.find((d) => d.id === deviceId) ?? null,
    [devices, deviceId],
  );

  const isOffline = Boolean(
    selectedDevice && (selectedDevice.revoked || selectedDevice.status !== "online"),
  );

  const hasCurrentDeviceCapabilities = Boolean(
    deviceId !== "local" && deviceCapsForDeviceId === deviceId && deviceCapsLoadState === "ready" && deviceCaps,
  );
  const effectiveDesktopEnabled = useMemo<boolean | null>(() => {
    if (deviceId !== "local") {
      if (!hasCurrentDeviceCapabilities || !deviceCaps) return null;
      return Boolean(deviceCaps.interactive_input_supported);
    }
    if (globalPolicyLoadState !== "ready") return null;
    if (selectedDevice?.has_custom_policy && selectedDevice.policy && "desktop_enabled" in selectedDevice.policy) {
      return Boolean(selectedDevice.policy.desktop_enabled);
    }
    if (globalPolicy) {
      return Boolean(globalPolicy.desktop_enabled);
    }
    return true;
  }, [deviceId, hasCurrentDeviceCapabilities, deviceCaps, globalPolicyLoadState, selectedDevice, globalPolicy]);

  const authorizationCheckFailed = deviceId === "local"
    ? globalPolicyLoadState === "error"
    : deviceCapsForDeviceId === deviceId && deviceCapsLoadState === "error";
  const authorizationCheckPending = !isOffline && effectiveDesktopEnabled === null && !authorizationCheckFailed;

  const webrtcAvailable = Boolean(
    deviceCaps?.webrtc_stream_supported ||
      (selectedDevice?.os || "").toLowerCase().includes("win") ||
      deviceId === "local",
  );

  const screenRelayAvailable = Boolean(
    webCodecsSupported() && !selectedDevice?.revoked && (deviceCaps?.screen_relay_supported ?? true),
  );

  const activeTransport = useMemo<"webrtc" | "screen_relay" | "jpeg">(() => {
    if (transport !== "auto") return transport;
    if (screenRelayAvailable) return "screen_relay";
    if (webrtcAvailable) return "webrtc";
    return "jpeg";
  }, [transport, screenRelayAvailable, webrtcAvailable]);

  const controlBlockedReason = useMemo(() => {
    if (selectedDevice?.revoked) return "Device is revoked; desktop control is permanently disabled.";
    if (isOffline) return "Selected device is offline. Reconnect the agent before arming interactive control.";
    if (effectiveDesktopEnabled === null) {
      if (authorizationCheckFailed) {
        const error = deviceId === "local" ? globalPolicyLoadError : deviceCapsLoadError;
        return `Could not verify desktop authorization${error ? `: ${error}` : "."} Interactive control remains locked.`;
      }
      return "Checking desktop authorization. Interactive control remains locked until verification completes.";
    }
    if (deviceCaps && !deviceCaps.interactive_input_supported) {
      return deviceCaps.reason || "Interactive control is not supported on this platform/policy.";
    }
    if (!effectiveDesktopEnabled) {
      return "Interactive desktop automation is disabled by active policy (View-Only enforced).";
    }
    return null;
  }, [selectedDevice, isOffline, deviceId, deviceCaps, effectiveDesktopEnabled, authorizationCheckFailed, globalPolicyLoadError, deviceCapsLoadError]);

  useEffect(() => {
    if (controlBlockedReason && controlArmed) {
      setControlArmed(false);
    }
  }, [controlBlockedReason, controlArmed]);

  useEffect(() => {
    if (!controlArmed) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setControlArmed(false);
        onToast("Interactive control disarmed (Escape) — returned to View-Only mode");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [controlArmed, onToast]);

  useEffect(() => {
    if (devices.length > 0 && deviceId === "local") {
      const winDev = devices.find((d) => (d.os || "").toLowerCase().includes("win"));
      if (winDev) setDeviceId(winDev.id);
    }
  }, [devices, deviceId]);

  useEffect(() => {
    void loadMonitors(deviceId);
  }, [deviceId, loadMonitors]);

  const stopWebrtc = useCallback(async () => {
    if (pollTimerRef.current) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    if (reconnectGraceRef.current) {
      window.clearTimeout(reconnectGraceRef.current);
      reconnectGraceRef.current = null;
    }
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    seenAgentIce.current = 0;
    inputDcRef.current = null;
    try {
      pcRef.current?.close();
    } catch {
      // ignore
    }
    pcRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setAudioTrackActive(false);
    setAudioMuted(true);
    setAudioBackend("");
    if (sid) {
      try {
        await api.terminateWebRtcSession(sid);
      } catch {
        // Session may already be gone
      }
    }
    setWebrtcStatus("idle");
  }, [api]);

  const pullFrame = useCallback(async () => {
    try {
      const url = await api.fetchLiveFrameUrl(deviceId, 0.75, 75);
      if (lastObjectUrl.current) URL.revokeObjectURL(lastObjectUrl.current);
      lastObjectUrl.current = url;
      setFrameUrl(url);
      setFrameError("");
      setRetryCount(0);
    } catch (err) {
      setFrameError(err instanceof Error ? err.message : "Desktop frame unavailable");
      setRetryCount((c) => c + 1);
    }
  }, [api, deviceId]);

  const startWebrtc = useCallback(async () => {
    setWebrtcStatus("connecting");
    setFrameError("");
    try {
      const iceServers = await api.getWebRtcIceServers();
      const mode = controlArmed && !controlBlockedReason ? "ai_assisted" : "view_only";
      const sess = await api.createWebRtcSession({
        device_id: deviceId,
        mode,
        fps: 30,
        scale: 1.0,
        monitor_index: selectedMonitorRef.current,
        bitrate_kbps: 4500,
      });
      const sessionId = sess.session_id;
      sessionIdRef.current = sessionId;

      const pc = new RTCPeerConnection({ iceServers: iceServers.length ? iceServers : [{ urls: "stun:stun.l.google.com:19302" }] });
      pcRef.current = pc;

      pc.ontrack = (ev) => {
        const stream = ev.streams[0] || new MediaStream([ev.track]);
        if (ev.track.kind === "audio" || stream.getAudioTracks().length > 0) {
          setAudioTrackActive(true);
        }
        if (videoRef.current) {
          const existing = videoRef.current.srcObject as MediaStream | null;
          if (existing && existing !== stream && !existing.getTracks().includes(ev.track)) {
            existing.addTrack(ev.track);
          } else {
            videoRef.current.srcObject = stream;
          }
          void videoRef.current.play().catch(() => undefined);
        }
        setWebrtcStatus("connected");
        setFrameError("");
      };

      pc.ondatachannel = (ev) => {
        if (ev.channel.label === "input") {
          inputDcRef.current = ev.channel;
          ev.channel.onmessage = (msgEv) => {
            try {
              const raw = typeof msgEv.data === "string" ? msgEv.data : "";
              const parsed = JSON.parse(raw) as {
                type?: string;
                text?: string;
                ok?: boolean;
                monitor_index?: number;
                width?: number;
                height?: number;
              };
              if (parsed.type === "clipboard_data" && typeof parsed.text === "string") {
                void navigator.clipboard?.writeText(parsed.text).then(
                  () => onToast("Agent clipboard copied to local clipboard"),
                  () => onToast(`Agent clipboard: ${parsed.text?.slice(0, 120) || "(empty)"}`),
                );
              } else if (parsed.type === "monitor_switched") {
                const idx = parsed.monitor_index ?? selectedMonitorRef.current;
                const dims = parsed.width && parsed.height ? ` (${parsed.width}×${parsed.height})` : "";
                onToast(
                  parsed.ok !== false
                    ? `Live stream switched to Display ${idx}${dims}`
                    : `Monitor switch to Display ${idx} failed`,
                );
              }
            } catch {
              // ignore non-JSON input-channel chatter (pong, etc.)
            }
          };
        }
      };

      pc.onicecandidate = (ev) => {
        if (!ev.candidate || !sessionIdRef.current) return;
        void api.postWebRtcIce(sessionIdRef.current, ev.candidate.toJSON(), "viewer").catch(() => undefined);
      };

      pc.onconnectionstatechange = () => {
        const state = pc.connectionState || "connecting";
        setWebrtcStatus(state);
        if (state === "connected") {
          if (reconnectGraceRef.current) {
            window.clearTimeout(reconnectGraceRef.current);
            reconnectGraceRef.current = null;
          }
          setFrameError("");
          return;
        }
        if (state === "disconnected") {
          setFrameError("WebRTC ICE disconnected — waiting for TURN/ICE recovery…");
          if (!reconnectGraceRef.current) {
            reconnectGraceRef.current = window.setTimeout(() => {
              reconnectGraceRef.current = null;
              if (pcRef.current && pcRef.current.connectionState !== "connected") {
                void (async () => {
                  try {
                    await api.failoverSessionTransport(sessionId, {
                      target_transport: "jpeg",
                      reason: "webrtc_ice_recovery_timeout",
                    });
                  } catch {
                    // Best-effort control plane notification
                  }
                  await stopWebrtc();
                  setTransport("jpeg");
                  setStreaming(true);
                  onToast("WebRTC ICE recovery timed out — switched to JPEG fallback");
                })();
              }
            }, 5000);
          }
          return;
        }
        if (state === "failed") {
          setFrameError("WebRTC failed — falling back to JPEG live view");
          void (async () => {
            try {
              await api.failoverSessionTransport(sessionId, {
                target_transport: "jpeg",
                reason: "webrtc_ice_failed",
              });
            } catch {
              // Best-effort control plane notification
            }
            await stopWebrtc();
            setTransport("jpeg");
            setStreaming(true);
            onToast("WebRTC ICE failed — switched to JPEG fallback");
          })();
        }
      };

      const waitForOffer = async () => {
        const deadline = Date.now() + 45000;
        while (Date.now() < deadline) {
          const live = await api.getWebRtcSession(sessionId);
          if (live.error) throw new Error(live.error);
          const offer = live.offer;
          const sdp = offer?.sdp || (live as { offer_sdp?: string }).offer_sdp;
          if (sdp) {
            return live;
          }
          await new Promise((r) => setTimeout(r, 500));
        }
        throw new Error("Timed out waiting for agent WebRTC offer (is the Windows agent online?)");
      };

      const live = await waitForOffer();
      const offerSdp = live.offer?.sdp || (live as { offer_sdp?: string }).offer_sdp;
      const offerType = live.offer?.type || (live as { offer_type?: string }).offer_type || "offer";
      if (!offerSdp) throw new Error("Agent offer missing SDP");

      await pc.setRemoteDescription({ type: offerType as RTCSdpType, sdp: offerSdp });
      for (const cand of live.agent_candidates || []) {
        if (cand?.candidate) {
          try {
            await pc.addIceCandidate(cand as RTCIceCandidateInit);
          } catch {
            // ignore bad candidates
          }
        }
      }
      seenAgentIce.current = (live.agent_candidates || []).length;

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      await api.postWebRtcAnswer(sessionId, answer.sdp || "", answer.type || "answer");

      pollTimerRef.current = window.setInterval(() => {
        void (async () => {
          if (!sessionIdRef.current || !pcRef.current) return;
          try {
            const snap = await api.getWebRtcSession(sessionIdRef.current);
            const agents = snap.agent_candidates || [];
            for (let i = seenAgentIce.current; i < agents.length; i++) {
              const c = agents[i];
              if (c?.candidate) {
                try {
                  await pcRef.current.addIceCandidate(c as RTCIceCandidateInit);
                } catch {
                  // ignore
                }
              }
            }
            seenAgentIce.current = agents.length;
            if (snap.audio_enabled) {
              setAudioTrackActive(true);
              if (snap.audio_backend) setAudioBackend(snap.audio_backend);
            }
            if (snap.status === "ended" || snap.status === "error") {
              setFrameError(snap.error || `Session ${snap.status}`);
              setStreaming(false);
            }
          } catch {
            // transient
          }
        })();
      }, 2000);
    } catch (err) {
      setFrameError(err instanceof Error ? err.message : "WebRTC start failed");
      setWebrtcStatus("failed");
      setRetryCount((c) => c + 1);
      await stopWebrtc();
      throw err;
    }
  }, [api, controlArmed, controlBlockedReason, deviceId, stopWebrtc, onToast]);

  const stopScreenRelay = useCallback(async () => {
    const ws = relayWsRef.current;
    relayWsRef.current = null;
    relayGotKeyframeRef.current = false;
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore
      }
    }
    const dec = decoderRef.current;
    decoderRef.current = null;
    if (dec) {
      try {
        if (dec.state !== "closed") dec.close();
      } catch {
        // ignore
      }
    }
    const sid = sessionIdRef.current;
    relayStoppingRef.current = true;
    if (relayReconnectTimerRef.current !== null) {
      window.clearTimeout(relayReconnectTimerRef.current);
      relayReconnectTimerRef.current = null;
    }
    relayPendingAcksRef.current = [];
    setRelayCursorCss(null);
    setAudioTrackActive(false);
    setAudioMuted(true);
    setAudioBackend("");
    setLiveVisionStatus("idle");
    setLiveVisionError("");
    if (audioCtxRef.current && audioCtxRef.current.state !== "closed") {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    sessionIdRef.current = null;
    if (sid) {
      try {
        await api.terminateWebRtcSession(sid);
      } catch {
        // already ended
      }
    }
    setRelayStatus("idle");
    setRelayFrames(0);
  }, [api]);

  const startScreenRelay = useCallback(async () => {
    if (!webCodecsSupported()) {
      throw new Error("Browser WebCodecs VideoDecoder is not supported; use WebRTC or JPEG.");
    }
    relayStoppingRef.current = false;
    setRelayStatus("connecting");
    setRelayFrames(0);
    setRelayCursorCss(null);
    setFrameError("");
    relayGotKeyframeRef.current = false;
    relayPendingAcksRef.current = [];
    relayCodecRef.current = "avc1.42e01f";
    try {
      const mode = controlArmed && !controlBlockedReason ? "ai_assisted" : "view_only";
      const sess = await api.createWebRtcSession({
        device_id: deviceId,
        mode,
        transport: "screen_relay",
        fps: 60,
        scale: 1.0,
        monitor_index: selectedMonitorRef.current,
        bitrate_kbps: 4500,
      });
      const sessionId = sess.session_id;
      sessionIdRef.current = sessionId;

      const wsUrl = await api.buildSessionWsUrl(deviceId, sessionId);
      const decoder = new VideoDecoder({
        output: (frame) => {
          const canvas = canvasRef.current;
          if (canvas) {
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
            }
            const ctx = canvas.getContext("2d");
            if (ctx) ctx.drawImage(frame, 0, 0);
          }
          frame.close();
          const ackItem = relayPendingAcksRef.current.shift();
          if (ackItem && relayWsRef.current?.readyState === WebSocket.OPEN) {
            const waitMs = Math.max(0, performance.now() - ackItem.arrivedMs);
            relayWsRef.current.send(encodeNsl1Ack(ackItem.seq, ackItem.gen, waitMs));
          }
          setRelayFrames((n) => n + 1);
          setRelayStatus("streaming");
        },
        error: (err) => {
          relayGotKeyframeRef.current = false;
          relayPendingAcksRef.current = [];
          setFrameError(`WebCodecs decode error: ${err.message}`);
          if (relayWsRef.current?.readyState === WebSocket.OPEN) {
            relayWsRef.current.send(JSON.stringify({ type: "request_keyframe" }));
          }
        },
      });
      decoder.configure({
        codec: relayCodecRef.current,
        optimizeForLatency: true,
      });
      decoderRef.current = decoder;

      let reconnectBackoffMs = 500;
      const openRelaySocket = (targetUrl: string) => {
        if (relayStoppingRef.current) return;
        const ws = new WebSocket(targetUrl);
        ws.binaryType = "arraybuffer";
        relayWsRef.current = ws;

        ws.onopen = () => {
          reconnectBackoffMs = 500;
          setFrameError("");
          setRelayStatus("connected");
          ws.send(JSON.stringify({ type: "request_keyframe" }));
        };

        ws.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            const pkt = decodeNsl1Packet(ev.data);
            if (!pkt) return;
            if (pkt.msgType === NSL1_MSG_VIDEO) {
              const video = decodeNsl1VideoPayload(pkt.payload);
              if (!video) return;
              const dec = decoderRef.current;
              if (!dec || dec.state === "closed") return;

              if (pkt.isKeyframe) {
                const spsCodec = extractH264CodecFromAnnexB(video.annexb);
                if (dec.state !== "configured" || spsCodec !== relayCodecRef.current) {
                  try {
                    dec.configure({ codec: spsCodec, optimizeForLatency: true });
                    relayCodecRef.current = spsCodec;
                  } catch {
                    // Keep existing decoder configuration if profile fallback needed
                  }
                }
                relayGotKeyframeRef.current = true;
              } else if (!relayGotKeyframeRef.current) {
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(encodeNsl1Ack(pkt.seq, pkt.generation, 0));
                }
                return;
              }

              // Shed P-frame buildup if browser tab falls behind (>4 frames queued)
              if (!pkt.isKeyframe && dec.decodeQueueSize > 4) {
                relayGotKeyframeRef.current = false;
                if (ws.readyState === WebSocket.OPEN) {
                  ws.send(encodeNsl1Ack(pkt.seq, pkt.generation, 0));
                  ws.send(JSON.stringify({ type: "request_keyframe" }));
                }
                return;
              }

              if (dec.state === "configured") {
                try {
                  relayPendingAcksRef.current.push({
                    seq: pkt.seq,
                    gen: pkt.generation,
                    arrivedMs: performance.now(),
                  });
                  dec.decode(
                    new EncodedVideoChunk({
                      type: pkt.isKeyframe ? "key" : "delta",
                      timestamp: video.timestampUs,
                      data: video.annexb,
                    }),
                  );
                } catch {
                  relayPendingAcksRef.current.pop();
                  relayGotKeyframeRef.current = false;
                  if (ws.readyState === WebSocket.OPEN) {
                    ws.send(encodeNsl1Ack(pkt.seq, pkt.generation, 0));
                    ws.send(JSON.stringify({ type: "request_keyframe" }));
                  }
                }
              }
              return;
            }
            if (pkt.msgType === NSL1_MSG_CURSOR) {
              const cur = decodeNsl1CursorPayload(pkt.payload);
              if (!cur) return;
              if (cur.defaultCursor) {
                setRelayCursorCss(null);
              } else if (cur.width > 0 && cur.height > 0) {
                const off = document.createElement("canvas");
                off.width = cur.width;
                off.height = cur.height;
                const octx = off.getContext("2d");
                if (octx) {
                  const img = new ImageData(new Uint8ClampedArray(cur.pixels), cur.width, cur.height);
                  octx.putImageData(img, 0, 0);
                  setRelayCursorCss(`url(${off.toDataURL("image/png")}) ${cur.hotX} ${cur.hotY}, auto`);
                }
              }
              return;
            }
            if (pkt.msgType === NSL1_MSG_CLIPBOARD) {
              onToast("Remote desktop clipboard updated");
              return;
            }
            return;
          }
          if (typeof ev.data === "string") {
            try {
              const msg = JSON.parse(ev.data) as {
                type?: string;
                ok?: boolean;
                monitor_index?: number;
                reason?: string;
                detail?: string;
                text?: string;
                active?: boolean;
                backend?: string;
                rate?: number;
                channels?: number;
                pcm_b64?: string;
              };
              if (msg.type === "monitor_switched") {
                relayGotKeyframeRef.current = false;
                onToast(`Screen Relay switched to Display ${msg.monitor_index ?? selectedMonitorRef.current}`);
              } else if (msg.type === "clipboard_updated" && typeof msg.text === "string") {
                setRemoteClipboard(msg.text);
                void navigator.clipboard?.writeText(msg.text).catch(() => undefined);
                onToast(`Remote clipboard synced (${msg.text.length} chars)`);
              } else if (msg.type === "audio_status") {
                setAudioTrackActive(Boolean(msg.active));
                if (msg.backend) setAudioBackend(msg.backend);
              } else if (msg.type === "audio_pcm" && typeof msg.pcm_b64 === "string") {
                setAudioTrackActive(true);
                if (msg.backend) setAudioBackend(msg.backend);
                playRelayAudioPcm(msg.pcm_b64, msg.rate || 24000, msg.channels || 1);
              } else if (msg.type === "control_denied" || msg.type === "input_denied") {
                onToast(`Control denied: ${msg.reason || "view_only"}`);
              } else if (msg.type === "control_revoked") {
                setControlArmed(false);
                onToast("Control taken by another operator — returned to View-Only");
              } else if (msg.type === "session_terminated") {
                relayStoppingRef.current = true;
                setStreaming(false);
                onToast("Screen Relay session terminated");
              }
            } catch {
              // ignore
            }
          }
        };

        ws.onerror = () => {
          if (!relayStoppingRef.current) {
            setFrameError("Screen Relay WebSocket interrupted — reconnecting…");
          }
        };

        ws.onclose = () => {
          if (relayWsRef.current !== ws || relayStoppingRef.current || !sessionIdRef.current) {
            if (relayWsRef.current === ws) setRelayStatus("closed");
            return;
          }
          setRelayStatus("reconnecting");
          relayGotKeyframeRef.current = false;
          const wait = reconnectBackoffMs;
          reconnectBackoffMs = Math.min(8000, reconnectBackoffMs * 2);
          relayReconnectTimerRef.current = window.setTimeout(() => {
            if (relayStoppingRef.current || !sessionIdRef.current) return;
            void api
              .buildSessionWsUrl(deviceId, sessionIdRef.current)
              .then((freshUrl) => openRelaySocket(freshUrl))
              .catch(() => openRelaySocket(targetUrl));
          }, wait);
        };
      };

      openRelaySocket(wsUrl);
    } catch (err) {
      setFrameError(err instanceof Error ? err.message : "Screen Relay start failed");
      setRelayStatus("failed");
      await stopScreenRelay();
      throw err;
    }
  }, [api, controlArmed, controlBlockedReason, deviceId, onToast, playRelayAudioPcm, stopScreenRelay]);

  useEffect(() => {
    if (!streaming || activeTransport !== "screen_relay" || (liveVisionStatus !== "starting" && liveVisionStatus !== "streaming")) {
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid) return;
    const poll = window.setInterval(() => {
      void api
        .getLiveVision(sid)
        .then((st) => {
          setLiveVisionStatus(st.status || "idle");
          if (typeof st.last_text === "string") setLiveVisionText(st.last_text);
          if (typeof st.last_error === "string") setLiveVisionError(st.last_error);
        })
        .catch(() => undefined);
    }, 2500);
    return () => window.clearInterval(poll);
  }, [api, streaming, activeTransport, liveVisionStatus]);

  useEffect(() => {
    return () => {
      if (lastObjectUrl.current) URL.revokeObjectURL(lastObjectUrl.current);
      void stopWebrtc();
      void stopScreenRelay();
    };
  }, [stopWebrtc, stopScreenRelay]);

  useEffect(() => {
    if (!streaming) {
      void stopWebrtc();
      void stopScreenRelay();
      return;
    }

    let cancelled = false;
    if (activeTransport === "jpeg") {
      void pullFrame();
      const timer = window.setInterval(() => {
        void pullFrame();
      }, 1200);
      return () => {
        cancelled = true;
        window.clearInterval(timer);
      };
    }

    if (activeTransport === "screen_relay") {
      void startScreenRelay().catch((err) => {
        if (!cancelled) {
          onToast(err instanceof Error ? err.message : "Screen Relay failed — falling back to JPEG");
          setTransport("jpeg");
        }
      });
      return () => {
        cancelled = true;
        void stopScreenRelay();
      };
    }

    void startWebrtc().catch((err) => {
      if (!cancelled) {
        if (screenRelayAvailable) {
          onToast("WebRTC unavailable — auto-failing over to Screen Relay (WebCodecs)");
          setTransport("screen_relay");
        } else {
          onToast(err instanceof Error ? err.message : "WebRTC failed — falling back to JPEG");
          setTransport("jpeg");
        }
      }
    });
    return () => {
      cancelled = true;
      void stopWebrtc();
    };
  }, [streaming, activeTransport, screenRelayAvailable, pullFrame, startWebrtc, stopWebrtc, startScreenRelay, stopScreenRelay, onToast]);

  useEffect(() => {
    if (!streaming || (activeTransport !== "webrtc" && activeTransport !== "screen_relay") || !sessionIdRef.current) return;
    const mode = controlArmed && !controlBlockedReason ? "ai_assisted" : "view_only";
    void api.setWebRtcSessionMode(sessionIdRef.current, mode).catch(() => undefined);
    if (activeTransport === "screen_relay" && mode !== "view_only" && relayWsRef.current?.readyState === WebSocket.OPEN) {
      relayWsRef.current.send(JSON.stringify({ type: "claim_control" }));
    }
  }, [api, controlArmed, controlBlockedReason, streaming, activeTransport]);

  async function dispatchClick(nx: number, ny: number, button: "left" | "right") {
    if (!controlArmed || controlBlockedReason) return;
    const activeMon = monitorsForDeviceId === deviceId && monitorLoadState === "ready"
      ? monitors[selectedMonitor]
      : undefined;
    if (activeTransport === "screen_relay" && relayWsRef.current?.readyState === WebSocket.OPEN) {
      const seq = relaySeqRef.current++;
      relayWsRef.current.send(encodeNsl1Click(nx, ny, button, seq));
      onToast(`Click via Screen Relay nsl1 (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)`);
      return;
    }
    const dc = inputDcRef.current;
    if (activeTransport === "webrtc" && dc && dc.readyState === "open") {
      dc.send(
        JSON.stringify({
          type: "click",
          action: "click",
          x: nx,
          y: ny,
          button,
        }),
      );
      onToast(`Click via WebRTC (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)`);
      return;
    }
    await api.sendDesktopInput(deviceId, {
      action: button === "right" ? "right_click" : "click",
      x: nx,
      y: ny,
      normalized: true,
      screen_width: activeMon?.width ?? 1920,
      screen_height: activeMon?.height ?? 1080,
    });
    onToast(`Click dispatched (${Math.round(nx * 100)}%, ${Math.round(ny * 100)}%)`);
    if (activeTransport === "jpeg") {
      window.setTimeout(() => void pullFrame(), 300);
    }
  }

  function computeModifierMask(e: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }): number {
    return (e.ctrlKey ? 1 : 0) | (e.shiftKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
  }

  function normalizedCanvasCoords(e: { currentTarget: HTMLElement; clientX: number; clientY: number }): [number, number] {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return [nx, ny];
  }

  function handleRelayCanvasPointerDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!controlArmed || controlBlockedReason) return;
    e.currentTarget.focus();
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore synthetic pointer events
    }
    const ws = relayWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const [nx, ny] = normalizedCanvasCoords(e);
    const btn: "left" | "middle" | "right" = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    const mods = computeModifierMask(e);
    ws.send(encodeNsl1PointerMove(nx, ny, e.buttons & 0x1f, mods));
    ws.send(encodeNsl1MouseButton(nx, ny, btn, true, e.buttons & 0x1f, mods));
  }

  function handleRelayCanvasPointerMove(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!controlArmed || controlBlockedReason) return;
    const now = performance.now();
    if (now - lastPointerMoveMsRef.current < 16) return;
    lastPointerMoveMsRef.current = now;
    const ws = relayWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const [nx, ny] = normalizedCanvasCoords(e);
    ws.send(encodeNsl1PointerMove(nx, ny, e.buttons & 0x1f, computeModifierMask(e)));
  }

  function handleRelayCanvasPointerUp(e: React.PointerEvent<HTMLCanvasElement>) {
    if (!controlArmed || controlBlockedReason) return;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }
    const ws = relayWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const [nx, ny] = normalizedCanvasCoords(e);
    const btn: "left" | "middle" | "right" = e.button === 2 ? "right" : e.button === 1 ? "middle" : "left";
    ws.send(encodeNsl1MouseButton(nx, ny, btn, false, e.buttons & 0x1f, computeModifierMask(e)));
  }

  function handleRelayCanvasWheel(e: React.WheelEvent<HTMLCanvasElement>) {
    if (!controlArmed || controlBlockedReason) return;
    const ws = relayWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    e.preventDefault();
    const [nx, ny] = normalizedCanvasCoords(e);
    const horiz = Math.abs(e.deltaX) > Math.abs(e.deltaY);
    ws.send(encodeNsl1Wheel(nx, ny, horiz ? e.deltaX : e.deltaY, horiz ? "horizontal" : "vertical"));
  }

  function handleRelayCanvasKey(e: React.KeyboardEvent<HTMLCanvasElement>, down: boolean) {
    if (!controlArmed || controlBlockedReason) return;
    const ws = relayWsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    if (down && e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
      ws.send(encodeNsl1ReleaseAll());
      setControlArmed(false);
      return;
    }
    const hid = domCodeToHidUsage(e.code);
    if (hid !== null) {
      e.preventDefault();
      e.stopPropagation();
      ws.send(encodeNsl1Key(hid, down, computeModifierMask(e)));
    }
  }

  async function handleImageClick(e: React.MouseEvent<HTMLImageElement | HTMLVideoElement | HTMLCanvasElement>) {
    if (!controlArmed || controlBlockedReason) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
    try {
      await dispatchClick(nx, ny, e.button === 2 ? "right" : "left");
    } catch (err) {
      onToast(err instanceof Error ? err.message : "Input rejected by policy");
    }
  }

  const currentMonitorLoadState = monitorsForDeviceId === deviceId ? monitorLoadState : "loading";
  const currentMonitors = currentMonitorLoadState === "ready" ? monitors : [];
  const activeMonitor = currentMonitors[selectedMonitor] ?? null;

  const refreshA11ySnapshot = useCallback(async () => {
    if (isOffline) return;
    setA11yLoading(true);
    setA11yError("");
    try {
      const snap = await api.getDesktopA11ySnapshot(deviceId, {
        interactive_only: a11yInteractiveOnly,
        compact: true,
        max_elements: 150,
        session_id: `ui_${deviceId}`,
      });
      setA11ySnap(snap);
      if (!snap.ok) {
        setA11yError(snap.error_detail?.message || snap.error || "Accessibility snapshot returned an error");
      }
      setSelectedNode((prev) => {
        if (!prev) return null;
        return (snap.elements || []).find((el) => el.ref === prev.ref) || null;
      });
    } catch (err) {
      setA11yError(err instanceof Error ? err.message : "Failed to inspect accessibility tree");
    } finally {
      setA11yLoading(false);
    }
  }, [api, deviceId, a11yInteractiveOnly, isOffline]);

  const executeA11yAction = useCallback(
    async (node: A11yElementNode, action: string, extra?: { text?: string }) => {
      if (!controlArmed || controlBlockedReason) {
        onToast("Arm interactive control first — View-Only mode blocks @ref actions");
        return;
      }
      setA11yBusy(true);
      try {
        const res = await api.actDesktopA11y(deviceId, {
          ref: node.ref,
          action,
          text: extra?.text,
          headed: a11yHeaded,
          fallback_to_visual: true,
          fallback_text: node.name || undefined,
          session_id: a11ySnap?.session_id || `ui_${deviceId}`,
        });
        if (res.ok) {
          onToast(
            `${a11yHeaded ? "Headed" : "Headless"} ${action} on ${node.ref} (${node.name || node.role})`,
          );
          if (action === "fill") setA11yFillText("");
          if (transport === "jpeg") {
            window.setTimeout(() => void pullFrame(), 350);
          }
          window.setTimeout(() => void refreshA11ySnapshot(), 400);
        } else {
          const errObj = res.error_detail as { message?: string; recovery?: string } | undefined;
          onToast(errObj?.message || String(res.error || "Action failed"));
        }
      } catch (err) {
        onToast(err instanceof Error ? err.message : "Accessibility action denied");
      } finally {
        setA11yBusy(false);
      }
    },
    [api, controlArmed, controlBlockedReason, deviceId, a11yHeaded, a11ySnap, transport, pullFrame, refreshA11ySnapshot, onToast],
  );

  const filteredA11yElements = useMemo(() => {
    const items = a11ySnap?.elements || [];
    const q = a11yQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (el) =>
        (el.ref || "").toLowerCase().includes(q) ||
        (el.role || "").toLowerCase().includes(q) ||
        (el.name || "").toLowerCase().includes(q),
    );
  }, [a11ySnap, a11yQuery]);

  const activeHighlightNode = hoveredNode || selectedNode;
  const highlightBoxStyle = useMemo<React.CSSProperties | null>(() => {
    const b = activeHighlightNode?.bounds;
    if (!b || b.width <= 0 || b.height <= 0) return null;
    const screenW = a11ySnap?.screen?.width || a11ySnap?.screen_width || activeMonitor?.width || 1920;
    const screenH = a11ySnap?.screen?.height || a11ySnap?.screen_height || activeMonitor?.height || 1080;
    if (screenW <= 0 || screenH <= 0) return null;
    const leftPct = Math.max(0, Math.min(100, (b.x / screenW) * 100));
    const topPct = Math.max(0, Math.min(100, (b.y / screenH) * 100));
    const widthPct = Math.max(0.5, Math.min(100 - leftPct, (b.width / screenW) * 100));
    const heightPct = Math.max(0.5, Math.min(100 - topPct, (b.height / screenH) * 100));
    return {
      position: "absolute",
      left: `${leftPct}%`,
      top: `${topPct}%`,
      width: `${widthPct}%`,
      height: `${heightPct}%`,
      border: "2px solid var(--accent)",
      background: "var(--accent-ring)",
      boxShadow: "none",
      borderRadius: 4,
      pointerEvents: "none",
      zIndex: 6,
    };
  }, [activeHighlightNode, a11ySnap, activeMonitor]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener("fullscreenchange", onFsChange);
    return () => document.removeEventListener("fullscreenchange", onFsChange);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (stageContainerRef.current?.requestFullscreen) {
        await stageContainerRef.current.requestFullscreen();
      }
    } catch {
      onToast("Fullscreen mode is unavailable in this browser context");
    }
  }, [onToast]);

  const transportLabel =
    activeTransport === "screen_relay"
      ? "Screen Relay · WebCodecs"
      : activeTransport === "webrtc"
        ? "WebRTC · H.264"
        : "JPEG · Live Poll";

  return (
    <div className="anim-enter" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div>
          <h1 className="page-title">
            Live Desktop Studio
          </h1>
          <p className="page-sub">
            Policy-gated live desktop console — Screen Relay WebCodecs, WebRTC H.264, or JPEG with optional Gemini Live Vision.
          </p>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <StatusBadge
            status={
              isOffline
                ? "err"
                : streaming && frameError
                  ? "warn"
                  : streaming
                    ? "ok"
                    : "muted"
            }
            label={
              isOffline
                ? "Device Offline"
                : streaming && frameError
                  ? `Degraded · Retrying (${retryCount})`
                  : streaming
                    ? activeTransport === "webrtc"
                      ? `WebRTC · ${webrtcStatus}${transport === "auto" ? " (Auto)" : ""}`
                      : activeTransport === "screen_relay"
                        ? `Screen Relay · ${relayStatus}${relayFrames > 0 ? ` (${relayFrames}f)` : ""}${transport === "auto" ? " (Auto)" : ""}`
                        : `Connected · JPEG Live${transport === "auto" ? " (Auto)" : ""}`
                    : "Feed Idle"
            }
          />
          <StatusBadge
            status={controlArmed ? "warn" : controlBlockedReason ? "err" : "muted"}
            label={
              controlArmed
                ? "Interactive Control Armed"
                : controlBlockedReason
                  ? "View-Only (Policy / Offline)"
                  : "View-Only (Input Disabled)"
            }
          />
          <Button
            variant={streaming ? "danger" : "primary"}
            disabled={isOffline}
            onClick={() => {
              setRetryCount(0);
              setStreaming((s) => !s);
            }}
          >
            {streaming ? <Pause size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            <span>{streaming ? "Pause Stream" : "Start Live View"}</span>
          </Button>
          <Button
            size="icon"
            aria-label="Capture single frame"
            title="Capture single JPEG frame"
            disabled={isOffline || transport === "webrtc"}
            onClick={() => void pullFrame()}
          >
            <RefreshCw size={14} aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* The armed-takeover banner is always visible while a device is
          selected, so "am I driving someone's desktop?" is answerable at a
          glance — before the operator clicks, not after. */}
      {selectedDevice && (
        <ArmedBanner
          armed={controlArmed}
          deviceName={selectedDevice.name}
          onArm={() => {
            if (controlBlockedReason) {
              onToast(controlBlockedReason);
              return;
            }
            setControlArmed(true);
          }}
          onDisarm={() => setControlArmed(false)}
        />
      )}

      {!selectedDevice && (
        <SessionStatePanel
          phase="selecting"
          onSelectDevice={() => onToast("Pick a device above to start a desktop session")}
          onStart={() => onToast("Pick a device first")}
        />
      )}

      {selectedDevice && controlBlockedReason && !authorizationCheckPending && (
        <SessionStatePanel
          phase={isOffline ? "unreachable" : "denied"}
          reason={controlBlockedReason}
          policyRule={effectiveDesktopEnabled === false ? "desktop_enabled" : undefined}
          deviceName={selectedDevice.name}
          onRetry={authorizationCheckFailed ? retryAuthorizationCheck : () => onToast("Pick another device, or enable live desktop in Security & Policy")}
          onReconnect={() => onToast("Waiting for the agent on this device to come back online")}
        />
      )}

      {streaming && (activeTransport === "webrtc" || activeTransport === "screen_relay") && audioTrackActive && (
        <div
          role="status"
          style={{
            padding: "9px 14px",
            borderRadius: 10,
            border: audioMuted
              ? "1px solid rgba(245, 158, 11, 0.4)"
              : "1px solid rgba(16, 185, 129, 0.45)",
            background: audioMuted
              ? "rgba(245, 158, 11, 0.08)"
              : "rgba(16, 185, 129, 0.1)",
            fontSize: 12,
            display: "flex",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
          }}
        >
          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {audioMuted ? <VolumeX size={15} /> : <Volume2 size={15} />}
            <span>
              <strong>Desktop Audio Capture Active{audioBackend ? ` (${audioBackend})` : ""}:</strong>{" "}
              {audioMuted
                ? "Audio loopback track is attached and muted by default for privacy. Click Unmute to listen with explicit consent."
                : "Live remote desktop audio playback is active."}
            </span>
          </span>
          <Button
            size="sm"
            variant={audioMuted ? "primary" : "ghost"}
            onClick={() => {
              const nextMuted = !audioMuted;
              setAudioMuted(nextMuted);
              if (videoRef.current) {
                videoRef.current.muted = nextMuted;
                if (!nextMuted) void videoRef.current.play().catch(() => undefined);
              }
              onToast(nextMuted ? "Remote desktop audio muted" : "Remote desktop audio unmuted");
            }}
          >
            {audioMuted ? <Volume2 size={13} /> : <VolumeX size={13} />}
            <span>{audioMuted ? "Unmute Desktop Audio" : "Mute Audio"}</span>
          </Button>
        </div>
      )}

      {controlBlockedReason && (
        <StateBanner
          kind={isOffline ? "offline" : authorizationCheckFailed || authorizationCheckPending ? "degraded" : "denied"}
          title={
            isOffline
              ? "Target workstation offline"
              : authorizationCheckPending
                ? "Checking desktop authorization"
                : authorizationCheckFailed
                  ? "Authorization check failed"
                  : "Interactive control restricted by policy"
          }
          detail={controlBlockedReason}
          action={authorizationCheckFailed ? (
            <Button size="sm" onClick={retryAuthorizationCheck}>Retry authorization check</Button>
          ) : undefined}
        />
      )}

      {streaming && frameError && (
        <StateBanner
          kind="degraded"
          title={`Stream interrupted (attempt ${retryCount})`}
          detail={`${frameError}. ${transport === "jpeg" ? "Automatic JPEG retry is running every 1.2s." : "Check agent WebRTC / TURN."}`}
          action={
            <Button
              size="sm"
              onClick={() => {
                setFrameError("");
                setRetryCount(0);
                if (transport === "jpeg") void pullFrame();
                else {
                  setStreaming(false);
                  window.setTimeout(() => setStreaming(true), 50);
                }
              }}
            >
              Reconnect Now
            </Button>
          }
        />
      )}

      <SurfaceCard
        style={{
          padding: 14,
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 12,
        }}
      >
        <div className="desktop-toolbar-group">
          <div style={{ display: "flex", alignItems: "center", gap: 6, flex: "1 1 190px", minWidth: 0, maxWidth: 245 }}>
            <Monitor size={14} aria-hidden="true" style={{ color: "var(--text-muted)", flexShrink: 0 }} />
            <select
              aria-label="Target desktop device"
              className="field mono desktop-toolbar-select"
              value={deviceId}
              onChange={(e) => {
                setControlArmed(false);
                setStreaming(false);
                setFrameError("");
                setDeviceId(e.target.value);
              }}
            >
              <option value="local">local (Host Desktop)</option>
              {devices.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name} ({d.os || "node"} · {d.revoked ? "revoked" : d.status})
                </option>
              ))}
            </select>
          </div>

          {currentMonitorLoadState === "ready" && currentMonitors.length > 0 ? (
            <select
              aria-label="Target monitor"
              className="field mono desktop-toolbar-select"
              value={selectedMonitor}
              onChange={(e) => {
                const nextIdx = Number(e.target.value);
                setSelectedMonitor(nextIdx);
                const dc = inputDcRef.current;
                if (streaming && activeTransport === "webrtc" && dc && dc.readyState === "open") {
                  dc.send(
                    JSON.stringify({
                      type: "switch_monitor",
                      action: "switch_monitor",
                      monitor_index: nextIdx,
                    }),
                  );
                } else if (
                  streaming &&
                  activeTransport === "screen_relay" &&
                  relayWsRef.current?.readyState === WebSocket.OPEN
                ) {
                  relayWsRef.current.send(
                    JSON.stringify({
                      type: "switch_monitor",
                      monitor_index: nextIdx,
                    }),
                  );
                }
              }}
            >
              {currentMonitors.map((m) => (
                <option key={m.index} value={m.index}>
                  Display {m.index}: {m.name} ({m.width}×{m.height})
                </option>
              ))}
            </select>
          ) : currentMonitorLoadState === "loading" ? (
            <span role="status" className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
              Loading display metadata…
            </span>
          ) : currentMonitorLoadState === "error" ? (
            <span role="alert" className="mono" style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
              Display metadata failed{monitorLoadError ? `: ${monitorLoadError}` : "."}
              <Button size="sm" variant="ghost" onClick={() => void loadMonitors(deviceId)}>Retry</Button>
            </span>
          ) : (
            <span role="status" className="mono" style={{ fontSize: 12, color: "var(--text-muted)" }}>
              No display metadata reported
            </span>
          )}

          <select
            aria-label="Stream transport"
            className="field mono desktop-toolbar-select"
            value={transport}
            disabled={streaming}
            onChange={(e) => setTransport(e.target.value as TransportMode)}
            title="Unified Auto negotiation (WebCodecs / WebRTC / JPEG), or force a specific transport"
          >
            <option value="auto">Auto (Unified Transport)</option>
            <option value="screen_relay" disabled={!screenRelayAvailable}>
              Screen Relay · WebCodecs
            </option>
            <option value="webrtc" disabled={!webrtcAvailable}>
              WebRTC · H.264 P2P
            </option>
            <option value="jpeg">JPEG · ~1.2s</option>
          </select>

          {activeMonitor && (
            <span className="mono tnum" style={{ fontSize: 12, color: "var(--text-secondary)", whiteSpace: "nowrap" }}>
              {activeMonitor.width}×{activeMonitor.height}
            </span>
          )}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Chip
            active={inspectorOpen}
            aria-pressed={inspectorOpen}
            onClick={() => {
              const next = !inspectorOpen;
              setInspectorOpen(next);
              if (next && !a11ySnap && !isOffline) {
                void refreshA11ySnapshot();
              }
            }}
          >
            <Layers size={13} aria-hidden="true" />
            <span>A11y Tree{a11ySnap?.ref_count ? ` (${a11ySnap.ref_count})` : ""}</span>
          </Chip>
          <Chip
            active={controlArmed}
            disabled={Boolean(controlBlockedReason)}
            aria-pressed={controlArmed}
            onClick={() => {
              if (controlBlockedReason) return;
              setControlArmed((v) => !v);
              onToast(!controlArmed ? "Interactive control armed (press Escape to disarm)" : "Returned to View-Only mode");
            }}
          >
            {controlArmed ? <MousePointerClick size={13} aria-hidden="true" /> : <Eye size={13} aria-hidden="true" />}
            <span>
              {controlArmed
                ? "Control Armed (Esc to Disarm)"
                : controlBlockedReason
                  ? "Control Locked"
                  : "View Only · Arm Control"}
            </span>
          </Chip>
        </div>
      </SurfaceCard>

      <div className={`desktop-stage-grid ${inspectorOpen ? "with-inspector" : ""}`}>
        <div
          ref={stageContainerRef}
          className={`surface desktop-viewport-card ${controlArmed ? "armed" : ""}`}
        >
          <div className="desktop-viewport-hud">
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <span className="mono" style={{ fontWeight: 500, color: "var(--text-primary)" }}>
                {selectedDevice?.name || deviceId}
              </span>
              <span style={{ opacity: 0.4 }} aria-hidden="true">/</span>
              <span className="mono" style={{ color: "var(--text-muted)" }}>
                {transportLabel}
              </span>
              {activeTransport === "screen_relay" && streaming && relayFrames > 0 && (
                <span className="mono tnum" style={{ color: "var(--accent)" }}>
                  · {relayFrames} frames
                </span>
              )}
              {activeMonitor && (
                <span className="mono tnum" style={{ color: "var(--text-muted)" }}>
                  · {activeMonitor.width}×{activeMonitor.height}
                </span>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span
                className="tag-pill"
                style={{
                  color: controlArmed ? "var(--warn)" : "var(--text-secondary)",
                  borderColor: controlArmed ? "rgba(224, 163, 60, 0.45)" : "var(--border-hair)",
                }}
              >
                <span className={`lamp ${controlArmed ? "lamp-warn" : ""}`} aria-hidden="true" />
                {controlArmed ? "Armed — Esc to disarm" : "View only"}
              </span>
              <Button
                size="icon"
                variant="ghost"
                aria-label={isFullscreen ? "Exit fullscreen" : "Enter fullscreen"}
                title={isFullscreen ? "Exit fullscreen" : "Fullscreen viewport"}
                onClick={() => void toggleFullscreen()}
                style={{ color: "var(--text-secondary)" }}
              >
                {isFullscreen ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
              </Button>
            </div>
          </div>

          <div className="desktop-viewport-body">
          {activeTransport === "screen_relay" && streaming ? (
            <div style={{ position: "relative", display: "inline-block", maxWidth: "100%" }}>
              <canvas
                ref={canvasRef}
                className="desktop-canvas"
                tabIndex={controlArmed && !controlBlockedReason ? 0 : -1}
                aria-label={`Live Screen Relay WebCodecs desktop for ${selectedDevice?.name || deviceId}`}
                onPointerDown={handleRelayCanvasPointerDown}
                onPointerMove={handleRelayCanvasPointerMove}
                onPointerUp={handleRelayCanvasPointerUp}
                onWheel={handleRelayCanvasWheel}
                onKeyDown={(e) => handleRelayCanvasKey(e, true)}
                onKeyUp={(e) => handleRelayCanvasKey(e, false)}
                onBlur={() => {
                  if (relayWsRef.current?.readyState === WebSocket.OPEN) {
                    relayWsRef.current.send(encodeNsl1ReleaseAll());
                  }
                }}
                onContextMenu={(e) => {
                  if (controlArmed && !controlBlockedReason) {
                    e.preventDefault();
                  }
                }}
                style={{
                  width: "100%",
                  maxHeight: isFullscreen ? "calc(100vh - 44px)" : "68vh",
                  objectFit: "contain",
                  cursor: controlArmed ? relayCursorCss || "crosshair" : "default",
                  display: "block",
                  background: "#000",
                  touchAction: controlArmed ? "none" : "auto",
                }}
              />
              {highlightBoxStyle && activeHighlightNode && (
                <div style={highlightBoxStyle}>
                  <span
                    className="mono"
                    style={{
                      position: "absolute",
                      top: -20,
                      left: 0,
                      background: "var(--accent)",
                      color: "#fff",
                      fontSize: 11,
                      padding: "1px 6px",
                      borderRadius: 4,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {activeHighlightNode.ref} · {activeHighlightNode.role}
                  </span>
                </div>
              )}
            </div>
          ) : activeTransport === "webrtc" && streaming ? (
            <div style={{ position: "relative", display: "inline-block", maxWidth: "100%" }}>
              <video
                ref={videoRef}
                autoPlay
                playsInline
                muted={audioMuted}
                aria-label={`Live WebRTC desktop for ${selectedDevice?.name || deviceId}`}
                onClick={(e) => void handleImageClick(e)}
                onContextMenu={(e) => {
                  if (controlArmed && !controlBlockedReason) {
                    e.preventDefault();
                    void handleImageClick(e);
                  }
                }}
                style={{
                  width: "100%",
                  maxHeight: "68vh",
                  objectFit: "contain",
                  cursor: controlArmed ? "crosshair" : "default",
                  display: "block",
                  background: "#000",
                }}
              />
              {highlightBoxStyle && activeHighlightNode && (
                <div style={highlightBoxStyle}>
                  <span
                    className="mono"
                    style={{
                      position: "absolute",
                      top: -20,
                      left: 0,
                      background: "var(--accent)",
                      color: "#fff",
                      fontSize: 11,
                      padding: "1px 6px",
                      borderRadius: 4,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {activeHighlightNode.ref} · {activeHighlightNode.role}
                  </span>
                </div>
              )}
            </div>
          ) : frameUrl ? (
            <div style={{ position: "relative", display: "inline-block", maxWidth: "100%" }}>
              <img
                src={frameUrl}
                alt={`Live remote desktop frame for ${selectedDevice?.name || deviceId}`}
                onClick={(e) => void handleImageClick(e)}
                onContextMenu={(e) => {
                  if (controlArmed && !controlBlockedReason) {
                    e.preventDefault();
                    void handleImageClick(e);
                  }
                }}
                style={{
                  width: "100%",
                  maxHeight: "68vh",
                  objectFit: "contain",
                  cursor: controlArmed ? "crosshair" : "default",
                  display: "block",
                }}
              />
              {highlightBoxStyle && activeHighlightNode && (
                <div style={highlightBoxStyle}>
                  <span
                    className="mono"
                    style={{
                      position: "absolute",
                      top: -20,
                      left: 0,
                      background: "var(--accent)",
                      color: "#fff",
                      fontSize: 11,
                      padding: "1px 6px",
                      borderRadius: 4,
                      whiteSpace: "nowrap",
                    }}
                  >
                    {activeHighlightNode.ref} · {activeHighlightNode.role}
                  </span>
                </div>
              )}
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: 36, color: "var(--text-muted)", maxWidth: 460 }}>
              <Monitor size={32} aria-hidden="true" style={{ opacity: 0.65, marginBottom: 12, color: "var(--text-secondary)" }} />
              <div style={{ fontSize: 14, fontWeight: 500, color: "var(--text-primary)", marginBottom: 6 }}>
                {frameError ? "Desktop Feed Unavailable" : "Ready for Live Desktop Inspection"}
              </div>
              <div style={{ fontSize: 13, lineHeight: 1.55, marginBottom: 16 }}>
                {frameError ||
                  `Auto transport will negotiate ${transportLabel} on ${selectedDevice?.name || deviceId}. Sessions start strictly View-Only until you arm control.`}
              </div>
              {!streaming && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
                  <Button
                    variant="primary"
                    disabled={isOffline}
                    onClick={() => {
                      setRetryCount(0);
                      setStreaming(true);
                    }}
                  >
                    <Play size={13} aria-hidden="true" />
                    <span>Start Live View</span>
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={isOffline || transport === "webrtc"}
                    onClick={() => void pullFrame()}
                    style={{ color: "var(--text-primary)" }}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    <span>Snapshot</span>
                  </Button>
                </div>
              )}
              {transport === "webrtc" && (
                <div style={{ marginTop: 12, fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
                  <Wifi size={12} aria-hidden="true" /> WebRTC status: {webrtcStatus}
                </div>
              )}
            </div>
          )}
          </div>
        </div>

        {inspectorOpen && (
          <SurfaceCard
            style={{
              padding: 12,
              display: "flex",
              flexDirection: "column",
              gap: 10,
              maxHeight: "68vh",
              minHeight: 380,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Layers size={14} style={{ color: "var(--text-muted)" }} />
                <strong style={{ fontSize: 13 }}>Live A11y Tree</strong>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 4,
                    fontSize: 11,
                    color: "var(--text-secondary)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={a11yInteractiveOnly}
                    onChange={(e) => setA11yInteractiveOnly(e.target.checked)}
                  />
                  Interactive
                </label>
                <Button
                  size="sm"
                  disabled={isOffline || a11yLoading}
                  onClick={() => void refreshA11ySnapshot()}
                >
                  <RefreshCw size={12} />
                  <span>{a11yLoading ? "Scanning…" : "Inspect"}</span>
                </Button>
              </div>
            </div>

            <div style={{ position: "relative" }}>
              <Search
                size={13}
                style={{
                  position: "absolute",
                  left: 9,
                  top: "50%",
                  transform: "translateY(-50%)",
                  color: "var(--text-muted)",
                }}
              />
              <input
                type="text"
                aria-label="Filter accessibility elements"
                className="field"
                style={{ width: "100%", paddingLeft: 28, fontSize: 12 }}
                placeholder="Filter by @ref, role, or name"
                value={a11yQuery}
                onChange={(e) => setA11yQuery(e.target.value)}
              />
            </div>

            {a11ySnap && (
              <div
                className="mono"
                style={{
                  fontSize: 11,
                  color: "var(--text-muted)",
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 6,
                }}
              >
                <span>
                  {a11ySnap.backend || "native"} · {a11ySnap.platform_adapter || "os"}
                </span>
                <span>
                  {filteredA11yElements.length}/{a11ySnap.elements?.length ?? 0} refs
                </span>
              </div>
            )}

            {a11yError && (
              <div
                role="alert"
                style={{
                  fontSize: 12,
                  color: "var(--err)",
                  background: "rgba(239, 68, 68, 0.08)",
                  border: "1px solid rgba(239, 68, 68, 0.3)",
                  borderRadius: 6,
                  padding: "6px 8px",
                }}
              >
                {a11yError}
              </div>
            )}

            <div
              style={{
                flex: 1,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: 4,
                minHeight: 120,
              }}
            >
              {filteredA11yElements.length === 0 ? (
                <div style={{ textAlign: "center", padding: "24px 8px", fontSize: 12, color: "var(--text-muted)" }}>
                  {a11ySnap
                    ? "No matching accessibility elements."
                    : "Click Inspect to capture the live @ref accessibility hierarchy."}
                </div>
              ) : (
                filteredA11yElements.map((node) => {
                  const isSel = selectedNode?.ref === node.ref;
                  const isRedacted = Boolean(node.redacted || node.value === "[REDACTED]");
                  return (
                    <button
                      key={node.ref}
                      type="button"
                      aria-pressed={isSel}
                      className={`desktop-a11y-item ${isSel ? "selected" : ""}`}
                      onMouseEnter={() => setHoveredNode(node)}
                      onMouseLeave={() => setHoveredNode((cur) => (cur?.ref === node.ref ? null : cur))}
                      onFocus={() => setHoveredNode(node)}
                      onClick={() => setSelectedNode(node)}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <span className="mono" style={{ fontSize: 11, color: "var(--accent)", fontWeight: 500 }}>
                          {node.ref}
                        </span>
                        <span
                          className="mono"
                          style={{
                            fontSize: 11,
                            color: "var(--text-muted)",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                          }}
                        >
                          {isRedacted && <Lock size={10} />}
                          {node.role}
                        </span>
                      </div>
                      <div
                        style={{
                          fontSize: 12,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {node.name || "(unnamed)"}
                      </div>
                      {node.bounds && node.bounds.width > 0 && (
                        <div className="mono" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                          {node.bounds.x},{node.bounds.y} · {node.bounds.width}×{node.bounds.height}
                        </div>
                      )}
                    </button>
                  );
                })
              )}
            </div>

            {selectedNode && (
              <div
                style={{
                  borderTop: "1px solid var(--border-subtle, rgba(148,163,184,0.2))",
                  paddingTop: 8,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                  <span className="mono" style={{ fontSize: 11, color: "var(--accent)" }}>
                    <Crosshair size={11} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                    {selectedNode.ref} ({selectedNode.role})
                  </span>
                  <label
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 4,
                      fontSize: 11,
                      color: "var(--text-secondary)",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={a11yHeaded}
                      onChange={(e) => setA11yHeaded(e.target.checked)}
                    />
                    Headed
                  </label>
                </div>

                {!controlArmed || controlBlockedReason ? (
                  <div style={{ fontSize: 11, color: "var(--text-muted)", display: "flex", alignItems: "center", gap: 5 }}>
                    <Lock size={11} />
                    <span>Arm Control above to run headless @ref actions.</span>
                  </div>
                ) : (
                  <>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {(["click", "focus", "double_click", "check", "expand"] as const).map((act) => (
                        <Button
                          key={act}
                          size="sm"
                          variant={act === "click" ? "primary" : "ghost"}
                          disabled={a11yBusy}
                          onClick={() => void executeA11yAction(selectedNode, act)}
                        >
                          {act.replace("_", " ")}
                        </Button>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: 5 }}>
                      <input
                        type="text"
                        aria-label="Fill value for selected element"
                        className="field"
                        style={{ flex: 1, fontSize: 12 }}
                        placeholder="Fill text into @ref…"
                        value={a11yFillText}
                        onChange={(e) => setA11yFillText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !a11yBusy && a11yFillText) {
                            e.preventDefault();
                            void executeA11yAction(selectedNode, "fill", { text: a11yFillText });
                          }
                        }}
                      />
                      <Button
                        size="sm"
                        disabled={a11yBusy || !a11yFillText}
                        onClick={() => void executeA11yAction(selectedNode, "fill", { text: a11yFillText })}
                      >
                        Fill
                      </Button>
                    </div>
                  </>
                )}
              </div>
            )}
          </SurfaceCard>
        )}
      </div>

      {controlArmed && !controlBlockedReason ? (
        <SurfaceCard style={{ padding: 14 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10 }}>
            <Keyboard size={15} aria-hidden="true" style={{ color: "var(--warn)" }} />
            <input
              type="text"
              aria-label="Remote keyboard text input"
              className="field"
              style={{ flex: "1 1 220px" }}
              placeholder="Type text on active desktop window (Enter to send)"
              value={typeText}
              onChange={(e) => setTypeText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && typeText) {
                  e.preventDefault();
                  void (async () => {
                    try {
                      if (activeTransport === "screen_relay" && relayWsRef.current?.readyState === WebSocket.OPEN) {
                        const seq = relaySeqRef.current++;
                        relayWsRef.current.send(encodeNsl1Text(typeText, seq));
                      } else if (activeTransport === "webrtc" && inputDcRef.current && inputDcRef.current.readyState === "open") {
                        inputDcRef.current.send(JSON.stringify({ type: "type", action: "type", text: typeText }));
                      } else {
                        await api.sendDesktopInput(deviceId, { action: "type", text: typeText });
                      }
                      onToast("Text sent to desktop");
                      setTypeText("");
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : "Keyboard input denied");
                    }
                  })();
                }
              }}
            />
            <Button
              size="sm"
              disabled={!typeText}
              onClick={async () => {
                try {
                  if (activeTransport === "screen_relay" && relayWsRef.current?.readyState === WebSocket.OPEN) {
                    const seq = relaySeqRef.current++;
                    relayWsRef.current.send(encodeNsl1Text(typeText, seq));
                  } else if (activeTransport === "webrtc" && inputDcRef.current && inputDcRef.current.readyState === "open") {
                    inputDcRef.current.send(JSON.stringify({ type: "type", action: "type", text: typeText }));
                  } else {
                    await api.sendDesktopInput(deviceId, { action: "type", text: typeText });
                  }
                  onToast("Text sent to desktop");
                  setTypeText("");
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Keyboard input denied");
                }
              }}
            >
              Send Text
            </Button>

            <input
              type="text"
              aria-label="Remote keyboard hotkey"
              className="field mono"
              style={{ width: 130 }}
              value={hotkey}
              onChange={(e) => setHotkey(e.target.value)}
            />
            <Button
              size="sm"
              onClick={async () => {
                try {
                  const dc = inputDcRef.current;
                  if (activeTransport === "webrtc" && dc && dc.readyState === "open") {
                    // Approximate hotkey as key_down/key_up sequence for simple single keys
                    dc.send(JSON.stringify({ type: "key_down", key: hotkey }));
                    dc.send(JSON.stringify({ type: "key_up", key: hotkey }));
                  } else {
                    await api.sendDesktopInput(deviceId, { action: "hotkey", key: hotkey });
                  }
                  onToast(`Hotkey ${hotkey} sent`);
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Hotkey denied");
                }
              }}
            >
              Send Hotkey
            </Button>

            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                try {
                  if (activeTransport === "screen_relay" && relayWsRef.current?.readyState === WebSocket.OPEN) {
                    relayWsRef.current.send(JSON.stringify({ type: "clipboard_get" }));
                    onToast("Requested remote desktop clipboard via Screen Relay");
                    return;
                  }
                  const dc = inputDcRef.current;
                  if (activeTransport === "webrtc" && dc && dc.readyState === "open") {
                    dc.send(JSON.stringify({ type: "clipboard_sync", direction: "from_agent" }));
                    onToast("Requested agent clipboard");
                    return;
                  }
                  const sid = sessionIdRef.current;
                  if (sid) {
                    const res = await api.sessionClipboard(sid, { action: "get" });
                    const text = typeof res?.text === "string" ? res.text : "";
                    await navigator.clipboard?.writeText(text);
                    onToast("Agent clipboard copied");
                  } else {
                    onToast("Start a live session to sync clipboard");
                  }
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Clipboard get denied");
                }
              }}
            >
              Get Clipboard
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                try {
                  const text = (await navigator.clipboard?.readText()) || typeText || "";
                  if (activeTransport === "screen_relay" && relayWsRef.current?.readyState === WebSocket.OPEN) {
                    relayWsRef.current.send(JSON.stringify({ type: "clipboard_set", text }));
                    onToast("Clipboard pushed to remote desktop via Screen Relay");
                    return;
                  }
                  const dc = inputDcRef.current;
                  if (activeTransport === "webrtc" && dc && dc.readyState === "open") {
                    dc.send(JSON.stringify({ type: "clipboard_sync", direction: "to_agent", text }));
                    onToast("Local clipboard sent to agent");
                    return;
                  }
                  const sid = sessionIdRef.current;
                  if (sid) {
                    await api.sessionClipboard(sid, { action: "set", text });
                    onToast("Local clipboard sent to agent");
                  } else {
                    onToast("Start a live session to sync clipboard");
                  }
                } catch (err) {
                  onToast(err instanceof Error ? err.message : "Clipboard set denied");
                }
              }}
            >
              Send Clipboard
            </Button>
          </div>
        </SurfaceCard>
      ) : (
        <SurfaceCard style={{ padding: "10px 14px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, color: "var(--text-muted)" }}>
            {controlBlockedReason ? <ShieldAlert size={14} /> : <Eye size={14} />}
            <span>
              <strong>View-Only Session:</strong> Mouse clicks, typing, and hotkeys are disabled.{" "}
              {controlBlockedReason
                ? controlBlockedReason
                : "Arm interactive control above only when dual-control input is required."}
            </span>
          </div>
        </SurfaceCard>
      )}

      {streaming && activeTransport === "screen_relay" && (
        <SurfaceCard style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <strong style={{ fontSize: 13, fontWeight: 500 }}>Managed Gemini Live Screen Analysis</strong>
              <StatusBadge
                status={
                  liveVisionStatus === "streaming"
                    ? "ok"
                    : liveVisionStatus === "starting"
                      ? "warn"
                      : liveVisionStatus === "error"
                        ? "err"
                        : "muted"
                }
                label={`Vision · ${liveVisionStatus}`}
              />
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              {remoteClipboard && (
                <span className="mono tnum" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                  Clipboard ({remoteClipboard.length} chars)
                </span>
              )}
              {liveVisionText && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void navigator.clipboard?.writeText(liveVisionText).then(
                      () => onToast("Copied Live Vision analysis to clipboard"),
                      () => onToast("Unable to access browser clipboard"),
                    );
                  }}
                >
                  <Copy size={12} aria-hidden="true" />
                  <span>Copy</span>
                </Button>
              )}
              {liveVisionStatus === "streaming" || liveVisionStatus === "starting" ? (
                <Button
                  size="sm"
                  variant="danger"
                  disabled={liveVisionBusy}
                  onClick={async () => {
                    const sid = sessionIdRef.current;
                    if (!sid) return;
                    setLiveVisionBusy(true);
                    try {
                      await api.stopLiveVision(sid);
                      setLiveVisionStatus("stopped");
                      onToast("Stopped Gemini Live screen analysis");
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : "Failed to stop live vision");
                    } finally {
                      setLiveVisionBusy(false);
                    }
                  }}
                >
                  Stop Analysis
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="primary"
                  disabled={liveVisionBusy || !sessionIdRef.current}
                  onClick={async () => {
                    const sid = sessionIdRef.current;
                    if (!sid) return;
                    setLiveVisionBusy(true);
                    setLiveVisionError("");
                    try {
                      const res = await api.startLiveVision(sid, liveVisionInstruction);
                      setLiveVisionStatus(res.status || "starting");
                      if (res.last_text) setLiveVisionText(res.last_text);
                      onToast("Started Gemini Live screen analysis");
                    } catch (err) {
                      const msg = err instanceof Error ? err.message : "Failed to start live vision";
                      setLiveVisionError(msg);
                      onToast(msg);
                    } finally {
                      setLiveVisionBusy(false);
                    }
                  }}
                >
                  Start Live Analysis
                </Button>
              )}
            </div>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <label
              htmlFor="live-vision-instruction"
              style={{ fontSize: 12, fontWeight: 500, color: "var(--text-secondary)" }}
            >
              Continuous Inspection Instruction
            </label>
            <input
              id="live-vision-instruction"
              type="text"
              className="field"
              style={{ width: "100%", fontSize: 12 }}
              value={liveVisionInstruction}
              onChange={(e) => setLiveVisionInstruction(e.target.value)}
              placeholder="Instruction for Gemini Live continuous screen inspection"
            />
          </div>

          {liveVisionError && (
            <div role="alert" style={{ fontSize: 12, color: "var(--err)" }}>
              {liveVisionError}
            </div>
          )}
          {liveVisionText && (
            <pre role="log" aria-live="polite" className="mono desktop-vision-output">
              {liveVisionText}
            </pre>
          )}
        </SurfaceCard>
      )}
    </div>
  );
}

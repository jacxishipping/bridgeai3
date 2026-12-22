export type ThemeMode = "dark" | "light";

export type NavSection =
  | "overview"
  | "devices"
  | "desktop"
  | "terminal"
  | "tasks"
  | "workflows"
  | "agents"
  | "fleetops"
  | "security"
  | "incidents"
  | "audit"
  | "connections"
  | "mcpservers"
  | "platform"
  | "aiconsole"
  | "settings";

export type Density = "compact" | "normal";

export interface AuthSession {
  mode: "session" | "admin_token";
  token: string;
  username: string;
  role: string;
  tenant: string;
  controlUrl: string;
}

export interface HealthResponse {
  status: string;
  version?: string;
  emergency_stop?: boolean;
}

export interface ReadinessResponse {
  status: string;
  database?: string;
  emergency_stop?: boolean;
  emergency_stop_durable?: boolean;
  production_checklist?: {
    ok: boolean;
    issues?: Array<{ code: string; detail?: string; severity?: string }>;
  };
}

export interface DeviceRecord {
  id: string;
  name: string;
  hostname?: string;
  os?: string;
  tenant?: string;
  status: string;
  last_seen?: number | null;
  revoked?: number;
  created_at?: number;
  token_expires_at?: number | null;
  group?: string;
  tags: string[];
  has_custom_policy?: boolean;
  policy?: Record<string, unknown>;
  effective_policy?: Record<string, unknown>;
  ip_address?: string;
}

export interface DeviceOverview {
  device: DeviceRecord;
  health?: {
    is_online?: boolean;
    status?: string;
    latency_seconds?: number | null;
    last_seen_ts?: number;
  };
  resource_usage?: {
    cpu_percent?: number | null;
    memory_percent?: number | null;
    memory_total_bytes?: number | null;
    memory_available_bytes?: number | null;
    disk_total_bytes?: number | null;
    disk_used_bytes?: number | null;
    disk_free_bytes?: number | null;
    updated_at?: number | null;
  };
  resource_history?: Array<{
    cpu_percent?: number | null;
    memory_percent?: number | null;
    updated_at?: number | null;
  }>;
  system_info?: Record<string, unknown>;
  processes?: Array<Record<string, unknown>>;
  docker?: unknown;
  network?: unknown;
  apps?: {
    allowed_apps?: string[];
    allowed_services?: string[];
    installed_packages?: Array<Record<string, unknown>>;
  };
  recent_tasks?: TaskRecord[];
  pending_approvals?: ApprovalRecord[];
}

export interface TelemetryPoint {
  cpu_percent?: number | null;
  memory_percent?: number | null;
  disk_percent?: number | null;
  recorded_at?: number | null;
}

export interface FleetTelemetrySummary {
  total_devices: number;
  online_devices: number;
  avg_cpu_percent?: number | null;
  avg_memory_percent?: number | null;
  avg_disk_percent?: number | null;
  active_triggers?: number;
  active_schedules?: number;
  devices?: Array<{
    id: string;
    name: string;
    os?: string;
    is_online: boolean;
    last_seen?: number | null;
    telemetry?: TelemetryPoint | null;
  }>;
}

export interface TaskRecord {
  id: string;
  device_id: string;
  tool: string;
  args_json?: string;
  tier?: number;
  status: string;
  result?: string | null;
  created_by?: string;
  created_at?: number;
  updated_at?: number;
  approval_id?: string | null;
  attempt?: number;
  max_attempts?: number;
  next_attempt_at?: number | null;
  failure_reason?: string;
  failure_class?: string;
  progress_pct?: number | null;
  status_message?: string;
  dead_lettered?: number;
  trace_id?: string;
}

export interface DeadLetterRecord {
  id: string;
  task_id: string;
  device_id: string;
  tenant: string;
  tool: string;
  args_json?: string;
  attempts: number;
  failure_reason?: string;
  failure_class?: string;
  last_error?: string;
  trace_id?: string;
  created_at: number;
  replayed_task_id?: string | null;
  replayed_at?: number | null;
}

export interface TaskEventRecord {
  id: string;
  task_id: string;
  event: string;
  detail_json?: string;
  detail?: Record<string, unknown>;
  created_at: number;
  trace_id?: string;
}

export interface TraceTimeline {
  trace_id: string;
  tenant: string;
  tasks: TaskRecord[];
  task_events: TaskEventRecord[];
  approvals: ApprovalRecord[];
  audit: AuditRecord[];
}

export interface RolloutDispatchEntry {
  device_id: string;
  task_id: string | null;
  status: string;
  reason?: string;
}

export interface RolloutRecord {
  id: string;
  name: string;
  tenant: string;
  target_version: string;
  target_commit: string;
  manifest_url?: string;
  current_ring: string;
  rings: string[];
  status: string;
  max_failure_rate: number;
  dispatched: Record<string, RolloutDispatchEntry[]>;
  created_by?: string;
  created_at: number;
  updated_at: number;
  health_gate_failed?: boolean;
  ring_health?: {
    total: number;
    completed: number;
    failed: number;
    pending: number;
    failure_rate: number;
  };
}

export interface FleetHealthDevice {
  id: string;
  name: string;
  os?: string;
  health: string;
  last_seen?: number;
  heartbeat_age_sec?: number | null;
  agent_version?: string;
  agent_commit?: string;
  target_version?: string;
  version_drift?: boolean;
  reported_policy_hash?: string;
  expected_policy_hash?: string;
  policy_drift?: boolean;
  update_ring?: "canary" | "early" | "general" | string;
  update_state?: string;
  poll_state?: {
    ws_connected?: boolean;
    poll_mode?: string;
    backoff_attempts?: number;
    reconnect_count?: number;
    active_task_id?: string | null;
    last_error?: string;
  };
  spool_stats?: {
    pending_count?: number;
    oldest_pending_age_sec?: number;
    total_bytes?: number;
    dead_letter_count?: number;
  };
}

export interface FleetHealthSummary {
  tenant: string;
  ts: number;
  target_version?: string;
  total_devices: number;
  online_devices: number;
  stale_device_count: number;
  spool_pending_total?: number;
  spool_max_age_sec?: number;
  version_drift_count?: number;
  policy_drift_count?: number;
  devices: FleetHealthDevice[];
}

export interface ApprovalRecord {
  id: string;
  task_id?: string | null;
  device_id?: string;
  tool?: string;
  tier?: number;
  status: string;
  requested_by?: string;
  decided_by?: string | null;
  reason?: string | null;
  args_json?: string;
  created_at?: number;
  decided_at?: number | null;
  expires_at?: number | null;
}

export interface PolicyState {
  allow_writes: boolean;
  allow_tier3: boolean;
  allow_file_deletion?: boolean;
  allow_shell?: boolean;
  allow_package_install?: boolean;
  desktop_enabled?: boolean;
  max_tier_unattended: number;
  allowed_apps?: string[];
  allowed_services?: string[];
  note?: string;
}

export interface PolicyHistoryEntry {
  version: number;
  policy_json: string;
  created_by?: string;
  created_at?: number;
  note?: string;
}

export interface AuditRecord {
  id: number;
  ts: number;
  actor: string;
  device_id?: string;
  tool: string;
  args_json?: string;
  decision: string;
  entry_hash?: string;
  prev_hash?: string;
  trace_id?: string;
}

export interface AuditVerifyResult {
  ok?: boolean;
  valid?: boolean;
  checked?: number;
  broken_at?: number | null;
  legacy_rows?: number;
  reason?: string;
}

export interface MonitorDescriptor {
  index: number;
  name: string;
  width: number;
  height: number;
  is_primary?: boolean;
}

export interface EnrollResult {
  device_id: string;
  device_token: string;
  token_expires_at: number;
  token_ttl_days: number;
  note?: string;
}

export interface TerminalSessionSummary {
  session_id: string;
  device_id: string;
  cols: number;
  rows: number;
  is_alive: boolean;
  device_label?: string;
}

export interface WorkflowTemplate {
  id: string;
  name: string;
  description?: string;
  steps: Array<{ tool: string; args?: Record<string, unknown> }>;
  custom?: boolean;
}

export interface WorkflowRecord {
  id: string;
  name: string;
  device_id?: string;
  status: string;
  current_step: number;
  total_steps: number;
  steps: Array<{ tool: string; args?: Record<string, unknown> }>;
  results: Array<Record<string, unknown>>;
  error?: string;
  created_at?: number;
  updated_at?: number;
}

export interface RoleAgentRecord {
  role: string;
  name?: string;
  description?: string;
  enabled?: boolean;
}

export interface ScheduleRecord {
  id: string;
  name: string;
  device_id?: string;
  interval_seconds: number;
  tool: string;
  args?: Record<string, unknown>;
  enabled: number | boolean;
  last_run_at?: number | null;
  next_run_at?: number | null;
}

export interface TriggerRecord {
  id: string;
  name: string;
  device_id?: string;
  metric: string;
  operator: string;
  threshold: number;
  action_type: string;
  action_target: string;
  cooldown_seconds: number;
  enabled: number | boolean;
  last_triggered_at?: number | null;
}

export interface BroadcastBatchStatus {
  batch_id: string;
  status: string;
  total_tasks: number;
  completed: number;
  failed: number;
  tasks: Array<{
    task_id: string;
    device_id: string;
    device_name: string;
    os?: string;
    status: string;
    result?: unknown;
  }>;
}

export interface ConnectionsSummary {
  mcp: { up: boolean; port: number };
  oauth_gateway: { up: boolean; port: number };
  chatgpt: {
    registry_available?: boolean;
    clients: Array<{
      client_id: string;
      client_id_prefix: string;
      client_name: string;
      redirect_uris: string;
      created_at: number;
    }>;
    active_access_tokens: number;
    active_refresh_tokens: number;
    total_tokens: number;
    last_token_at?: number | null;
  };
}

export interface UserRecord {
  username: string;
  role: "viewer" | "operator" | "admin";
  tenant: string;
  created_at?: number;
  disabled?: number | boolean;
}

export interface BackupItem {
  filename: string;
  size_bytes: number;
  created_at: number;
}

export interface AlertConfigState {
  slack_webhook: string;
  discord_webhook: string;
  telegram_chat_id: string;
  telegram_configured?: boolean;
  generic_webhook: string;
  telegram_token?: string;
}

export interface AlertDelivery {
  id: number;
  channel: string;
  event_type: string;
  severity: string;
  title: string;
  ok: number | boolean;
  detail?: string;
  created_at: number;
}

// Release 4 governed capabilities types
export interface FleetTrendPoint {
  date: string;
  total_tasks: number;
  completed_tasks: number;
  failed_tasks: number;
  success_rate: number | null;
  avg_duration_sec: number | null;
  avg_cpu_percent: number | null;
  avg_memory_percent: number | null;
}

export interface FleetTrendsReport {
  schema: string;
  tenant: string;
  group?: string | null;
  days: number;
  summary: {
    total_devices: number;
    online_devices: number;
    online_ratio: number | null;
    window_total_tasks: number;
    window_completed_tasks: number;
    window_failed_tasks: number;
  };
  trends: FleetTrendPoint[];
}

export interface IncidentRecord {
  id: string;
  kind: "failed_task" | "offline_device" | "expired_approval";
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  device_id?: string | null;
  task_id?: string | null;
  trace_id?: string | null;
  occurred_at: number;
  status: "open" | "acknowledged" | "resolved";
  assignee?: string | null;
  acknowledged_by?: string | null;
  resolved_by?: string | null;
  note?: string;
}

export interface IncidentInboxResponse {
  tenant: string;
  count: number;
  counts: Record<string, number>;
  items: IncidentRecord[];
}

export interface PolicyBundle {
  schema: string;
  source_version: number;
  exported_by: string;
  exported_at: number;
  policy: PolicyState;
  sha256: string;
  signature_alg: string;
  signature: string;
}

export interface DeviceDesktopCapabilities {
  schema: string;
  device_id: string;
  device_name?: string;
  platform_family: "Windows" | "Linux" | "Darwin" | "Unknown";
  online: boolean;
  revoked: boolean;
  read_only_status_supported: boolean;
  screenshot_supported: boolean;
  webrtc_stream_supported: boolean;
  screen_relay_supported?: boolean;
  interactive_input_supported: boolean;
  policy_desktop_enabled: boolean;
  advertised_mode: "interactive" | "view_only" | "unavailable";
  reason: string;
}

export interface WebRtcIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface WebRtcSessionV1 {
  id?: string;
  session_id: string;
  device_id: string;
  mode: "view_only" | "human_control" | "ai_assisted" | string;
  transport?: "webrtc" | "screen_relay" | string;
  protocol?: string;
  status: string;
  offer?: { sdp?: string; type?: string } | null;
  answer?: { sdp?: string; type?: string } | null;
  agent_candidates?: Array<{ candidate?: string; sdpMid?: string; sdpMLineIndex?: number }>;
  viewer_candidates?: Array<{ candidate?: string; sdpMid?: string; sdpMLineIndex?: number }>;
  permissions?: Record<string, unknown>;
  human_takeover_active?: boolean;
  error?: string | null;
  audio_enabled?: boolean;
  audio_backend?: string;
  audio_live?: boolean;
  audio_consent_required?: boolean;
  video?: { codec?: string; width?: number; height?: number; fps?: number; bitrate_kbps?: number };
}

export interface A11yElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface A11yElementNode {
  ref: string;
  role: string;
  name?: string;
  value?: string | null;
  bounds?: A11yElementBounds | null;
  states?: string[];
  focused?: boolean;
  enabled?: boolean;
  redacted?: boolean;
  depth?: number;
  children?: A11yElementNode[];
}

export interface A11ySnapshotResponse {
  ok: boolean;
  backend?: string;
  grounding_source?: string;
  platform_adapter?: string;
  snapshot_id?: string;
  session_id?: string | null;
  window_title?: string | null;
  ref_count?: number;
  interactive_only?: boolean;
  skeleton?: boolean;
  screen?: { width: number; height: number };
  screen_width?: number;
  screen_height?: number;
  elements?: A11yElementNode[];
  tree?: A11yElementNode[];
  refs?: Record<string, A11yElementNode>;
  error?: string | null;
  error_detail?: {
    code?: string;
    message?: string;
    recovery?: string;
    disposition?: string;
  } | null;
}

export interface A11yActPayload {
  ref: string;
  action?: string;
  text?: string;
  option?: string;
  headed?: boolean;
  fallback_to_visual?: boolean;
  fallback_text?: string;
  session_id?: string;
  wait_after_ms?: number;
}

export interface MemorySnippetRecord {
  id: string;
  tenant: string;
  workspace: string;
  title: string;
  content: string;
  source: string;
  created_by: string;
  created_at: number;
  read_only: boolean;
  opt_in_prompt: boolean;
}

// 9-Pillar Architectural Expansion Types
export interface DeviceCapabilityDiscovery {
  schema?: string;
  platform_family: string;
  display_server: string;
  transports: string[];
  recommended_transport: string;
  a11y_backend: string;
  audio_loopback: boolean;
  audio_backend: string;
  runtimes: string[];
  monitor_count: number;
  probed_by_agent?: boolean;
}

export interface DeviceIntelligenceProfile {
  schema: string;
  device_id: string;
  device_name: string;
  hostname: string;
  os: string;
  platform_family: string;
  tenant: string;
  online: boolean;
  revoked: boolean;
  heartbeat_age_sec: number | null;
  health_score: number;
  readiness_state: "optimal" | "degraded" | "critical" | "offline" | "revoked";
  capabilities: DeviceCapabilityDiscovery;
  recommended_transport: string;
  recommended_a11y_backend: string;
  context: {
    foreground_window?: string;
    active_user?: string;
    ip_address?: string;
    cpu_percent?: number | null;
    memory_percent?: number | null;
    disk_percent?: number | null;
  };
  reliability: {
    recent_tasks_evaluated: number;
    completed: number;
    failed: number;
    active_or_queued: number;
    success_rate_pct: number;
    last_failed_tool?: string | null;
    learned_memory_episodes: number;
  };
  anomalies: Array<{ code: string; severity: string; detail: string }>;
  suggested_actions: Array<{ action: string; title: string; tool: string }>;
}

export interface WorkflowDagStep {
  step_id?: string;
  index?: number;
  name?: string;
  role?: string;
  role_name?: string;
  device_id?: string;
  tool: string;
  action?: string;
  args?: Record<string, unknown>;
  depends_on?: string[];
  tier?: number;
  requires_approval?: boolean;
  guard?: {
    require_online?: boolean;
    require_window_title_contains?: string;
    require_a11y_ref_present?: string;
    max_cpu_pct?: number;
    max_memory_pct?: number;
  };
  verify?: {
    mode?: string;
    text?: string;
    window?: string;
    capture_after?: boolean;
    timeout_seconds?: number;
  } | null;
  retries?: number;
  fallback_role?: string;
}

export interface AutonomousPlanResponse {
  schema: string;
  ok: boolean;
  goal: string;
  profile: string;
  device_id: string;
  tenant: string;
  total_steps: number;
  max_tier: number;
  approval_required_steps: number;
  roles_involved: string[];
  device_intelligence: {
    health_score: number;
    readiness_state: string;
    platform_family: string;
    recommended_transport: string;
    recommended_a11y_backend: string;
  };
  recalled_memories: Array<{
    id: string;
    episode_type?: string;
    tool?: string;
    content?: string;
  }>;
  steps: WorkflowDagStep[];
}

export interface DeviceMemoryEpisode {
  id: string;
  tenant: string;
  device_id: string;
  agent_id: string;
  episode_type: string;
  tool: string;
  outcome?: string;
  context_summary?: string;
  resolution?: string;
  content: string;
  created_at: number;
}

export interface McpTemplate {
  id: string;
  name: string;
  url: string;
  description?: string;
  category?: string;
  requires_auth?: boolean;
  auth_placeholder?: string;
}

export interface McpServerRecord {
  id: string;
  name: string;
  url: string;
  transport: string;
  auth_type: string;
  auth_header?: string;
  enabled: boolean;
  status: string;
  tools: Array<{ name?: string; description?: string; inputSchema?: unknown }>;
  tools_count: number;
  headers?: Record<string, string>;
  oauth_connected?: boolean;
  token_masked?: string;
  oauth_client_id?: string;
  oauth_auth_url?: string;
  oauth_token_url?: string;
  oauth_scopes?: string;
  oauth_secret_configured?: boolean;
  oauth_has_refresh_token?: boolean;
  last_checked_at?: number | null;
  last_error?: string | null;
  created_at?: number;
  updated_at?: number;
}

export interface AgentRecord {
  id: string;
  name: string;
  instruction: string;
  tenant?: string;
  provider: string;
  model: string | null;
  base_url: string | null;
  device_ids: string[];
  devices: Array<{ id: string; name: string; hostname?: string; os?: string; status?: string }>;
  interval_seconds: number;
  enabled: boolean;
  status: string;
  next_run_at: number;
  run_count: number;
  consecutive_failures: number;
  last_run_at: number | null;
  last_result: string | null;
  memory: string | null;
  allowed_tools: string[];
  mcp_server_ids: string[];
  mcp_servers?: Array<{ id: string; name: string; url?: string; transport?: string; status?: string; tools_count?: number; enabled?: boolean }>;
  created_at: number;
  updated_at: number;
}

export interface AgentRunRecord {
  id: string;
  agent_id: string;
  tenant?: string;
  status: string;
  started_at: number;
  finished_at?: number | null;
  duration_ms?: number | null;
  response?: string | null;
  error?: string | null;
  steps?: unknown[];
}

export interface AgentMemoryChunk {
  id?: string;
  agent_id?: string;
  content: string;
  project?: string | null;
  task?: string | null;
  created_at?: number;
}

export interface TenantUsageSummary {
  schema?: string;
  tenant_id: string;
  name: string;
  plan_tier: "free" | "pro" | "enterprise" | string;
  status: "active" | "suspended" | string;
  quotas: {
    max_devices: number;
    max_concurrent_streams: number;
    max_daily_tasks: number;
    max_memory_chunks: number;
    rate_limit_rpm: number;
  };
  usage: {
    active_devices: number;
    online_devices: number;
    active_streams: number;
    daily_tasks: number;
    memory_chunks: number;
    workflows_total: number;
    active_users: number;
  };
  utilization_pct: {
    devices: number;
    streams: number;
    daily_tasks: number;
    memory_chunks: number;
  };
}

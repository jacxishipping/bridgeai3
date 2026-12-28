using System;
using System.Collections.Generic;
using System.Linq;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using AIBridgeClient.Models;

namespace AIBridgeClient.Services;

/// <summary>
/// Standalone on-device AI Agent runtime for OpenAI, Anthropic, Gemini, Ollama, and Custom
/// OpenAI-compatible APIs with per-agent system prompt, instruction profile, and device function
/// allow/disallow enforcement.
/// </summary>
public sealed class DeviceAgentRuntimeService : IDisposable
{
    private readonly NativeToolExecutor _executor;
    private readonly HttpClient _http = new() { Timeout = TimeSpan.FromSeconds(60) };
    private readonly HashSet<string> _seenToolCalls = new(StringComparer.Ordinal);

    public sealed record ToolDescriptor(
        string Name,
        string Category,
        bool IsMutating,
        string Description,
        object Parameters);

    private static readonly List<ToolDescriptor> Catalog = new()
    {
        new("get_system_info", "sys", false, "Get Windows OS edition, build, hostname, CPU count, and desktop pipe availability.", new { type = "object", properties = new { } }),
        new("get_resource_usage", "sys", false, "Get live CPU, memory, disk, and network utilization metrics.", new { type = "object", properties = new { } }),
        new("list_processes", "sys", false, "List top running processes sorted by memory usage.", new { type = "object", properties = new { limit = new { type = "integer" } } }),
        new("get_service_status", "sys", false, "Query the state of a Windows service by name.", new { type = "object", properties = new { service = new { type = "string" } }, required = new[] { "service" } }),
        new("get_monitors", "sys", false, "List connected monitors and pixel bounds.", new { type = "object", properties = new { } }),
        new("get_screen_size", "sys", false, "Get virtual desktop bounds and primary monitor dimensions.", new { type = "object", properties = new { } }),

        new("capture_desktop_screenshot", "capture", false, "Capture a PNG screenshot of the primary display or virtual desktop.", new { type = "object", properties = new { full_desktop = new { type = "boolean" }, monitor_index = new { type = "integer" } } }),
        new("desktop_get_window_screenshot", "capture", false, "Capture a screenshot of a specific window by title substring.", new { type = "object", properties = new { title = new { type = "string" } } }),
        new("set_of_marks_screenshot", "capture", false, "Capture screenshot overlaid with numbered [1]..[N] interactive UI element badges.", new { type = "object", properties = new { window = new { type = "string" }, max_marks = new { type = "integer" } } }),
        new("ocr_screen", "capture", false, "Run native offline Windows OCR on the screen and return all detected text and pixel bounding boxes.", new { type = "object", properties = new { query = new { type = "string" }, monitor_index = new { type = "integer" } } }),
        new("click_text_ocr", "ui", true, "Find visible text anywhere on screen via Windows OCR and click its center like a human.", new { type = "object", properties = new { text = new { type = "string" }, button = new { type = "string" }, double_click = new { type = "boolean" } }, required = new[] { "text" } }),

        new("list_desktop_windows", "window", false, "List all visible top-level windows with titles, process names, PIDs, and coordinates.", new { type = "object", properties = new { query = new { type = "string" }, limit = new { type = "integer" } } }),
        new("get_active_window", "window", false, "Get details of the currently focused foreground window.", new { type = "object", properties = new { } }),
        new("focus_window", "window", true, "Bring a window to the foreground by title substring.", new { type = "object", properties = new { title = new { type = "string" } }, required = new[] { "title" } }),
        new("maximize_window", "window", true, "Maximize a window by title substring.", new { type = "object", properties = new { title = new { type = "string" } }, required = new[] { "title" } }),
        new("minimize_window", "window", true, "Minimize a window by title substring.", new { type = "object", properties = new { title = new { type = "string" } }, required = new[] { "title" } }),
        new("restore_window", "window", true, "Restore a minimized or maximized window.", new { type = "object", properties = new { title = new { type = "string" } }, required = new[] { "title" } }),
        new("close_window", "window", true, "Close a window cleanly by sending WM_CLOSE.", new { type = "object", properties = new { title = new { type = "string" } }, required = new[] { "title" } }),
        new("move_resize_window", "window", true, "Move and/or resize a window by title substring.", new { type = "object", properties = new { title = new { type = "string" }, x = new { type = "integer" }, y = new { type = "integer" }, width = new { type = "integer" }, height = new { type = "integer" } }, required = new[] { "title" } }),

        new("list_ui_elements", "ui", false, "Inspect interactive UI Automation elements (buttons, inputs, menus) optionally scoped to a window.", new { type = "object", properties = new { query = new { type = "string" }, window = new { type = "string" }, control_type = new { type = "string" }, limit = new { type = "integer" } } }),
        new("desktop_a11y_snapshot", "ui", false, "Capture a token-efficient accessibility tree snapshot with deterministic @ref IDs (password fields redacted; supports skeleton/compact/root_ref).", new { type = "object", properties = new { window_title = new { type = "string" }, root_ref = new { type = "string" }, skeleton = new { type = "boolean" }, compact = new { type = "boolean" }, max_depth = new { type = "integer" }, max_elements = new { type = "integer" } } }),
        new("desktop_a11y_find", "ui", false, "Search the accessibility tree by query and/or role returning @ref IDs without dumping the full tree.", new { type = "object", properties = new { query = new { type = "string" }, role = new { type = "string" }, window_title = new { type = "string" }, max_results = new { type = "integer" } } }),
        new("desktop_a11y_get_value", "ui", false, "Read live text/value/checked/expanded state of a snapshot @ref (rejects stale refs with STALE_REF).", new { type = "object", properties = new { @ref = new { type = "string" } }, required = new[] { "ref" } }),
        new("desktop_a11y_list_surfaces", "ui", false, "List active GUI surfaces including windows, menus, context menus, popovers, and dialogs.", new { type = "object", properties = new { app = new { type = "string" } } }),
        new("desktop_a11y_list_apps", "ui", false, "List running GUI applications exposing accessibility surfaces.", new { type = "object", properties = new { } }),
        new("desktop_a11y_act", "ui", true, "Execute a headless-first accessibility action on a snapshot @ref (click, double_click, right_click, hover, type, set_value, clear, check, uncheck, toggle, select, expand, collapse, scroll_to, focus, show_menu) with automatic visual/OCR fallback.", new { type = "object", properties = new { @ref = new { type = "string" }, action = new { type = "string" }, text = new { type = "string" }, option = new { type = "string" }, submit = new { type = "boolean" }, headed = new { type = "boolean" }, fallback_to_visual = new { type = "boolean" }, fallback_text = new { type = "string" } }, required = new[] { "ref" } }),
        new("desktop_a11y_batch", "ui", true, "Execute up to 25 accessibility actions in one atomic round-trip.", new { type = "object", properties = new { steps = new { type = "array", items = new { type = "object" } }, stop_on_error = new { type = "boolean" } }, required = new[] { "steps" } }),
        new("desktop_a11y_wait", "ui", false, "Wait for an accessibility element or window condition (exists, gone, enabled, window_open, window_closed).", new { type = "object", properties = new { condition = new { type = "string" }, query = new { type = "string" }, role = new { type = "string" }, window_title = new { type = "string" }, timeout_seconds = new { type = "number" } } }),
        new("click_element", "ui", true, "Click a UI element by name, AutomationId, or Set-of-Marks mark_id.", new { type = "object", properties = new { name = new { type = "string" }, mark_id = new { type = "string" }, window = new { type = "string" }, button = new { type = "string" }, double_click = new { type = "boolean" } } }),
        new("invoke_element", "ui", true, "Invoke, toggle, select, or expand a native UI control by name.", new { type = "object", properties = new { name = new { type = "string" }, window = new { type = "string" } }, required = new[] { "name" } }),
        new("set_element_value", "ui", true, "Set text inside an input field by name or AutomationId, with optional Enter submit.", new { type = "object", properties = new { name = new { type = "string" }, value = new { type = "string" }, submit = new { type = "boolean" }, window = new { type = "string" } }, required = new[] { "name", "value" } }),
        new("mouse_move", "ui", true, "Move the mouse cursor to exact screen coordinates (x, y).", new { type = "object", properties = new { x = new { type = "integer" }, y = new { type = "integer" } }, required = new[] { "x", "y" } }),
        new("mouse_click", "ui", true, "Click the mouse at exact screen coordinates (x, y).", new { type = "object", properties = new { x = new { type = "integer" }, y = new { type = "integer" }, button = new { type = "string" }, clicks = new { type = "integer" } }, required = new[] { "x", "y" } }),
        new("mouse_drag", "ui", true, "Drag the mouse from (start_x, start_y) to (end_x, end_y) while holding the mouse button (great for drawing or dragging).", new { type = "object", properties = new { start_x = new { type = "integer" }, start_y = new { type = "integer" }, end_x = new { type = "integer" }, end_y = new { type = "integer" }, button = new { type = "string" } }, required = new[] { "start_x", "start_y", "end_x", "end_y" } }),
        new("mouse_draw_path", "ui", true, "Draw smooth human-like strokes and geometric shapes on the screen (e.g. in Paint). Accepts 'shapes' (objects with type='circle'|'ellipse'|'arc'|'rect'|'line', e.g. {\"type\":\"circle\",\"cx\":400,\"cy\":500,\"r\":42}) AND/OR 'strokes' (array of polylines [[[x1,y1],[x2,y2],...]]).", new { type = "object", properties = new { shapes = new { type = "array", items = new { type = "object" } }, strokes = new { type = "array", items = new { type = "array", items = new { type = "array", items = new { type = "integer" } } } }, button = new { type = "string" } } }),
        new("mouse_scroll", "ui", true, "Scroll mouse wheel by delta (positive up, negative down), optionally at (x, y).", new { type = "object", properties = new { delta = new { type = "integer" }, x = new { type = "integer" }, y = new { type = "integer" }, horizontal = new { type = "boolean" } }, required = new[] { "delta" } }),
        new("keyboard_type", "ui", true, "Type text at the current keyboard focus.", new { type = "object", properties = new { text = new { type = "string" } }, required = new[] { "text" } }),
        new("key_press", "ui", true, "Press a single key such as enter, tab, escape, backspace, up, down, left, right.", new { type = "object", properties = new { key = new { type = "string" } }, required = new[] { "key" } }),
        new("press_hotkey", "ui", true, "Press a keyboard shortcut combo such as ctrl+c, alt+tab, or win+d.", new { type = "object", properties = new { combo = new { type = "string" } }, required = new[] { "combo" } }),
        new("desktop_wait", "ui", false, "Wait for a specified number of milliseconds (50-10000) for an app or UI to finish opening.", new { type = "object", properties = new { ms = new { type = "integer" } }, required = new[] { "ms" } }),

        new("get_clipboard", "clipboard", false, "Read current text from the Windows clipboard.", new { type = "object", properties = new { } }),
        new("set_clipboard", "clipboard", true, "Write text to the Windows clipboard.", new { type = "object", properties = new { text = new { type = "string" } }, required = new[] { "text" } }),

        new("desktop_open_application", "app", true, "Launch a Windows application by name, executable, or path.", new { type = "object", properties = new { app = new { type = "string" }, arguments = new { type = "string" } }, required = new[] { "app" } }),

        new("list_workspace", "workspace", false, "List files and folders inside the confined AI Bridge workspace.", new { type = "object", properties = new { path = new { type = "string" } } }),
        new("read_workspace_file", "workspace", false, "Read a file from the confined workspace.", new { type = "object", properties = new { path = new { type = "string" } }, required = new[] { "path" } }),
        new("create_workspace_file", "workspace", true, "Create a file inside the confined workspace.", new { type = "object", properties = new { path = new { type = "string" }, content = new { type = "string" } }, required = new[] { "path", "content" } }),
        new("edit_workspace_file", "workspace", true, "Edit a file inside the confined workspace.", new { type = "object", properties = new { path = new { type = "string" }, old_text = new { type = "string" }, new_text = new { type = "string" } }, required = new[] { "path" } }),

        new("list_drives", "fullpc", false, "List all mounted drives and free storage on this Windows PC (requires Full PC Access).", new { type = "object", properties = new { } }),
        new("list_directory", "fullpc", false, "Browse any directory path on the PC (requires Full PC Access).", new { type = "object", properties = new { path = new { type = "string" } } }),
        new("read_pc_file", "fullpc", false, "Read any accessible file on the PC (requires Full PC Access).", new { type = "object", properties = new { path = new { type = "string" } }, required = new[] { "path" } }),
        new("write_pc_file", "fullpc", true, "Write or update any file on the PC (requires Full PC Access).", new { type = "object", properties = new { path = new { type = "string" }, content = new { type = "string" } }, required = new[] { "path", "content" } }),

        new("run_shell", "shell", true, "Run a cmd.exe command (requires Shell permission).", new { type = "object", properties = new { command = new { type = "string" }, working_directory = new { type = "string" } }, required = new[] { "command" } }),
        new("run_powershell", "shell", true, "Run a PowerShell command anywhere on the PC (requires Full PC Access & Shell permission).", new { type = "object", properties = new { command = new { type = "string" }, working_directory = new { type = "string" } }, required = new[] { "command" } }),

        new("kill_process", "kill", true, "Terminate a running process by PID or name (requires Process Termination & Full PC Access).", new { type = "object", properties = new { pid = new { type = "integer" }, name = new { type = "string" } } }),
        new("remember_fact", "sys", false, "Persist a user preference or device fact into long-term agent memory (~/.ai-bridge/agent_memory.json).", new { type = "object", properties = new { key = new { type = "string" }, value = new { type = "string" } }, required = new[] { "key", "value" } }),
        new("forget_fact", "sys", false, "Remove a stored key from long-term agent memory.", new { type = "object", properties = new { key = new { type = "string" } }, required = new[] { "key" } }),
        new("list_memory", "sys", false, "List all saved user preferences and device facts from agent memory.", new { type = "object", properties = new { } }),
        new("list_agent_skills", "skills", false, "List installed agent skills and activation status.", new { type = "object", properties = new { } }),
        new("install_agent_skill", "skills", true, "Install or update a local reusable skill containing instructions and required tools. Requires local approval.", new { type = "object", properties = new { name = new { type = "string" }, description = new { type = "string" }, instructions = new { type = "string" }, required_tools = new { type = "array", items = new { type = "string" } } }, required = new[] { "name", "instructions" } }),
        new("set_agent_skill_enabled", "skills", true, "Enable or disable an installed local skill.", new { type = "object", properties = new { id = new { type = "string" }, enabled = new { type = "boolean" } }, required = new[] { "id", "enabled" } }),
        new("update_agent_skill", "skills", true, "Edit an installed skill's name, description, and instructions.", new { type = "object", properties = new { id = new { type = "string" }, name = new { type = "string" }, description = new { type = "string" }, instructions = new { type = "string" } }, required = new[] { "id", "name", "instructions" } }),
        new("remove_agent_skill", "skills", true, "Remove an installed local skill.", new { type = "object", properties = new { id = new { type = "string" } }, required = new[] { "id" } }),
        new("import_agent_skills", "skills", true, "Import a skill JSON manifest from the confined workspace.", new { type = "object", properties = new { path = new { type = "string" } }, required = new[] { "path" } }),
        new("export_agent_skills", "skills", true, "Export installed skills to the confined workspace.", new { type = "object", properties = new { path = new { type = "string" } }, required = new[] { "path" } }),
        new("discover_installed_apps", "app", false, "Discover installed Windows applications from uninstall registries, including package name, publisher, and version.", new { type = "object", properties = new { limit = new { type = "integer" } } }),
        new("integrate_app", "app", true, "Save an approved app integration profile for later launch and UI targeting. The executable must remain in the Allowed Apps matrix.", new { type = "object", properties = new { display_name = new { type = "string" }, executable = new { type = "string" }, launch_arguments = new { type = "string" }, window_hint = new { type = "string" } }, required = new[] { "display_name", "executable" } }),
        new("install_package", "package", true, "Install an exact Windows package ID through winget. Requires package-install, shell permission, and local approval.", new { type = "object", properties = new { package_id = new { type = "string" } }, required = new[] { "package_id" } }),
        new("create_agent_plan", "planner", false, "Create a persistent task plan that survives restart and checkpoints each step.", new { type = "object", properties = new { goal = new { type = "string" }, steps = new { type = "array", items = new { type = "string" } } }, required = new[] { "goal", "steps" } }),
        new("pause_agent_plan", "planner", false, "Pause the persistent task plan for human review.", new { type = "object", properties = new { } }),
        new("resume_agent_plan", "planner", false, "Resume the persistent task plan.", new { type = "object", properties = new { } }),
        new("create_agent_schedule", "scheduler", true, "Create a local recurring task in pending approval state.", new { type = "object", properties = new { name = new { type = "string" }, prompt = new { type = "string" }, interval_minutes = new { type = "integer" } }, required = new[] { "name", "prompt" } }),
        new("approve_agent_schedule", "scheduler", true, "Approve a pending local recurring task. Requires explicit local approval.", new { type = "object", properties = new { id = new { type = "string" } }, required = new[] { "id" } }),
    };

    public DeviceAgentRuntimeService(NativeToolExecutor executor)
    {
        _executor = executor;
    }

    public static string GetDefaultBaseUrl(string provider) =>
        provider.Trim().ToLowerInvariant() switch
        {
            "anthropic" => "https://api.anthropic.com/v1",
            "gemini" => "https://generativelanguage.googleapis.com/v1beta/openai",
            "ollama" => "http://localhost:11434/v1",
            _ => "https://api.openai.com/v1",
        };

    public static string GetDefaultModel(string provider) =>
        provider.Trim().ToLowerInvariant() switch
        {
            "anthropic" => "claude-3-5-sonnet-latest",
            "gemini" => "gemini-2.5-flash",
            "ollama" => "llama3.2",
            _ => "gpt-4o",
        };

    public static bool IsToolMutating(string toolName)
    {
        var canonical = toolName.Trim().ToLowerInvariant();
        var item = Catalog.FirstOrDefault(t => string.Equals(t.Name, canonical, StringComparison.OrdinalIgnoreCase));
        if (item is not null) return item.IsMutating;
        return canonical is "delete_workspace_file" or "move_workspace_file" or "mouse_move" or "mouse_drag"
            or "key_press" or "keyboard_press" or "focus_element" or "launch_approved_application" or "open_application";
    }

    public static bool IsToolAllowed(string toolName, AgentGuiConfig config, out string denyReason)
    {
        var fn = config.DeviceAgent?.Functions ?? new AgentFunctionPermissions();
        var normalized = toolName.Trim().ToLowerInvariant();
        var dot = normalized.LastIndexOf('.');
        if (dot >= 0) normalized = normalized[(dot + 1)..];

        if (fn.DisabledTools.Any(d => string.Equals(d.Trim(), normalized, StringComparison.OrdinalIgnoreCase)))
        {
            denyReason = $"Function '{normalized}' is explicitly listed in this agent's Disallowed Tools list.";
            return false;
        }

        string category = normalized switch
        {
            "get_system_info" or "system_info" or "windows_system_info" or "get_resource_usage" or "get_memory_usage"
                or "get_disk_usage" or "get_network_info" or "get_service_status" or "windows_service_status"
                or "get_recent_logs" or "windows_event_logs" or "list_processes" or "get_monitors"
                or "desktop_get_monitors" or "get_screen_size" or "get_desktop_status" or "desktop_get_status" => "sys",

            "capture_desktop_screenshot" or "take_screenshot" or "capture_desktop_frame" or "desktop_get_screenshot"
                or "desktop_get_window_screenshot" or "set_of_marks_screenshot" or "ocr_screen" => "capture",

            "list_desktop_windows" or "desktop_get_windows" or "get_active_window" or "focus_window"
                or "maximize_window" or "minimize_window" or "restore_window" or "close_window"
                or "move_resize_window" => "window",

            "get_ui_tree" or "find_elements" or "list_ui_elements" or "desktop_get_ui_elements"
                or "desktop_a11y_status" or "desktop_a11y_permissions" or "desktop_a11y_snapshot"
                or "desktop_a11y_find" or "desktop_a11y_get_value" or "desktop_a11y_list_surfaces"
                or "desktop_a11y_list_apps" or "desktop_a11y_act" or "desktop_a11y_batch" or "desktop_a11y_wait"
                or "click_element" or "click_text" or "click_text_ocr" or "invoke_element" or "set_element_value"
                or "type_into_element" or "focus_element" or "perform_approved_ui_action"
                or "mouse_move" or "desktop_mouse_move" or "mouse_click" or "desktop_click"
                or "mouse_scroll" or "desktop_scroll" or "mouse_drag" or "mouse_draw_path" or "draw_path"
                or "desktop_wait" or "keyboard_type"
                or "desktop_keyboard" or "key_press" or "keyboard_press" or "press_hotkey" => "ui",

            "get_clipboard" or "desktop_clipboard_get" or "set_clipboard" or "desktop_clipboard_set" => "clipboard",

            "launch_approved_application" or "desktop_open_application" or "open_application" => "app",

            "list_workspace" or "read_workspace_file" or "read_file" or "search_workspace"
                or "create_workspace_file" or "write_file" or "edit_workspace_file"
                or "move_workspace_file" or "delete_workspace_file" => "workspace",

            "list_drives" or "get_drives" or "list_directory" or "browse_pc" or "read_pc_file" or "write_pc_file" => "fullpc",

            "run_shell" or "desktop_execute_command" or "run_powershell" or "powershell" => "shell",
            "install_package" => "package",

            "kill_process" or "stop_process" => "kill",

            _ => "other",
        };

        bool allowed = category switch
        {
            "sys" => fn.AllowSystemHealthTools,
            "capture" => fn.AllowScreenCapture,
            "window" => fn.AllowWindowManagement,
            "ui" => fn.AllowUiInputAutomation,
            "clipboard" => fn.AllowClipboard,
            "app" => fn.AllowAppLaunching,
            "workspace" => fn.AllowWorkspaceFiles,
            "fullpc" => fn.AllowFullPcFilesAndDrives,
            "shell" => fn.AllowShellAndPowerShell,
            "package" => config.Policy.AllowPackageInstall && config.Policy.AllowShell && fn.AllowShellAndPowerShell,
            "kill" => fn.AllowProcessTermination,
            _ => true,
        };

        if (!allowed)
        {
            denyReason = $"Function '{normalized}' (category '{category}') is disallowed in Agent Settings → Device Functions.";
            return false;
        }

        denyReason = "";
        return true;
    }

    public static List<ToolDescriptor> GetEnabledTools(AgentGuiConfig config) =>
        Catalog.Where(t => IsToolAllowed(t.Name, config, out _)).ToList();

    public static string BuildEffectiveSystemPrompt(AgentGuiConfig config)
    {
        var agent = config.DeviceAgent ?? new DeviceAgentSettings();
        var enabled = GetEnabledTools(config).Select(t => t.Name).ToList();
        var disallowed = Catalog.Select(t => t.Name).Except(enabled, StringComparer.OrdinalIgnoreCase).ToList();

        var sb = new StringBuilder();
        sb.AppendLine($"Agent Name: {agent.AgentName}");
        if (!string.IsNullOrWhiteSpace(agent.InstructionName))
        {
            sb.AppendLine($"Instruction Profile: {agent.InstructionName}");
        }
        sb.AppendLine($"Target Device: {config.DeviceId} (Windows host: {Environment.MachineName}, user: {Environment.UserName})");
        sb.AppendLine($"Policy State: Interactive UI={(config.Policy.AllowDesktopControl ? "ON" : "OFF")}, Full PC Access={(config.Policy.AllowFullPcAccess ? "ALLOWED" : "OFF")}.");
        if (!string.IsNullOrWhiteSpace(agent.PinnedWindowTitle))
        {
            sb.AppendLine($"SCOPED WINDOW PIN ACTIVE: You are restricted to interacting ONLY with window '{agent.PinnedWindowTitle}'.");
        }
        if (agent.PinnedMonitorIndex >= 0)
        {
            sb.AppendLine($"SCOPED MONITOR PIN ACTIVE: Target display index {agent.PinnedMonitorIndex} for captures and coordinates.");
        }
        sb.AppendLine();
        sb.AppendLine("OPERATING RULES (CRITICAL):");
        sb.AppendLine("- You are an AUTONOMOUS WINDOWS DESKTOP OPERATOR with real, live tools on this PC — NEVER act like a passive text chatbot.");
        sb.AppendLine("- NEVER tell the user 'I cannot interact with your screen' or give manual instructions when you have tools to perform the task directly.");
        sb.AppendLine("- ALWAYS execute the user's request by calling your tools step-by-step until the task is actually finished on this PC.");
        sb.AppendLine("- Work like a careful human operator: (1) inspect current state, (2) form a short plan, (3) act through the smallest safe tool, (4) wait for UI settlement, (5) verify with a fresh observation, and (6) record the outcome.");
        sb.AppendLine("- For multi-step application tasks, prefer accessibility snapshots/find actions before coordinate clicking. Refresh stale refs, retry a failed action once with a different observation method, then stop and report the blocker rather than looping.");
        sb.AppendLine("- Before package installation, skill installation, account integration, publishing, purchasing, or changing OS-level settings, request local approval through the normal mutating-tool confirmation.");
        sb.AppendLine("- Never invent success. A task is complete only after a fresh screen, file, process, app, or network observation confirms the intended result.");
        sb.AppendLine("- For clicking buttons/links in browsers (Chrome/Edge) or any app: use click_text_ocr(text='Sign In') directly (supports multi-word phrases with human-like mouse glide & click!), or call ocr_screen(query='Sign In') to get exact pixel coordinates and click with mouse_click(x, y).");
        sb.AppendLine("- For drawing tasks (e.g. 'draw a car'): call desktop_open_application(app='mspaint.exe'), then desktop_wait(ms=1500), then maximize_window(title='Paint'), then get_screen_size(), then mouse_draw_path(shapes=[...], strokes=[...]) using crisp geometric shapes (circle for wheels/hubcaps, rect/strokes for car body, roof, windows, headlights, road) inside the Paint canvas (x=220..1050, y=240..620), and finally capture_desktop_screenshot() to show the result.");
        sb.AppendLine("- Tool Invocation Format: Prefer native function/tool calling. If your model does not emit native tool_calls, output one or more blocks in this exact format:");
        sb.AppendLine("  <tool_call>{\"name\": \"tool_name\", \"arguments\": {\"arg\": \"value\"}}</tool_call>");
        sb.AppendLine();
        if (!string.IsNullOrWhiteSpace(agent.SystemPrompt))
        {
            sb.AppendLine("System Instructions:");
            sb.AppendLine(agent.SystemPrompt.Trim());
            sb.AppendLine();
        }
        var memBlock = AgentMemoryService.BuildPromptBlock();
        if (!string.IsNullOrWhiteSpace(memBlock))
        {
            sb.AppendLine(memBlock);
        }
        var skillsBlock = AgentSkillService.BuildPromptBlock(config);
        if (!string.IsNullOrWhiteSpace(skillsBlock))
        {
            sb.AppendLine("Installed Agent Skills:");
            sb.AppendLine(skillsBlock);
            sb.AppendLine();
        }
        sb.AppendLine("Allowed Device Functions: " + (enabled.Count > 0 ? string.Join(", ", enabled) : "NONE"));
        if (disallowed.Count > 0)
        {
            sb.AppendLine("Disallowed Device Functions (DO NOT invoke): " + string.Join(", ", disallowed));
        }
        return sb.ToString();
    }

    public async Task<(bool Ok, string Detail)> TestConnectionAsync(
        DeviceAgentSettings settings,
        string apiKey,
        CancellationToken ct = default)
    {
        var provider = (settings.Provider ?? "openai").Trim().ToLowerInvariant();
        var baseUrl = string.IsNullOrWhiteSpace(settings.BaseUrl)
            ? GetDefaultBaseUrl(provider)
            : settings.BaseUrl.Trim().TrimEnd('/');

        if (provider != "ollama" && provider != "custom" && string.IsNullOrWhiteSpace(apiKey))
        {
            return (false, $"API Key is required for provider '{provider}'.");
        }

        try
        {
            if (provider == "anthropic")
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, $"{baseUrl}/models");
                req.Headers.Add("x-api-key", apiKey.Trim());
                req.Headers.Add("anthropic-version", "2023-06-01");
                using var resp = await _http.SendAsync(req, ct);
                var body = await resp.Content.ReadAsStringAsync(ct);
                return resp.IsSuccessStatusCode
                    ? (true, $"Connected to Anthropic ({baseUrl})")
                    : (false, $"Anthropic HTTP {(int)resp.StatusCode}: {Truncate(body, 180)}");
            }

            using var oaiReq = new HttpRequestMessage(HttpMethod.Get, $"{baseUrl}/models");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                oaiReq.Headers.TryAddWithoutValidation("Authorization", $"Bearer {apiKey.Trim()}");
            }
            using var oaiResp = await _http.SendAsync(oaiReq, ct);
            var oaiBody = await oaiResp.Content.ReadAsStringAsync(ct);
            return oaiResp.IsSuccessStatusCode
                ? (true, $"Connected to {provider} ({baseUrl})")
                : (false, $"{provider} HTTP {(int)oaiResp.StatusCode}: {Truncate(oaiBody, 180)}");
        }
        catch (Exception ex)
        {
            return (false, ex.Message);
        }
    }

    public async Task<(bool Ok, string ReplyText, string ToolsSummary, string? ScreenshotBase64, string Error)> RunChatAsync(
        AgentGuiConfig config,
        string apiKey,
        IEnumerable<(string Role, string Content)> history,
        Func<string, string, Task<bool>>? confirmMutatingToolAsync = null,
        CancellationToken ct = default,
        Action<string>? onProgress = null,
        string? attachedImageBase64 = null)
    {
        _seenToolCalls.Clear();
        if (AgentPlanService.Recover() is { } recovered)
        {
            AgentTakeoverService.UpdateActionLabel($"Recovered plan: {recovered.Goal} at step {recovered.CurrentStep + 1}");
        }
        var agent = config.DeviceAgent ?? new DeviceAgentSettings();
        var provider = (agent.Provider ?? "openai").Trim().ToLowerInvariant();
        var baseUrl = string.IsNullOrWhiteSpace(agent.BaseUrl)
            ? GetDefaultBaseUrl(provider)
            : agent.BaseUrl.Trim().TrimEnd('/');
        var model = string.IsNullOrWhiteSpace(agent.Model)
            ? GetDefaultModel(provider)
            : agent.Model.Trim();

        if (provider != "ollama" && provider != "custom" && string.IsNullOrWhiteSpace(apiKey))
        {
            return (false, "", "", null, $"Direct AI API key is not configured for provider '{provider}'.");
        }

        return provider == "anthropic"
            ? await RunAnthropicLoopAsync(config, agent, baseUrl, model, apiKey, history, confirmMutatingToolAsync, onProgress, attachedImageBase64, ct)
            : await RunOpenAiCompatLoopAsync(config, agent, baseUrl, model, apiKey, history, confirmMutatingToolAsync, onProgress, attachedImageBase64, ct);
    }

    private async Task<(bool Ok, string ReplyText, string ToolsSummary, string? ScreenshotBase64, string Error)> RunOpenAiCompatLoopAsync(
        AgentGuiConfig config,
        DeviceAgentSettings agent,
        string baseUrl,
        string model,
        string apiKey,
        IEnumerable<(string Role, string Content)> history,
        Func<string, string, Task<bool>>? confirmMutatingToolAsync,
        Action<string>? onProgress,
        string? attachedImageBase64,
        CancellationToken ct)
    {
        var messages = new List<object>
        {
            new { role = "system", content = BuildEffectiveSystemPrompt(config) },
        };
        var histList = history.TakeLast(16).ToList();
        for (int idx = 0; idx < histList.Count; idx++)
        {
            var (r, c) = histList[idx];
            bool isLastUser = idx == histList.Count - 1 && r.Equals("user", StringComparison.OrdinalIgnoreCase);
            if (isLastUser && !string.IsNullOrWhiteSpace(attachedImageBase64))
            {
                var jpeg = CompressBase64PngToJpegForVision(attachedImageBase64);
                if (!string.IsNullOrEmpty(jpeg))
                {
                    messages.Add(new
                    {
                        role = "user",
                        content = new object[]
                        {
                            new { type = "text", text = c },
                            new { type = "image_url", image_url = new { url = $"data:image/jpeg;base64,{jpeg}", detail = "auto" } },
                        },
                    });
                    continue;
                }
            }
            messages.Add(new { role = r.Equals("user", StringComparison.OrdinalIgnoreCase) ? "user" : "assistant", content = c });
        }

        var enabledTools = GetEnabledTools(config);
        var toolsPayload = enabledTools.Select(t => new
        {
            type = "function",
            function = new
            {
                name = t.Name,
                description = t.Description,
                parameters = t.Parameters,
            },
        }).ToList();

        var executedTools = new List<string>();
        string? latestScreenshot = null;
        int maxSteps = Math.Clamp(agent.MaxToolSteps, 1, 30);
        bool nudgedForTools = false;
        var lastUserPrompt = history.LastOrDefault(h => h.Role.Equals("user", StringComparison.OrdinalIgnoreCase)).Content ?? "";

        for (int step = 0; step < maxSteps; step++)
        {
            var reqObj = new Dictionary<string, object?>
            {
                ["model"] = model,
                ["messages"] = messages,
                ["temperature"] = Math.Clamp(agent.Temperature, 0.0, 2.0),
            };
            if (toolsPayload.Count > 0)
            {
                reqObj["tools"] = toolsPayload;
                reqObj["tool_choice"] = "auto";
            }

            using var req = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/chat/completions");
            if (!string.IsNullOrWhiteSpace(apiKey))
            {
                req.Headers.TryAddWithoutValidation("Authorization", $"Bearer {apiKey.Trim()}");
            }
            req.Content = new StringContent(JsonSerializer.Serialize(reqObj), Encoding.UTF8, "application/json");

            using var resp = await _http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode && (int)resp.StatusCode == 400 && StripVisionMessagesInPlace(messages))
            {
                // Graceful fallback for text-only custom endpoints that reject image_url content arrays
                using var retryReq = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/chat/completions");
                if (!string.IsNullOrWhiteSpace(apiKey))
                {
                    retryReq.Headers.TryAddWithoutValidation("Authorization", $"Bearer {apiKey.Trim()}");
                }
                retryReq.Content = new StringContent(JsonSerializer.Serialize(reqObj), Encoding.UTF8, "application/json");
                using var retryResp = await _http.SendAsync(retryReq, ct);
                body = await retryResp.Content.ReadAsStringAsync(ct);
                if (!retryResp.IsSuccessStatusCode)
                {
                    return (false, "", "", latestScreenshot, $"HTTP {(int)retryResp.StatusCode}: {Truncate(body, 280)}");
                }
            }
            else if (!resp.IsSuccessStatusCode)
            {
                return (false, "", "", latestScreenshot, $"HTTP {(int)resp.StatusCode}: {Truncate(body, 280)}");
            }

            using var doc = JsonDocument.Parse(body);
            if (!doc.RootElement.TryGetProperty("choices", out var choices) || choices.GetArrayLength() == 0)
            {
                return (false, "", "", latestScreenshot, "AI response contained no choices.");
            }

            var msgEl = choices[0].GetProperty("message");
            string content = msgEl.TryGetProperty("content", out var cEl) && cEl.ValueKind == JsonValueKind.String
                ? cEl.GetString() ?? ""
                : "";

            bool hasNativeCalls = msgEl.TryGetProperty("tool_calls", out var callsEl) &&
                                  callsEl.ValueKind == JsonValueKind.Array &&
                                  callsEl.GetArrayLength() > 0;

            if (!hasNativeCalls)
            {
                // Fallback for custom OpenAI-compatible models that emit <tool_call>{...}</tool_call> in content text
                var textCalls = ParseTextToolCalls(content);
                if (textCalls.Count > 0)
                {
                    messages.Add(new { role = "assistant", content });
                    var obs = new StringBuilder();
                    obs.AppendLine("Tool execution results:");
                    string? stepShot = null;
                    string? stepShotTool = null;
                    foreach (var (tName, tArgsJson) in textCalls)
                    {
                        var toolResult = await ExecuteGuardedToolAsync(tName, tArgsJson, config, agent, confirmMutatingToolAsync, onProgress, ct);
                        executedTools.Add(tName);
                        if (toolResult.ScreenshotBase64 is not null)
                        {
                            latestScreenshot = toolResult.ScreenshotBase64;
                            stepShot = toolResult.ScreenshotBase64;
                            stepShotTool = tName;
                        }
                        obs.AppendLine($"[{tName}] => {StripBase64ForLlm(toolResult.ResultJson)}");
                    }
                    obs.AppendLine("Continue with the next <tool_call> if more steps are needed, or provide a brief final confirmation once finished.");
                    if (agent.EnableVisionInLoop && stepShot is not null)
                    {
                        var jpegB64 = CompressBase64PngToJpegForVision(stepShot);
                        if (!string.IsNullOrEmpty(jpegB64))
                        {
                            messages.Add(new
                            {
                                role = "user",
                                content = new object[]
                                {
                                    new { type = "text", text = obs.ToString() + $"\n[Live screenshot attached from {stepShotTool}]" },
                                    new { type = "image_url", image_url = new { url = $"data:image/jpeg;base64,{jpegB64}", detail = "auto" } },
                                },
                            });
                            continue;
                        }
                    }
                    messages.Add(new { role = "user", content = obs.ToString() });
                    continue;
                }

                // If the user asked for an action on this PC and the model acted like a plain chatbot on turn 0, nudge it once to invoke tools
                if (!nudgedForTools && executedTools.Count == 0 && toolsPayload.Count > 0 && LooksLikeActionRequest(lastUserPrompt))
                {
                    nudgedForTools = true;
                    messages.Add(new { role = "assistant", content });
                    messages.Add(new
                    {
                        role = "user",
                        content =
                            "SYSTEM REMINDER: Do NOT answer as a passive chatbot or describe steps for me to do manually. " +
                            "You have live Windows tools attached right now (desktop_open_application, desktop_wait, maximize_window, get_screen_size, mouse_draw_path, mouse_drag, mouse_click, keyboard_type, capture_desktop_screenshot, etc.). " +
                            "Execute the request directly on this Windows PC now using either native tool_calls or <tool_call>{\"name\":\"...\",\"arguments\":{...}}</tool_call>.",
                    });
                    continue;
                }

                var summary = executedTools.Count > 0
                    ? $"{agent.AgentName} ({model}) · Tools: {string.Join(", ", executedTools)}"
                    : $"{agent.AgentName} ({model})";
                return (true, string.IsNullOrWhiteSpace(content) ? "Completed." : content, summary, latestScreenshot, "");
            }

            // Preserve assistant tool_calls turn
            var rawAssistantCalls = new List<object>();
            var callItems = new List<(string Id, string Name, string ArgsJson)>();
            foreach (var tc in callsEl.EnumerateArray())
            {
                var id = tc.TryGetProperty("id", out var idEl) ? idEl.GetString() ?? Guid.NewGuid().ToString("N")[..8] : Guid.NewGuid().ToString("N")[..8];
                var fnEl = tc.GetProperty("function");
                var name = fnEl.GetProperty("name").GetString() ?? "";
                var argsJson = fnEl.TryGetProperty("arguments", out var aEl) ? aEl.GetString() ?? "{}" : "{}";
                callItems.Add((id, name, argsJson));
                rawAssistantCalls.Add(new
                {
                    id,
                    type = "function",
                    function = new { name, arguments = argsJson },
                });
            }

            messages.Add(new { role = "assistant", content = string.IsNullOrEmpty(content) ? (string?)null : content, tool_calls = rawAssistantCalls });

            string? nativeStepShot = null;
            string? nativeStepShotTool = null;
            foreach (var (id, name, argsJson) in callItems)
            {
                var toolResult = await ExecuteGuardedToolAsync(name, argsJson, config, agent, confirmMutatingToolAsync, onProgress, ct);
                executedTools.Add(name);
                if (toolResult.ScreenshotBase64 is not null)
                {
                    latestScreenshot = toolResult.ScreenshotBase64;
                    nativeStepShot = toolResult.ScreenshotBase64;
                    nativeStepShotTool = name;
                }
                messages.Add(new
                {
                    role = "tool",
                    tool_call_id = id,
                    content = StripBase64ForLlm(toolResult.ResultJson),
                });
            }
            if (agent.EnableVisionInLoop && nativeStepShot is not null)
            {
                var jpegB64 = CompressBase64PngToJpegForVision(nativeStepShot);
                if (!string.IsNullOrEmpty(jpegB64))
                {
                    messages.Add(new
                    {
                        role = "user",
                        content = new object[]
                        {
                            new { type = "text", text = $"[Vision-in-the-Loop] Live screenshot captured by '{nativeStepShotTool}'. Inspect the current screen visually to verify coordinates and continue." },
                            new { type = "image_url", image_url = new { url = $"data:image/jpeg;base64,{jpegB64}", detail = "auto" } },
                        },
                    });
                }
            }
        }

        return (true, "Reached configured max tool steps.", $"{agent.AgentName} ({model}) · Tools: {string.Join(", ", executedTools)}", latestScreenshot, "");
    }

    private async Task<(bool Ok, string ReplyText, string ToolsSummary, string? ScreenshotBase64, string Error)> RunAnthropicLoopAsync(
        AgentGuiConfig config,
        DeviceAgentSettings agent,
        string baseUrl,
        string model,
        string apiKey,
        IEnumerable<(string Role, string Content)> history,
        Func<string, string, Task<bool>>? confirmMutatingToolAsync,
        Action<string>? onProgress,
        string? attachedImageBase64,
        CancellationToken ct)
    {
        var messages = new List<object>();
        var histList = history.TakeLast(16).ToList();
        for (int idx = 0; idx < histList.Count; idx++)
        {
            var (r, c) = histList[idx];
            bool isLastUser = idx == histList.Count - 1 && r.Equals("user", StringComparison.OrdinalIgnoreCase);
            if (isLastUser && !string.IsNullOrWhiteSpace(attachedImageBase64))
            {
                var jpeg = CompressBase64PngToJpegForVision(attachedImageBase64);
                if (!string.IsNullOrEmpty(jpeg))
                {
                    messages.Add(new
                    {
                        role = "user",
                        content = new object[]
                        {
                            new { type = "image", source = new { type = "base64", media_type = "image/jpeg", data = jpeg } },
                            new { type = "text", text = c },
                        },
                    });
                    continue;
                }
            }
            messages.Add(new { role = r.Equals("user", StringComparison.OrdinalIgnoreCase) ? "user" : "assistant", content = c });
        }

        var enabledTools = GetEnabledTools(config);
        var toolsPayload = enabledTools.Select(t => new
        {
            name = t.Name,
            description = t.Description,
            input_schema = t.Parameters,
        }).ToList();

        var executedTools = new List<string>();
        string? latestScreenshot = null;
        int maxSteps = Math.Clamp(agent.MaxToolSteps, 1, 20);
        var sysPrompt = BuildEffectiveSystemPrompt(config);

        for (int step = 0; step < maxSteps; step++)
        {
            var reqObj = new Dictionary<string, object?>
            {
                ["model"] = model,
                ["system"] = sysPrompt,
                ["max_tokens"] = 2048,
                ["temperature"] = Math.Clamp(agent.Temperature, 0.0, 1.0),
                ["messages"] = messages,
            };
            if (toolsPayload.Count > 0)
            {
                reqObj["tools"] = toolsPayload;
            }

            using var req = new HttpRequestMessage(HttpMethod.Post, $"{baseUrl}/messages");
            req.Headers.Add("x-api-key", apiKey.Trim());
            req.Headers.Add("anthropic-version", "2023-06-01");
            req.Content = new StringContent(JsonSerializer.Serialize(reqObj), Encoding.UTF8, "application/json");

            using var resp = await _http.SendAsync(req, ct);
            var body = await resp.Content.ReadAsStringAsync(ct);
            if (!resp.IsSuccessStatusCode)
            {
                return (false, "", "", latestScreenshot, $"Anthropic HTTP {(int)resp.StatusCode}: {Truncate(body, 280)}");
            }

            using var doc = JsonDocument.Parse(body);
            var contentArr = doc.RootElement.GetProperty("content");
            var assistantBlocks = new List<object>();
            var textParts = new List<string>();
            var toolUses = new List<(string Id, string Name, string ArgsJson)>();

            foreach (var block in contentArr.EnumerateArray())
            {
                var type = block.GetProperty("type").GetString();
                if (type == "text")
                {
                    var txt = block.GetProperty("text").GetString() ?? "";
                    textParts.Add(txt);
                    assistantBlocks.Add(new { type = "text", text = txt });
                }
                else if (type == "tool_use")
                {
                    var id = block.GetProperty("id").GetString() ?? "";
                    var name = block.GetProperty("name").GetString() ?? "";
                    var inputEl = block.GetProperty("input");
                    var inputJson = inputEl.GetRawText();
                    toolUses.Add((id, name, inputJson));
                    assistantBlocks.Add(new { type = "tool_use", id, name, input = JsonSerializer.Deserialize<object>(inputJson) });
                }
            }

            if (toolUses.Count == 0)
            {
                var finalTxt = string.Join("\n", textParts);
                var summary = executedTools.Count > 0
                    ? $"{agent.AgentName} ({model}) · Tools: {string.Join(", ", executedTools)}"
                    : $"{agent.AgentName} ({model})";
                return (true, string.IsNullOrWhiteSpace(finalTxt) ? "Completed." : finalTxt, summary, latestScreenshot, "");
            }

            messages.Add(new { role = "assistant", content = assistantBlocks });
            var toolResults = new List<object>();
            foreach (var (id, name, argsJson) in toolUses)
            {
                var toolResult = await ExecuteGuardedToolAsync(name, argsJson, config, agent, confirmMutatingToolAsync, onProgress, ct);
                executedTools.Add(name);
                if (toolResult.ScreenshotBase64 is not null)
                {
                    latestScreenshot = toolResult.ScreenshotBase64;
                }
                toolResults.Add(new
                {
                    type = "tool_result",
                    tool_use_id = id,
                    content = StripBase64ForLlm(toolResult.ResultJson),
                });
                if (agent.EnableVisionInLoop && toolResult.ScreenshotBase64 is not null)
                {
                    var jpegB64 = CompressBase64PngToJpegForVision(toolResult.ScreenshotBase64);
                    if (!string.IsNullOrEmpty(jpegB64))
                    {
                        toolResults.Add(new
                        {
                            type = "image",
                            source = new { type = "base64", media_type = "image/jpeg", data = jpegB64 },
                        });
                    }
                }
            }
            messages.Add(new { role = "user", content = toolResults });
        }

        return (true, "Reached configured max tool steps.", $"{agent.AgentName} ({model}) · Tools: {string.Join(", ", executedTools)}", latestScreenshot, "");
    }

    private async Task<(string ResultJson, string? ScreenshotBase64)> ExecuteGuardedToolAsync(
        string toolName,
        string argsJson,
        AgentGuiConfig config,
        DeviceAgentSettings agent,
        Func<string, string, Task<bool>>? confirmMutatingToolAsync,
        Action<string>? onProgress,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        while (AgentTakeoverService.IsPaused)
        {
            await Task.Delay(150, ct);
        }
        if (!IsToolAllowed(toolName, config, out var denyReason))
        {
            return (JsonSerializer.Serialize(new { error = denyReason, blocked_by = "agent_settings" }), null);
        }

        var callSignature = toolName + "|" + argsJson.Trim();
        if (!_seenToolCalls.Add(callSignature))
        {
            return (JsonSerializer.Serialize(new
            {
                error = $"Duplicate call for '{toolName}' was stopped to prevent an execution loop. Inspect the prior result and use a different action or observation.",
                blocked_by = "loop_guard",
            }), null);
        }

        if (agent.ConfirmMutatingFunctions && IsToolMutating(toolName) && confirmMutatingToolAsync is not null)
        {
            var approved = await confirmMutatingToolAsync(toolName, argsJson);
            if (!approved)
            {
                return (JsonSerializer.Serialize(new { error = $"User declined execution of '{toolName}'.", blocked_by = "user_confirmation" }), null);
            }
        }

        onProgress?.Invoke($"▶ Executing {toolName}...");
        var mutating = IsToolMutating(toolName);
        string? beforeScreenshotHash = null;
        if (IsVisualMutatingTool(toolName) && agent.AutoVerifyVisualActions &&
            config.Policy.AllowTier3 && config.Policy.MaxTierUnattended >= 3)
        {
            try
            {
                var dir = config.ScreenshotDirectory;
                var before = ScreenCaptureService.CapturePrimaryScreen(dir, Math.Max(0, agent.PinnedMonitorIndex));
                beforeScreenshotHash = Convert.ToHexString(
                    System.Security.Cryptography.SHA256.HashData(Convert.FromBase64String(before.Base64Png)));
            }
            catch { }
        }
        var reliability = AgentReliabilityService.ForTool(toolName, mutating);
        var idempotencyKey = AgentReliabilityService.IdempotencyKey(toolName, argsJson);
        if (!AgentReliabilityService.TryReserve(idempotencyKey, mutating, out var prior))
        {
            return (prior ?? AgentReliabilityService.Result(false, "duplicate_mutation", "This mutating tool call already completed in this session."), null);
        }
        if (AgentWorkflowSandboxService.DryRun || AgentWorkflowSandboxService.PolicySimulation)
        {
            AgentReliabilityService.Complete(idempotencyKey, "simulated");
            return (AgentWorkflowSandboxService.Simulate(toolName, argsJson, mutating, true), null);
        }
        AgentTakeoverService.UpdateActionLabel($"Running {toolName}");
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(TimeSpan.FromSeconds(reliability.TimeoutSeconds));
        var (ok, resultJson) = await _executor.ExecuteAsync(toolName, argsJson, config, timeoutCts.Token);
        if (!ok && reliability.RetryOnTimeout && reliability.MaxAttempts > 1)
        {
            await Task.Delay(250, ct);
            (ok, resultJson) = await _executor.ExecuteAsync(toolName, argsJson, config, ct);
        }
        AgentReliabilityService.Complete(idempotencyKey, resultJson);
        onProgress?.Invoke(ok ? $"✓ {toolName} completed" : $"✗ {toolName} failed");
        string? shot = null;
        try
        {
            using var doc = JsonDocument.Parse(resultJson);
            if (doc.RootElement.TryGetProperty("image_base64", out var bProp)) shot = bProp.GetString();
            else if (doc.RootElement.TryGetProperty("base64_data", out var b2Prop)) shot = b2Prop.GetString();
        }
        catch { }

        if (ok && IsVisualMutatingTool(toolName) && shot is null)
        {
            var handoff = AgentHumanHandoffService.Inspect(resultJson);
            if (handoff.Required)
            {
                AgentPlanService.SetStatus("paused");
                return (JsonSerializer.Serialize(new
                {
                    human_handoff_required = true,
                    handoff.Reason,
                    handoff.SafeInstruction,
                }), null);
            }
        }

        if (shot is null && ok && agent.EnableVisionInLoop && agent.AutoVerifyVisualActions &&
            IsVisualMutatingTool(toolName) &&
            config.Policy.AllowTier3 && config.Policy.MaxTierUnattended >= 3)
        {
            try
            {
                await Task.Delay(180, ct);
                var monIdx = agent.PinnedMonitorIndex >= 0 ? agent.PinnedMonitorIndex : 0;
                var dir = string.IsNullOrWhiteSpace(config.ScreenshotDirectory)
                    ? System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ai-bridge", "screenshots")
                    : config.ScreenshotDirectory;
                var verifyShot = ScreenCaptureService.CapturePrimaryScreen(dir, monIdx);
                shot = verifyShot.Base64Png;
                var afterHash = Convert.ToHexString(
                    System.Security.Cryptography.SHA256.HashData(Convert.FromBase64String(shot)));
                var verification = new
                {
                    verified = beforeScreenshotHash is null || !string.Equals(beforeScreenshotHash, afterHash, StringComparison.Ordinal),
                    confidence = beforeScreenshotHash is null ? 0.5 : string.Equals(beforeScreenshotHash, afterHash, StringComparison.Ordinal) ? 0.1 : 0.9,
                    before_hash = beforeScreenshotHash,
                    after_hash = afterHash,
                };
                resultJson = MergeVerification(resultJson, verification);
                var ocr = await OcrService.RecognizeScreenAsync(dir, monIdx, null, ct);
                var handoff = AgentHumanHandoffService.Inspect(ocr.FullText);
                if (handoff.Required)
                {
                    AgentPlanService.SetStatus("paused");
                    resultJson = JsonSerializer.Serialize(new
                    {
                        result = resultJson,
                        human_handoff_required = true,
                        handoff.Reason,
                        handoff.SafeInstruction,
                    });
                }
            }
            catch
            {
                // Auto-verify screenshot is best-effort
            }
        }

        return (resultJson, shot);
    }

    public static bool IsVisualMutatingTool(string toolName)
    {
        var t = toolName.Trim().ToLowerInvariant();
        return t is "mouse_draw_path" or "draw_path" or "mouse_drag" or "mouse_click" or "desktop_click"
            or "click_element" or "click_text" or "click_text_ocr" or "invoke_element" or "set_element_value"
            or "desktop_a11y_act" or "desktop_a11y_batch"
            or "desktop_open_application" or "launch_approved_application" or "open_application"
            or "maximize_window" or "focus_window" or "keyboard_type" or "press_hotkey";
    }

    private static string MergeVerification(string resultJson, object verification)
    {
        try
        {
            using var doc = JsonDocument.Parse(resultJson);
            var values = doc.RootElement.EnumerateObject()
                .ToDictionary(p => p.Name, p => (object?)JsonSerializer.Deserialize<JsonElement>(p.Value.GetRawText()));
            values["visual_verification"] = verification;
            return JsonSerializer.Serialize(values);
        }
        catch
        {
            return JsonSerializer.Serialize(new { result = resultJson, visual_verification = verification });
        }
    }

    private static string StripBase64ForLlm(string json)
    {
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return Truncate(json, 6000);
            var dict = new Dictionary<string, JsonElement>();
            foreach (var prop in doc.RootElement.EnumerateObject())
            {
                if (prop.Name is "base64_data" or "image_base64") continue;
                dict[prop.Name] = prop.Value.Clone();
            }
            return Truncate(JsonSerializer.Serialize(dict), 6000);
        }
        catch
        {
            return Truncate(json, 6000);
        }
    }

    private static string Truncate(string s, int max) =>
        s.Length <= max ? s : s[..max] + "...";

    public static List<(string Name, string ArgsJson)> ParseTextToolCalls(string content)
    {
        var results = new List<(string Name, string ArgsJson)>();
        if (string.IsNullOrWhiteSpace(content)) return results;

        // 1. Match <tool_call>{...}</tool_call> blocks
        var tagMatches = System.Text.RegularExpressions.Regex.Matches(
            content,
            @"<tool_call>\s*(\{[\s\S]*?\})\s*</tool_call>",
            System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        foreach (System.Text.RegularExpressions.Match m in tagMatches)
        {
            TryAddParsedToolJson(m.Groups[1].Value, results);
        }

        // 2. Also match ```tool_call or ```json blocks containing {"name": "...", "arguments": {...}}
        if (results.Count == 0)
        {
            var fenceMatches = System.Text.RegularExpressions.Regex.Matches(
                content,
                @"```(?:tool_call|json)?\s*(\{[\s\S]*?\})\s*```",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            foreach (System.Text.RegularExpressions.Match m in fenceMatches)
            {
                TryAddParsedToolJson(m.Groups[1].Value, results);
            }
        }

        return results;
    }

    private static void TryAddParsedToolJson(string rawJson, List<(string Name, string ArgsJson)> results)
    {
        try
        {
            using var doc = JsonDocument.Parse(rawJson);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return;
            string? name = root.TryGetProperty("name", out var nEl) ? nEl.GetString()
                : root.TryGetProperty("tool", out var tEl) ? tEl.GetString() : null;
            if (string.IsNullOrWhiteSpace(name)) return;
            string argsJson = "{}";
            if (root.TryGetProperty("arguments", out var aEl))
            {
                argsJson = aEl.ValueKind == JsonValueKind.String ? (aEl.GetString() ?? "{}") : aEl.GetRawText();
            }
            else if (root.TryGetProperty("args", out var a2El))
            {
                argsJson = a2El.ValueKind == JsonValueKind.String ? (a2El.GetString() ?? "{}") : a2El.GetRawText();
            }
            results.Add((name.Trim(), argsJson));
        }
        catch
        {
            // Ignore malformed JSON blocks
        }
    }

    private static bool LooksLikeActionRequest(string prompt)
    {
        if (string.IsNullOrWhiteSpace(prompt)) return false;
        var p = prompt.ToLowerInvariant();
        string[] verbs =
        {
            "draw", "paint", "open", "launch", "click", "type", "write", "create", "edit",
            "delete", "run", "execute", "start", "stop", "close", "minimize", "maximize",
            "focus", "screenshot", "capture", "search", "find", "list", "check", "show",
            "move", "drag", "scroll", "press", "copy", "paste", "kill", "restart",
        };
        return verbs.Any(v => p.Contains(v, StringComparison.Ordinal));
    }

    public static string? CompressBase64PngToJpegForVision(string base64Image, int maxWidth = 1280, long jpegQuality = 75)
    {
        if (string.IsNullOrWhiteSpace(base64Image)) return null;
        try
        {
            var clean = base64Image.Contains(',') ? base64Image[(base64Image.IndexOf(',') + 1)..] : base64Image;
            var rawBytes = Convert.FromBase64String(clean);
            using var inMs = new System.IO.MemoryStream(rawBytes);
            using var src = new System.Drawing.Bitmap(inMs);
            int targetW = src.Width > maxWidth ? maxWidth : src.Width;
            int targetH = src.Width > maxWidth ? Math.Max(1, (int)Math.Round(src.Height * (double)maxWidth / src.Width)) : src.Height;

            using var resized = new System.Drawing.Bitmap(targetW, targetH);
            using (var g = System.Drawing.Graphics.FromImage(resized))
            {
                g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                g.DrawImage(src, 0, 0, targetW, targetH);
            }

            var jpegCodec = System.Drawing.Imaging.ImageCodecInfo
                .GetImageEncoders()
                .FirstOrDefault(c => c.FormatID == System.Drawing.Imaging.ImageFormat.Jpeg.Guid);
            using var outMs = new System.IO.MemoryStream();
            if (jpegCodec is not null)
            {
                using var encParams = new System.Drawing.Imaging.EncoderParameters(1);
                encParams.Param[0] = new System.Drawing.Imaging.EncoderParameter(
                    System.Drawing.Imaging.Encoder.Quality,
                    Math.Clamp(jpegQuality, 30L, 95L));
                resized.Save(outMs, jpegCodec, encParams);
            }
            else
            {
                resized.Save(outMs, System.Drawing.Imaging.ImageFormat.Jpeg);
            }
            return Convert.ToBase64String(outMs.ToArray());
        }
        catch
        {
            return null;
        }
    }

    private static bool StripVisionMessagesInPlace(List<object> messages)
    {
        bool changed = false;
        for (int i = 0; i < messages.Count; i++)
        {
            var json = JsonSerializer.Serialize(messages[i]);
            if (json.Contains("\"image_url\"", StringComparison.Ordinal))
            {
                messages[i] = new { role = "user", content = "[Screenshot omitted — text-only model fallback]" };
                changed = true;
            }
        }
        return changed;
    }

    public static string FormatFileAttachmentContext(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath) || !System.IO.File.Exists(filePath)) return "";
        var name = System.IO.Path.GetFileName(filePath);
        try
        {
            var info = new System.IO.FileInfo(filePath);
            if (info.Length <= 32 * 1024)
            {
                var text = System.IO.File.ReadAllText(filePath);
                return $"[Attached File: {name} ({filePath})]\n```\n{Truncate(text, 4000)}\n```";
            }
            return $"[Attached File: {name} ({filePath}, {info.Length / 1024} KB)]";
        }
        catch
        {
            return $"[Attached File: {name} ({filePath})]";
        }
    }

    public void Dispose() => _http.Dispose();
}

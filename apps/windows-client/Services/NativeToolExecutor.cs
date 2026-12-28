using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using AIBridgeClient.Models;

namespace AIBridgeClient.Services;

public sealed class NativeToolExecutor
{
    private static long? _lastDesktopTargetHandle;
    private static string? _lastDesktopTargetTitle;
    private readonly SystemMonitorService _monitor;
    private readonly string _screenshotDir;

    public NativeToolExecutor(SystemMonitorService monitor, string screenshotDir)
    {
        _monitor = monitor;
        _screenshotDir = screenshotDir;
    }

    public async Task<(bool Ok, string ResultJson)> ExecuteAsync(
        string toolName,
        string argsJson,
        AgentGuiConfig config,
        CancellationToken ct)
    {
        var tool = NormalizeToolName(toolName);
        using var doc = JsonDocument.Parse(string.IsNullOrWhiteSpace(argsJson) ? "{}" : argsJson);
        var args = doc.RootElement;

        try
        {
            object result = tool switch
            {
                "get_system_info" or "system_info" or "windows_system_info" => GetSystemInfo(),
                "get_resource_usage" => _monitor.Sample(),
                "get_memory_usage" => GetMemoryUsage(),
                "get_disk_usage" => GetDiskUsage(),
                "get_network_info" => GetNetworkInfo(),
                "get_service_status" or "windows_service_status" => await GetServiceStatusAsync(args, ct),
                "get_recent_logs" or "windows_event_logs" => await GetEventLogsAsync(args, ct),
                "list_processes" => ListProcesses(args),
                "kill_process" or "stop_process" => KillProcess(config, args),
                "list_drives" or "get_drives" => ListDrives(config),
                "list_directory" or "browse_pc" => ListDirectory(config, args),
                "read_pc_file" => ReadPcFile(config, args),
                "write_pc_file" => WritePcFile(config, args),
                "list_workspace" => ListWorkspace(config, args),
                "read_workspace_file" or "read_file" => ReadWorkspaceFile(config, args),
                "search_workspace" => SearchWorkspace(config, args),
                "create_workspace_file" or "write_file" => CreateWorkspaceFile(config, args),
                "edit_workspace_file" => EditWorkspaceFile(config, args),
                "move_workspace_file" => MoveWorkspaceFile(config, args),
                "delete_workspace_file" => DeleteWorkspaceFile(config, args),
                "get_monitors" or "desktop_get_monitors" => new { monitors = ScreenCaptureService.GetMonitors() },
                "get_screen_size" => GetScreenSize(),
                "get_desktop_status" or "desktop_get_status" => new
                {
                    pipe_available = NamedPipeBridge.IsDesktopAgentAvailable(config.DesktopPipeName),
                    pipe_name = string.IsNullOrWhiteSpace(config.DesktopPipeName) ? NamedPipeBridge.PipeName : config.DesktopPipeName,
                    cpp_native_dll_loaded = CppNativeBridge.IsAvailable(),
                    interactive_session = Environment.UserInteractive,
                    session_id = NativeToolExecutor.GetCurrentSessionId(),
                    secure_desktop = CppNativeBridge.LastMetrics.SecureDesktop != 0,
                    input_permissions = new
                    {
                        allow_desktop_control = CppNativeBridge.InputDesktopAllowed,
                        allow_clipboard = CppNativeBridge.InputClipboardAllowed,
                    },
                    cpp_capture_metrics = new
                    {
                        valid = CppNativeBridge.LastMetrics.Valid != 0,
                        from_dxgi = CppNativeBridge.LastMetrics.FromDxgi != 0,
                        secure_desktop = CppNativeBridge.LastMetrics.SecureDesktop != 0,
                        width = CppNativeBridge.LastMetrics.Width,
                        height = CppNativeBridge.LastMetrics.Height,
                        capture_time_ms = Math.Round(CppNativeBridge.LastMetrics.CaptureTimeMs, 2),
                        encode_time_ms = Math.Round(CppNativeBridge.LastMetrics.EncodeTimeMs, 2),
                        encoder_name = CppNativeBridge.LastMetrics.EncoderName ?? "",
                        held_keys = CppNativeBridge.GetHeldKeyCount(),
                    },
                    desktop_control_enabled = config.Policy.AllowDesktopControl,
                    unrestricted_apps_enabled = config.Policy.AllowUnrestrictedApps,
                    clipboard_enabled = config.Policy.AllowClipboard,
                    max_tier_unattended = config.Policy.MaxTierUnattended,
                    allowed_apps = config.Policy.AllowedApps,
                    screen_relay = ScreenRelayService.DescribeStatus(),
                    active_window = WindowManagementService.GetActiveWindowInfo(),
                    note = !Environment.UserInteractive
                        ? "Non-interactive session (Session 0 / SYSTEM): DXGI desktop capture and SendInput will fail. Run the WPF client or desktop helper in the logged-on user session."
                        : (CppNativeBridge.LastMetrics.SecureDesktop != 0
                            ? "Secure desktop active (UAC/login). Capture/input blocked until Default desktop returns."
                            : null),
                },
                "get_native_encode_status" or "probe_cpp_agent" or "cpp_agent_status" => new
                {
                    dll_available = CppNativeBridge.IsAvailable(),
                    pipe_available = NamedPipeBridge.IsDesktopAgentAvailable(config.DesktopPipeName),
                    probe_output = (await NamedPipeBridge.RunCppDesktopProbeAsync(
                        0,
                        Math.Clamp(config.CppAgent?.H264TargetFps ?? 30, 1, 60),
                        Math.Clamp(config.CppAgent?.H264BitrateKbps ?? 4500, 250, 50_000),
                        ct)).Response,
                },
                "run_cpp_self_tests" => new
                {
                    passed = (await NamedPipeBridge.RunCppSelfTestsAsync(ct)).Ok,
                    output = (await NamedPipeBridge.RunCppSelfTestsAsync(ct)).Output,
                },
                "set_h264_bitrate" => SetH264Bitrate(config, args),
                "list_desktop_windows" or "desktop_get_windows" => ListDesktopWindows(args),
                "get_active_window" => new { window = WindowManagementService.GetActiveWindowInfo() },
                "focus_window" => FocusDesktopWindow(config, args),
                "maximize_window" => ManageDesktopWindow(config, args, "maximize"),
                "minimize_window" => ManageDesktopWindow(config, args, "minimize"),
                "restore_window" => ManageDesktopWindow(config, args, "restore"),
                "close_window" => ManageDesktopWindow(config, args, "close"),
                "move_resize_window" => MoveResizeDesktopWindow(config, args),
                "launch_approved_application" or "desktop_open_application" or "open_application" => LaunchApprovedApplication(config, args),
                "get_clipboard" or "desktop_clipboard_get" => GetClipboard(config),
                "set_clipboard" or "desktop_clipboard_set" => SetClipboard(config, args),
                "get_ui_tree" or "find_elements" or "list_ui_elements" or "desktop_get_ui_elements" => FindUiElements(args),
                "desktop_a11y_status" => HybridA11yService.DescribeStatus(),
                "desktop_a11y_permissions" => HybridA11yService.CheckPermissions(),
                "desktop_a11y_snapshot" => HybridA11yService.CaptureSnapshot(
                    windowTitle: args.TryGetProperty("window_title", out var wtEl) ? wtEl.GetString() : (args.TryGetProperty("window", out var wEl) ? wEl.GetString() : null),
                    rootRef: args.TryGetProperty("root_ref", out var rrEl) ? rrEl.GetString() : null,
                    skeleton: args.TryGetProperty("skeleton", out var skEl) && skEl.ValueKind == JsonValueKind.True,
                    interactiveOnly: args.TryGetProperty("interactive_only", out var ioEl) && ioEl.ValueKind == JsonValueKind.True,
                    compact: !args.TryGetProperty("compact", out var cpEl) || cpEl.ValueKind != JsonValueKind.False,
                    maxDepth: args.TryGetProperty("max_depth", out var mdEl) && mdEl.TryGetInt32(out var md) ? md : 10,
                    maxElements: args.TryGetProperty("max_elements", out var meEl) && meEl.TryGetInt32(out var me) ? me : 80),
                "desktop_a11y_find" => HybridA11yService.FindElements(
                    query: args.TryGetProperty("query", out var aqEl) ? aqEl.GetString() : (args.TryGetProperty("name", out var anEl) ? anEl.GetString() : null),
                    role: args.TryGetProperty("role", out var arEl) ? arEl.GetString() : null,
                    windowTitle: args.TryGetProperty("window_title", out var awtEl) ? awtEl.GetString() : (args.TryGetProperty("window", out var awEl) ? awEl.GetString() : null),
                    maxResults: args.TryGetProperty("max_results", out var amrEl) && amrEl.TryGetInt32(out var amr) ? amr : 25),
                "desktop_a11y_get_value" => HybridA11yService.GetElementValue(
                    args.TryGetProperty("ref", out var gvRef) ? gvRef.GetString() ?? "" : ""),
                "desktop_a11y_list_surfaces" => HybridA11yService.ListSurfaces(
                    args.TryGetProperty("app", out var lsApp) ? lsApp.GetString() : null),
                "desktop_a11y_list_apps" => HybridA11yService.ListApps(),
                "desktop_a11y_act" => await HybridA11yService.ActOnRefAsync(
                    refId: args.TryGetProperty("ref", out var actRef) ? actRef.GetString() ?? "" : "",
                    action: args.TryGetProperty("action", out var actKind) ? actKind.GetString() ?? "click" : "click",
                    text: args.TryGetProperty("text", out var actTxt) ? actTxt.GetString() : null,
                    option: args.TryGetProperty("option", out var actOpt) ? actOpt.GetString() : null,
                    submit: args.TryGetProperty("submit", out var actSub) && actSub.ValueKind == JsonValueKind.True,
                    headed: args.TryGetProperty("headed", out var actHd) && actHd.ValueKind == JsonValueKind.True,
                    fallbackToVisual: !args.TryGetProperty("fallback_to_visual", out var actFb) || actFb.ValueKind != JsonValueKind.False,
                    fallbackText: args.TryGetProperty("fallback_text", out var actFbt) ? actFbt.GetString() : null,
                    config: config,
                    ct: ct),
                "desktop_a11y_batch" => await HybridA11yService.ExecuteBatchAsync(
                    steps: args.TryGetProperty("steps", out var bSteps) && bSteps.ValueKind == JsonValueKind.Array ? bSteps.EnumerateArray().ToList() : new List<JsonElement>(),
                    stopOnError: !args.TryGetProperty("stop_on_error", out var bStop) || bStop.ValueKind != JsonValueKind.False,
                    config: config,
                    ct: ct),
                "desktop_a11y_wait" => await HybridA11yService.WaitForConditionAsync(
                    condition: args.TryGetProperty("condition", out var wCond) ? wCond.GetString() ?? "exists" : "exists",
                    query: args.TryGetProperty("query", out var wQ) ? wQ.GetString() : null,
                    role: args.TryGetProperty("role", out var wR) ? wR.GetString() : null,
                    windowTitle: args.TryGetProperty("window_title", out var wWt) ? wWt.GetString() : null,
                    timeoutSeconds: args.TryGetProperty("timeout_seconds", out var wTo) && wTo.TryGetDouble(out var wSec) ? wSec : 10.0,
                    ct: ct),
                "click_element" or "click_text" => ClickUiElement(config, args),
                "invoke_element" => InvokeUiElement(config, args),
                "set_element_value" or "type_into_element" => SetUiElementValue(config, args),
                "focus_element" => FocusUiElement(config, args),
                "perform_approved_ui_action" => PerformUiAction(config, args),
                "desktop_wait" => await DesktopWaitAsync(args, ct),
                "desktop_verify_action" or "verify_screen_contains" => VerifyUiCondition(args),
                "start_webrtc_stream" => await SendPipeStreamCommandAsync(config, "START_WEBRTC_SESSION", args, ct),
                "stop_webrtc_stream" => await SendPipeStreamCommandAsync(config, "STOP_WEBRTC_SESSION", args, ct),
                "start_screen_relay_stream" => StartScreenRelayStream(config, args),
                "stop_screen_relay_stream" => ScreenRelayService.StopSession(
                    args.TryGetProperty("session_id", out var srStopSid) ? srStopSid.GetString() : null),
                "capture_desktop_frame" => CaptureDesktopFrame(config, args),
                "capture_desktop_screenshot" or "take_screenshot" or "desktop_get_screenshot" => CaptureScreenshot(config, args),
                "set_of_marks_screenshot" => CaptureSetOfMarksScreenshot(config, args),
                "desktop_get_window_screenshot" => CaptureWindowScreenshot(config, args),
                "ocr_screen" => await OcrScreenAsync(config, args, ct),
                "click_text_ocr" => await ClickTextOcrAsync(config, args, ct),
                "mouse_move" or "desktop_mouse_move" => MouseMove(config, args),
                "mouse_click" or "desktop_click" => MouseClick(config, args),
                "mouse_scroll" or "desktop_scroll" => MouseScroll(config, args),
                "mouse_drag" => MouseDrag(config, args),
                "mouse_draw_path" or "draw_path" => MouseDrawPath(config, args),
                "keyboard_type" or "desktop_keyboard" => KeyboardType(config, args),
                "key_press" or "keyboard_press" => KeyPress(config, args),
                "press_hotkey" => PressHotkey(config, args),
                "run_shell" or "desktop_execute_command" => await RunShellAsync(config, args, ct, usePowerShell: false),
                "run_powershell" or "powershell" => await RunShellAsync(config, args, ct, usePowerShell: true),
                "remember_fact" => RememberFact(args),
                "forget_fact" => ForgetFact(args),
                "list_memory" => new { memories = AgentMemoryService.Load() },
                "list_agent_skills" => new { skills = AgentSkillService.Load() },
                "install_agent_skill" => InstallAgentSkill(args),
                "set_agent_skill_enabled" => SetAgentSkillEnabled(args),
                "update_agent_skill" => AgentSkillService.Update(
                    args.TryGetProperty("id", out var skillId) ? skillId.GetString() ?? "" : "",
                    args.TryGetProperty("name", out var skillName) ? skillName.GetString() ?? "" : "",
                    args.TryGetProperty("description", out var skillDescription) ? skillDescription.GetString() ?? "" : "",
                    args.TryGetProperty("instructions", out var skillInstructions) ? skillInstructions.GetString() ?? "" : ""),
                "remove_agent_skill" => new
                {
                    removed = AgentSkillService.Remove(args.TryGetProperty("id", out var removeSkillId) ? removeSkillId.GetString() ?? "" : ""),
                },
                "import_agent_skills" => new
                {
                    imported = AgentSkillService.Import(ResolveWorkspacePath(config,
                        args.TryGetProperty("path", out var importSkillPath) ? importSkillPath.GetString() ?? "" : "")),
                },
                "export_agent_skills" => ExportAgentSkills(config, args),
                "discover_installed_apps" => new
                {
                    apps = AgentAppService.DiscoverInstalledApps(
                        args.TryGetProperty("limit", out var appLimit) && appLimit.TryGetInt32(out var limit) ? limit : 80),
                    integrations = AgentAppService.Load(),
                },
                "integrate_app" => AgentAppService.Integrate(
                    args.TryGetProperty("display_name", out var displayName) ? displayName.GetString() ?? "" : "",
                    args.TryGetProperty("executable", out var executable) ? executable.GetString() ?? "" : "",
                    args.TryGetProperty("launch_arguments", out var launchArguments) ? launchArguments.GetString() : null,
                    args.TryGetProperty("window_hint", out var windowHint) ? windowHint.GetString() : null),
                "install_package" => await AgentAppService.InstallPackageAsync(
                    config,
                    args.TryGetProperty("package_id", out var packageId) ? packageId.GetString() ?? "" : "",
                    ct),
                "create_agent_plan" => AgentPlanService.Create(
                    args.TryGetProperty("goal", out var planGoal) ? planGoal.GetString() ?? "" : "",
                    args.TryGetProperty("steps", out var planSteps) && planSteps.ValueKind == JsonValueKind.Array
                        ? planSteps.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString() ?? "")
                        : Array.Empty<string>()),
                "pause_agent_plan" => PauseAgentPlan(),
                "resume_agent_plan" => ResumeAgentPlan(),
                "create_agent_schedule" => AgentScheduleService.Create(
                    args.TryGetProperty("name", out var scheduleName) ? scheduleName.GetString() ?? "" : "",
                    args.TryGetProperty("prompt", out var schedulePrompt) ? schedulePrompt.GetString() ?? "" : "",
                    args.TryGetProperty("interval_minutes", out var intervalMinutes) && intervalMinutes.TryGetInt32(out var interval) ? interval : 60),
                "approve_agent_schedule" => ApproveAgentSchedule(args),
                _ => throw new InvalidOperationException($"Tool '{tool}' is not supported by native C# executor."),
            };

            return (true, JsonSerializer.Serialize(result, new JsonSerializerOptions { WriteIndented = true }));
        }
        catch (Exception ex)
        {
            var errPayload = JsonSerializer.Serialize(new { error = ex.Message, tool });
            return (false, errPayload);
        }
    }

    private static string NormalizeToolName(string name)
    {
        var trimmed = name.Trim();
        var dot = trimmed.LastIndexOf('.');
        return dot >= 0 ? trimmed[(dot + 1)..] : trimmed;
    }

    private static object SetH264Bitrate(AgentGuiConfig config, JsonElement args)
    {
        int kbps = args.TryGetProperty("bitrate_kbps", out var brEl) && brEl.TryGetInt32(out var brVal)
            ? Math.Clamp(brVal, 250, 50_000)
            : Math.Clamp(config.CppAgent?.H264BitrateKbps ?? 4500, 250, 50_000);
        if (config.CppAgent is not null)
        {
            config.CppAgent.H264BitrateKbps = kbps;
        }
        bool applied = CppNativeBridge.TrySetEncoderBitrate(kbps);
        return new
        {
            bitrate_kbps = kbps,
            applied_live = applied,
        };
    }

    private static object RememberFact(JsonElement args)
    {
        var key = args.TryGetProperty("key", out var kEl) ? kEl.GetString() ?? "" : "";
        var val = args.TryGetProperty("value", out var vEl) ? vEl.GetString() ?? "" : "";
        AgentMemoryService.Remember(key, val);
        return new { status = "remembered", key = key.Trim(), value = val.Trim() };
    }

    private static object ForgetFact(JsonElement args)
    {
        var key = args.TryGetProperty("key", out var kEl) ? kEl.GetString() ?? "" : "";
        bool removed = AgentMemoryService.Forget(key);
        return new { status = removed ? "forgotten" : "not_found", key = key.Trim() };
    }

    private static object InstallAgentSkill(JsonElement args)
    {
        var requiredTools = args.TryGetProperty("required_tools", out var tools) && tools.ValueKind == JsonValueKind.Array
            ? tools.EnumerateArray().Where(v => v.ValueKind == JsonValueKind.String).Select(v => v.GetString() ?? "").ToList()
            : new List<string>();
        var skill = AgentSkillService.Install(
            args.TryGetProperty("name", out var name) ? name.GetString() ?? "" : "",
            args.TryGetProperty("description", out var description) ? description.GetString() ?? "" : "",
            args.TryGetProperty("instructions", out var instructions) ? instructions.GetString() ?? "" : "",
            requiredTools);
        return new { status = "installed", skill };
    }

    private static object SetAgentSkillEnabled(JsonElement args)
    {
        var skill = AgentSkillService.SetEnabled(
            args.TryGetProperty("id", out var id) ? id.GetString() ?? "" : "",
            args.TryGetProperty("enabled", out var enabled) && enabled.ValueKind == JsonValueKind.True);
        return new { status = skill.Enabled ? "enabled" : "disabled", skill };
    }

    private static object PauseAgentPlan()
    {
        AgentPlanService.SetStatus("paused");
        return new { status = "paused" };
    }

    private static object ResumeAgentPlan()
    {
        AgentPlanService.SetStatus("active");
        return new { status = "active", plan = AgentPlanService.Recover() };
    }

    private static object ExportAgentSkills(AgentGuiConfig config, JsonElement args)
    {
        var path = ResolveWorkspacePath(config, args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "");
        AgentSkillService.Export(path);
        return new { status = "exported", path };
    }

    private static object ApproveAgentSchedule(JsonElement args)
    {
        var id = args.TryGetProperty("id", out var p) ? p.GetString() ?? "" : "";
        var tasks = AgentScheduleService.Load();
        var task = tasks.FirstOrDefault(t => t.Id.Equals(id, StringComparison.OrdinalIgnoreCase))
                   ?? throw new InvalidOperationException($"Schedule '{id}' was not found.");
        task.Approved = true;
        task.NextRunUtc = DateTimeOffset.UtcNow.AddMinutes(task.IntervalMinutes);
        AgentScheduleService.Save(tasks);
        return new { status = "approved", task };
    }

    private static object GetSystemInfo()
    {
        var (product, displayVer, build) = DiagnosticsService.GetWindowsEditionAndBuild();
        return new
        {
            hostname = Environment.MachineName,
            os = "Windows",
            windows_edition = product,
            windows_display_version = displayVer,
            windows_build = build,
            os_version = Environment.OSVersion.VersionString,
            architecture = RuntimeInformation.OSArchitecture.ToString(),
            cpu_count = Environment.ProcessorCount,
            dotnet_version = RuntimeInformation.FrameworkDescription,
            user = Environment.UserName,
            desktop_pipe_available = NamedPipeBridge.IsDesktopAgentAvailable(),
        };
    }

    private static Task<object> GetServiceStatusAsync(JsonElement args, CancellationToken ct)
    {
        var svc = args.TryGetProperty("service", out var sEl) ? sEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
        return DiagnosticsService.GetServiceStatusAsync(svc, ct);
    }

    private static Task<object> GetEventLogsAsync(JsonElement args, CancellationToken ct)
    {
        var logName = args.TryGetProperty("log_name", out var lEl) ? lEl.GetString() ?? "System" : "System";
        int maxEvents = args.TryGetProperty("max_events", out var cEl) && cEl.TryGetInt32(out var c) ? c : 30;
        return DiagnosticsService.GetEventLogsAsync(logName, maxEvents, ct);
    }

    private object GetMemoryUsage()
    {
        var t = _monitor.Sample();
        return new
        {
            memory_percent = t.MemoryPercent,
            used_gb = t.MemoryUsedGb,
            total_gb = t.MemoryTotalGb,
        };
    }

    private object GetDiskUsage()
    {
        var t = _monitor.Sample();
        return new
        {
            disk_percent = t.DiskPercent,
            used_gb = t.DiskUsedGb,
            total_gb = t.DiskTotalGb,
        };
    }

    private static object GetNetworkInfo()
    {
        var adapters = NetworkInterface.GetAllNetworkInterfaces()
            .Where(n => n.OperationalStatus == OperationalStatus.Up)
            .Select(n => new
            {
                name = n.Name,
                type = n.NetworkInterfaceType.ToString(),
                speed_mbps = n.Speed > 0 ? n.Speed / 1_000_000 : 0,
            })
            .Take(20)
            .ToList();
        return new { adapters };
    }

    private static object ListProcesses(JsonElement args)
    {
        var limit = args.TryGetProperty("limit", out var limEl) && limEl.TryGetInt32(out var l)
            ? Math.Clamp(l, 1, 200)
            : 50;

        var procs = Process.GetProcesses()
            .OrderByDescending(p =>
            {
                try { return p.WorkingSet64; } catch { return 0L; }
            })
            .Take(limit)
            .Select(p =>
            {
                long memMb = 0;
                try { memMb = p.WorkingSet64 / (1024 * 1024); } catch { }
                return new { pid = p.Id, name = p.ProcessName, memory_mb = memMb };
            })
            .ToList();

        return new { count = procs.Count, processes = procs };
    }

    private static string ConfineWorkspacePath(string workspaceRoot, string relativePath)
    {
        if (string.IsNullOrWhiteSpace(workspaceRoot))
        {
            throw new InvalidOperationException("Workspace directory is not configured.");
        }
        if (relativePath.Contains('\0'))
        {
            throw new UnauthorizedAccessException("Invalid path: NUL byte not allowed.");
        }
        if (Path.IsPathRooted(relativePath))
        {
            throw new UnauthorizedAccessException("Absolute paths are blocked outside workspace confinement.");
        }

        var rootFull = Path.GetFullPath(workspaceRoot);
        Directory.CreateDirectory(rootFull);
        var candidate = Path.GetFullPath(Path.Combine(rootFull, relativePath));
        var rootPrefix = rootFull.EndsWith(Path.DirectorySeparatorChar)
            ? rootFull
            : rootFull + Path.DirectorySeparatorChar;

        if (!string.Equals(candidate, rootFull, StringComparison.OrdinalIgnoreCase) &&
            !candidate.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
        {
            throw new UnauthorizedAccessException("Path traversal outside workspace is denied.");
        }

        // Lexical path checks do not contain a path that crosses a junction or
        // symlink. Reject reparse points from the volume root through the target.
        EnsureNoReparsePoints(rootFull, candidate);

        return candidate;
    }

    private static string ResolveWorkspacePath(AgentGuiConfig config, string relativePath) =>
        ConfineWorkspacePath(config.Workspace, relativePath);

    private static void EnsureNoReparsePoints(string workspaceRoot, string candidate)
    {
        var volumeRoot = Path.GetPathRoot(workspaceRoot)
            ?? throw new UnauthorizedAccessException("Workspace path has no volume root.");
        var current = volumeRoot;
        var relativeRoot = Path.GetRelativePath(volumeRoot, workspaceRoot);
        var relativeCandidate = Path.GetRelativePath(workspaceRoot, candidate);
        var parts = relativeRoot.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries)
            .Concat(relativeCandidate == "." ? Array.Empty<string>() : relativeCandidate.Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries));
        foreach (var part in parts)
        {
            current = Path.Combine(current, part);
            if (!File.Exists(current) && !Directory.Exists(current)) continue;
            if ((File.GetAttributes(current) & FileAttributes.ReparsePoint) != 0)
            {
                throw new UnauthorizedAccessException("Workspace paths cannot traverse symbolic links, junctions, or other reparse points.");
            }
        }
    }

    private static string ResolveAccessiblePath(AgentGuiConfig config, string requestedPath, bool requireFullPcFlag = false)
    {
        if (requestedPath.Contains('\0'))
        {
            throw new UnauthorizedAccessException("Invalid path: NUL byte not allowed.");
        }

        if (!config.Policy.AllowFullPcAccess)
        {
            if (requireFullPcFlag)
            {
                throw new UnauthorizedAccessException("Permission required: Full PC Access is disabled. Allow 'Full PC Access' to browse or modify files outside the workspace.");
            }
            return ConfineWorkspacePath(config.Workspace, requestedPath);
        }

        var expanded = Environment.ExpandEnvironmentVariables(requestedPath.Trim());
        if (string.IsNullOrWhiteSpace(expanded))
        {
            return !string.IsNullOrWhiteSpace(config.Workspace)
                ? Path.GetFullPath(config.Workspace)
                : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }

        if (Path.IsPathRooted(expanded))
        {
            return Path.GetFullPath(expanded);
        }

        var baseDir = !string.IsNullOrWhiteSpace(config.Workspace)
            ? Path.GetFullPath(config.Workspace)
            : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return Path.GetFullPath(Path.Combine(baseDir, expanded));
    }

    private static void RequireFullPcAccess(AgentGuiConfig config, string operation)
    {
        if (!config.Policy.AllowFullPcAccess)
        {
            throw new UnauthorizedAccessException($"Permission required: '{operation}' requires Full PC Access to be explicitly allowed by the user.");
        }
    }

    private static object ListDrives(AgentGuiConfig config)
    {
        RequireFullPcAccess(config, "list_drives");
        var drives = DriveInfo.GetDrives()
            .Select(d =>
            {
                long totalGb = 0;
                long freeGb = 0;
                string label = "";
                try
                {
                    if (d.IsReady)
                    {
                        totalGb = d.TotalSize / (1024 * 1024 * 1024);
                        freeGb = d.AvailableFreeSpace / (1024 * 1024 * 1024);
                        label = d.VolumeLabel;
                    }
                }
                catch { }
                return new
                {
                    name = d.Name,
                    drive_type = d.DriveType.ToString(),
                    is_ready = d.IsReady,
                    label,
                    free_gb = freeGb,
                    total_gb = totalGb,
                };
            })
            .ToList();
        return new { count = drives.Count, drives };
    }

    private static object ListDirectory(AgentGuiConfig config, JsonElement args)
    {
        RequireFullPcAccess(config, "list_directory");
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 directory listing outside workspace is disabled.");
        }
        var requested = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = string.IsNullOrWhiteSpace(requested)
            ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
            : ResolveAccessiblePath(config, requested, requireFullPcFlag: true);

        if (!Directory.Exists(target))
        {
            throw new DirectoryNotFoundException($"Directory not found: {target}");
        }

        int maxList = Math.Clamp(config.MaxListEntries, 10, 1000);
        var entries = Directory.EnumerateFileSystemEntries(target)
            .Take(maxList)
            .Select(e =>
            {
                long size = 0;
                try { if (File.Exists(e)) size = new FileInfo(e).Length; } catch { }
                return new
                {
                    name = Path.GetFileName(e),
                    full_path = e,
                    is_dir = Directory.Exists(e),
                    size,
                };
            })
            .ToList();

        return new { path = target, count = entries.Count, entries };
    }

    private static readonly char[] ForbiddenAllowedCommandMetaChars =
        new[] { '&', '|', ';', '<', '>', '`', '$', '(', ')', '{', '}', '\r', '\n', '\0', '^', '%' };

    /// <summary>
    /// Validates a shell command against an explicit <c>AllowedCommands</c> allowlist.
    /// Rejects shell metacharacters, command chaining, redirection, subshells, and newlines
    /// so an allowlisted first token cannot chain an arbitrary second command.
    /// </summary>
    public static void ValidateAllowedCommand(string command, IReadOnlyList<string> allowedCommands)
    {
        if (allowedCommands is null || allowedCommands.Count == 0)
        {
            return;
        }
        var trimmed = (command ?? "").Trim();
        if (string.IsNullOrEmpty(trimmed))
        {
            throw new ArgumentException("Shell command is required.");
        }
        if (trimmed.IndexOfAny(ForbiddenAllowedCommandMetaChars) >= 0)
        {
            throw new UnauthorizedAccessException(
                "Policy denied: shell metacharacters are forbidden when AllowedCommands is enforced.");
        }
        var tokens = trimmed.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries);
        if (tokens.Length == 0)
        {
            throw new ArgumentException("Shell command is required.");
        }
        var rawFirst = tokens[0].Trim('"', '\'');
        var firstToken = Path.GetFileName(rawFirst);
        if (string.IsNullOrWhiteSpace(firstToken) ||
            !allowedCommands.Any(c =>
                string.Equals(Path.GetFileName(c.Trim().Trim('"', '\'')), firstToken, StringComparison.OrdinalIgnoreCase)))
        {
            throw new UnauthorizedAccessException($"Policy denied: command '{firstToken}' is not in AllowedCommands.");
        }
    }

    /// <summary>
    /// Streams at most <paramref name="maxChars"/> characters from a file without loading
    /// the entire file into memory.
    /// </summary>
    public static string ReadTextBounded(string path, int maxChars, out bool truncated)
    {
        int cap = Math.Max(1, maxChars);
        truncated = false;
        using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        using var reader = new StreamReader(fs, Encoding.UTF8, detectEncodingFromByteOrderMarks: true);
        var sb = new StringBuilder(Math.Min(cap, 8192));
        var buf = new char[Math.Min(cap + 1, 8192)];
        int remaining = cap + 1;
        while (remaining > 0)
        {
            int toRead = Math.Min(buf.Length, remaining);
            int n = reader.Read(buf, 0, toRead);
            if (n <= 0) break;
            sb.Append(buf, 0, n);
            remaining -= n;
        }
        if (sb.Length > cap)
        {
            truncated = true;
            return sb.ToString(0, cap);
        }
        return sb.ToString();
    }

    private static object ReadPcFile(AgentGuiConfig config, JsonElement args)
    {
        RequireFullPcAccess(config, "read_pc_file");
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 file reads outside workspace are disabled.");
        }
        var requested = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = ResolveAccessiblePath(config, requested, requireFullPcFlag: true);
        if (!File.Exists(target)) throw new FileNotFoundException($"File not found: {target}");
        int maxRead = Math.Clamp(config.MaxReadBytes, 1024, 2_000_000);
        var content = ReadTextBounded(target, maxRead, out var truncated);
        if (truncated)
        {
            content += "\n...[truncated]";
        }
        return new { path = target, content, truncated };
    }

    private static object WritePcFile(AgentGuiConfig config, JsonElement args)
    {
        RequireFullPcAccess(config, "write_pc_file");
        if (!config.Policy.AllowWrites || !config.Policy.AllowTier4 || config.Policy.MaxTierUnattended < 4)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 4 full-PC file writes are disabled.");
        }
        var requested = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var content = args.TryGetProperty("content", out var c) ? c.GetString() ?? "" : "";
        var target = ResolveAccessiblePath(config, requested, requireFullPcFlag: true);
        var dir = Path.GetDirectoryName(target);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        AgentActionTimelineService.RecordFileBackupBeforeWrite("create_workspace_file", target);
        File.WriteAllText(target, content);
        return new { path = target, bytes_written = content.Length, status = "written" };
    }

    private static object KillProcess(AgentGuiConfig config, JsonElement args)
    {
        RequireFullPcAccess(config, "kill_process");
        if (!config.Policy.AllowTier4 || config.Policy.MaxTierUnattended < 4)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 4 process termination is disabled.");
        }

        int? pid = args.TryGetProperty("pid", out var pidEl) && pidEl.TryGetInt32(out var pv) ? pv : null;
        string? name = args.TryGetProperty("name", out var nEl) ? nEl.GetString() : null;

        if (pid.HasValue)
        {
            if (pid.Value == Environment.ProcessId)
            {
                throw new UnauthorizedAccessException("Refusing to terminate the active AI Bridge client process.");
            }
            using var proc = Process.GetProcessById(pid.Value);
            var procName = proc.ProcessName;
            proc.Kill(entireProcessTree: true);
            return new { status = "killed", pid = pid.Value, name = procName };
        }

        if (!string.IsNullOrWhiteSpace(name))
        {
            var clean = Path.GetFileNameWithoutExtension(name.Trim());
            var killedPids = new List<int>();
            foreach (var proc in Process.GetProcessesByName(clean))
            {
                using (proc)
                {
                    if (proc.Id == Environment.ProcessId) continue;
                    proc.Kill(entireProcessTree: true);
                    killedPids.Add(proc.Id);
                }
            }
            if (killedPids.Count == 0) throw new InvalidOperationException($"No running process matched '{name}'.");
            return new { status = "killed", name = clean, pids = killedPids };
        }

        throw new ArgumentException("Either 'pid' or 'name' is required.");
    }

    private static object ListWorkspace(AgentGuiConfig config, JsonElement args)
    {
        var rel = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = ConfineWorkspacePath(config.Workspace, rel);
        if (!Directory.Exists(target))
        {
            throw new DirectoryNotFoundException($"Directory not found: {rel}");
        }

        int maxList = Math.Clamp(config.MaxListEntries, 10, 1000);
        var entries = Directory.EnumerateFileSystemEntries(target)
            .Take(maxList)
            .Select(e => new
            {
                name = Path.GetFileName(e),
                is_dir = Directory.Exists(e),
                size = File.Exists(e) ? new FileInfo(e).Length : 0L,
            })
            .ToList();

        return new { path = rel, entries };
    }

    private static object ReadWorkspaceFile(AgentGuiConfig config, JsonElement args)
    {
        var rel = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = ConfineWorkspacePath(config.Workspace, rel);
        var fileName = Path.GetFileName(target);
        if (fileName.StartsWith(".env", StringComparison.OrdinalIgnoreCase) ||
            fileName.EndsWith(".pem", StringComparison.OrdinalIgnoreCase) ||
            fileName.EndsWith(".key", StringComparison.OrdinalIgnoreCase))
        {
            throw new UnauthorizedAccessException($"Reading secret file '{fileName}' is blocked by policy.");
        }
        int maxRead = Math.Clamp(config.MaxReadBytes, 1024, 2_000_000);
        var content = ReadTextBounded(target, maxRead, out var truncated);
        if (truncated)
        {
            content += "\n...[truncated]";
        }
        return new { path = rel, content, truncated };
    }

    private static object SearchWorkspace(AgentGuiConfig config, JsonElement args)
    {
        var query = args.TryGetProperty("query", out var q) ? q.GetString() ?? "" : "";
        if (string.IsNullOrWhiteSpace(query))
        {
            throw new ArgumentException("Search query is required.");
        }

        var pathArg = args.TryGetProperty("path", out var pEl) ? pEl.GetString() ?? "" : "";
        var root = ConfineWorkspacePath(config.Workspace, pathArg);
        int maxMatches = Math.Clamp(config.MaxListEntries, 10, 1000);
        int maxRead = Math.Clamp(config.MaxReadBytes, 1024, 2_000_000);
        var matches = new List<object>();
        foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories).Take(500))
        {
            try
            {
                var name = Path.GetFileName(file);
                if (name.StartsWith(".env", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith(".pem", StringComparison.OrdinalIgnoreCase) ||
                    name.EndsWith(".key", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (new FileInfo(file).Length > maxRead * 4L)
                {
                    continue;
                }
                var text = ReadTextBounded(file, maxRead, out _);
                if (text.Contains(query, StringComparison.OrdinalIgnoreCase))
                {
                    matches.Add(new { path = Path.GetRelativePath(root, file) });
                    if (matches.Count >= maxMatches) break;
                }
            }
            catch
            {
                // Skip unreadable files
            }
        }
        return new { query, matches };
    }

    private static object CreateWorkspaceFile(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowWrites || config.Policy.MaxTierUnattended < 2)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 2 workspace writes are disabled.");
        }
        var rel = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var content = args.TryGetProperty("content", out var c) ? c.GetString() ?? "" : "";
        var target = ConfineWorkspacePath(config.Workspace, rel);
        EnsureNotSecretFile(target);
        var dir = Path.GetDirectoryName(target);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        AgentActionTimelineService.RecordFileBackupBeforeWrite("create_workspace_file", target);
        File.WriteAllText(target, content);
        return new { path = rel, bytes_written = content.Length, status = "created" };
    }

    private static object EditWorkspaceFile(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        var rel = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = ResolveAccessiblePath(config, rel);
        EnsureNotSecretFile(target);
        if (!File.Exists(target)) throw new FileNotFoundException($"File not found: {rel}");

        var oldText = args.TryGetProperty("old_text", out var oEl) ? oEl.GetString() : null;
        var newText = args.TryGetProperty("new_text", out var nEl) ? nEl.GetString()
            : args.TryGetProperty("content", out var cEl) ? cEl.GetString() : null;

        if (oldText is not null && newText is not null)
        {
            long maxEditBytes = Math.Max(Math.Clamp(config.MaxReadBytes, 1024, 2_000_000), 2_000_000);
            if (new FileInfo(target).Length > maxEditBytes)
            {
                throw new InvalidOperationException($"File exceeds safe in-place edit size limit ({maxEditBytes} bytes).");
            }
            var existing = ReadTextBounded(target, (int)maxEditBytes, out var wasTruncated);
            if (wasTruncated)
            {
                throw new InvalidOperationException($"File exceeds safe in-place edit size limit ({maxEditBytes} bytes).");
            }
            if (!existing.Contains(oldText, StringComparison.Ordinal))
            {
                throw new InvalidOperationException("Target old_text was not found in file.");
            }
            var updated = existing.Replace(oldText, newText, StringComparison.Ordinal);
            AgentActionTimelineService.RecordFileBackupBeforeWrite("edit_workspace_file", target);
            File.WriteAllText(target, updated);
            return new { path = rel, bytes_written = updated.Length, status = "edited" };
        }
        if (newText is not null)
        {
            AgentActionTimelineService.RecordFileBackupBeforeWrite("edit_workspace_file", target);
            File.WriteAllText(target, newText);
            return new { path = rel, bytes_written = newText.Length, status = "replaced" };
        }
        throw new ArgumentException("Either (old_text, new_text) or content is required.");
    }

    private static object MoveWorkspaceFile(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        var srcRel = args.TryGetProperty("source", out var sEl) ? sEl.GetString() ?? ""
            : args.TryGetProperty("src", out var s2) ? s2.GetString() ?? "" : "";
        var dstRel = args.TryGetProperty("destination", out var dEl) ? dEl.GetString() ?? ""
            : args.TryGetProperty("dst", out var d2) ? d2.GetString() ?? "" : "";

        var srcFull = ResolveAccessiblePath(config, srcRel);
        var dstFull = ResolveAccessiblePath(config, dstRel);
        EnsureNotSecretFile(srcFull);
        EnsureNotSecretFile(dstFull);

        var dir = Path.GetDirectoryName(dstFull);
        if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        File.Move(srcFull, dstFull, overwrite: false);
        return new { source = srcRel, destination = dstRel, status = "moved" };
    }

    private static object DeleteWorkspaceFile(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier4 || config.Policy.MaxTierUnattended < 4)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 4 high-risk operations are disabled.");
        }
        var rel = args.TryGetProperty("path", out var p) ? p.GetString() ?? "" : "";
        var target = ResolveAccessiblePath(config, rel);
        EnsureNotSecretFile(target);
        if (!File.Exists(target)) throw new FileNotFoundException($"File not found: {rel}");
        File.Delete(target);
        return new { path = rel, status = "deleted" };
    }

    private static void EnsureNotSecretFile(string fullPath)
    {
        var fileName = Path.GetFileName(fullPath);
        if (fileName.StartsWith(".env", StringComparison.OrdinalIgnoreCase) ||
            fileName.EndsWith(".pem", StringComparison.OrdinalIgnoreCase) ||
            fileName.EndsWith(".key", StringComparison.OrdinalIgnoreCase))
        {
            throw new UnauthorizedAccessException($"Access to secret file '{fileName}' is blocked by policy.");
        }
    }

    private string ResolveScreenshotDir(AgentGuiConfig config) =>
        string.IsNullOrWhiteSpace(config.ScreenshotDirectory) ? _screenshotDir : config.ScreenshotDirectory;

    private object CaptureDesktopFrame(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        var dir = ResolveScreenshotDir(config);
        int defaultMon = (config.DeviceAgent?.PinnedMonitorIndex ?? -1) >= 0 ? config.DeviceAgent!.PinnedMonitorIndex : 0;
        int monitorIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var m) ? m : defaultMon;
        double scale = 0.75;
        if (args.TryGetProperty("scale", out var sEl) && sEl.TryGetDouble(out var sv)) scale = sv;
        int quality = 70;
        if (args.TryGetProperty("quality", out var qEl) && qEl.TryGetInt32(out var qv)) quality = qv;

        var frame = ScreenCaptureService.CaptureLiveFrame(dir, monitorIdx, scale, quality);
        return new
        {
            available = frame.Available,
            path = frame.FilePath,
            monitor_index = frame.MonitorIndex,
            width = frame.Width,
            height = frame.Height,
            image_width = frame.Width,
            image_height = frame.Height,
            orig_width = frame.OrigWidth,
            orig_height = frame.OrigHeight,
            scale = frame.Scale,
            quality = frame.Quality,
            mime_type = frame.MimeType,
            size_bytes = frame.SizeBytes,
            base64_data = frame.Base64Data,
            image_base64 = frame.Base64Data,
            from_dxgi = frame.FromDxgi,
            secure_desktop = frame.SecureDesktop,
            timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0,
            note = frame.Note,
        };
    }

    private object CaptureScreenshot(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        var dir = ResolveScreenshotDir(config);
        bool fullDesktop = args.TryGetProperty("full_desktop", out var fdEl) && fdEl.ValueKind == JsonValueKind.True;
        int defaultMon = (config.DeviceAgent?.PinnedMonitorIndex ?? -1) >= 0 ? config.DeviceAgent!.PinnedMonitorIndex : 0;
        int monitorIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var m) ? m : defaultMon;
        var shot = fullDesktop
            ? ScreenCaptureService.CaptureVirtualDesktop(dir)
            : ScreenCaptureService.CapturePrimaryScreen(dir, monitorIdx);
        return new
        {
            path = shot.FilePath,
            monitor_index = shot.MonitorIndex,
            width = shot.Width,
            height = shot.Height,
            size_bytes = shot.SizeBytes,
            mime_type = "image/png",
            base64_data = shot.Base64Png,
            image_base64 = shot.Base64Png,
        };
    }

    [System.Runtime.InteropServices.DllImport("kernel32.dll")]
    private static extern uint WTSGetActiveConsoleSessionId();

    private static int GetCurrentSessionId()
    {
        try
        {
            return System.Diagnostics.Process.GetCurrentProcess().SessionId;
        }
        catch
        {
            try { return unchecked((int)WTSGetActiveConsoleSessionId()); }
            catch { return -1; }
        }
    }

    private object CaptureWindowScreenshot(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        var title = args.TryGetProperty("title", out var tEl) ? tEl.GetString()
            : args.TryGetProperty("query", out var qEl) ? qEl.GetString() : null;
        long? hwnd = args.TryGetProperty("handle", out var hEl) && hEl.TryGetInt64(out var h) ? h : null;
        var shot = ScreenCaptureService.CaptureWindow(ResolveScreenshotDir(config), title, hwnd);
        return new
        {
            path = shot.FilePath,
            width = shot.Width,
            height = shot.Height,
            size_bytes = shot.SizeBytes,
            base64_data = shot.Base64Png,
            image_base64 = shot.Base64Png,
        };
    }

    private async Task<object> OcrScreenAsync(AgentGuiConfig config, JsonElement args, CancellationToken ct)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        int defaultMon = (config.DeviceAgent?.PinnedMonitorIndex ?? -1) >= 0 ? config.DeviceAgent!.PinnedMonitorIndex : 0;
        int monitorIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var m) ? m : defaultMon;
        string? query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() : null;
        var res = await OcrService.RecognizeScreenAsync(ResolveScreenshotDir(config), monitorIdx, query, ct);
        return new
        {
            engine = res.Engine,
            full_text = res.FullText,
            word_count = res.Words.Count,
            words = res.Words.Take(120).ToList(),
            screenshot_path = res.ScreenshotPath,
        };
    }

    private async Task<object> ClickTextOcrAsync(AgentGuiConfig config, JsonElement args, CancellationToken ct)
    {
        RequireDesktopControl(config);
        string text = args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? ""
            : args.TryGetProperty("query", out var qEl) ? qEl.GetString() ?? "" : "";
        if (string.IsNullOrWhiteSpace(text))
        {
            throw new ArgumentException("Target 'text' is required for click_text_ocr.");
        }
        int defaultMon = (config.DeviceAgent?.PinnedMonitorIndex ?? -1) >= 0 ? config.DeviceAgent!.PinnedMonitorIndex : 0;
        int monitorIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var m) ? m : defaultMon;
        string button = args.TryGetProperty("button", out var bEl) ? bEl.GetString() ?? "left" : "left";
        bool dbl = args.TryGetProperty("double_click", out var dEl) && dEl.ValueKind == JsonValueKind.True;

        var res = await OcrService.RecognizeScreenAsync(ResolveScreenshotDir(config), monitorIdx, text, ct);
        // Prefer exact match, then shortest substring match (so "Sign In" phrase beats full nav bar line)
        var hit = res.Words
            .Where(w => w.Text.Contains(text, StringComparison.OrdinalIgnoreCase))
            .OrderBy(w => string.Equals(w.Text.Trim(), text.Trim(), StringComparison.OrdinalIgnoreCase) ? 0 : 1)
            .ThenBy(w => w.Text.Length)
            .FirstOrDefault();
        if (hit is null)
        {
            // Fallback to deep UI Automation search (e.g. Chrome DOM buttons)
            var uiaMatches = UiAutomationService.FindVisibleElements(text, 10, maxDepth: 12);
            var uiaHit = uiaMatches.FirstOrDefault();
            if (uiaHit is not null)
            {
                DesktopInputService.ClickMouse(uiaHit.CenterX, uiaHit.CenterY, button, dbl);
                return new
                {
                    status = "clicked",
                    engine = "uia_fallback",
                    matched_text = uiaHit.Name,
                    x = uiaHit.CenterX,
                    y = uiaHit.CenterY,
                };
            }
            throw new InvalidOperationException($"OCR text '{text}' was not found on screen (engine={res.Engine}). Try capture_desktop_screenshot and mouse_click(x, y).");
        }
        DesktopInputService.ClickMouse(hit.CenterX, hit.CenterY, button, dbl);
        return new
        {
            status = "clicked",
            engine = res.Engine,
            matched_text = hit.Text,
            x = hit.CenterX,
            y = hit.CenterY,
        };
    }

    private static object GetScreenSize()
    {
        var (vx, vy, vw, vh, pw, ph) = DesktopInputService.GetVirtualScreenSize();
        return new
        {
            primary_width = pw,
            primary_height = ph,
            virtual_left = vx,
            virtual_top = vy,
            virtual_width = vw,
            virtual_height = vh,
            monitors = ScreenCaptureService.GetMonitors(),
        };
    }

    private static object ListDesktopWindows(JsonElement args)
    {
        var query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() : null;
        int limit = args.TryGetProperty("limit", out var lEl) && lEl.TryGetInt32(out var l) ? l : 60;
        var windows = WindowManagementService.ListVisibleWindows(query, limit);
        return new { count = windows.Count, windows };
    }

    private static object FocusDesktopWindow(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        var title = GetTitleArg(args);
        long? hwnd = args.TryGetProperty("handle", out var hEl) && hEl.TryGetInt64(out var h) ? h : null;
        var win = WindowManagementService.FocusWindow(title, hwnd);
        _lastDesktopTargetHandle = win?.Handle;
        _lastDesktopTargetTitle = win?.Title;
        return new { status = "focused", window = win };
    }

    private static void RestoreLastDesktopTarget()
    {
        if (_lastDesktopTargetHandle is null && string.IsNullOrWhiteSpace(_lastDesktopTargetTitle))
        {
            return;
        }
        WindowManagementService.FocusWindow(_lastDesktopTargetTitle, _lastDesktopTargetHandle);
        Thread.Sleep(80);
    }

    private static string? GetTitleArg(JsonElement args) =>
        args.TryGetProperty("title", out var tEl) ? tEl.GetString()
            : args.TryGetProperty("window", out var wEl) ? wEl.GetString()
            : args.TryGetProperty("query", out var qEl) ? qEl.GetString() : null;

    private static object ManageDesktopWindow(AgentGuiConfig config, JsonElement args, string action)
    {
        RequireDesktopControl(config);
        var title = GetTitleArg(args);
        long? hwnd = args.TryGetProperty("handle", out var hEl) && hEl.TryGetInt64(out var h) ? h : null;
        var win = action switch
        {
            "maximize" => WindowManagementService.MaximizeWindow(title, hwnd),
            "minimize" => WindowManagementService.MinimizeWindow(title, hwnd),
            "restore" => WindowManagementService.RestoreWindow(title, hwnd),
            "close" => WindowManagementService.CloseWindow(title, hwnd),
            _ => throw new ArgumentException($"Unsupported window action: {action}"),
        };
        return new { status = action, window = win };
    }

    private static object MoveResizeDesktopWindow(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        var title = GetTitleArg(args);
        long? hwnd = args.TryGetProperty("handle", out var hEl) && hEl.TryGetInt64(out var h) ? h : null;
        int? x = args.TryGetProperty("x", out var xEl) && xEl.TryGetInt32(out var xv) ? xv : null;
        int? y = args.TryGetProperty("y", out var yEl) && yEl.TryGetInt32(out var yv) ? yv : null;
        int? w = args.TryGetProperty("width", out var wEl) && wEl.TryGetInt32(out var wv) ? wv : null;
        int? height = args.TryGetProperty("height", out var htEl) && htEl.TryGetInt32(out var hv) ? hv : null;
        var win = WindowManagementService.MoveResizeWindow(title, hwnd, x, y, w, height);
        return new { status = "moved_resized", window = win };
    }

    private object CaptureSetOfMarksScreenshot(AgentGuiConfig config, JsonElement args)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        int maxMarks = args.TryGetProperty("max_marks", out var mEl) && mEl.TryGetInt32(out var m) ? m : 40;
        var window = GetTitleArg(args);
        var (shot, marks) = UiAutomationService.CaptureSetOfMarks(ResolveScreenshotDir(config), maxMarks, window);
        return new
        {
            path = shot.FilePath,
            width = shot.Width,
            height = shot.Height,
            size_bytes = shot.SizeBytes,
            base64_data = shot.Base64Png,
            image_base64 = shot.Base64Png,
            marks = marks.Select(x => new
            {
                mark_id = x.Mark.ToString(),
                name = x.Element.Name,
                control_type = x.Element.ControlType,
                center_x = x.Element.CenterX,
                center_y = x.Element.CenterY,
            }).ToList(),
        };
    }

    private static object LaunchApprovedApplication(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        var requested = args.TryGetProperty("app", out var aEl) ? aEl.GetString() ?? ""
            : args.TryGetProperty("app_name", out var anEl) ? anEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? ""
            : args.TryGetProperty("application", out var apEl) ? apEl.GetString() ?? "" : "";
        requested = requested.Trim();
        if (string.IsNullOrWhiteSpace(requested) || requested.Contains('\0'))
        {
            throw new ArgumentException("Application name or path is required.");
        }

        var integration = AgentAppService.Load().FirstOrDefault(i =>
            string.Equals(i.Id, requested, StringComparison.OrdinalIgnoreCase) ||
            string.Equals(i.DisplayName, requested, StringComparison.OrdinalIgnoreCase));
        string launchTarget = integration?.Executable ?? requested;
        if (!config.Policy.AllowUnrestrictedApps)
        {
            var clean = Path.GetFileName(launchTarget);
            if (string.IsNullOrWhiteSpace(clean) ||
                launchTarget.Contains('/') || launchTarget.Contains('\\') ||
                !config.Policy.AllowedApps.Contains(clean, StringComparer.OrdinalIgnoreCase))
            {
                throw new UnauthorizedAccessException($"Policy denied: application '{requested}' is not in the AllowedApps matrix.");
            }
            launchTarget = clean;
        }

        var psi = new ProcessStartInfo
        {
            FileName = launchTarget,
            UseShellExecute = true,
        };
        var argStr = args.TryGetProperty("arguments", out var argEl) ? argEl.GetString()
            : args.TryGetProperty("url", out var urlEl) ? urlEl.GetString() : integration?.LaunchArguments;
        if (!string.IsNullOrWhiteSpace(argStr))
        {
            if (argStr.Contains('\0')) throw new ArgumentException("Invalid arguments.");
            psi.Arguments = argStr;
        }
        using var proc = Process.Start(psi);
        if (proc is not null)
        {
            AgentActionTimelineService.RecordProcessLaunch("desktop_open_application", proc.Id, launchTarget);
        }
        return new { status = "launched", app = launchTarget, pid = proc?.Id ?? 0 };
    }

    private static object GetClipboard(AgentGuiConfig config)
    {
        if (!config.Policy.AllowClipboard)
        {
            throw new UnauthorizedAccessException("Policy denied: clipboard synchronization is disabled.");
        }
        return new { text = WindowManagementService.GetClipboardText() };
    }

    private static object SetClipboard(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        if (!config.Policy.AllowClipboard)
        {
            throw new UnauthorizedAccessException("Policy denied: clipboard synchronization is disabled.");
        }
        var text = args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? "" : "";
        WindowManagementService.SetClipboardText(text);
        return new { status = "ok", length = text.Length };
    }

    private static void RequireDesktopControl(AgentGuiConfig config)
    {
        if (!config.Policy.AllowTier3 || config.Policy.MaxTierUnattended < 3 || !config.Policy.AllowDesktopControl)
        {
            throw new UnauthorizedAccessException("Policy denied: interactive desktop control is disabled.");
        }
        if (AgentTakeoverService.IsUserInControl)
        {
            throw new UnauthorizedAccessException("Human takeover is active: click 'Return Control to Agent' to resume agent desktop input.");
        }
        var pinnedTitle = config.DeviceAgent?.PinnedWindowTitle?.Trim();
        if (!string.IsNullOrWhiteSpace(pinnedTitle))
        {
            var active = WindowManagementService.GetActiveWindowInfo();
            bool matches = active is not null &&
                           ((active.Title?.Contains(pinnedTitle, StringComparison.OrdinalIgnoreCase) ?? false) ||
                            (active.ProcessName?.Contains(pinnedTitle, StringComparison.OrdinalIgnoreCase) ?? false));
            if (!matches)
            {
                try
                {
                    WindowManagementService.FocusWindow(pinnedTitle, null);
                }
                catch
                {
                    throw new UnauthorizedAccessException($"Scoped Focus Mode: Agent input is pinned to window '{pinnedTitle}', which is not currently open.");
                }
            }
        }
        AgentTakeoverService.NotifyAgentActivity();
    }

    private static object MouseMove(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        int x = args.TryGetProperty("x", out var xEl) ? xEl.GetInt32() : 0;
        int y = args.TryGetProperty("y", out var yEl) ? yEl.GetInt32() : 0;
        DesktopInputService.MoveMouse(x, y);
        return new { status = "ok", x, y };
    }

    private static object MouseClick(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        RestoreLastDesktopTarget();
        int x = args.TryGetProperty("x", out var xEl) ? xEl.GetInt32() : 0;
        int y = args.TryGetProperty("y", out var yEl) ? yEl.GetInt32() : 0;
        string button = args.TryGetProperty("button", out var bEl) ? bEl.GetString() ?? "left" : "left";
        bool dbl = (args.TryGetProperty("double_click", out var dEl) && dEl.ValueKind == JsonValueKind.True) ||
                   (args.TryGetProperty("clicks", out var cEl) && cEl.TryGetInt32(out var clicks) && clicks >= 2);
        DesktopInputService.ClickMouse(x, y, button, dbl);
        return new { status = "ok", x, y, button, double_click = dbl };
    }

    private static object MouseScroll(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        int delta = args.TryGetProperty("delta", out var dEl) ? dEl.GetInt32() : -120;
        int? x = args.TryGetProperty("x", out var xEl) && xEl.TryGetInt32(out var xv) ? xv : null;
        int? y = args.TryGetProperty("y", out var yEl) && yEl.TryGetInt32(out var yv) ? yv : null;
        bool horizontal = args.TryGetProperty("horizontal", out var hEl) && hEl.ValueKind == JsonValueKind.True;
        DesktopInputService.ScrollMouse(delta, x, y, horizontal);
        return new { status = "ok", delta, x, y, horizontal };
    }

    private static object KeyboardType(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        RestoreLastDesktopTarget();
        string text = args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? "" : "";
        DesktopInputService.TypeText(text);
        return new { status = "ok", length = text.Length };
    }

    private static object KeyPress(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        RestoreLastDesktopTarget();
        if (args.TryGetProperty("key", out var kEl) && kEl.GetString() is { Length: > 0 } keyName)
        {
            ushort vkNamed = DesktopInputService.ResolveVirtualKey(keyName);
            DesktopInputService.PressKey(vkNamed);
            return new { status = "ok", key = keyName, vk = vkNamed };
        }
        ushort vk = args.TryGetProperty("vk", out var vEl) && vEl.TryGetUInt16(out var code) ? code : (ushort)0x0D;
        DesktopInputService.PressKey(vk);
        return new { status = "ok", vk };
    }

    private static object MouseDrag(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        int x1 = args.TryGetProperty("start_x", out var sx) ? sx.GetInt32()
            : args.TryGetProperty("x1", out var x1El) ? x1El.GetInt32() : 0;
        int y1 = args.TryGetProperty("start_y", out var sy) ? sy.GetInt32()
            : args.TryGetProperty("y1", out var y1El) ? y1El.GetInt32() : 0;
        int x2 = args.TryGetProperty("end_x", out var ex) ? ex.GetInt32()
            : args.TryGetProperty("x2", out var x2El) ? x2El.GetInt32() : 0;
        int y2 = args.TryGetProperty("end_y", out var ey) ? ey.GetInt32()
            : args.TryGetProperty("y2", out var y2El) ? y2El.GetInt32() : 0;
        string button = args.TryGetProperty("button", out var bEl) ? bEl.GetString() ?? "left" : "left";
        DesktopInputService.DragMouse(x1, y1, x2, y2, button);
        return new { status = "ok", x1, y1, x2, y2, button };
    }

    private static object MouseDrawPath(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        string button = args.TryGetProperty("button", out var bEl) ? bEl.GetString() ?? "left" : "left";
        int stepDelay = args.TryGetProperty("step_delay_ms", out var dEl) && dEl.TryGetInt32(out var dVal) ? dVal : 4;
        var strokes = new List<IReadOnlyList<(int X, int Y)>>();

        if (args.TryGetProperty("shapes", out var shapesEl) && shapesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var shapeEl in shapesEl.EnumerateArray())
            {
                if (shapeEl.ValueKind != JsonValueKind.Object) continue;
                var type = (shapeEl.TryGetProperty("type", out var tEl) ? tEl.GetString() ?? "" : "").Trim().ToLowerInvariant();
                if (type is "circle" or "ellipse" or "arc")
                {
                    double cx = shapeEl.TryGetProperty("cx", out var cxEl) ? cxEl.GetDouble() : 0;
                    double cy = shapeEl.TryGetProperty("cy", out var cyEl) ? cyEl.GetDouble() : 0;
                    double rx = shapeEl.TryGetProperty("rx", out var rxEl) ? rxEl.GetDouble()
                        : (shapeEl.TryGetProperty("r", out var rEl) ? rEl.GetDouble() : 40);
                    double ry = shapeEl.TryGetProperty("ry", out var ryEl) ? ryEl.GetDouble() : rx;
                    double startDeg = shapeEl.TryGetProperty("start_deg", out var sEl) ? sEl.GetDouble() : 0;
                    double endDeg = shapeEl.TryGetProperty("end_deg", out var eEl) ? eEl.GetDouble() : 360;
                    int segs = Math.Clamp((int)Math.Ceiling(Math.Abs(endDeg - startDeg) / 9.0), 12, 64);
                    var pts = new List<(int X, int Y)>(segs + 1);
                    for (int i = 0; i <= segs; i++)
                    {
                        double rad = (startDeg + (endDeg - startDeg) * i / segs) * Math.PI / 180.0;
                        pts.Add(((int)Math.Round(cx + rx * Math.Cos(rad)), (int)Math.Round(cy + ry * Math.Sin(rad))));
                    }
                    if (pts.Count >= 2) strokes.Add(pts);
                }
                else if (type == "rect")
                {
                    int x = shapeEl.TryGetProperty("x", out var xEl) ? xEl.GetInt32() : 0;
                    int y = shapeEl.TryGetProperty("y", out var yEl) ? yEl.GetInt32() : 0;
                    int w = shapeEl.TryGetProperty("w", out var wEl) ? wEl.GetInt32() : (shapeEl.TryGetProperty("width", out var w2El) ? w2El.GetInt32() : 100);
                    int h = shapeEl.TryGetProperty("h", out var hEl) ? hEl.GetInt32() : (shapeEl.TryGetProperty("height", out var h2El) ? h2El.GetInt32() : 60);
                    strokes.Add(new List<(int X, int Y)> { (x, y), (x + w, y), (x + w, y + h), (x, y + h), (x, y) });
                }
                else if (type == "line")
                {
                    int x1 = shapeEl.TryGetProperty("x1", out var x1El) ? x1El.GetInt32() : 0;
                    int y1 = shapeEl.TryGetProperty("y1", out var y1El) ? y1El.GetInt32() : 0;
                    int x2 = shapeEl.TryGetProperty("x2", out var x2El) ? x2El.GetInt32() : 0;
                    int y2 = shapeEl.TryGetProperty("y2", out var y2El) ? y2El.GetInt32() : 0;
                    strokes.Add(new List<(int X, int Y)> { (x1, y1), (x2, y2) });
                }
            }
        }

        if (args.TryGetProperty("strokes", out var strokesEl) && strokesEl.ValueKind == JsonValueKind.Array)
        {
            foreach (var strokeEl in strokesEl.EnumerateArray())
            {
                if (strokeEl.ValueKind != JsonValueKind.Array) continue;
                var pts = new List<(int X, int Y)>();
                foreach (var ptEl in strokeEl.EnumerateArray())
                {
                    if (ptEl.ValueKind == JsonValueKind.Array && ptEl.GetArrayLength() >= 2)
                    {
                        pts.Add((ptEl[0].GetInt32(), ptEl[1].GetInt32()));
                    }
                    else if (ptEl.ValueKind == JsonValueKind.Object &&
                             ptEl.TryGetProperty("x", out var xEl) && ptEl.TryGetProperty("y", out var yEl))
                    {
                        pts.Add((xEl.GetInt32(), yEl.GetInt32()));
                    }
                }
                if (pts.Count >= 2) strokes.Add(pts);
            }
        }
        else if (args.TryGetProperty("points", out var ptsEl) && ptsEl.ValueKind == JsonValueKind.Array)
        {
            var pts = new List<(int X, int Y)>();
            foreach (var ptEl in ptsEl.EnumerateArray())
            {
                if (ptEl.ValueKind == JsonValueKind.Array && ptEl.GetArrayLength() >= 2)
                {
                    pts.Add((ptEl[0].GetInt32(), ptEl[1].GetInt32()));
                }
                else if (ptEl.ValueKind == JsonValueKind.Object &&
                         ptEl.TryGetProperty("x", out var xEl) && ptEl.TryGetProperty("y", out var yEl))
                {
                    pts.Add((xEl.GetInt32(), yEl.GetInt32()));
                }
            }
            if (pts.Count >= 2) strokes.Add(pts);
        }

        if (strokes.Count == 0)
        {
            throw new ArgumentException("Provide 'strokes' (array of [[x,y], ...]), 'shapes' (circle/ellipse/arc/rect/line), or 'points' with at least 2 points.");
        }

        int segments = DesktopInputService.DrawPath(strokes, button, stepDelay);
        AgentActionTimelineService.RecordUiAction("mouse_draw_path", $"Drew {strokes.Count} stroke(s) ({segments} segments)");
        return new { status = "ok", strokes_drawn = strokes.Count, segments_drawn = segments };
    }

    private static object PressHotkey(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        var combo = args.TryGetProperty("combo", out var cEl) ? cEl.GetString() ?? ""
            : args.TryGetProperty("hotkey", out var hEl) ? hEl.GetString() ?? "" : "";
        DesktopInputService.PressHotkey(combo);
        return new { status = "ok", combo };
    }

    private static object FindUiElements(JsonElement args)
    {
        string? query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() : null;
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString()
            : args.TryGetProperty("window_title", out var wtEl) ? wtEl.GetString() : null;
        string? controlType = args.TryGetProperty("control_type", out var ctEl) ? ctEl.GetString() : null;
        int maxDepth = args.TryGetProperty("max_depth", out var dEl) && dEl.TryGetInt32(out var d) ? Math.Clamp(d, 2, 16) : 10;
        int limit = args.TryGetProperty("limit", out var lEl) && lEl.TryGetInt32(out var l) ? Math.Clamp(l, 1, 200) : 80;
        var elements = UiAutomationService.FindVisibleElements(query, limit, window, controlType, maxDepth);
        return new { count = elements.Count, window = window ?? "desktop", elements };
    }

    private static object ClickUiElement(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        string query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() ?? ""
            : args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
        string? markId = args.TryGetProperty("mark_id", out var mEl) ? mEl.GetString() : null;
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString() : _lastDesktopTargetTitle;
        string button = args.TryGetProperty("button", out var bEl) ? bEl.GetString() ?? "left" : "left";
        bool dbl = (args.TryGetProperty("double_click", out var dEl) && dEl.ValueKind == JsonValueKind.True) ||
                   (args.TryGetProperty("clicks", out var cEl) && cEl.TryGetInt32(out var clicks) && clicks >= 2);
        var clicked = UiAutomationService.ClickElement(query, button, dbl, window, markId);
        return new { status = "clicked", element = clicked };
    }

    private static object InvokeUiElement(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        string query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString() : _lastDesktopTargetTitle;
        var invoked = UiAutomationService.InvokeElement(query, window);
        return new { status = "invoked", element = invoked };
    }

    private static object SetUiElementValue(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        string query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
        string value = args.TryGetProperty("value", out var vEl) ? vEl.GetString() ?? ""
            : args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? "" : "";
        bool submit = args.TryGetProperty("submit", out var sEl) && sEl.ValueKind == JsonValueKind.True;
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString() : _lastDesktopTargetTitle;
        var updated = UiAutomationService.SetElementValue(query, value, submit, window);
        return new { status = "updated", element = updated, length = value.Length };
    }

    private static object FocusUiElement(AgentGuiConfig config, JsonElement args)
    {
        RequireDesktopControl(config);
        string query = args.TryGetProperty("query", out var qEl) ? qEl.GetString() ?? ""
            : args.TryGetProperty("name", out var nEl) ? nEl.GetString() ?? "" : "";
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString() : null;
        var focused = UiAutomationService.FocusElement(query, window);
        return new { status = "focused", element = focused };
    }

    private static object PerformUiAction(AgentGuiConfig config, JsonElement args)
    {
        var action = (args.TryGetProperty("action", out var aEl) ? aEl.GetString() ?? "invoke" : "invoke").Trim().ToLowerInvariant();
        return action switch
        {
            "click" or "right_click" or "double_click" => ClickUiElement(config, args),
            "set_value" or "type" => SetUiElementValue(config, args),
            "focus" => FocusUiElement(config, args),
            _ => InvokeUiElement(config, args),
        };
    }

    private static async Task<object> DesktopWaitAsync(JsonElement args, CancellationToken ct)
    {
        int ms = args.TryGetProperty("ms", out var msEl) && msEl.TryGetInt32(out var mv) ? mv
            : args.TryGetProperty("milliseconds", out var m2) && m2.TryGetInt32(out var m2v) ? m2v : 500;
        ms = Math.Clamp(ms, 50, 10000);
        await Task.Delay(ms, ct);
        return new { status = "waited", ms };
    }

    private static object VerifyUiCondition(JsonElement args)
    {
        string text = args.TryGetProperty("text", out var tEl) ? tEl.GetString() ?? ""
            : args.TryGetProperty("expected", out var eEl) ? eEl.GetString() ?? "" : "";
        string? window = args.TryGetProperty("window", out var wEl) ? wEl.GetString() : null;
        var matches = UiAutomationService.FindVisibleElements(text, 10, window);
        var winMatches = WindowManagementService.ListVisibleWindows(text, 10);
        bool visible = matches.Count > 0 || winMatches.Count > 0;
        return new { verified = visible, ui_matches = matches.Count, window_matches = winMatches.Count };
    }

    private static async Task<object> SendPipeStreamCommandAsync(
        AgentGuiConfig config,
        string msgType,
        JsonElement args,
        CancellationToken ct)
    {
        if (!config.Policy.AllowTier3)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 3 sensitive operations are disabled.");
        }
        if (string.Equals(msgType, "START_WEBRTC_SESSION", StringComparison.OrdinalIgnoreCase))
        {
            AgentTakeoverService.NotifyAgentActivity();
            var sessId = args.TryGetProperty("session_id", out var sEl) ? sEl.GetString() ?? "" : "";
            int monIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var mv) ? mv : 0;
            int fps = args.TryGetProperty("fps", out var fEl) && fEl.TryGetInt32(out var fv) ? fv : (config.CppAgent?.H264TargetFps ?? 30);
            int kbps = args.TryGetProperty("bitrate_kbps", out var bEl) && bEl.TryGetInt32(out var bv) ? bv : (config.CppAgent?.H264BitrateKbps ?? 4500);
            var cfgService = new ConfigService();
            var token = cfgService.LoadToken();
            // Refresh ephemeral TURN into config/runtime before launch so the
            // desktop agent has credentials even if plane ICE fetch is slow.
            try
            {
                // SendPipeStreamCommandAsync is static; spin a short-lived client for ICE only.
                var iceMonitor = new SystemMonitorService();
                using var iceClient = new ControlPlaneClient(
                    iceMonitor,
                    new NativeToolExecutor(iceMonitor, Path.GetTempPath()),
                    config);
                var (iceOk, ice, _) = await iceClient.FetchIceServersAsync(config.ControlUrl, token, ct: ct);
                if (iceOk && ControlPlaneClient.TryExtractTurnSettings(ice, out var turnUrl, out var turnUser, out var turnCred))
                {
                    config.CppAgent ??= new CppAgentSettings();
                    config.CppAgent.TurnUrl = turnUrl;
                    config.CppAgent.TurnUsername = turnUser;
                    config.CppAgent.TurnCredential = turnCred;
                    cfgService.SaveConfig(config);
                    NamedPipeBridge.EnsureCppSupervisorRunning(
                        config.DesktopPipeName,
                        NamedPipeBridge.ActiveHmacSecret,
                        config.ControlUrl,
                        token,
                        config.CppAgent);
                }
            }
            catch
            {
                // Non-fatal: C++ peer still fetches ICE itself at session start.
            }
            var (webOk, webDetail) = NamedPipeBridge.StartCppWebRtcSession(config.ControlUrl, token, sessId, monIdx, fps, kbps);
            var (pipeOk, pipeReply) = await NamedPipeBridge.SendCommandAsync(msgType, args, ct: ct);
            // Desktop process must stay up; pipe WEBRTC_STARTED alone is not enough.
            return new { status = webOk ? "ok" : "error", webrtc_started = webOk, webrtc_detail = webDetail, pipe_ok = pipeOk, pipe_response = pipeReply };
        }
        if (string.Equals(msgType, "STOP_WEBRTC_SESSION", StringComparison.OrdinalIgnoreCase))
        {
            NamedPipeBridge.StopCppWebRtcSession();
            var (_, stopReply) = await NamedPipeBridge.SendCommandAsync(msgType, args, ct: ct);
            return new { status = "ok", webrtc_stopped = true, pipe_response = stopReply };
        }
        var (ok, reply) = await NamedPipeBridge.SendCommandAsync(msgType, args, ct: ct);
        if (!ok)
        {
            throw new InvalidOperationException(reply);
        }
        return new { status = "ok", pipe_response = reply };
    }

    private static object StartScreenRelayStream(AgentGuiConfig config, JsonElement args)
    {
        string sid = args.TryGetProperty("session_id", out var sEl) ? (sEl.GetString() ?? "") : "";
        int monIdx = args.TryGetProperty("monitor_index", out var mEl) && mEl.TryGetInt32(out var m) ? m : 0;
        int fps = args.TryGetProperty("fps", out var fEl) && fEl.TryGetInt32(out var f) ? f : 30;
        int kbps = args.TryGetProperty("bitrate_kbps", out var bEl) && bEl.TryGetInt32(out var b) ? b : 3500;
        var cfgService = new ConfigService();
        var token = cfgService.LoadToken();
        return ScreenRelayService.StartSession(config.ControlUrl, token, sid, config, monIdx, fps, kbps);
    }

    private static async Task<object> RunShellAsync(
        AgentGuiConfig config,
        JsonElement args,
        CancellationToken ct,
        bool usePowerShell = false)
    {
        if (usePowerShell)
        {
            RequireFullPcAccess(config, "run_powershell");
        }
        if (!config.Policy.AllowTier4 || config.Policy.MaxTierUnattended < 4 || !config.Policy.AllowShell)
        {
            throw new UnauthorizedAccessException("Policy denied: Tier 4 shell execution is disabled.");
        }

        var command = args.TryGetProperty("command", out var cmdEl) ? cmdEl.GetString() ?? "" : "";
        if (string.IsNullOrWhiteSpace(command))
        {
            throw new ArgumentException("Shell command is required.");
        }

        if (config.Policy.AllowedCommands.Count > 0)
        {
            ValidateAllowedCommand(command, config.Policy.AllowedCommands);
        }

        int defaultSec = Math.Clamp(config.DefaultTimeoutSeconds, 1, 3600);
        int maxSec = Math.Clamp(config.MaxTimeoutSeconds, defaultSec, 3600);
        var timeoutSec = args.TryGetProperty("timeout", out var tEl) && tEl.TryGetInt32(out var t)
            ? Math.Clamp(t, 1, maxSec)
            : defaultSec;

        var requestedCwd = args.TryGetProperty("working_directory", out var wdEl) ? wdEl.GetString()
            : args.TryGetProperty("cwd", out var cwdEl) ? cwdEl.GetString() : null;
        var cwd = !string.IsNullOrWhiteSpace(requestedCwd)
            ? ResolveAccessiblePath(config, requestedCwd, requireFullPcFlag: true)
            : (config.Policy.AllowFullPcAccess && string.IsNullOrWhiteSpace(config.Workspace)
                ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
                : ConfineWorkspacePath(config.Workspace, ""));

        var psi = new ProcessStartInfo
        {
            FileName = usePowerShell ? "powershell.exe" : "cmd.exe",
            Arguments = usePowerShell
                ? $"-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command \"{command.Replace("\"", "\\\"")}\""
                : $"/c {command}",
            WorkingDirectory = cwd,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true,
        };

        // Scrub sensitive AI_BRIDGE_* environment variables from child process
        foreach (var key in psi.Environment.Keys.Where(k => k.StartsWith("AI_BRIDGE_", StringComparison.OrdinalIgnoreCase)).ToList())
        {
            psi.Environment.Remove(key);
        }

        using var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start shell process.");
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(TimeSpan.FromSeconds(timeoutSec));

        try
        {
            var stdoutTask = proc.StandardOutput.ReadToEndAsync(cts.Token);
            var stderrTask = proc.StandardError.ReadToEndAsync(cts.Token);
            await proc.WaitForExitAsync(cts.Token);
            var stdout = await stdoutTask;
            var stderr = await stderrTask;
            int maxOut = Math.Clamp(config.MaxOutputBytes, 1024, 2_000_000);
            if (stdout.Length > maxOut) stdout = stdout[..maxOut] + "\n...[truncated]";
            if (stderr.Length > maxOut) stderr = stderr[..maxOut] + "\n...[truncated]";
            return new
            {
                returncode = proc.ExitCode,
                stdout,
                stderr,
            };
        }
        catch (OperationCanceledException)
        {
            try { proc.Kill(entireProcessTree: true); } catch { }
            throw;
        }
    }
}

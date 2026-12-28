using Microsoft.Win32;
using System.IO;
using System.Diagnostics;
using System.Text.Json;
using AIBridgeClient.Models;

namespace AIBridgeClient.Services;

public sealed class AgentAppIntegration
{
    public string Id { get; set; } = "";
    public string DisplayName { get; set; } = "";
    public string Executable { get; set; } = "";
    public string LaunchArguments { get; set; } = "";
    public string WindowHint { get; set; } = "";
    public List<string> LearnedSelectors { get; set; } = new();
    public List<string> Recipes { get; set; } = new();
}

public static class AgentAppService
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true,
    };

    private static string DefaultPath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ai-bridge", "agent_app_integrations.json");

    public static List<object> DiscoverInstalledApps(int limit = 80)
    {
        var apps = new Dictionary<string, object>(StringComparer.OrdinalIgnoreCase);
        string[] roots =
        {
            @"Software\Microsoft\Windows\CurrentVersion\Uninstall",
            @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall",
        };
        foreach (var hive in new[] { RegistryHive.CurrentUser, RegistryHive.LocalMachine })
        foreach (var root in roots)
        {
            try
            {
                using var baseKey = RegistryKey.OpenBaseKey(hive, RegistryView.Registry64);
                using var uninstall = baseKey.OpenSubKey(root);
                if (uninstall is null) continue;
                foreach (var subKeyName in uninstall.GetSubKeyNames())
                {
                    using var key = uninstall.OpenSubKey(subKeyName);
                    var name = key?.GetValue("DisplayName")?.ToString()?.Trim();
                    if (string.IsNullOrWhiteSpace(name)) continue;
                    apps[name] = new
                    {
                        id = name.ToLowerInvariant().Replace(' ', '-'),
                        name,
                        publisher = key?.GetValue("Publisher")?.ToString() ?? "",
                        version = key?.GetValue("DisplayVersion")?.ToString() ?? "",
                    };
                    if (apps.Count >= Math.Clamp(limit, 1, 300)) break;
                }
            }
            catch (UnauthorizedAccessException)
            {
            }
        }
        return apps.Values.Take(limit).OrderBy(a => a.GetType().GetProperty("name")?.GetValue(a)?.ToString()).ToList();
    }

    public static List<AgentAppIntegration> Load()
    {
        if (!File.Exists(DefaultPath)) return new();
        try
        {
            return JsonSerializer.Deserialize<List<AgentAppIntegration>>(File.ReadAllText(DefaultPath), JsonOptions) ?? new();
        }
        catch (JsonException)
        {
            throw new InvalidDataException("App integrations manifest is invalid JSON.");
        }
    }

    public static AgentAppIntegration Integrate(string displayName, string executable, string? launchArguments, string? windowHint)
    {
        if (string.IsNullOrWhiteSpace(displayName) || string.IsNullOrWhiteSpace(executable))
            throw new ArgumentException("display_name and executable are required.");
        if (executable.IndexOf('\0') >= 0 || (launchArguments?.IndexOf('\0') ?? -1) >= 0)
            throw new ArgumentException("Integration values cannot contain NUL.");
        var safeExecutable = Path.GetFileName(executable);
        if (!string.Equals(safeExecutable, executable, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Integration executable must be an approved executable name, not an arbitrary path.");

        var integrations = Load();
        var id = displayName.Trim().ToLowerInvariant().Replace(' ', '-');
        var integration = integrations.FirstOrDefault(i => i.Id.Equals(id, StringComparison.OrdinalIgnoreCase));
        if (integration is null)
        {
            integration = new AgentAppIntegration { Id = id };
            integrations.Add(integration);
        }
        integration.DisplayName = displayName.Trim();
        integration.Executable = safeExecutable;
        integration.LaunchArguments = launchArguments?.Trim() ?? "";
        integration.WindowHint = windowHint?.Trim() ?? displayName.Trim();
        Directory.CreateDirectory(Path.GetDirectoryName(DefaultPath)!);
        File.WriteAllText(DefaultPath, JsonSerializer.Serialize(integrations.Take(100).ToList(), JsonOptions));
        return integration;
    }

    public static AgentAppIntegration Learn(string id, IEnumerable<string>? selectors, IEnumerable<string>? recipes)
    {
        var integrations = Load();
        var integration = integrations.FirstOrDefault(i => i.Id.Equals(id, StringComparison.OrdinalIgnoreCase))
                          ?? throw new InvalidOperationException($"Integration '{id}' is not registered.");
        if (selectors is not null)
            integration.LearnedSelectors = selectors.Where(s => !string.IsNullOrWhiteSpace(s)).Distinct(StringComparer.OrdinalIgnoreCase).Take(100).ToList();
        if (recipes is not null)
            integration.Recipes = recipes.Where(s => !string.IsNullOrWhiteSpace(s)).Distinct(StringComparer.OrdinalIgnoreCase).Take(50).ToList();
        Save(integrations);
        return integration;
    }

    private static void Save(IEnumerable<AgentAppIntegration> integrations)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(DefaultPath)!);
        File.WriteAllText(DefaultPath, JsonSerializer.Serialize(integrations.Take(100).ToList(), JsonOptions));
    }

    public static async Task<object> SmokeTestAsync(AgentAppIntegration integration, CancellationToken ct)
    {
        var started = Process.GetProcessesByName(Path.GetFileNameWithoutExtension(integration.Executable)).FirstOrDefault();
        bool launched = false;
        if (started is null)
        {
            started = Process.Start(new ProcessStartInfo
            {
                FileName = integration.Executable,
                Arguments = integration.LaunchArguments,
                UseShellExecute = true,
            });
            launched = true;
        }
        if (started is null) return new { ok = false, detail = "The process did not start." };
        var deadline = DateTime.UtcNow.AddSeconds(8);
        while (DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
        {
            if (WindowManagementService.ListVisibleWindows(integration.WindowHint, 10).Count > 0)
                return new { ok = true, launched, pid = started.Id, window_hint = integration.WindowHint };
            await Task.Delay(250, ct);
        }
        return new { ok = false, launched, pid = started.Id, detail = $"No visible window matched '{integration.WindowHint}'." };
    }

    public static async Task<object> InstallPackageAsync(AgentGuiConfig config, string packageId, CancellationToken ct)
    {
        if (!config.Policy.AllowPackageInstall || !config.Policy.AllowShell)
            throw new UnauthorizedAccessException("Package installation requires both AllowPackageInstall and Shell permission.");
        var id = packageId.Trim();
        if (id.Length is < 2 or > 200 || id.Any(c => !(char.IsLetterOrDigit(c) || c is '.' or '-' or '_')))
            throw new ArgumentException("Package ID must use a valid winget identifier.");

        var psi = new ProcessStartInfo
        {
            FileName = "winget.exe",
            UseShellExecute = false,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add("install");
        psi.ArgumentList.Add("--exact");
        psi.ArgumentList.Add("--id");
        psi.ArgumentList.Add(id);
        psi.ArgumentList.Add("--accept-source-agreements");
        psi.ArgumentList.Add("--accept-package-agreements");
        psi.ArgumentList.Add("--disable-interactivity");
        using var process = Process.Start(psi) ?? throw new InvalidOperationException("Could not start winget.exe.");
        var outputTask = process.StandardOutput.ReadToEndAsync(ct);
        var errorTask = process.StandardError.ReadToEndAsync(ct);
        await process.WaitForExitAsync(ct);
        var output = await outputTask;
        var error = await errorTask;
        var discovered = process.ExitCode == 0 ? DiscoverInstalledApps(300) : new List<object>();
        var rollback = $"winget uninstall --exact --id {id}";
        if (process.ExitCode == 0)
        {
            AgentActionTimelineService.RecordPackageInstall(id, rollback);
        }
        return new
        {
            package_id = id,
            exit_code = process.ExitCode,
            installed = process.ExitCode == 0,
            output = output[..Math.Min(output.Length, 6000)],
            error = error[..Math.Min(error.Length, 2000)],
            discovered_apps = discovered,
            rollback_command = rollback,
            rollback_requires_approval = true,
        };
    }
}

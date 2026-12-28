using System.IO;
using System.Text.Json;

namespace AIBridgeClient.Services;

public sealed class AgentScheduledTask
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Name { get; set; } = "";
    public string Prompt { get; set; } = "";
    public int IntervalMinutes { get; set; } = 60;
    public bool Approved { get; set; }
    public DateTimeOffset? NextRunUtc { get; set; }
    public DateTimeOffset? LastRunUtc { get; set; }
    public string LastResult { get; set; } = "";
}

public static class AgentScheduleService
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true,
    };
    private static string DefaultPath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ai-bridge", "agent_schedule.json");

    public static List<AgentScheduledTask> Load()
    {
        if (!File.Exists(DefaultPath)) return new();
        return JsonSerializer.Deserialize<List<AgentScheduledTask>>(File.ReadAllText(DefaultPath), JsonOptions) ?? new();
    }

    public static void Save(IEnumerable<AgentScheduledTask> tasks)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(DefaultPath)!);
        File.WriteAllText(DefaultPath, JsonSerializer.Serialize(tasks.Take(50), JsonOptions));
    }

    public static AgentScheduledTask Create(string name, string prompt, int intervalMinutes)
    {
        var tasks = Load();
        var task = new AgentScheduledTask
        {
            Name = name.Trim(),
            Prompt = prompt.Trim(),
            IntervalMinutes = Math.Clamp(intervalMinutes, 5, 10080),
            Approved = false,
            NextRunUtc = DateTimeOffset.UtcNow.AddMinutes(Math.Clamp(intervalMinutes, 5, 10080)),
        };
        tasks.Add(task);
        Save(tasks);
        return task;
    }

    public static List<AgentScheduledTask> Due(DateTimeOffset now)
    {
        return Load().Where(t => t.Approved && t.NextRunUtc <= now).ToList();
    }

    public static void Complete(string id, bool ok, string summary)
    {
        var tasks = Load();
        var task = tasks.FirstOrDefault(t => t.Id.Equals(id, StringComparison.OrdinalIgnoreCase));
        if (task is null) return;
        task.LastRunUtc = DateTimeOffset.UtcNow;
        task.NextRunUtc = task.LastRunUtc.Value.AddMinutes(task.IntervalMinutes);
        task.LastResult = ok ? "Succeeded: " + summary : "Failed: " + summary;
        Save(tasks);
    }
}

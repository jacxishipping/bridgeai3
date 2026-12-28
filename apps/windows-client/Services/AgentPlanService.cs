using System.IO;
using System.Text.Json;

namespace AIBridgeClient.Services;

public sealed class AgentPlanStep
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Description { get; set; } = "";
    public string Status { get; set; } = "pending";
    public string? Tool { get; set; }
    public string? ArgumentsJson { get; set; }
    public string? Result { get; set; }
    public DateTimeOffset? StartedUtc { get; set; }
    public DateTimeOffset? CompletedUtc { get; set; }
}

public sealed class AgentPlan
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Goal { get; set; } = "";
    public string Status { get; set; } = "active";
    public int CurrentStep { get; set; }
    public List<AgentPlanStep> Steps { get; set; } = new();
    public DateTimeOffset CreatedUtc { get; set; } = DateTimeOffset.UtcNow;
    public DateTimeOffset UpdatedUtc { get; set; } = DateTimeOffset.UtcNow;
}

public static class AgentPlanService
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true,
    };
    private static string DefaultPath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ai-bridge", "agent_plan.json");

    public static AgentPlan? Load(string? path = null)
    {
        var target = path ?? DefaultPath;
        if (!File.Exists(target)) return null;
        return JsonSerializer.Deserialize<AgentPlan>(File.ReadAllText(target), JsonOptions);
    }

    public static void Save(AgentPlan plan, string? path = null)
    {
        plan.UpdatedUtc = DateTimeOffset.UtcNow;
        var target = path ?? DefaultPath;
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var temp = target + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(plan, JsonOptions));
        File.Move(temp, target, overwrite: true);
    }

    public static AgentPlan Create(string goal, IEnumerable<string> steps, string? path = null)
    {
        var plan = new AgentPlan
        {
            Goal = goal.Trim(),
            Steps = steps.Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => new AgentPlanStep
            {
                Description = s.Trim(),
            }).ToList(),
        };
        Save(plan, path);
        return plan;
    }

    public static void Checkpoint(AgentPlan plan, int stepIndex, string status, string? result = null, string? path = null)
    {
        if (stepIndex < 0 || stepIndex >= plan.Steps.Count) throw new ArgumentOutOfRangeException(nameof(stepIndex));
        var step = plan.Steps[stepIndex];
        step.Status = status;
        step.Result = result;
        step.StartedUtc ??= DateTimeOffset.UtcNow;
        if (status is "completed" or "failed" or "skipped") step.CompletedUtc = DateTimeOffset.UtcNow;
        plan.CurrentStep = Math.Clamp(stepIndex + 1, 0, plan.Steps.Count);
        plan.Status = plan.Steps.All(s => s.Status is "completed" or "skipped")
            ? "completed"
            : status == "failed" ? "blocked" : "active";
        Save(plan, path);
    }

    public static AgentPlan? Recover() =>
        Load() is { Status: "active" or "paused" } plan ? plan : null;

    public static void SetStatus(string status)
    {
        if (Load() is not { } plan) return;
        plan.Status = status;
        Save(plan);
    }
}

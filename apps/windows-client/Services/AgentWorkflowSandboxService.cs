using System.Text.Json;

namespace AIBridgeClient.Services;

public sealed class AgentWorkflowStep
{
    public string Tool { get; set; } = "";
    public string ArgumentsJson { get; set; } = "{}";
    public bool Mutating { get; set; }
}

public sealed class AgentWorkflow
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Name { get; set; } = "";
    public List<AgentWorkflowStep> Steps { get; set; } = new();
}

public static class AgentWorkflowSandboxService
{
    public static bool DryRun { get; set; }
    public static bool PolicySimulation { get; set; }
    private static readonly List<AgentWorkflow> Workflows = new();
    public static void Record(AgentWorkflow workflow) => Workflows.Add(workflow);
    public static IReadOnlyList<AgentWorkflow> GetWorkflows() => Workflows.ToList();

    public static string Simulate(string tool, string argsJson, bool mutating, bool allowed)
    {
        if (PolicySimulation)
            return JsonSerializer.Serialize(new
            {
                simulated = true,
                tool,
                allowed,
                mutating,
                idempotency_key = AgentReliabilityService.IdempotencyKey(tool, argsJson),
            });
        return JsonSerializer.Serialize(new { simulated = true, tool, mutating, dry_run = DryRun });
    }

    public static AgentWorkflowStep CreateStep(string tool, string argsJson, bool mutating) =>
        new() { Tool = tool, ArgumentsJson = argsJson, Mutating = mutating };
}

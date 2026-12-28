using System.Collections.Concurrent;
using System.IO;
using System.Text.Json;

namespace AIBridgeClient.Services;

public sealed class ToolReliabilityPolicy
{
    public int TimeoutSeconds { get; init; }
    public int MaxAttempts { get; init; } = 1;
    public bool RetryOnTimeout { get; init; }
    public bool Mutating { get; init; }
}

public static class AgentReliabilityService
{
    private static readonly ConcurrentDictionary<string, string> CompletedCalls = new(StringComparer.Ordinal);

    public static ToolReliabilityPolicy ForTool(string toolName, bool mutating)
    {
        if (toolName.Contains("install", StringComparison.OrdinalIgnoreCase))
            return new() { TimeoutSeconds = 600, MaxAttempts = 1, Mutating = mutating };
        if (toolName.Contains("wait", StringComparison.OrdinalIgnoreCase))
            return new() { TimeoutSeconds = 20, MaxAttempts = 2, RetryOnTimeout = true, Mutating = mutating };
        return new()
        {
            TimeoutSeconds = mutating ? 45 : 30,
            MaxAttempts = mutating ? 1 : 2,
            RetryOnTimeout = !mutating,
            Mutating = mutating,
        };
    }

    public static string IdempotencyKey(string toolName, string argumentsJson) =>
        Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(
            System.Text.Encoding.UTF8.GetBytes(toolName + "|" + argumentsJson))).ToLowerInvariant();

    public static bool TryReserve(string key, bool mutating, out string? priorResult)
    {
        if (!mutating || CompletedCalls.TryAdd(key, "pending"))
        {
            priorResult = null;
            return true;
        }
        CompletedCalls.TryGetValue(key, out priorResult);
        return false;
    }

    public static void Complete(string key, string result) => CompletedCalls[key] = result;

    public static string Classify(Exception ex) => ex switch
    {
        OperationCanceledException => "timeout_or_cancelled",
        UnauthorizedAccessException => "policy_denied",
        ArgumentException => "invalid_arguments",
        IOException => "filesystem_or_io",
        _ when ex.Message.Contains("not found", StringComparison.OrdinalIgnoreCase) => "missing_resource",
        _ => "execution_failed",
    };

    public static string Result(bool ok, string category, string detail) =>
        JsonSerializer.Serialize(new { ok, failure_category = category, detail });
}

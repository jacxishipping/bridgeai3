using System.Text.RegularExpressions;

namespace AIBridgeClient.Services;

public sealed class AgentHumanHandoff
{
    public bool Required { get; init; }
    public string Reason { get; init; } = "";
    public string SafeInstruction { get; init; } = "";
}

public static class AgentHumanHandoffService
{
    private static readonly Regex SensitiveChallenge =
        new(@"\b(password|passcode|two.factor|2fa|mfa|verification code|captcha|security key|biometric|sign in|log in|payment|card number)\b",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);

    public static AgentHumanHandoff Inspect(string screenText)
    {
        var match = SensitiveChallenge.Match(screenText ?? "");
        if (!match.Success) return new AgentHumanHandoff();
        return new AgentHumanHandoff
        {
            Required = true,
            Reason = $"Sensitive human interaction detected: {match.Value}.",
            SafeInstruction = "Complete the authentication or challenge personally, then choose Resume Agent. The agent will not request, capture, or persist the credential.",
        };
    }
}

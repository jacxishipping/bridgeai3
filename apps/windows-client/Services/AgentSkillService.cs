using System.IO;
using System.Text.Json;
using AIBridgeClient.Models;

namespace AIBridgeClient.Services;

public sealed class AgentSkill
{
    public string Id { get; set; } = Guid.NewGuid().ToString("N")[..8];
    public string Name { get; set; } = "";
    public string Description { get; set; } = "";
    public string Instructions { get; set; } = "";
    public string[] RequiredTools { get; set; } = Array.Empty<string>();
    public bool Enabled { get; set; }
    public string InstalledAtUtc { get; set; } = DateTimeOffset.UtcNow.ToString("O");
}

public static class AgentSkillService
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true,
    };

    private static string DefaultPath =>
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ai-bridge", "agent_skills.json");

    public static List<AgentSkill> Load(string? path = null)
    {
        var target = path ?? DefaultPath;
        if (!File.Exists(target)) return new List<AgentSkill>();
        try
        {
            return JsonSerializer.Deserialize<List<AgentSkill>>(File.ReadAllText(target), JsonOptions) ?? new();
        }
        catch (JsonException)
        {
            throw new InvalidDataException("Installed skill manifest is invalid JSON.");
        }
    }

    public static void Save(IEnumerable<AgentSkill> skills, string? path = null)
    {
        var target = path ?? DefaultPath;
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        var temp = target + ".tmp";
        File.WriteAllText(temp, JsonSerializer.Serialize(skills.Take(100).ToList(), JsonOptions));
        File.Move(temp, target, overwrite: true);
    }

    public static AgentSkill Install(string name, string description, string instructions, IEnumerable<string>? requiredTools = null, string? path = null)
    {
        if (string.IsNullOrWhiteSpace(name) || name.Length > 80)
            throw new ArgumentException("Skill name must be 1-80 characters.");
        if (string.IsNullOrWhiteSpace(instructions) || instructions.Length > 16_000)
            throw new ArgumentException("Skill instructions must be 1-16,000 characters.");

        var skills = Load(path);
        var id = new string(name.Trim().ToLowerInvariant()
            .Select(c => char.IsLetterOrDigit(c) ? c : '-')
            .ToArray()).Trim('-');
        if (string.IsNullOrWhiteSpace(id)) id = Guid.NewGuid().ToString("N")[..8];
        var existing = skills.FirstOrDefault(s => s.Id.Equals(id, StringComparison.OrdinalIgnoreCase));
        if (existing is not null)
        {
            existing.Name = name.Trim();
            existing.Description = description.Trim();
            existing.Instructions = instructions.Trim();
            existing.RequiredTools = requiredTools?.Distinct(StringComparer.OrdinalIgnoreCase).Take(30).ToArray() ?? Array.Empty<string>();
            existing.Enabled = true;
            Save(skills, path);
            return existing;
        }

        var skill = new AgentSkill
        {
            Id = id,
            Name = name.Trim(),
            Description = description.Trim(),
            Instructions = instructions.Trim(),
            RequiredTools = requiredTools?.Distinct(StringComparer.OrdinalIgnoreCase).Take(30).ToArray() ?? Array.Empty<string>(),
            Enabled = true,
        };
        skills.Add(skill);
        Save(skills, path);
        return skill;
    }

    public static AgentSkill SetEnabled(string id, bool enabled)
    {
        var skills = Load();
        var skill = skills.FirstOrDefault(s => s.Id.Equals(id.Trim(), StringComparison.OrdinalIgnoreCase))
                   ?? throw new InvalidOperationException($"Skill '{id}' is not installed.");
        skill.Enabled = enabled;
        Save(skills);
        return skill;
    }

    public static string BuildPromptBlock(AgentGuiConfig config)
    {
        var enabledSkills = Load().Where(s => s.Enabled).ToList();
        if (enabledSkills.Count == 0) return "";
        var availableTools = DeviceAgentRuntimeService.GetEnabledTools(config)
            .Select(t => t.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        var lines = enabledSkills.Select(skill =>
        {
            var missing = skill.RequiredTools.Where(t => !availableTools.Contains(t)).ToArray();
            var readiness = missing.Length == 0
                ? "READY"
                : $"BLOCKED missing tools: {string.Join(", ", missing)}";
            return $"## Skill: {skill.Name} [{readiness}]\n{skill.Description}\n{skill.Instructions}";
        });
        return string.Join("\n\n", lines);
    }
}

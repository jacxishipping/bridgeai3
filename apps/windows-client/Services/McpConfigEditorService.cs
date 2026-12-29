using System;
using System.IO;
using System.Text;
using System.Text.Json;

namespace AIBridgeClient.Services;

public sealed class McpConfigEditorService
{
    private const int MaxBytes = 1024 * 1024;
    private string? _original;
    private bool _loaded;

    public string FilePath { get; }

    public McpConfigEditorService(string? filePath = null)
    {
        FilePath = filePath ?? Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
            ".copilot", "mcp-config.json");
    }

    private string? ReadCurrent()
    {
        if (!File.Exists(FilePath)) return null;
        if (new FileInfo(FilePath).Length > MaxBytes)
            throw new InvalidOperationException("MCP configuration exceeds the 1 MiB editor limit.");
        var text = File.ReadAllText(FilePath, Encoding.UTF8);
        if (Encoding.UTF8.GetByteCount(text) > MaxBytes)
            throw new InvalidOperationException("MCP configuration exceeds the 1 MiB editor limit.");
        return text;
    }

    public string Load()
    {
        _original = ReadCurrent();
        _loaded = true;
        return _original ?? "{\n  \"mcpServers\": {}\n}\n";
    }

    public void Save(string content)
    {
        if (!_loaded) throw new InvalidOperationException("Load the MCP configuration before saving.");
        if (Encoding.UTF8.GetByteCount(content) > MaxBytes)
            throw new InvalidOperationException("MCP configuration exceeds the 1 MiB editor limit.");
        using var document = JsonDocument.Parse(content);
        if (document.RootElement.ValueKind != JsonValueKind.Object ||
            !document.RootElement.TryGetProperty("mcpServers", out var servers) ||
            servers.ValueKind != JsonValueKind.Object)
            throw new InvalidOperationException("Configuration must be a JSON object containing an mcpServers object.");
        ValidateUniqueProperties(document.RootElement);
        if (!string.Equals(ReadCurrent(), _original, StringComparison.Ordinal))
            throw new InvalidOperationException("MCP configuration changed outside this editor. Reload it before saving.");

        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(FilePath))!);
        var temporary = FilePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            using (var writer = new StreamWriter(stream, new UTF8Encoding(false)))
                writer.Write(content);
            if (!string.Equals(ReadCurrent(), _original, StringComparison.Ordinal))
                throw new InvalidOperationException("MCP configuration changed outside this editor. Reload it before saving.");
            if (_original is null)
                File.Move(temporary, FilePath);
            else
                File.Replace(temporary, FilePath, null);
            _original = content;
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    private static void ValidateUniqueProperties(JsonElement element)
    {
        if (element.ValueKind == JsonValueKind.Object)
        {
            var names = new System.Collections.Generic.HashSet<string>(StringComparer.Ordinal);
            foreach (var property in element.EnumerateObject())
            {
                if (!names.Add(property.Name))
                    throw new InvalidOperationException("Duplicate JSON property names are not supported.");
                ValidateUniqueProperties(property.Value);
            }
        }
        else if (element.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in element.EnumerateArray()) ValidateUniqueProperties(item);
        }
    }
}

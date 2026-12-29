using System;
using System.Windows;
using AIBridgeClient.Services;
using Controls = System.Windows.Controls;

namespace AIBridgeClient;

public sealed class McpConfigEditorWindow : Window
{
    private readonly McpConfigEditorService _service = new();
    private readonly Controls.TextBox _editor = new();
    private readonly Controls.TextBlock _status = new();
    private string _savedContent = "";

    public McpConfigEditorWindow(Window owner)
    {
        Owner = owner;
        Title = "Copilot MCP configuration";
        Width = 900;
        Height = 650;
        MinWidth = 600;
        MinHeight = 440;
        WindowStartupLocation = WindowStartupLocation.CenterOwner;
        Resources.MergedDictionaries.Add(owner.Resources);
        SetResourceReference(BackgroundProperty, "BgCard");
        SetResourceReference(ForegroundProperty, "TextPrimary");
        var layout = new Controls.DockPanel { Margin = new Thickness(20) };
        var heading = new Controls.TextBlock
        {
            Text = _service.FilePath + "\nChanges can grant tools access to this computer. Never paste unprotected credentials. Restart Copilot after saving.",
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 0, 0, 12),
        };
        Controls.DockPanel.SetDock(heading, Controls.Dock.Top);
        layout.Children.Add(heading);

        var footer = new Controls.StackPanel { Margin = new Thickness(0, 12, 0, 0) };
        footer.Children.Add(_status);
        var buttons = new Controls.StackPanel { Orientation = Controls.Orientation.Horizontal, Margin = new Thickness(0, 8, 0, 0) };
        var reload = new Controls.Button { Content = "Reload", Margin = new Thickness(0, 0, 8, 0), Style = (Style)owner.FindResource("BtnStyle") };
        var save = new Controls.Button { Content = "Validate & Save", Style = (Style)owner.FindResource("PrimaryBtnStyle") };
        reload.Click += (_, _) =>
        {
            if (!ConfirmDiscard()) return;
            LoadFile();
        };
        save.Click += (_, _) =>
        {
            try
            {
                _service.Save(_editor.Text);
                _savedContent = _editor.Text;
                _status.Text = "Saved. Restart Copilot to apply the MCP configuration.";
            }
            catch (Exception ex)
            {
                _status.Text = "Not saved: " + ex.Message;
            }
        };
        buttons.Children.Add(reload);
        buttons.Children.Add(save);
        footer.Children.Add(buttons);
        Controls.DockPanel.SetDock(footer, Controls.Dock.Bottom);
        layout.Children.Add(footer);

        _editor.AcceptsReturn = true;
        _editor.AcceptsTab = true;
        _editor.FontFamily = new System.Windows.Media.FontFamily("Consolas");
        _editor.FontSize = 13;
        _editor.TextWrapping = TextWrapping.NoWrap;
        _editor.VerticalScrollBarVisibility = Controls.ScrollBarVisibility.Auto;
        _editor.HorizontalScrollBarVisibility = Controls.ScrollBarVisibility.Auto;
        _editor.Style = (Style)owner.FindResource("FieldStyle");
        layout.Children.Add(_editor);
        Content = layout;
        Closing += (_, e) => { if (!ConfirmDiscard()) e.Cancel = true; };
        LoadFile();
    }

    private bool ConfirmDiscard() =>
        _editor.Text == _savedContent ||
        System.Windows.MessageBox.Show(this, "Discard unsaved MCP configuration edits?", Title,
            MessageBoxButton.YesNo, MessageBoxImage.Warning) == MessageBoxResult.Yes;

    private void LoadFile()
    {
        try
        {
            _editor.Text = _service.Load();
            _savedContent = _editor.Text;
            _status.Text = "Edit JSON, then choose Validate & Save. Other MCP servers remain as you leave them.";
        }
        catch (Exception ex)
        {
            _status.Text = "Unable to load: " + ex.Message;
        }
    }
}

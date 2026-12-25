using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Microsoft.Win32;

namespace NextcloudForWindows;

/// <summary>The window. Its pages are the files in the ui folder.</summary>
internal sealed class MainWindow : Form
{
    private const string Origin = "https://nextcloud.example";

    private readonly WebView2 _view = new() { Dock = DockStyle.Fill };
    private readonly string _uiFolder;
    private readonly string _profileFolder;
    private bool _mayClose;

    public MainWindow(string uiFolder, string profileFolder)
    {
        _uiFolder = uiFolder;
        _profileFolder = profileFolder;

        Text = "Nextcloud Server";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        AutoScaleDimensions = new SizeF(96, 96);
        AutoScaleMode = AutoScaleMode.Dpi;
        ClientSize = new Size(1040, 760);
        MinimumSize = new Size(820, 620);
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = IsDark() ? Color.FromArgb(10, 10, 10) : Color.White;
        _view.DefaultBackgroundColor = BackColor;
        Controls.Add(_view);
    }

    public event Action<Dictionary<string, object?>>? RequestReceived;

    public event Action? CloseAsked;

    public bool IsPageReady { get; private set; }

    /// <summary>Fails with <see cref="WebView2RuntimeNotFoundException"/> if Windows has no WebView2.</summary>
    public async void LoadPage(Action<Exception> onError)
    {
        try
        {
            // The checks use this to look inside the window. Windows ignores its own setting for it in elevated programs.
            var options = new CoreWebView2EnvironmentOptions(Environment.GetEnvironmentVariable("NEXTCLOUD_WEBVIEW2_ARGUMENTS"));
            var environment = await CoreWebView2Environment.CreateAsync(null, _profileFolder, options);
            await _view.EnsureCoreWebView2Async(environment);
            var page = _view.CoreWebView2;
            page.Settings.AreDefaultContextMenusEnabled = false;
            page.Settings.AreDevToolsEnabled = false;
            page.Settings.AreBrowserAcceleratorKeysEnabled = false;
            page.Settings.IsStatusBarEnabled = false;
            page.Settings.IsPasswordAutosaveEnabled = false;
            page.Settings.IsGeneralAutofillEnabled = false;
            page.SetVirtualHostNameToFolderMapping("nextcloud.example", _uiFolder, CoreWebView2HostResourceAccessKind.Deny);
            page.NavigationStarting += (_, navigation) => navigation.Cancel = !IsOwnPage(navigation.Uri);
            page.NewWindowRequested += (_, request) => request.Handled = true;
            page.WebMessageReceived += (_, message) =>
            {
                if (IsOwnPage(message.Source))
                {
                    IsPageReady = true;
                    RequestReceived?.Invoke(Json.Read(message.WebMessageAsJson));
                }
            };
            page.Navigate($"{Origin}/index.html");
        }
        catch (Exception error) when (!IsDisposed)
        {
            onError(error);
        }
    }

    public void Send(object message)
    {
        if (IsPageReady && !IsDisposed)
        {
            _view.CoreWebView2.PostWebMessageAsJson(Json.Write(message));
        }
    }

    public void CloseNow()
    {
        _mayClose = true;
        Close();
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        const int useDarkTitleBar = 20;
        var isDark = IsDark() ? 1 : 0;
        DwmSetWindowAttribute(Handle, useDarkTitleBar, ref isDark, sizeof(int));
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        // Also when another program asks, such as Task Manager. Otherwise Nextcloud would keep running unseen.
        if (!_mayClose && e.CloseReason != CloseReason.WindowsShutDown)
        {
            e.Cancel = true;
            CloseAsked?.Invoke();
        }
        base.OnFormClosing(e);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _view.Dispose();
            Icon?.Dispose();
        }
        base.Dispose(disposing);
    }

    private static bool IsOwnPage(string address) => address.StartsWith($"{Origin}/", StringComparison.Ordinal);

    private static bool IsDark()
    {
        using var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
        return key?.GetValue("AppsUseLightTheme") is 0;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(IntPtr window, int attribute, ref int value, int size);
}

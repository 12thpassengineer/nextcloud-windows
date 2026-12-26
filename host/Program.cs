using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace NextcloudForWindows;

internal static class Program
{
    private const string InstanceName = @"Local\NextcloudForWindows";

    [STAThread]
    private static void Main(string[] args)
    {
        var dataFolder = Environment.GetEnvironmentVariable("NEXTCLOUD_APP_DATA")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Nextcloud Server");

        using var showRequest = new EventWaitHandle(false, EventResetMode.AutoReset, $"{InstanceName}-show");
        using var instance = new Mutex(true, InstanceName, out var isFirst);
        if (!isFirst)
        {
            // Already open, so bring that one to the front.
            AllowSetForegroundWindow(-1);
            showRequest.Set();
            return;
        }

        Log.Open(DataFolder.Find(dataFolder));
        AppDomain.CurrentDomain.UnhandledException += (_, failure) => Log.Write(failure.ExceptionObject);
        TaskScheduler.UnobservedTaskException += (_, failure) => Log.Write(failure.Exception);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
        Application.Run(new NextcloudApp(AppDomain.CurrentDomain.BaseDirectory, dataFolder, args.Contains("--background"), showRequest));
    }


    [DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int process);
}

/// <summary>Connects the window, the tray icon and Windows with the engine that runs Nextcloud.</summary>
internal sealed class NextcloudApp : ApplicationContext
{
    private static readonly TimeSpan LongestStop = TimeSpan.FromMinutes(3);
    private static readonly TimeSpan LongestStopAtShutdown = TimeSpan.FromSeconds(15);

    private readonly string _appFolder;
    private readonly string _systemFolder;
    private readonly string _serverProgram;
    private readonly SynchronizationContext _ui;
    private readonly Preferences _preferences;
    private readonly JobObject _job = new();
    private readonly ResourceMonitor _monitor;
    private readonly NotifyIcon _tray;
    private readonly Engine _engine;
    private Task<object>? _hardware;
    private MainWindow? _window;
    private string _phase = "stopped";
    private bool _isQuitting;

    public NextcloudApp(string appFolder, string dataFolder, bool startsInBackground, WaitHandle showRequest)
    {
        _appFolder = appFolder;
        _systemFolder = DataFolder.Find(dataFolder);
        DataFolder.Tidy(dataFolder, _systemFolder);
        _serverProgram = Path.Combine(appFolder, "caddy", "caddy.exe");
        Directory.CreateDirectory(dataFolder);
        _preferences = new Preferences(dataFolder);
        using (new Control())
        {
            _ui = SynchronizationContext.Current;
        }

        _tray = CreateTrayIcon();
        ThreadPool.RegisterWaitForSingleObject(showRequest, (_, _) => _ui.Post(_ => ShowWindow(), null), null, -1, false);
        SystemEvents.SessionEnding += OnSessionEnding;

        _engine = new Engine(appFolder, dataFolder, _systemFolder, _job, AnswerEngine);
        _engine.EventReceived += (name, data) => _ui.Post(_ => OnEngineEvent(name, data), null);
        _engine.Exited.ContinueWith(_ => _ui.Post(_ => OnEngineExited(), null));
        _monitor = new ResourceMonitor(_job, Hardware.GetTotalMemory(), usage => _ = _engine.Call("reportUsage", usage));
        _ = Launch();

        if (!startsInBackground || !_preferences.KeepInTray)
        {
            ShowWindow();
        }
    }

    private async Task Launch()
    {
        object? hardware = null;
        try
        {
            hardware = await GetHardware();
        }
        catch (Exception error)
        {
            // Nextcloud can still start without knowing the hardware.
            Log.Write(error);
        }
        try
        {
            await _engine.Call("launch", new { hardware });
        }
        catch (Exception error)
        {
            Log.Write(error);
            Notify("Nextcloud could not start", error.Message);
        }
    }

    private Task<object> GetHardware() => _hardware ??= Task.Run(Hardware.Describe);

    private NotifyIcon CreateTrayIcon()
    {
        var menu = new ContextMenuStrip();
        menu.Items.Add("Open Nextcloud", null, (_, _) => _ = OpenNextcloud());
        menu.Items.Add("Settings", null, (_, _) => ShowWindow());
        menu.Items.Add("Restart Nextcloud", null, (_, _) => _ = Restart());
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add("Quit Nextcloud", null, (_, _) => Quit());
        menu.Items[0].Font = new Font(menu.Font, FontStyle.Bold);
        var tray = new NotifyIcon
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath),
            Text = "Nextcloud",
            ContextMenuStrip = menu,
            Visible = _preferences.KeepInTray,
        };
        tray.DoubleClick += (_, _) => ShowWindow();
        return tray;
    }

    private async Task Restart()
    {
        try
        {
            await _engine.Call("restart");
        }
        catch (Exception error)
        {
            Log.Write(error);
            Notify("Nextcloud could not restart", error.Message);
        }
    }

    private void Notify(string title, string text)
    {
        if (_window is null && _tray.Visible)
        {
            _tray.ShowBalloonTip(10_000, title, text, ToolTipIcon.None);
        }
    }

    private void ShowWindow()
    {
        if (_isQuitting)
        {
            return;
        }
        if (_window is null)
        {
            _window = new MainWindow(Path.Combine(_appFolder, "ui"), Path.Combine(_systemFolder, "window"));
            _window.RequestReceived += message => _ = AnswerPage(message);
            _window.CloseAsked += OnCloseAsked;
            _window.Show();
            _window.LoadPage(OnPageFailed);
        }
        if (_window.WindowState == FormWindowState.Minimized)
        {
            _window.WindowState = FormWindowState.Normal;
        }
        _window.Activate();
    }

    /// <summary>Removes the window instead of hiding it, which gives its memory back to Windows.</summary>
    private void CloseWindow()
    {
        if (!_isQuitting)
        {
            _ = _engine.Call("signOut"); // whoever opens the window next has to sign in again
        }
        _window?.CloseNow();
        _window?.Dispose();
        _window = null;
    }

    private void OnPageFailed(Exception error)
    {
        if (error is WebView2RuntimeNotFoundException)
        {
            var answer = MessageBox.Show(_window, "Nextcloud needs Microsoft Edge WebView2 to show its window. Open the download page?", "Nextcloud", MessageBoxButtons.YesNo);
            if (answer == DialogResult.Yes)
            {
                Process.Start(new ProcessStartInfo("https://go.microsoft.com/fwlink/p/?LinkId=2124703") { UseShellExecute = true });
            }
        }
        else
        {
            MessageBox.Show(_window, $"Nextcloud could not show its window: {error.Message}", "Nextcloud");
        }
        Quit();
    }

    private void OnCloseAsked()
    {
        if (_preferences.KeepInTray)
        {
            CloseWindow();
        }
        else if (_window!.IsPageReady && !_isQuitting)
        {
            _window.Send(new { @event = "closeAsked", data = new { } });
        }
        else
        {
            Quit();
        }
    }

    private void OnEngineEvent(string name, object? data)
    {
        if (name == "state" && data is Dictionary<string, object?> state)
        {
            _phase = state.Text("phase");
            _tray.Text = _phase switch
            {
                "ready" => "Nextcloud is running",
                "needsAccount" => "Nextcloud needs an admin account",
                "starting" => "Nextcloud is starting",
                "stopping" => "Nextcloud is closing",
                "failed" => "Nextcloud has a problem",
                "vaultLocked" => "Nextcloud's vault is locked",
                _ => "Nextcloud",
            };
            if (_phase == "vaultLocked")
            {
                Notify("Nextcloud's vault is locked", "Open Nextcloud and enter the vault password to start it.");
            }
            if (_phase == "failed")
            {
                Notify("Nextcloud has stopped", state.Text("detail"));
            }
        }
        _window?.Send(new { @event = name, data });
    }

    private void OnEngineExited()
    {
        if (!_isQuitting)
        {
            _window?.Send(new { @event = "state", data = new { phase = "failed", detail = "Part of Nextcloud has closed. Quit Nextcloud and open it again." } });
            Notify("Nextcloud has stopped", "Quit Nextcloud and open it again.");
        }
    }

    private object? AnswerEngine(string method, Dictionary<string, object?> parameters)
    {
        if (method == "protect")
        {
            return AccountEncryption.Protect(parameters.Text("text"));
        }
        if (method == "unprotect")
        {
            return AccountEncryption.Unprotect(parameters.Text("text"));
        }
        if (method != "applyLimits")
        {
            throw new InvalidOperationException($"Unknown request: {method}");
        }
        var cpuPercent = Convert.ToInt32(parameters.Get("cpuPercent"));
        var memoryMb = Convert.ToInt64(parameters.Get("memoryMb"));
        _job.SetLimits(cpuPercent, memoryMb * 1024 * 1024);
        Log.Trace($"limits: processor {cpuPercent}%, memory {memoryMb} MB");
        return null;
    }

    private async Task AnswerPage(Dictionary<string, object?> message)
    {
        var id = message.Get("id");
        object reply;
        try
        {
            var parameters = message.Get("params") as Dictionary<string, object?> ?? new();
            Log.Trace($"page asks {message.Text("method")}");
            var result = await Answer(message.Text("method"), parameters);
            reply = new { id, result };
        }
        catch (Exception error)
        {
            if (error is not RequestFailed)
            {
                Log.Write(error);
            }
            reply = new { id, error = error.Message, code = (error as RequestFailed)?.Code };
        }
        Log.Trace($"page gets its answer to {message.Text("method")}");
        _window?.Send(reply);
    }

    private async Task<object?> Answer(string method, Dictionary<string, object?> parameters)
    {
        switch (method)
        {
            case "getHardware":
                if (parameters.Get("again") is true)
                {
                    _hardware = null;
                }
                return await GetHardware();

            case "pickFolder":
                await _engine.Call("requireAccess");
                return FolderPicker.Show(_window!, parameters.Text("title"), parameters.Text("start"));

            case "pickFiles":
                await _engine.Call("requireAccess");
                using (var dialog = new OpenFileDialog { Title = parameters.Text("title"), Multiselect = true, Filter = "Certificate files|*.crt;*.pem;*.cer;*.key;*.ca-bundle;*.pfx;*.p12|All files|*.*" })
                {
                    return dialog.ShowDialog(_window) == DialogResult.OK ? dialog.FileNames : null;
                }

            case "openNextcloud":
                await OpenNextcloud();
                return null;

            case "openFolder":
                await _engine.Call("requireAccess");
                var folder = parameters.Text("path");
                if (Directory.Exists(folder))
                {
                    Process.Start("explorer.exe", $"\"{folder.TrimEnd('\\')}\"");
                }
                return null;

            case "openNetworkSettings":
                Process.Start(new ProcessStartInfo("ms-settings:network-status") { UseShellExecute = true });
                return null;

            case "getBackground":
                return new { keepInTray = _preferences.KeepInTray, startWithWindows = StartupEntry.IsEnabled() };

            case "setBackground":
                await _engine.Call("requireAccess");
                _preferences.SetKeepInTray(parameters.Get("keepInTray") is true);
                StartupEntry.Set(parameters.Get("startWithWindows") is true);
                _tray.Visible = _preferences.KeepInTray;
                return null;

            case "getPhoneAccess":
                return await Task.Run(() => PhoneAccess.Describe(_serverProgram));

            case "allowPhones":
                return await Task.Run(() => PhoneAccess.Allow(_serverProgram));

            case "installVaultDriver":
                return await Task.Run(() => VaultDriver.Install(Path.Combine(_appFolder, "vault", "Dokan_x64.msi")));

            case "saveText":
                using (var dialog = new SaveFileDialog { FileName = parameters.Text("name"), Filter = "Text|*.txt", OverwritePrompt = true })
                {
                    if (dialog.ShowDialog(_window) != DialogResult.OK)
                    {
                        return false;
                    }
                    File.WriteAllText(dialog.FileName, parameters.Text("text"));
                    return true;
                }

            case "closeWindow":
                CloseWindow();
                return null;

            case "quit":
                Quit();
                return null;

            default:
                return await _engine.Call(method, parameters);
        }
    }

    private async Task OpenNextcloud()
    {
        if (_phase != "ready")
        {
            ShowWindow();
            return;
        }
        var status = await _engine.Call("load") as Dictionary<string, object?>;
        if (Uri.TryCreate(status?.Text("url"), UriKind.Absolute, out var address) && address.Scheme == Uri.UriSchemeHttp)
        {
            Process.Start(new ProcessStartInfo(address.AbsoluteUri) { UseShellExecute = true });
        }
    }

    private async void Quit()
    {
        if (_isQuitting)
        {
            return;
        }
        _isQuitting = true;
        _window?.Send(new { @event = "quitting", data = new { } });
        _ = _engine.Call("quit");
        await Task.WhenAny(_engine.Exited, Task.Delay(LongestStop));
        CloseWindow();
        SystemEvents.SessionEnding -= OnSessionEnding;
        _tray.Visible = false;
        _tray.Dispose();
        _monitor.Dispose();
        _job.Dispose();
        ExitThread();
    }

    /// <summary>Windows is about to shut down or sign out, so the database is closed properly first.</summary>
    private void OnSessionEnding(object sender, SessionEndingEventArgs e)
    {
        _isQuitting = true;
        _ = _engine.Call("quit");
        _engine.Exited.Wait(LongestStopAtShutdown);
    }
}

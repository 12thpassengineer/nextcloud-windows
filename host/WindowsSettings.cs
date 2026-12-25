using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace NextcloudForWindows;

/// <summary>What the user chose about running in the background.</summary>
internal sealed class Preferences
{
    private readonly string _file;

    public Preferences(string dataFolder)
    {
        _file = Path.Combine(dataFolder, "window.json");
        if (File.Exists(_file))
        {
            KeepInTray = Json.Read(File.ReadAllText(_file)).Get("keepInTray") is true;
        }
    }

    public bool KeepInTray { get; private set; }

    public void SetKeepInTray(bool value)
    {
        KeepInTray = value;
        File.WriteAllText(_file, Json.Write(new { keepInTray = value }));
    }
}

/// <summary>The entry shown under "Startup apps" in Windows Settings and Task Manager.</summary>
internal static class StartupEntry
{
    private const string Name = "Nextcloud Server";
    private const string RunKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string ApprovedKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    public static bool IsEnabled()
    {
        using var run = Registry.CurrentUser.OpenSubKey(RunKey);
        if (run?.GetValue(Name) is null)
        {
            return false;
        }
        // Windows keeps the entry when it is switched off there, and marks it with an odd first byte.
        using var approved = Registry.CurrentUser.OpenSubKey(ApprovedKey);
        return approved?.GetValue(Name) is not byte[] { Length: > 0 } mark || mark[0] % 2 == 0;
    }

    public static void Set(bool enabled)
    {
        using var run = Registry.CurrentUser.CreateSubKey(RunKey);
        if (!enabled)
        {
            run.DeleteValue(Name, false);
            return;
        }
        run.SetValue(Name, $"\"{Application.ExecutablePath}\" --background");
        using var approved = Registry.CurrentUser.OpenSubKey(ApprovedKey, true);
        approved?.DeleteValue(Name, false);
    }
}

/// <summary>Windows Firewall decides whether phones on the same network can reach Nextcloud.</summary>
internal static class PhoneAccess
{
    private const string RuleName = "Nextcloud Server";
    private static readonly Guid NetworkListManager = new("DCB00C01-570F-4A9B-8D69-199FDBA5723B");

    /// <summary>Whether phones are allowed, and whether Windows treats this network as public, where they are not.</summary>
    public static object Describe(string program) => new { isAllowed = IsAllowed(program), isPublicNetwork = IsPublicNetwork() };

    /// <summary>Counts rules from Windows' own question too. A rule that blocks wins over one that allows.</summary>
    private static bool IsAllowed(string program)
    {
        const int inbound = 1;
        const int block = 0;
        var isAllowed = false;
        dynamic policy = Activator.CreateInstance(Type.GetTypeFromProgID("HNetCfg.FwPolicy2"));
        foreach (dynamic rule in policy.Rules)
        {
            if ((int)rule.Direction != inbound || !(bool)rule.Enabled
                || !string.Equals((string)rule.ApplicationName, program, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }
            if ((int)rule.Action == block)
            {
                return false;
            }
            isAllowed = true;
        }
        return isAllowed;
    }

    private static bool IsPublicNetwork()
    {
        const int connected = 1;
        const int publicCategory = 0;
        try
        {
            dynamic manager = Activator.CreateInstance(Type.GetTypeFromCLSID(NetworkListManager));
            foreach (dynamic network in manager.GetNetworks(connected))
            {
                if ((int)network.GetCategory() == publicCategory)
                {
                    return true;
                }
            }
        }
        catch (COMException)
        {
            // the network service is not running
        }
        return false;
    }

    /// <summary>Asks for permission with the usual Windows prompt, then allows phones on private networks only.</summary>
    public static bool Allow(string program)
    {
        // Pressing Cancel on Windows' own question adds a rule that blocks, which would win over the one added here.
        var commands = string.Join(" & ", new[]
        {
            $"delete rule name=all program=\"{program}\"",
            $"add rule name=\"{RuleName}\" dir=in action=allow program=\"{program}\" protocol=TCP profile=private,domain",
        }.Select(command => $"netsh advfirewall firewall {command}"));
        try
        {
            using var process = Process.Start(new ProcessStartInfo("cmd.exe", $"/d /c \"{commands}\"")
            {
                UseShellExecute = true,
                Verb = "runas",
                WindowStyle = ProcessWindowStyle.Hidden,
            });
            process?.WaitForExit();
        }
        catch (Win32Exception)
        {
            return false; // the user said no
        }
        return IsAllowed(program);
    }
}

/// <summary>The folder window that the rest of Windows uses.</summary>
internal static class FolderPicker
{
    public static string? Show(IWin32Window owner, string title, string startFolder)
    {
        const uint pickFolders = 0x20;
        const uint onlyRealFolders = 0x40;
        const uint fileSystemPath = 0x80058000;
        var dialog = (IFileDialog)new FileOpenDialog();
        try
        {
            dialog.GetOptions(out var options);
            dialog.SetOptions(options | pickFolders | onlyRealFolders);
            dialog.SetTitle(title);
            var itemId = typeof(IShellItem).GUID;
            if (Directory.Exists(startFolder) && SHCreateItemFromParsingName(startFolder, IntPtr.Zero, ref itemId, out var start) >= 0)
            {
                dialog.SetFolder(start);
            }
            if (dialog.Show(owner.Handle) < 0)
            {
                return null;
            }
            dialog.GetResult(out var chosen);
            chosen.GetDisplayName(fileSystemPath, out var path);
            return path;
        }
        finally
        {
            Marshal.ReleaseComObject(dialog);
        }
    }

    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialog
    {
    }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog
    {
        [PreserveSig]
        int Show(IntPtr owner);
        void SetFileTypes();
        void SetFileTypeIndex();
        void GetFileTypeIndex();
        void Advise();
        void Unadvise();
        void SetOptions(uint options);
        void GetOptions(out uint options);
        void SetDefaultFolder(IShellItem folder);
        void SetFolder(IShellItem folder);
        void GetFolder(out IShellItem folder);
        void GetCurrentSelection(out IShellItem item);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string name);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string name);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string label);
        void GetResult(out IShellItem item);
    }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        void BindToHandler();
        void GetParent(out IShellItem parent);
        void GetDisplayName(uint kind, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern int SHCreateItemFromParsingName(string path, IntPtr context, ref Guid id, out IShellItem item);
}

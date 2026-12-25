using System;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;

namespace NextcloudForWindows;

/// <summary>Windows' encryption for one account. Only programs of the same Windows user on this PC can undo it.</summary>
internal static class AccountEncryption
{
    private static readonly byte[] Purpose = Encoding.UTF8.GetBytes("Nextcloud vault");

    public static string Protect(string text) =>
        Convert.ToBase64String(ProtectedData.Protect(Encoding.UTF8.GetBytes(text), Purpose, DataProtectionScope.CurrentUser));

    public static string Unprotect(string text) =>
        Encoding.UTF8.GetString(ProtectedData.Unprotect(Convert.FromBase64String(text), Purpose, DataProtectionScope.CurrentUser));
}

/// <summary>Dokany, the driver that lets the open vault appear as a drive.</summary>
internal static class VaultDriver
{
    private const int RestartNeeded = 3010;
    private static readonly string DriverFile = Path.Combine(Environment.SystemDirectory, "drivers", "dokan2.sys");

    /// <summary>Asks for permission with the usual Windows prompt. Says whether the driver is there afterwards.</summary>
    public static object Install(string installer)
    {
        if (File.Exists(DriverFile))
        {
            return new { isInstalled = true, needsRestart = false };
        }
        try
        {
            using var process = Process.Start(new ProcessStartInfo("msiexec.exe", $"/i \"{installer}\" /quiet /norestart")
            {
                UseShellExecute = true,
                Verb = "runas",
            });
            process!.WaitForExit();
            return new { isInstalled = File.Exists(DriverFile), needsRestart = process.ExitCode == RestartNeeded };
        }
        catch (Win32Exception)
        {
            return new { isInstalled = false, needsRestart = false }; // the user said no
        }
    }
}
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

namespace NextcloudForWindows;

/// <summary>
/// The program that opens the vault always puts its own icon beside the clock, which looks like a second app. It has no
/// setting for that, so the icon is taken away again. It is known by the program's windows and the number it gives it.
/// </summary>
internal static class TrayIcons
{
    private const uint VaultProgramIcon = 133; // IDR_PopUps in cppcryptfs
    private const uint Delete = 2;

    /// <summary>Returns how many icons were there to remove.</summary>
    public static int Hide(IEnumerable<int> processIds)
    {
        var wanted = new HashSet<int>(processIds);
        var removed = 0;
        EnumWindows((window, _) =>
        {
            GetWindowThreadProcessId(window, out var process);
            if (wanted.Contains(process))
            {
                var icon = new IconData { Size = Marshal.SizeOf(typeof(IconData)), Window = window, Id = VaultProgramIcon };
                if (Shell_NotifyIcon(Delete, ref icon))
                {
                    removed++;
                }
            }
            return true;
        }, IntPtr.Zero);
        return removed;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct IconData
    {
        public int Size;
        public IntPtr Window;
        public uint Id;
        public uint Flags;
        public uint CallbackMessage;
        public IntPtr Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)]
        public string Tip;
        public uint State;
        public uint StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)]
        public string Info;
        public uint Version;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)]
        public string InfoTitle;
        public uint InfoFlags;
        public Guid Item;
        public IntPtr BalloonIcon;
    }

    private delegate bool WindowFound(IntPtr window, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(WindowFound found, IntPtr parameter);

    [DllImport("user32.dll")]
    private static extern int GetWindowThreadProcessId(IntPtr window, out int processId);

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, EntryPoint = "Shell_NotifyIconW")]
    private static extern bool Shell_NotifyIcon(uint message, ref IconData data);
}

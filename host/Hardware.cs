using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;

namespace NextcloudForWindows;

/// <summary>Describes this PC for the hardware check. The rules themselves are in runtime/machine.mjs.</summary>
internal static class Hardware
{
    public static object Describe() => new
    {
        windows = DescribeWindows(),
        processor = DescribeProcessor(),
        memory = DescribeMemory(),
        drives = DescribeDrives(),
        hasBattery = (SystemInformation.PowerStatus.BatteryChargeStatus & BatteryChargeStatus.NoSystemBattery) == 0,
        userFolder = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
    };

    private static object DescribeWindows()
    {
        using var key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
        var build = int.TryParse(key?.GetValue("CurrentBuildNumber") as string, out var number) ? number : 0;
        // Windows 11 still calls itself Windows 10 here.
        var product = key?.GetValue("ProductName") as string ?? "Windows";
        var machine = Log.Try(GetMachine, (ushort)0);
        return new
        {
            name = build >= 22000 ? product.Replace("Windows 10", "Windows 11") : product,
            build,
            is64Bit = Environment.Is64BitOperatingSystem,
            isArm = machine == 0xAA64,
        };
    }

    private static ushort GetMachine()
    {
        IsWow64Process2(GetCurrentProcess(), out _, out var machine);
        return machine;
    }

    private static object DescribeProcessor()
    {
        using var key = Registry.LocalMachine.OpenSubKey(@"HARDWARE\DESCRIPTION\System\CentralProcessor\0");
        var name = (key?.GetValue("ProcessorNameString") as string ?? "Processor").Replace("(R)", "").Replace("(TM)", "").Trim();
        var threads = GetActiveProcessorCount(0xFFFF);
        return new { name, cores = Log.Try(CountCores, null) ?? threads, threads, hasSse42 = HasSse42() };
    }

    private static bool HasSse42()
    {
        const int sse42 = 38;
        const int secondLevelAddressTranslation = 20;
        // Windows only reports SSE4.2 from version 2004. Before that, a feature that came with it stands in for it.
        return IsProcessorFeaturePresent(sse42)
            || (Environment.OSVersion.Version.Build < 19041 && IsProcessorFeaturePresent(secondLevelAddressTranslation));
    }

    private static int? CountCores()
    {
        const int processorCore = 0;
        var size = 0;
        GetLogicalProcessorInformationEx(processorCore, IntPtr.Zero, ref size);
        if (size == 0)
        {
            return null;
        }
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!GetLogicalProcessorInformationEx(processorCore, buffer, ref size))
            {
                return null;
            }
            var cores = 0;
            for (var offset = 0; offset < size; offset += Marshal.ReadInt32(buffer, offset + 4))
            {
                cores++;
            }
            return cores;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    public static long GetTotalMemory()
    {
        var status = new MemoryStatus { Length = (uint)Marshal.SizeOf<MemoryStatus>() };
        return GlobalMemoryStatusEx(ref status) ? (long)status.TotalPhysical : throw new Win32Exception();
    }

    private static object DescribeMemory()
    {
        var status = new MemoryStatus { Length = (uint)Marshal.SizeOf(typeof(MemoryStatus)) };
        if (!GlobalMemoryStatusEx(ref status))
        {
            throw new Win32Exception();
        }
        var usableMb = (long)(status.TotalPhysical / 1024 / 1024);
        var installedMb = GetPhysicallyInstalledSystemMemory(out var installedKb) ? installedKb / 1024 : usableMb;
        return new { installedMb, usableMb };
    }

    private static object[] DescribeDrives()
    {
        var systemRoot = Path.GetPathRoot(Environment.SystemDirectory);
        var drives = new List<object>();
        foreach (var drive in DriveInfo.GetDrives().Where(drive => drive.DriveType is DriveType.Fixed or DriveType.Removable))
        {
            try
            {
                drives.Add(new
                {
                    root = drive.Name,
                    label = drive.VolumeLabel,
                    format = drive.DriveFormat,
                    isRemovable = drive.DriveType == DriveType.Removable,
                    totalBytes = drive.TotalSize,
                    freeBytes = drive.AvailableFreeSpace,
                    isSolidState = Log.Try(() => IsSolidState(drive.Name), null),
                    isSystem = string.Equals(drive.Name, systemRoot, StringComparison.OrdinalIgnoreCase),
                });
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // an empty card reader or a locked drive
            }
        }
        return drives.ToArray();
    }

    private static bool? IsSolidState(string root)
    {
        const uint queryProperty = 0x2D1400;
        const int seekPenaltyProperty = 7;
        using var volume = CreateFile($@"\\.\{root.TrimEnd('\\')}", 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
        if (volume.IsInvalid)
        {
            return null;
        }
        var query = new StoragePropertyQuery { PropertyId = seekPenaltyProperty };
        var found = DeviceIoControl(volume, queryProperty, ref query, Marshal.SizeOf(query), out var penalty, Marshal.SizeOf(typeof(SeekPenalty)), out _, IntPtr.Zero);
        return found ? !penalty.IncursSeekPenalty : null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryStatus
    {
        public uint Length;
        public uint MemoryLoad;
        public ulong TotalPhysical;
        public ulong AvailablePhysical;
        public ulong TotalPageFile;
        public ulong AvailablePageFile;
        public ulong TotalVirtual;
        public ulong AvailableVirtual;
        public ulong AvailableExtendedVirtual;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct StoragePropertyQuery
    {
        public int PropertyId;
        public int QueryType;
        public int AdditionalParameters;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct SeekPenalty
    {
        public int Version;
        public int Size;
        [MarshalAs(UnmanagedType.U1)]
        public bool IncursSeekPenalty;
    }

    [DllImport("kernel32.dll")]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool IsWow64Process2(IntPtr process, out ushort processMachine, out ushort nativeMachine);

    [DllImport("kernel32.dll")]
    private static extern bool IsProcessorFeaturePresent(int feature);

    [DllImport("kernel32.dll")]
    private static extern int GetActiveProcessorCount(ushort group);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetLogicalProcessorInformationEx(int relationship, IntPtr buffer, ref int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MemoryStatus status);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetPhysicallyInstalledSystemMemory(out long kilobytes);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool DeviceIoControl(SafeFileHandle device, uint code, ref StoragePropertyQuery input, int inputSize, out SeekPenalty output, int outputSize, out int returned, IntPtr overlapped);
}

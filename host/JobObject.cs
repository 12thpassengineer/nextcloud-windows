using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace NextcloudForWindows;

/// <summary>
/// Holds every program Nextcloud is made of, so Windows itself enforces the processor and memory limits,
/// and ends all of them if this app is ever forced to close.
/// </summary>
internal sealed class JobObject : IDisposable
{
    private const int BasicAccountingInformation = 1;
    private const int BasicProcessIdList = 3;
    private const int MemoryUsageInformation = 28;
    private const int ExtendedLimitInformation = 9;
    private const int CpuRateControlInformation = 15;
    private const uint CpuRateEnable = 0x1;
    private const uint CpuRateHardCap = 0x4;
    private const uint LimitAffinity = 0x10;
    private const uint LimitPriorityClass = 0x20;
    private const uint LimitJobMemory = 0x200;
    private const uint LimitDieOnUnhandledException = 0x400;
    private const uint LimitKillOnJobClose = 0x2000;
    private const uint BelowNormalPriority = 0x4000;

    private readonly IntPtr _handle;

    public JobObject()
    {
        _handle = CreateJobObject(IntPtr.Zero, null);
        if (_handle == IntPtr.Zero)
        {
            throw new Win32Exception();
        }
        Apply(new ExtendedLimits());
    }

    public void Add(Process process)
    {
        if (!AssignProcessToJobObject(_handle, process.Handle))
        {
            throw new Win32Exception();
        }
    }

    /// <summary>Allows this share of the whole processor, over all of its threads, and this much memory in total.</summary>
    public void SetLimits(int cpuPercent, long memoryBytes)
    {
        var limits = new ExtendedLimits();
        limits.Basic.LimitFlags = LimitJobMemory;
        limits.JobMemoryLimit = new UIntPtr((ulong)memoryBytes);

        // Windows counts in hundredths of a percent.
        var rate = new CpuRate { ControlFlags = CpuRateEnable | CpuRateHardCap, Rate = (uint)Math.Max(1, Math.Min(100, cpuPercent)) * 100 };
        if (!SetInformationJobObject(_handle, CpuRateControlInformation, ref rate, Marshal.SizeOf(rate)))
        {
            // Some Remote Desktop servers don't allow it. Fewer threads then come close to the same share.
            using var self = Process.GetCurrentProcess();
            if (GetProcessAffinityMask(self.Handle, out _, out var available))
            {
                limits.Basic.LimitFlags |= LimitAffinity;
                limits.Basic.Affinity = new UIntPtr(TakeLowestBits(available.ToUInt64(), Math.Max(1, Environment.ProcessorCount * cpuPercent / 100)));
            }
        }
        Apply(limits);
    }

    /// <summary>Processor time used so far, also by programs that have ended.</summary>
    public TimeSpan GetProcessorTime()
    {
        var times = new Accounting();
        QueryInformationJobObject(_handle, BasicAccountingInformation, ref times, Marshal.SizeOf(times), IntPtr.Zero);
        return TimeSpan.FromTicks(times.TotalUserTime + times.TotalKernelTime);
    }

    /// <summary>The memory that counts toward the limit.</summary>
    public long GetMemory()
    {
        var usage = new MemoryUsage();
        QueryInformationJobObject(_handle, MemoryUsageInformation, ref usage, Marshal.SizeOf(usage), IntPtr.Zero);
        return (long)usage.Current;
    }

    /// <summary>Every program in here now.</summary>
    public int[] GetProcessIds()
    {
        const int most = 1024;
        var size = 8 + most * IntPtr.Size;
        var buffer = Marshal.AllocHGlobal(size);
        try
        {
            if (!QueryInformationJobObject(_handle, BasicProcessIdList, buffer, size, IntPtr.Zero))
            {
                return Array.Empty<int>();
            }
            var ids = new int[Marshal.ReadInt32(buffer, 4)];
            for (var index = 0; index < ids.Length; index++)
            {
                ids[index] = (int)Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size);
            }
            return ids;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }
    private static ulong TakeLowestBits(ulong available, int count)
    {
        ulong taken = 0;
        for (var bit = 0; bit < 64 && count > 0; bit++)
        {
            var mask = 1UL << bit;
            if ((available & mask) != 0)
            {
                taken |= mask;
                count--;
            }
        }
        return taken;
    }

    private void Apply(ExtendedLimits limits)
    {
        // Below normal, so the program in front of the user always comes first.
        limits.Basic.LimitFlags |= LimitKillOnJobClose | LimitDieOnUnhandledException | LimitPriorityClass;
        limits.Basic.PriorityClass = BelowNormalPriority;
        if (!SetInformationJobObject(_handle, ExtendedLimitInformation, ref limits, Marshal.SizeOf(limits)))
        {
            throw new Win32Exception();
        }
    }

    public void Dispose() => CloseHandle(_handle);

    [StructLayout(LayoutKind.Sequential)]
    private struct BasicLimits
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IoCounters
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public BasicLimits Basic;
        public IoCounters Io;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Accounting
    {
        public long TotalUserTime;
        public long TotalKernelTime;
        public long PeriodUserTime;
        public long PeriodKernelTime;
        public uint PageFaults;
        public uint Processes;
        public uint ActiveProcesses;
        public uint TerminatedProcesses;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MemoryUsage
    {
        public ulong Current;
        public ulong Peak;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, ref Accounting information, int size, IntPtr returned);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, ref MemoryUsage information, int size, IntPtr returned);

    [StructLayout(LayoutKind.Sequential)]
    private struct CpuRate
    {
        public uint ControlFlags;
        public uint Rate;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref CpuRate rate, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool QueryInformationJobObject(IntPtr job, int kind, IntPtr information, int size, IntPtr returned);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string? name);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits limits, int size);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessAffinityMask(IntPtr process, out UIntPtr current, out UIntPtr available);

    [DllImport("kernel32.dll")]
    private static extern bool CloseHandle(IntPtr handle);
}

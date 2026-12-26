using System;
using System.Diagnostics;
using System.Linq;
using System.Threading;

namespace NextcloudForWindows;

/// <summary>What Nextcloud uses of this PC now, in percent of the whole PC. Measured every two seconds.</summary>
internal sealed class ResourceMonitor : IDisposable
{
    private const int IntervalMs = 2000;
    private readonly JobObject _job;
    private readonly Action<object> _onMeasured;
    private readonly long _totalMemory;
    private readonly ManualResetEvent _closing = new(false);

    public ResourceMonitor(JobObject job, long totalMemory, Action<object> onMeasured)
    {
        _job = job;
        _totalMemory = totalMemory;
        _onMeasured = onMeasured;
        new Thread(Run) { IsBackground = true, Priority = ThreadPriority.BelowNormal }.Start();
    }

    private void Run()
    {
        var watch = Stopwatch.StartNew();
        var time = _job.GetProcessorTime();
        while (!_closing.WaitOne(IntervalMs))
        {
            var now = _job.GetProcessorTime();
            var cpu = (now - time).TotalMilliseconds / watch.Elapsed.TotalMilliseconds / Environment.ProcessorCount * 100;
            watch.Restart();
            time = now;
            Log.Try(HideVaultIcon, 0);
            var memory = _job.GetMemory();
            _onMeasured(new { cpuPercent = Round(cpu), memoryPercent = Round(memory * 100.0 / _totalMemory), memoryBytes = memory });
        }
    }

    private int HideVaultIcon()
    {
        var ids = Process.GetProcessesByName("cppcryptfs").Select(process => process.Id).Intersect(_job.GetProcessIds()).ToArray();
        return ids.Length == 0 ? 0 : TrayIcons.Hide(ids);
    }

    private static double Round(double value) => Math.Round(Math.Max(0, Math.Min(100, value)), 1);

    public void Dispose() => _closing.Set();
}

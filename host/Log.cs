using System;
using System.IO;

namespace NextcloudForWindows;

/// <summary>Keeps what went wrong in this program in logs\window.log.</summary>
internal static class Log
{
    private static readonly object Writing = new();
    private static readonly bool IsTracing = Environment.GetEnvironmentVariable("NEXTCLOUD_TRACE") is not null;
    private static string _file = Path.Combine(Path.GetTempPath(), "Nextcloud Server.log");

    public static void Open(string dataFolder)
    {
        var folder = Path.Combine(dataFolder, "logs");
        Directory.CreateDirectory(folder);
        _file = Path.Combine(folder, "window.log");
    }

    public static void Write(object message)
    {
        try
        {
            lock (Writing)
            {
                File.AppendAllText(_file, $"{DateTime.Now:s} {message}{Environment.NewLine}");
            }
        }
        catch (IOException)
        {
            // a log that can't be written must never be the reason Nextcloud stops
        }
    }

    /// <summary>Names of messages only, as their contents can include passwords.</summary>
    public static void Trace(string message)
    {
        if (IsTracing)
        {
            Write(message);
        }
    }

    /// <summary>Asks Windows something it may refuse to answer.</summary>
    public static T Try<T>(Func<T> ask, T otherwise)
    {
        try
        {
            return ask();
        }
        catch (Exception error)
        {
            Write(error);
            return otherwise;
        }
    }
}
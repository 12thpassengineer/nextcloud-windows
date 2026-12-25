using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace NextcloudForWindows;

internal static class Json
{
    private static JavaScriptSerializer NewSerializer() => new() { MaxJsonLength = int.MaxValue };

    public static string Write(object? value) => NewSerializer().Serialize(value);

    public static Dictionary<string, object?> Read(string json) => NewSerializer().Deserialize<Dictionary<string, object?>>(json);

    public static object? Get(this Dictionary<string, object?> message, string name) =>
        message.TryGetValue(name, out var value) ? value : null;

    public static string Text(this Dictionary<string, object?> message, string name) => message.Get(name) as string ?? "";
}

internal sealed class RequestFailed(string message, string? code) : Exception(message)
{
    public string? Code { get; } = code;
}

/// <summary>Runs runtime/engine.mjs, which does everything that needs no window, and exchanges messages with it.</summary>
internal sealed class Engine
{
    private readonly Process _process;
    private readonly ConcurrentDictionary<string, TaskCompletionSource<object?>> _waiting = new();
    private readonly TaskCompletionSource<bool> _exited = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private readonly Func<string, Dictionary<string, object?>, object?> _answer;
    private readonly object _writing = new();
    private int _lastId;

    public Engine(string appFolder, string dataFolder, string systemFolder, JobObject job, Func<string, Dictionary<string, object?>, object?> answer)
    {
        _answer = answer;
        Directory.CreateDirectory(Path.Combine(systemFolder, "logs"));
        _process = new Process
        {
            StartInfo = new ProcessStartInfo
            {
                FileName = Path.Combine(appFolder, "node", "node.exe"),
                Arguments = $"\"{Path.Combine(appFolder, "runtime", "engine.mjs")}\" --data \"{dataFolder.TrimEnd('\\')}\"",
                WorkingDirectory = appFolder,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
            EnableRaisingEvents = true,
        };
        _process.Exited += (_, _) => _exited.TrySetResult(true);
        _process.Start();
        job.Add(_process);

        StartThread(ReadMessages);
        StartThread(() => SaveErrors(Path.Combine(systemFolder, "logs", "engine.log")));
    }

    public event Action<string, object?>? EventReceived;

    public Task Exited => _exited.Task;

    public Task<object?> Call(string method, object? parameters = null)
    {
        var id = $"app-{Interlocked.Increment(ref _lastId)}";
        var reply = new TaskCompletionSource<object?>(TaskCreationOptions.RunContinuationsAsynchronously);
        _waiting[id] = reply;
        Log.Trace($"engine is asked {method} as {id}");
        Send(new Dictionary<string, object?> { ["id"] = id, ["method"] = method, ["params"] = parameters });
        return reply.Task;
    }

    private void Send(object message)
    {
        var line = Encoding.UTF8.GetBytes(Json.Write(message) + "\n");
        try
        {
            lock (_writing)
            {
                _process.StandardInput.BaseStream.Write(line, 0, line.Length);
                _process.StandardInput.BaseStream.Flush();
            }
        }
        catch (IOException)
        {
            // it has just closed, which ends every waiting request below
        }
    }

    private void ReadMessages()
    {
        using var reader = new StreamReader(_process.StandardOutput.BaseStream, new UTF8Encoding(false));
        while (reader.ReadLine() is { } line)
        {
            var message = Json.Read(line);
            Log.Trace($"engine says {message.Get("event") ?? message.Get("method") ?? message.Get("id")}");
            Handle(message);
        }
        foreach (var reply in _waiting.Values)
        {
            reply.TrySetException(new RequestFailed("Nextcloud has closed.", null));
        }
    }

    private void Handle(Dictionary<string, object?> message)
    {
        if (message.Get("event") is string name)
        {
            EventReceived?.Invoke(name, message.Get("data"));
            return;
        }

        var id = message.Text("id");
        if (message.Get("method") is string method)
        {
            var reply = new Dictionary<string, object?> { ["id"] = id };
            try
            {
                reply["result"] = _answer(method, message.Get("params") as Dictionary<string, object?> ?? new());
            }
            catch (Exception error)
            {
                reply["error"] = error.Message;
            }
            Send(reply);
            return;
        }

        if (!_waiting.TryRemove(id, out var waiting))
        {
            return;
        }
        if (message.Get("error") is string reason)
        {
            waiting.TrySetException(new RequestFailed(reason, message.Get("code") as string));
        }
        else
        {
            waiting.TrySetResult(message.Get("result"));
        }
    }

    private void SaveErrors(string file)
    {
        using var reader = new StreamReader(_process.StandardError.BaseStream, new UTF8Encoding(false));
        while (reader.ReadLine() is { } line)
        {
            File.AppendAllText(file, $"{DateTime.Now:s} {line}{Environment.NewLine}");
        }
    }

    private static void StartThread(Action action) => new Thread(() => action()) { IsBackground = true }.Start();
}

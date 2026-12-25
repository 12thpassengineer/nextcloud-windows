using System;
using System.IO;

namespace NextcloudForWindows;

/// <summary>
/// Nextcloud keeps everything in the folder the user chose. The user's profile only has a pointer to it, written by
/// runtime/home.mjs, and window.json with the choice about the tray.
/// </summary>
internal static class DataFolder
{
    /// <summary>Where logs and the window's cache go. That is the profile until the user has chosen a folder.</summary>
    public static string Find(string profile)
    {
        try
        {
            var pointer = Path.Combine(profile, "location.json");
            if (File.Exists(pointer))
            {
                var system = Path.Combine(Json.Read(File.ReadAllText(pointer)).Text("folder"), "system");
                if (Directory.Exists(system))
                {
                    return system;
                }
            }
        }
        catch (Exception error)
        {
            Log.Write(error); // the engine tells the user when the folder is missing
        }
        return profile;
    }

    /// <summary>Removes the logs and the cache from before the folder was chosen.</summary>
    public static void Tidy(string profile, string system)
    {
        if (string.Equals(profile, system, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }
        foreach (var name in new[] { "logs", "window" })
        {
            try
            {
                var folder = Path.Combine(profile, name);
                if (Directory.Exists(folder))
                {
                    Directory.Delete(folder, true);
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                Log.Write(error); // tried again next time
            }
        }
    }
}
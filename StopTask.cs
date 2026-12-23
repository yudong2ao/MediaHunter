// MediaHunter StopTask.exe - Native Windows protocol handler for Win11 Action Center
// Compile: csc.exe /nologo /target:winexe /optimize+ /out:StopTask.exe StopTask.cs
using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;

namespace MediaHunter
{
    internal static class StopTaskProgram
    {
        private static readonly Regex UriPattern = new Regex(
            @"^mediahunter://stop/?\?taskId=(mh_(?:dl|live)_[0-9a-f]{8})/?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled
        );

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args == null || args.Length < 1 || string.IsNullOrWhiteSpace(args[0]))
                    return 1;

                Match m = UriPattern.Match(args[0].Trim());
                if (!m.Success)
                    return 1;

                string taskId = m.Groups[1].Value.ToLowerInvariant();
                string baseDir = AppDomain.CurrentDomain.BaseDirectory;
                string taskDir = Path.Combine(baseDir, "runtime", "tasks");
                string taskJson = Path.Combine(taskDir, taskId + ".json");

                if (!File.Exists(taskJson))
                    return 0;

                string stopPath = Path.Combine(taskDir, taskId + ".stop");
                string tmpPath = stopPath + ".tmp." + Guid.NewGuid().ToString("N").Substring(0, 6);
                string payload = "{\"reason\":\"user\",\"ts\":\"" + DateTimeOffset.Now.ToString("o") + "\"}";

                File.WriteAllText(tmpPath, payload, new UTF8Encoding(false));
                if (File.Exists(stopPath))
                    File.Delete(stopPath);
                File.Move(tmpPath, stopPath);
                return 0;
            }
            catch
            {
                return 1;
            }
        }
    }
}

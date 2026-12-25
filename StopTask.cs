// MediaHunter StopTask.exe - Native Windows protocol handler for Win11 Action Center
// Compile: csc.exe /nologo /target:winexe /optimize+ /out:StopTask.exe StopTask.cs
using System;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;

namespace MediaHunter
{
    internal static class StopTaskProgram
    {
        private static readonly Regex StopUriPattern = new Regex(
            @"^mediahunter://stop/?\?taskId=(mh_(?:dl|live)_[0-9a-f]{8})/?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled
        );

        private static readonly Regex CacheMergeUriPattern = new Regex(
            @"^mediahunter://cache_merge/?\?cacheId=(mh_cache_[0-9a-f]{8})/?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled
        );

        [STAThread]
        private static int Main(string[] args)
        {
            try
            {
                if (args == null || args.Length < 1 || string.IsNullOrWhiteSpace(args[0]))
                    return 1;

                string rawUri = args[0].Trim();

                // 分支 1：Win11 通知中心点击「停止录制 / 停止下载」
                Match mStop = StopUriPattern.Match(rawUri);
                if (mStop.Success)
                {
                    string taskId = mStop.Groups[1].Value.ToLowerInvariant();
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

                // 分支 2：Win11 通知中心点击「保存合并」（触发本地 /cache/finish）
                Match mMerge = CacheMergeUriPattern.Match(rawUri);
                if (mMerge.Success)
                {
                    string cacheId = mMerge.Groups[1].Value.ToLowerInvariant();
                    byte[] body = Encoding.UTF8.GetBytes("{\"cacheId\":\"" + cacheId + "\",\"action\":\"merge\"}");
                    HttpWebRequest req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:23333/cache/finish");
                    req.Method = "POST";
                    req.ContentType = "application/json; charset=utf-8";
                    req.Timeout = 4000;
                    req.ReadWriteTimeout = 4000;
                    req.ContentLength = body.Length;

                    using (Stream reqStream = req.GetRequestStream())
                    {
                        reqStream.Write(body, 0, body.Length);
                    }
                    using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                    {
                        return ((int)resp.StatusCode >= 200 && (int)resp.StatusCode < 300) ? 0 : 1;
                    }
                }

                return 1;
            }
            catch
            {
                return 1;
            }
        }
    }
}

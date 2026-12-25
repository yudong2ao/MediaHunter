# Worker.ps1
# Version: 2.7 Win11 通知中心停止按钮 + AV1/VP9 自动切 MKV + 双轨无损合并 + MSE 缓存 -shortest/真缺段检测 + 内联 C# 5 fMP4 重排加速
# 兼容基线：Windows PowerShell 5.1 / UTF-8 with BOM

function Write-AtomicJson {
    param(
        [string]$TargetPath,
        [object]$Data
    )
    if ([string]::IsNullOrWhiteSpace($TargetPath)) { return }
    try {
        $jsonText = $Data | ConvertTo-Json -Depth 6 -Compress
        $tmpPath = "$TargetPath.tmp.$PID.$([guid]::NewGuid().ToString('N').Substring(0,6))"
        $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($tmpPath, $jsonText, $utf8NoBom)
        Move-Item -Path $tmpPath -Destination $TargetPath -Force
    } catch {}
}

# 系统原生 WinRT Toast 通知引擎（支持确定性/不确定性进度条与通知中心协议按钮）
function Send-NativeToast {
    param(
        [string]$Id,
        [string[]]$Texts,
        [string]$Icon,
        [string]$ProgressStatus,
        [double]$ProgressValue = -1.0,
        [string]$ActionLabel = "",
        [string]$ActionUri = "",
        [switch]$Indeterminate,
        [switch]$Silent,
        [switch]$SuppressPopup,
        [datetime]$Timestamp,
        [int]$ExpireHours = 0
    )

    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null

        $xmlString = "<toast"
        if ($Timestamp.Ticks -gt 0) {
            $isoTime = $Timestamp.ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
            $xmlString += " displayTimestamp=`"$isoTime`""
        }
        $xmlString += "><visual><binding template=`"ToastGeneric`">"

        if ($Texts.Count -ge 2) {
            $statusText = [System.Security.SecurityElement]::Escape($Texts[0])
            $titleText = [System.Security.SecurityElement]::Escape($Texts[1])
            $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"false`">$statusText</text>"
            $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"true`">$titleText</text>"
        } elseif ($Texts.Count -eq 1) {
            $safeText = [System.Security.SecurityElement]::Escape($Texts[0])
            $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"false`">$safeText</text>"
        }

        if ([System.IO.File]::Exists($Icon)) {
            $safeIcon = [System.Security.SecurityElement]::Escape("file:///" + $Icon.Replace('\', '/'))
            $xmlString += "<image placement=`"appLogoOverride`" src=`"$safeIcon`" />"
        }

        if ($Indeterminate) {
            $xmlString += "<progress status=`"{progressStatus}`" value=`"indeterminate`" />"
        } elseif ($ProgressValue -ge 0) {
            $xmlString += "<progress status=`"{progressStatus}`" value=`"{progressValue}`" />"
        }

        $xmlString += "</binding></visual>"

        if (-not [string]::IsNullOrWhiteSpace($ActionLabel) -and -not [string]::IsNullOrWhiteSpace($ActionUri)) {
            $safeLabel = [System.Security.SecurityElement]::Escape($ActionLabel)
            $safeUri = [System.Security.SecurityElement]::Escape($ActionUri)
            $xmlString += "<actions><action content=`"$safeLabel`" arguments=`"$safeUri`" activationType=`"protocol`" /></actions>"
        }

        if ($Silent) {
            $xmlString += "<audio silent=`"true`"/>"
        }
        $xmlString += "</toast>"

        $xmlDoc = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xmlDoc.LoadXml($xmlString)

        $toast = [Windows.UI.Notifications.ToastNotification]::new($xmlDoc)
        if ($ExpireHours -gt 0) {
            $toast.ExpirationTime = [System.DateTimeOffset]::Now.AddHours($ExpireHours)
        }

        if ($Indeterminate -or $ProgressValue -ge 0) {
            $toastData = [Windows.UI.Notifications.NotificationData]::new()
            $dictType = [System.Collections.Generic.IDictionary[string, string]]
            $indexer = $dictType.GetProperty("Item")
            if (-not $Indeterminate) {
                $valStr = $ProgressValue.ToString("0.00", [System.Globalization.CultureInfo]::InvariantCulture)
                $indexer.SetValue($toastData.Values, $valStr, [object[]]@("progressValue"))
            }
            $indexer.SetValue($toastData.Values, $ProgressStatus, [object[]]@("progressStatus"))
            $toastData.SequenceNumber = [uint32]0
            $toast.Data = $toastData
        }

        if (-not [string]::IsNullOrEmpty($Id)) {
            $toast.Tag = $Id.Substring(0, [math]::Min($Id.Length, 64))
            $toast.Group = "MediaHunter"
        }
        if ($SuppressPopup) {
            $toast.SuppressPopup = $true
        }

        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        $notifier.Show($toast)
    } catch {}
}

function Update-NativeToastProgress {
    param(
        [string]$Id,
        [string]$Status,
        [double]$Percent = -1.0,
        [int]$Seq = 1,
        [switch]$StatusOnly
    )
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $data = [Windows.UI.Notifications.NotificationData]::new()

        $dictType = [System.Collections.Generic.IDictionary[string, string]]
        $indexer = $dictType.GetProperty("Item")

        if (-not $StatusOnly -and $Percent -ge 0) {
            $valStr = $Percent.ToString("0.00", [System.Globalization.CultureInfo]::InvariantCulture)
            $indexer.SetValue($data.Values, $valStr, [object[]]@("progressValue"))
        }
        $indexer.SetValue($data.Values, $Status, [object[]]@("progressStatus"))
        $data.SequenceNumber = [uint32]([math]::Max(1, $Seq))

        $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        $safeTag = if (-not [string]::IsNullOrEmpty($Id)) { $Id.Substring(0, [math]::Min($Id.Length, 64)) } else { "" }

        [void]$notifier.Update($data, $safeTag, "MediaHunter")
    } catch {}
}

# 向独立隐藏控制台下的 yt-dlp 进程树发送优雅 CTRL_C_EVENT
function Send-GracefulCtrlC {
    param([int]$TargetPid)
    if ($TargetPid -le 0) { return $false }
    try {
        if (-not ("MhWinCtrl" -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Threading;
public static class MhWinCtrl {
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool FreeConsole();
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool AttachConsole(uint dwProcessId);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetConsoleCtrlHandler(IntPtr HandlerRoutine, bool Add);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GenerateConsoleCtrlEvent(uint dwCtrlEvent, uint dwProcessGroupId);
    public static bool SendCtrlC(uint pid) {
        FreeConsole();
        if (!AttachConsole(pid)) return false;
        SetConsoleCtrlHandler(IntPtr.Zero, true);
        bool ok = GenerateConsoleCtrlEvent(0, 0);
        Thread.Sleep(150);
        FreeConsole();
        SetConsoleCtrlHandler(IntPtr.Zero, false);
        return ok;
    }
}
"@
        }
        return [MhWinCtrl]::SendCtrlC([uint32]$TargetPid)
    } catch {
        return $false
    }
}

function Convert-TimeStrToSec {
    param([string]$TimeText)
    if ([string]::IsNullOrWhiteSpace($TimeText)) { return 0 }
    if ($TimeText -match '^(\d+):(\d{2}):(\d{2})(?:\.\d+)?$') {
        return ([int]$matches[1]) * 3600 + ([int]$matches[2]) * 60 + ([int]$matches[3])
    }
    if ($TimeText -match '^(\d+):(\d{2})$') {
        return ([int]$matches[1]) * 60 + ([int]$matches[2])
    }
    return 0
}

function Format-ElapsedSec {
    param([int]$Sec)
    if ($Sec -lt 0) { $Sec = 0 }
    $h = [math]::Floor($Sec / 3600)
    $m = [math]::Floor(($Sec % 3600) / 60)
    $s = $Sec % 60
    return ("{0:00}:{1:00}:{2:00}" -f [int]$h, [int]$m, [int]$s)
}

function Get-UniqueTargetPath {
    param([string]$PathCandidate)
    if (-not (Test-Path -LiteralPath $PathCandidate)) { return $PathCandidate }
    $dir = [System.IO.Path]::GetDirectoryName($PathCandidate)
    $stem = [System.IO.Path]::GetFileNameWithoutExtension($PathCandidate)
    $ext = [System.IO.Path]::GetExtension($PathCandidate)
    for ($i = 2; $i -le 99; $i++) {
        $tryPath = Join-Path $dir ("{0}_{1}{2}" -f $stem, $i, $ext)
        if (-not (Test-Path -LiteralPath $tryPath)) { return $tryPath }
    }
    return $PathCandidate
}

# 从 yt-dlp.conf 解析 temp 与 home 目录（用于中文编码异常兜底定位与主动停录搬迁）
function Get-YtDlpPaths {
    param([string]$BaseDir)
    $result = @{ tempDir = ""; homeDir = "" }
    $rawTemp = ""
    $rawHome = ""
    $confPath = Join-Path $BaseDir "yt-dlp.conf"
    if (-not (Test-Path -LiteralPath $confPath)) { return $result }
    try {
        $lines = [System.IO.File]::ReadAllLines($confPath, [System.Text.Encoding]::UTF8)
        foreach ($rawLine in $lines) {
            $line = $rawLine.Trim()
            if ([string]::IsNullOrEmpty($line) -or $line.StartsWith("#")) { continue }
            # 去掉行尾注释（仅当 # 前存在空白时视作注释）
            $cleanLine = $line -replace '\s+#.*$', ''
            if ($cleanLine -match '^--paths\s+"?(temp|home):([^"]+)"?\s*$') {
                $kind = $matches[1].ToLower()
                $val = $matches[2].Trim()
                if (-not [string]::IsNullOrWhiteSpace($val)) {
                    if ($kind -eq "temp") { $rawTemp = $val }
                    elseif ($kind -eq "home") { $rawHome = $val }
                }
            }
        }
        if (-not [string]::IsNullOrWhiteSpace($rawHome)) {
            $result.homeDir = if ([System.IO.Path]::IsPathRooted($rawHome)) { $rawHome } else { [System.IO.Path]::GetFullPath((Join-Path $BaseDir $rawHome)) }
        }
        if (-not [string]::IsNullOrWhiteSpace($rawTemp)) {
            if ([System.IO.Path]::IsPathRooted($rawTemp)) {
                $result.tempDir = $rawTemp
            } else {
                # 实测 yt-dlp 对相对 temp: 路径的语义是相对于 home: 目录解析（如 downloads\temp）
                $tempBase = if (-not [string]::IsNullOrWhiteSpace($result.homeDir)) { $result.homeDir } else { $BaseDir }
                $result.tempDir = [System.IO.Path]::GetFullPath((Join-Path $tempBase $rawTemp))
            }
        }
    } catch {}
    return $result
}

function Test-PathInDirectory {
    param([string]$FilePath, [string]$DirPath)
    if ([string]::IsNullOrWhiteSpace($FilePath) -or [string]::IsNullOrWhiteSpace($DirPath)) { return $false }
    try {
        $fullFile = [System.IO.Path]::GetFullPath($FilePath).TrimEnd('\')
        $fullDir = [System.IO.Path]::GetFullPath($DirPath).TrimEnd('\') + '\'
        return $fullFile.StartsWith($fullDir, [System.StringComparison]::OrdinalIgnoreCase)
    } catch {
        return $false
    }
}

# 解析并无损修正流原生容器扩展名，直播主动停录时还会将 temp 中的产物安全搬迁至 home 目录
function Resolve-FinalOutputFile {
    param(
        [string]$FinalMerged,
        [string]$DestFile,
        [string]$ActualWrite,
        [string]$DetectedMuxer,
        [string]$TempDir,
        [string]$HomeDir,
        [string]$OutputStamp,
        [datetime]$TaskStartTime,
        [bool]$IsLiveMode,
        [bool]$WasStopped
    )
    $candidates = @()
    if (-not [string]::IsNullOrWhiteSpace($FinalMerged)) { $candidates += $FinalMerged }
    if (-not [string]::IsNullOrWhiteSpace($DestFile)) {
        $candidates += $DestFile
        $candidates += "$DestFile.part"
    }
    if (-not [string]::IsNullOrWhiteSpace($ActualWrite)) {
        $candidates += $ActualWrite
        if ($ActualWrite.EndsWith(".part", [System.StringComparison]::OrdinalIgnoreCase)) {
            $candidates += $ActualWrite.Substring(0, $ActualWrite.Length - 5)
        }
    }

    $found = ""
    foreach ($c in $candidates) {
        if ([string]::IsNullOrWhiteSpace($c)) { continue }
        try {
            $absCandidate = if ([System.IO.Path]::IsPathRooted($c)) { $c } else { Join-Path $PSScriptRoot $c }
            if (Test-Path -LiteralPath $absCandidate) {
                $fi = Get-Item -LiteralPath $absCandidate -ErrorAction Stop
                if ($fi.Length -gt 0) {
                    $found = $fi.FullName
                    break
                }
            }
        } catch {}
    }

    # 编码双保险：若 stdout/stderr 中文路径未命中，则在 home/temp 目录按本次任务唯一 ASCII 时间戳兜底检索
    if ([string]::IsNullOrWhiteSpace($found) -and -not [string]::IsNullOrWhiteSpace($OutputStamp)) {
        $searchDirs = @()
        if (-not [string]::IsNullOrWhiteSpace($HomeDir)) { $searchDirs += $HomeDir }
        if (-not [string]::IsNullOrWhiteSpace($TempDir)) { $searchDirs += $TempDir }
        foreach ($sd in $searchDirs) {
            if (-not (Test-Path -LiteralPath $sd)) { continue }
            try {
                $matchesFiles = Get-ChildItem -LiteralPath $sd -File -ErrorAction SilentlyContinue |
                    Where-Object {
                        $_.Name -like "*_${OutputStamp}*" -and
                        $_.Length -gt 0 -and
                        $_.LastWriteTime -ge $TaskStartTime.AddSeconds(-5) -and
                        $_.Name -notmatch '-Frag\d+\.part$'
                    } |
                    Sort-Object Length -Descending
                if ($matchesFiles) {
                    $found = $matchesFiles[0].FullName
                    break
                }
            } catch {}
        }
    }

    if ([string]::IsNullOrWhiteSpace($found)) { return "" }

    # 点播任务被主动取消时，不移动半截 .part 文件到 home 目录，避免污染完成目录
    if ($WasStopped -and -not $IsLiveMode -and $found.EndsWith(".part", [System.StringComparison]::OrdinalIgnoreCase)) {
        return $found
    }

    $targetPath = $found
    $shouldStripPart = $WasStopped -and $targetPath.EndsWith(".part", [System.StringComparison]::OrdinalIgnoreCase)
    if ($shouldStripPart) {
        $targetPath = $targetPath.Substring(0, $targetPath.Length - 5)
    }

    $muxerExtMap = @{
        "mpegts" = ".ts"
        "flv" = ".flv"
        "matroska" = ".mkv"
    }
    $muxerKey = if ($null -ne $DetectedMuxer) { $DetectedMuxer.Trim().ToLower() } else { "" }
    if (($IsLiveMode -or $WasStopped) -and $muxerExtMap.ContainsKey($muxerKey)) {
        $nativeExt = $muxerExtMap[$muxerKey]
        $curExt = ([System.IO.Path]::GetExtension($targetPath)).ToLower()
        if ($curExt -eq ".mp4" -or $curExt -eq ".part" -or [string]::IsNullOrEmpty($curExt)) {
            $dir = [System.IO.Path]::GetDirectoryName($targetPath)
            $stem = [System.IO.Path]::GetFileNameWithoutExtension($targetPath)
            $targetPath = Join-Path $dir ($stem + $nativeExt)
        }
    }

    # 直播主动停录：若产物不在 home 根目录（如位于 temp 缓存目录或其子目录），自动安全搬迁至 home 根目录
    if ($IsLiveMode -and $WasStopped -and -not [string]::IsNullOrWhiteSpace($HomeDir) -and (Test-PathInDirectory -FilePath $targetPath -DirPath $TempDir)) {
        $curDirNorm = [System.IO.Path]::GetFullPath([System.IO.Path]::GetDirectoryName($targetPath)).TrimEnd('\')
        $homeDirNorm = [System.IO.Path]::GetFullPath($HomeDir).TrimEnd('\')
        if (-not $curDirNorm.Equals($homeDirNorm, [System.StringComparison]::OrdinalIgnoreCase)) {
            try {
                if (-not (Test-Path -LiteralPath $HomeDir)) {
                    New-Item -ItemType Directory -Path $HomeDir -Force -ErrorAction SilentlyContinue | Out-Null
                }
                $fileName = [System.IO.Path]::GetFileName($targetPath)
                $targetPath = Join-Path $HomeDir $fileName
            } catch {}
        }
    }

    if ($targetPath -ne $found) {
        try {
            $uniqueTarget = Get-UniqueTargetPath -PathCandidate $targetPath
            Move-Item -LiteralPath $found -Destination $uniqueTarget -Force -ErrorAction Stop
            return $uniqueTarget
        } catch {
            return $found
        }
    }
    return $found
}

# 查找同级目录或系统 PATH 中的 ffmpeg/ffprobe
function Resolve-MediaTool {
    param([string]$ToolName)
    if (-not [string]::IsNullOrWhiteSpace($PSScriptRoot)) {
        $localTool = Join-Path $PSScriptRoot "$ToolName.exe"
        if (Test-Path -LiteralPath $localTool) { return $localTool }
    }
    return $ToolName
}

# 无损重排与去重 fMP4 分片（内联 C# 5 字节级实现，加速数百 MB 以上乱序大文件并保持零误差）
function Sort-Fmp4FragmentsByTfdt {
    param([string]$InputPath)
    if ([string]::IsNullOrWhiteSpace($InputPath) -or -not (Test-Path -LiteralPath $InputPath)) { return $InputPath }
    $ext = ([System.IO.Path]::GetExtension($InputPath)).ToLower()
    if ($ext -ne ".mp4" -and $ext -ne ".m4a") { return $InputPath }

    try {
        if (-not ("MhFmp4Sorter" -as [type])) {
            Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.IO;

public static class MhFmp4Sorter {
    private struct RangeItem {
        public long Offset;
        public long Length;
        public RangeItem(long offset, long length) {
            Offset = offset;
            Length = length;
        }
    }

    private struct FragmentItem {
        public ulong Tfdt;
        public long MdatLen;
        public int Seq;
        public long Offset;
        public long Length;
    }

    private static uint ReadBE32(byte[] buf, int off) {
        return ((uint)buf[off] << 24)
            | ((uint)buf[off + 1] << 16)
            | ((uint)buf[off + 2] << 8)
            | (uint)buf[off + 3];
    }

    private static ulong ReadBE64(byte[] buf, int off) {
        ulong hi = ReadBE32(buf, off);
        ulong lo = ReadBE32(buf, off + 4);
        return (hi << 32) | lo;
    }

    private static bool IsBoxType(byte[] buf, int off, byte a, byte b, byte c, byte d) {
        return buf[off] == a && buf[off + 1] == b && buf[off + 2] == c && buf[off + 3] == d;
    }

    private static bool TryGetMoofTfdt(byte[] moofBytes, int len, int headerLen, out ulong tfdt) {
        tfdt = 0;
        int pos = headerLen;
        while (pos + 8 <= len) {
            ulong boxSize = ReadBE32(moofBytes, pos);
            int subHdr = 8;
            if (boxSize == 1) {
                if (pos + 16 > len) break;
                boxSize = ReadBE64(moofBytes, pos + 8);
                subHdr = 16;
            } else if (boxSize == 0) {
                boxSize = (ulong)(len - pos);
            }
            if (boxSize < (ulong)subHdr || (ulong)pos + boxSize > (ulong)len) break;
            if (IsBoxType(moofBytes, pos + 4, (byte)'t', (byte)'r', (byte)'a', (byte)'f')) {
                int tEnd = (int)((ulong)pos + boxSize);
                int cPos = pos + subHdr;
                while (cPos + 8 <= tEnd) {
                    ulong cSize = ReadBE32(moofBytes, cPos);
                    int cHdr = 8;
                    if (cSize == 1) {
                        if (cPos + 16 > tEnd) break;
                        cSize = ReadBE64(moofBytes, cPos + 8);
                        cHdr = 16;
                    } else if (cSize == 0) {
                        cSize = (ulong)(tEnd - cPos);
                    }
                    if (cSize < (ulong)cHdr || (ulong)cPos + cSize > (ulong)tEnd) break;
                    if (IsBoxType(moofBytes, cPos + 4, (byte)'t', (byte)'f', (byte)'d', (byte)'t')) {
                        int verPos = cPos + cHdr;
                        if (verPos + 8 <= tEnd) {
                            byte ver = moofBytes[verPos];
                            if (ver == 0) {
                                tfdt = ReadBE32(moofBytes, verPos + 4);
                                return true;
                            }
                            if (ver == 1 && verPos + 12 <= tEnd) {
                                tfdt = ReadBE64(moofBytes, verPos + 4);
                                return true;
                            }
                        }
                        return false;
                    }
                    cPos = (int)((ulong)cPos + cSize);
                }
            }
            pos = (int)((ulong)pos + boxSize);
        }
        return false;
    }

    private static void CopyRange(FileStream src, FileStream dst, long offset, long length, byte[] buf) {
        src.Seek(offset, SeekOrigin.Begin);
        long rem = length;
        while (rem > 0) {
            int want = rem > buf.Length ? buf.Length : (int)rem;
            int got = src.Read(buf, 0, want);
            if (got <= 0) break;
            dst.Write(buf, 0, got);
            rem -= got;
        }
    }

    private static int ReadExact(FileStream fs, byte[] buf, int count) {
        int total = 0;
        while (total < count) {
            int n = fs.Read(buf, total, count - total);
            if (n <= 0) break;
            total += n;
        }
        return total;
    }

    public static string SortIfNeeded(string inputPath, string ext) {
        string sortedPath = null;
        FileStream fs = null;
        FileStream outFs = null;
        try {
            fs = new FileStream(inputPath, FileMode.Open, FileAccess.Read, FileShare.Read, 65536);
            long fileLen = fs.Length;
            if (fileLen < 64) return inputPath;

            byte[] hdrBuf = new byte[16];
            byte[] moofBuf = new byte[65536];
            List<RangeItem> initRanges = new List<RangeItem>(4);
            List<FragmentItem> fragments = new List<FragmentItem>(256);
            HashSet<ulong> seenTfdt = new HashSet<ulong>();
            bool hasFtyp = false;
            bool hasMoov = false;
            bool hasOutOfOrder = false;
            bool hasDup = false;
            bool hasPrevTfdt = false;
            ulong prevTfdt = 0;
            int seq = 0;
            long pos = 0;

            while (pos + 8 <= fileLen) {
                fs.Seek(pos, SeekOrigin.Begin);
                if (fs.Read(hdrBuf, 0, 8) < 8) break;
                ulong boxSize = ReadBE32(hdrBuf, 0);
                int hdrLen = 8;
                if (boxSize == 1) {
                    if (pos + 16 > fileLen) break;
                    if (fs.Read(hdrBuf, 8, 8) < 8) break;
                    boxSize = ReadBE64(hdrBuf, 8);
                    hdrLen = 16;
                } else if (boxSize == 0) {
                    boxSize = (ulong)(fileLen - pos);
                }
                if (boxSize < (ulong)hdrLen || (ulong)pos + boxSize > (ulong)fileLen) break;
                long boxLen64 = (long)boxSize;
                bool isFtyp = IsBoxType(hdrBuf, 4, (byte)'f', (byte)'t', (byte)'y', (byte)'p');

                if (pos == 0 && !isFtyp) return inputPath;
                if (isFtyp) {
                    if (!hasFtyp) {
                        hasFtyp = true;
                        initRanges.Add(new RangeItem(pos, boxLen64));
                    }
                    pos += boxLen64;
                    continue;
                }
                if (IsBoxType(hdrBuf, 4, (byte)'m', (byte)'o', (byte)'o', (byte)'v')) {
                    if (!hasMoov) {
                        hasMoov = true;
                        initRanges.Add(new RangeItem(pos, boxLen64));
                    }
                    pos += boxLen64;
                    continue;
                }
                if (IsBoxType(hdrBuf, 4, (byte)'m', (byte)'o', (byte)'o', (byte)'f')) {
                    if (boxLen64 > 8388608) return inputPath;
                    int moofLen = (int)boxLen64;
                    if (moofBuf.Length < moofLen) {
                        int newCap = moofBuf.Length;
                        while (newCap < moofLen) newCap = newCap * 2;
                        if (newCap > 8388608) newCap = 8388608;
                        moofBuf = new byte[newCap];
                    }
                    fs.Seek(pos, SeekOrigin.Begin);
                    if (ReadExact(fs, moofBuf, moofLen) < moofLen) return inputPath;
                    ulong tfdtVal;
                    if (!TryGetMoofTfdt(moofBuf, moofLen, hdrLen, out tfdtVal)) return inputPath;

                    long unitStart = pos;
                    long unitEnd = pos + boxLen64;
                    long mdatLen = 0;
                    // 若 moof 后紧跟 mdat，合并为同一不可拆分分片单元
                    if (unitEnd + 8 <= fileLen) {
                        fs.Seek(unitEnd, SeekOrigin.Begin);
                        if (fs.Read(hdrBuf, 0, 8) == 8) {
                            ulong nextSize = ReadBE32(hdrBuf, 0);
                            int nextHdr = 8;
                            bool okNext = true;
                            if (nextSize == 1) {
                                if (unitEnd + 16 <= fileLen && fs.Read(hdrBuf, 8, 8) == 8) {
                                    nextSize = ReadBE64(hdrBuf, 8);
                                    nextHdr = 16;
                                } else {
                                    okNext = false;
                                }
                            } else if (nextSize == 0) {
                                nextSize = (ulong)(fileLen - unitEnd);
                            }
                            if (okNext && nextSize >= (ulong)nextHdr && (ulong)unitEnd + nextSize <= (ulong)fileLen) {
                                if (IsBoxType(hdrBuf, 4, (byte)'m', (byte)'d', (byte)'a', (byte)'t')) {
                                    mdatLen = (long)nextSize;
                                    unitEnd += mdatLen;
                                }
                            }
                        }
                    }

                    if (hasPrevTfdt && tfdtVal < prevTfdt) hasOutOfOrder = true;
                    hasPrevTfdt = true;
                    prevTfdt = tfdtVal;
                    if (!seenTfdt.Add(tfdtVal)) hasDup = true;

                    FragmentItem item;
                    item.Tfdt = tfdtVal;
                    item.MdatLen = mdatLen;
                    item.Seq = seq;
                    item.Offset = unitStart;
                    item.Length = unitEnd - unitStart;
                    fragments.Add(item);
                    seq++;
                    pos = unitEnd;
                    continue;
                }

                pos += boxLen64;
            }

            if (!hasFtyp || !hasMoov || fragments.Count < 2) return inputPath;
            if (!hasOutOfOrder && !hasDup) return inputPath;

            // 按 tfdt 升序排序；同 tfdt 时优先保留 mdat 字节数最大的完整片
            fragments.Sort(delegate(FragmentItem a, FragmentItem b) {
                int cmp = a.Tfdt.CompareTo(b.Tfdt);
                if (cmp != 0) return cmp;
                cmp = b.MdatLen.CompareTo(a.MdatLen);
                if (cmp != 0) return cmp;
                return a.Seq.CompareTo(b.Seq);
            });

            HashSet<ulong> outSeen = new HashSet<ulong>();
            sortedPath = inputPath + ".sorted" + ext;
            outFs = new FileStream(sortedPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1048576);
            byte[] copyBuf = new byte[1048576];
            for (int i = 0; i < initRanges.Count; i++) {
                CopyRange(fs, outFs, initRanges[i].Offset, initRanges[i].Length, copyBuf);
            }
            for (int i = 0; i < fragments.Count; i++) {
                FragmentItem f = fragments[i];
                if (outSeen.Add(f.Tfdt)) {
                    CopyRange(fs, outFs, f.Offset, f.Length, copyBuf);
                }
            }
            outFs.Flush();
            outFs.Close();
            outFs = null;
            fs.Close();
            fs = null;
            return sortedPath;
        } catch {
            if (outFs != null) { try { outFs.Close(); } catch { } }
            if (!string.IsNullOrEmpty(sortedPath)) {
                try { if (File.Exists(sortedPath)) File.Delete(sortedPath); } catch { }
            }
            return inputPath;
        } finally {
            if (outFs != null) { try { outFs.Close(); } catch { } }
            if (fs != null) { try { fs.Close(); } catch { } }
        }
    }
}
"@
        }
        return [MhFmp4Sorter]::SortIfNeeded($InputPath, $ext)
    } catch {
        return $InputPath
    }
}

# 兜底：若直播产物为 AV1/VP9 或被 --hls-use-mpegts 封装为 bin_data 无视频轨，则无损切封装为 .mkv
function Repair-LiveAv1Vp9ToMkv {
    param(
        [string]$SourcePath,
        [string]$DetectedCodec
    )
    if ([string]::IsNullOrWhiteSpace($SourcePath) -or -not (Test-Path -LiteralPath $SourcePath)) {
        return $SourcePath
    }

    $ext = ([System.IO.Path]::GetExtension($SourcePath)).ToLower()
    if ($ext -eq ".mkv") { return $SourcePath }

    $ffprobeExe = Resolve-MediaTool -ToolName "ffprobe"
    $ffmpegExe = Resolve-MediaTool -ToolName "ffmpeg"

    $streams = @()
    try {
        $probeJson = (& $ffprobeExe -v error -show_entries stream=index,codec_type,codec_name -of json $SourcePath 2>$null) -join "`n"
        if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($probeJson)) { return $SourcePath }
        $probeObj = $probeJson | ConvertFrom-Json
        if ($null -ne $probeObj -and $null -ne $probeObj.streams) {
            $streams = @($probeObj.streams)
        }
    } catch {
        return $SourcePath
    }

    $hasVideo = $false
    $videoCodec = ""
    $dataIndex = -1
    $audioIndex = -1

    foreach ($st in $streams) {
        if ($null -eq $st) { continue }
        $sIdx = [int]$st.index
        $sType = if ($null -ne $st.codec_type) { ([string]$st.codec_type).Trim().ToLower() } else { "" }
        $sCodec = if ($null -ne $st.codec_name) { ([string]$st.codec_name).Trim().ToLower() } else { "" }

        if ($sType -eq "video" -and -not $hasVideo) {
            $hasVideo = $true
            $videoCodec = $sCodec
        } elseif ($sType -eq "data" -and $sCodec -eq "bin_data" -and $dataIndex -lt 0) {
            $dataIndex = $sIdx
        } elseif ($sType -eq "audio" -and $audioIndex -lt 0) {
            $audioIndex = $sIdx
        }
    }

    $codecHint = if (-not [string]::IsNullOrWhiteSpace($DetectedCodec)) { $DetectedCodec.Trim().ToLower() } else { "" }
    $needDirectRemux = ($hasVideo -and ($videoCodec -eq "av1" -or $videoCodec -eq "vp9" -or $videoCodec -eq "vp09" -or $videoCodec -eq "av01"))
    $needObuRepair = (-not $hasVideo -and $dataIndex -ge 0 -and $ext -eq ".ts")

    if (-not $needDirectRemux -and -not $needObuRepair) {
        return $SourcePath
    }

    $dir = [System.IO.Path]::GetDirectoryName($SourcePath)
    $stem = [System.IO.Path]::GetFileNameWithoutExtension($SourcePath)
    $targetMkv = Get-UniqueTargetPath -PathCandidate (Join-Path $dir ($stem + ".mkv"))
    $tmpObu = ""

    try {
        if ($needDirectRemux) {
            & $ffmpegExe -y -v error -i $SourcePath -c copy $targetMkv 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0) {
                Remove-Item -LiteralPath $targetMkv -Force -ErrorAction SilentlyContinue
                return $SourcePath
            }
        } elseif ($needObuRepair) {
            $tmpObu = Join-Path $env:TEMP ("mh_obu_" + [guid]::NewGuid().ToString("N") + ".obu")
            $mapData = "0:$dataIndex"
            & $ffmpegExe -y -v error -i $SourcePath -map $mapData -c copy -f data $tmpObu 2>$null | Out-Null
            if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $tmpObu)) {
                return $SourcePath
            }

            $obuInfo = Get-Item -LiteralPath $tmpObu -ErrorAction Stop
            if ($obuInfo.Length -lt 128) { return $SourcePath }

            # 校验是否为 AV1 OBU 流（Temporal Delimiter 0x12 0x00 / Sequence Header 0x0A / BILIAV）
            $fs = [System.IO.File]::OpenRead($tmpObu)
            try {
                $headLen = [int][math]::Min(256, $obuInfo.Length)
                $headBuf = New-Object byte[] $headLen
                [void]$fs.Read($headBuf, 0, $headLen)
            } finally {
                $fs.Close()
            }
            $isAv1Obu = $false
            if ($headBuf.Length -ge 2 -and $headBuf[0] -eq 0x12 -and $headBuf[1] -eq 0x00) {
                $isAv1Obu = $true
            } elseif ($headBuf.Length -ge 1 -and $headBuf[0] -eq 0x0A) {
                $isAv1Obu = $true
            } elseif ($codecHint -eq "av1" -or $codecHint -eq "av01") {
                $isAv1Obu = $true
            }
            if (-not $isAv1Obu) { return $SourcePath }

            # 精确测算原始帧率（包数 / 音频或总时长），兼容 MPEG-TS 多段输出，失败时回退 60fps
            $fpsExpr = "60"
            try {
                $pktLines = @(& $ffprobeExe -v error -select_streams $dataIndex -show_entries stream=nb_read_packets -count_packets -of csv=p=0 $SourcePath 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                $pktCount = 0
                if ($pktLines.Count -gt 0 -and [int]::TryParse(([string]$pktLines[0]).Trim(), [ref]$pktCount) -and $pktCount -gt 0) {
                    $durSec = 0.0
                    if ($audioIndex -ge 0) {
                        $durLines = @(& $ffprobeExe -v error -select_streams $audioIndex -show_entries stream=duration -of csv=p=0 $SourcePath 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                        if ($durLines.Count -gt 0) {
                            [void][double]::TryParse(([string]$durLines[0]).Trim(), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$durSec)
                        }
                    }
                    if ($durSec -le 0) {
                        $fmtLines = @(& $ffprobeExe -v error -show_entries format=duration -of csv=p=0 $SourcePath 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
                        if ($fmtLines.Count -gt 0) {
                            [void][double]::TryParse(([string]$fmtLines[0]).Trim(), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$durSec)
                        }
                    }
                    if ($durSec -gt 0) {
                        $fpsVal = $pktCount / $durSec
                        if ($fpsVal -ge 10 -and $fpsVal -le 144) {
                            $fpsExpr = "$pktCount/" + $durSec.ToString("0.000", [System.Globalization.CultureInfo]::InvariantCulture)
                        }
                    }
                }
            } catch {}

            if ($audioIndex -ge 0) {
                $mapAudio = "1:$audioIndex"
                & $ffmpegExe -y -v error -fflags +genpts -r $fpsExpr -f obu -i $tmpObu -i $SourcePath -map 0:v -map $mapAudio -c copy $targetMkv 2>$null | Out-Null
            } else {
                & $ffmpegExe -y -v error -fflags +genpts -r $fpsExpr -f obu -i $tmpObu -map 0:v -c copy $targetMkv 2>$null | Out-Null
            }
            if ($LASTEXITCODE -ne 0) {
                Remove-Item -LiteralPath $targetMkv -Force -ErrorAction SilentlyContinue
                return $SourcePath
            }
        }

        # 二次校验：新 .mkv 必须非空且包含有效 video 轨，校验通过才删除原损坏文件
        if (-not (Test-Path -LiteralPath $targetMkv)) { return $SourcePath }
        $mkvInfo = Get-Item -LiteralPath $targetMkv -ErrorAction Stop
        if ($mkvInfo.Length -le 0) {
            Remove-Item -LiteralPath $targetMkv -Force -ErrorAction SilentlyContinue
            return $SourcePath
        }
        $checkRaw = @(& $ffprobeExe -v error -select_streams v -show_entries stream=codec_name -of csv=p=0 $targetMkv 2>$null | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
        if ($LASTEXITCODE -eq 0 -and $checkRaw.Count -gt 0) {
            Remove-Item -LiteralPath $SourcePath -Force -ErrorAction SilentlyContinue
            return $targetMkv
        }

        Remove-Item -LiteralPath $targetMkv -Force -ErrorAction SilentlyContinue
        return $SourcePath
    } catch {
        Remove-Item -LiteralPath $targetMkv -Force -ErrorAction SilentlyContinue
        return $SourcePath
    } finally {
        if (-not [string]::IsNullOrWhiteSpace($tmpObu) -and (Test-Path -LiteralPath $tmpObu)) {
            Remove-Item -LiteralPath $tmpObu -Force -ErrorAction SilentlyContinue
        }
    }
}

# 统一解析 yt-dlp 与 ffmpeg 的单行输出
function Parse-OutputLine {
    param([string]$Line)
    if ([string]::IsNullOrEmpty($Line)) { return }

    if ($Line.StartsWith("[download]") -and $Line.Contains("%")) {
        if ($Line -match '\[download\]\s+([\d\.]+)%') {
            if (-not $global:isLiveMode) {
                $pct = [double]$matches[1]
                $global:currentProgress = $pct
                if ($global:taskStatus -eq "starting") {
                    $global:taskStatus = "downloading"
                }
            }
        }
        return
    }

    # hlsnative / dashsegments 无百分比分片进度（常见于直播或未知总大小流）
    if ($Line.StartsWith("[download]") -and $Line -match '^\[download\]\s+([\d\.]+\s*[KMGTP]?i?B)\s+at\s+([\d\.]+\s*[KMGTP]?i?B/s|Unknown B/s)\s*\((\d{2}:\d{2}(?::\d{2})?)\)(?:\s*\(frag\s+(\d+)(?:/(\d+))?\))?') {
        $global:sizeText = $matches[1].Trim()
        $global:speedText = $matches[2].Trim()
        $parsedSec = Convert-TimeStrToSec -TimeText $matches[3]
        if ($parsedSec -gt 0) { $global:elapsedFromStream = $parsedSec }
        $fragCur = $matches[4]
        $fragTotal = $matches[5]
        if (-not [string]::IsNullOrEmpty($fragCur)) {
            if (-not [string]::IsNullOrEmpty($fragTotal)) {
                $global:fragText = "frag $fragCur/$fragTotal"
            } else {
                $global:fragText = "frag $fragCur"
                $global:isLiveMode = $true
                if (-not $global:stopRequested) { $global:taskStatus = "recording" }
            }
        } elseif ($global:isLiveMode -and -not $global:stopRequested) {
            $global:taskStatus = "recording"
        }
        return
    }

    # ffmpeg 直播录制统计行
    if ($Line -match 'time=(\d{2}:\d{2}:\d{2}(?:\.\d+)?)') {
        $global:isLiveMode = $true
        if (-not $global:stopRequested) {
            $global:taskStatus = "recording"
        }
        $parsedSec = Convert-TimeStrToSec -TimeText $matches[1]
        if ($parsedSec -gt 0) { $global:elapsedFromStream = $parsedSec }
        if ($Line -match 'size=\s*([\d\.]+\s*[kKMGTP]?i?B)') {
            $global:sizeText = $matches[1].Trim()
        }
        if ($Line -match 'bitrate=\s*([\d\.]+\s*[kKMGTP]?bits/s)') {
            $global:bitrateText = $matches[1].Trim()
        }
        if ($Line -match 'speed=\s*([\d\.]+x)') {
            $global:speedText = $matches[1].Trim()
        }
        return
    }

    if ($Line -match '^\[download\]\s+Destination:\s+(.+)$') {
        $global:destFile = $matches[1].Trim()
        return
    }

    if ($Line -match "Output #0,\s*([a-zA-Z0-9_]+),\s*to\s*'file:([^']+)'") {
        $global:detectedMuxer = $matches[1].Trim().ToLower()
        $global:actualWriteFile = $matches[2].Trim()
        return
    }

    if ($Line -match 'Stream\s+#\d+:\d+.*:\s+Video:\s+(av1|vp9|vp09|av01)\b') {
        $global:detectedVideoCodec = $matches[1].Trim().ToLower()
        return
    }

    if ($Line -match '^\[Merger\]\s+Merging formats into\s+"([^"]+)"') {
        $global:finalMergedFile = $matches[1].Trim()
        if (-not $global:stopRequested) { $global:taskStatus = "postprocess" }
        return
    }

    if ($Line -match '^\[(?:VideoRemuxer|ExtractAudio|Fixup[^\]]*)\]') {
        if (-not $global:stopRequested) { $global:taskStatus = "postprocess" }
        return
    }

    if ($Line -match 'Waiting for video|live event will begin') {
        if (-not $global:stopRequested) { $global:taskStatus = "waiting" }
        return
    }

    if ($Line -match 'Checking m3u8 live status') {
        return
    }
}

$strSuccess      = "下载完成"
$strLiveComplete = "录制完成"
$strStopped      = "录制停止（已保存）"
$strVodStopped   = "下载已停止"
$strFail         = "下载失败"
$strLiveFail     = "录制失败"
$strStatus       = "下载中..."
$strStatusHint   = "下载中（点 ∨ 展开停止）"
$strRecording    = "录制中"
$strRecordingHint = "录制中（点 ∨ 展开停止）"
$strWaiting      = "等待开播中..."
$strActStopLive  = "停止录制"
$strActStopVod   = "停止下载"

$iconPath = Join-Path $PSScriptRoot "icon.png"
$taskDir = Join-Path $PSScriptRoot "runtime\tasks"
if (-not (Test-Path -Path $taskDir)) {
    New-Item -ItemType Directory -Path $taskDir -Force -ErrorAction SilentlyContinue | Out-Null
}

$taskIdPattern = '^mh_(?:dl|live|cache)_[0-9a-f]{8}$'
$taskJsonPath = ""
$stopFilePath = ""

try {
    $base64Payload = $args[0]
    if ([string]::IsNullOrWhiteSpace($base64Payload)) { exit }

    $jsonString = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($base64Payload))
    $task = $jsonString | ConvertFrom-Json

    $dangerousArgs = @("--exec", "--postprocessor-args", "--config-location", "--cookies-from-browser", "--netrc", "--downloader", "--downloader-args")
    foreach ($badArg in $dangerousArgs) {
        if ($task.cmdArgs -match "(?i)(?:^|\s)$badArg(?:\b|=)") {
            exit 1
        }
    }

    $requestedMode = "auto"
    if ($null -ne $task.mode) {
        $m = ([string]$task.mode).Trim().ToLower()
        if ($m -eq "live" -or $m -eq "vod" -or $m -eq "auto" -or $m -eq "cache_mux") {
            $requestedMode = $m
        }
    }

    $taskId = ""
    if ($null -ne $task.taskId -and ([string]$task.taskId) -match $taskIdPattern) {
        $taskId = [string]$task.taskId
    } else {
        $prefix = if ($requestedMode -eq "live") { "mh_live_" } else { "mh_dl_" }
        $taskId = $prefix + ([guid]::NewGuid().ToString("N").Substring(0, 8))
    }

    $dedupKey = if ($null -ne $task.dedupKey) { [string]$task.dedupKey } else { "" }
    $pageKey = if ($null -ne $task.pageKey) { [string]$task.pageKey } else { "" }
    $metaExt = if ($null -ne $task.ext) { [string]$task.ext } else { "" }
    $metaResolution = if ($null -ne $task.resolution) { [string]$task.resolution } else { "" }
    $metaDuration = 0.0
    if ($null -ne $task.duration) {
        try {
            $candDur = [double]$task.duration
            if (-not [double]::IsNaN($candDur) -and -not [double]::IsInfinity($candDur) -and $candDur -gt 0) {
                $metaDuration = $candDur
            }
        } catch {}
    }
    $metaIsLive = ($requestedMode -eq "live")
    if ($null -ne $task.isLive) {
        try { $metaIsLive = ([bool]$task.isLive) -or ($requestedMode -eq "live") } catch {}
    }
    $metaHasAudioPair = $false
    if ($null -ne $task.hasAudioPair) {
        try { $metaHasAudioPair = [bool]$task.hasAudioPair } catch {}
    }
    $title = if ([string]::IsNullOrWhiteSpace($task.title)) { "未命名媒体" } else { [string]$task.title }
    $displayTitle = $title
    $stopActionUri = "mediahunter://stop?taskId=$taskId"

    $audioUrl = ""
    if ($null -ne $task.audioUrl) {
        $candAudio = ([string]$task.audioUrl).Trim()
        if ($candAudio -match '^https?://[^\x00-\x1f\s"]+$') {
            $audioUrl = $candAudio
        }
    }

    # 解析 yt-dlp.conf 中的 temp/home 目录，以及命令中的唯一时间戳标记（用于中文编码兜底定位）
    $confPaths = Get-YtDlpPaths -BaseDir $PSScriptRoot
    $outputStamp = ""
    # 兼容新格式「标题_时间戳.ext」与旧格式「标题_时间戳_%(id)s.ext」
    if ($task.cmdArgs -match '_(\d{8}_\d{6})(?:_%\(id\)s|\.)') {
        $outputStamp = $matches[1]
    }

    $taskJsonPath = Join-Path $taskDir "$taskId.json"
    $stopFilePath = Join-Path $taskDir "$taskId.stop"

    # MSE 缓存流合并分支（由 Server.ps1 /cache/finish 异步拉起，零重编码无损合并）
    if ($requestedMode -eq "cache_mux") {
        $cacheIdPattern = '^mh_cache_[0-9a-f]{8}$'
        $trackIdPattern = '^[va]_\d{1,3}$'
        $cacheId = if ($null -ne $task.cacheId) { ([string]$task.cacheId).Trim() } else { "" }
        $vId = if ($null -ne $task.videoTrackId) { ([string]$task.videoTrackId).Trim() } else { "" }
        $aId = if ($null -ne $task.audioTrackId) { ([string]$task.audioTrackId).Trim() } else { "" }
        $cacheDir = Join-Path $PSScriptRoot ("runtime\cache\" + $cacheId)

        $writeCacheState = {
            param([string]$Status, [string]$OutFile = "")
            $snap = [ordered]@{
                taskId = $taskId
                dedupKey = $dedupKey
                title = $displayTitle
                mode = "cache_mux"
                status = $Status
                workerPid = [int]$PID
                ytdlpPid = 0
                startedAt = (Get-Date).ToString("o")
                updatedAt = (Get-Date).ToString("o")
                elapsedSec = 0
                progressPercent = 100
                sizeText = ""
                speedText = ""
                bitrateText = ""
                fragText = ""
                stopReason = ""
                outputFile = $OutFile
            }
            Write-AtomicJson -TargetPath $taskJsonPath -Data $snap
        }

        if ($cacheId -notmatch $cacheIdPattern -or -not (Test-Path -LiteralPath $cacheDir)) {
            & $writeCacheState "failed" ""
            try { Send-NativeToast -Id $taskId -Texts @("缓存保存失败", $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
            exit 1
        }

        $findTrackFile = {
            param([string]$Tid)
            if ([string]::IsNullOrWhiteSpace($Tid) -or $Tid -notmatch $trackIdPattern) { return "" }
            $hits = Get-ChildItem -LiteralPath $cacheDir -File -ErrorAction SilentlyContinue |
                Where-Object { $_.BaseName -eq $Tid -and $_.Length -gt 0 } |
                Sort-Object Length -Descending
            if ($hits) { return $hits[0].FullName }
            return ""
        }

        # 若由 Win11 通知中心触发（存在 merge.req），最多等待 2.5s 让前端刷完内存尾块并写入 merge.ready
        $mergeReqPath = Join-Path $cacheDir "merge.req"
        $mergeReadyPath = Join-Path $cacheDir "merge.ready"
        if (Test-Path -LiteralPath $mergeReqPath) {
            for ($w = 0; $w -lt 25; $w++) {
                if (Test-Path -LiteralPath $mergeReadyPath) {
                    try {
                        $readyInfo = [System.IO.File]::ReadAllText($mergeReadyPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
                        if ($null -ne $readyInfo) {
                            if (-not [string]::IsNullOrWhiteSpace($readyInfo.videoTrackId) -and ([string]$readyInfo.videoTrackId).Trim() -match $trackIdPattern) {
                                $vId = ([string]$readyInfo.videoTrackId).Trim()
                            }
                            if (-not [string]::IsNullOrWhiteSpace($readyInfo.audioTrackId) -and ([string]$readyInfo.audioTrackId).Trim() -match $trackIdPattern) {
                                $aId = ([string]$readyInfo.audioTrackId).Trim()
                            }
                            if (-not [string]::IsNullOrWhiteSpace($readyInfo.title)) {
                                $displayTitle = [string]$readyInfo.title
                            }
                        }
                    } catch {}
                    break
                }
                Start-Sleep -Milliseconds 100
            }
            if ([string]::IsNullOrWhiteSpace($vId) -and [string]::IsNullOrWhiteSpace($aId)) {
                $allFiles = Get-ChildItem -LiteralPath $cacheDir -File -ErrorAction SilentlyContinue | Where-Object { $_.Length -gt 0 -and $_.Extension -ne ".json" -and $_.Extension -ne ".req" -and $_.Extension -ne ".ready" }
                $bestV = $allFiles | Where-Object { $_.BaseName -match '^v_\d{1,3}$' } | Sort-Object Length -Descending | Select-Object -First 1
                $bestA = $allFiles | Where-Object { $_.BaseName -match '^a_\d{1,3}$' } | Sort-Object Length -Descending | Select-Object -First 1
                if ($null -ne $bestV) { $vId = $bestV.BaseName }
                if ($null -ne $bestA) { $aId = $bestA.BaseName }
            }
        }

        $vPath = & $findTrackFile $vId
        $aPath = & $findTrackFile $aId
        if (-not [string]::IsNullOrWhiteSpace($vPath)) { $vPath = Sort-Fmp4FragmentsByTfdt -InputPath $vPath }
        if (-not [string]::IsNullOrWhiteSpace($aPath)) { $aPath = Sort-Fmp4FragmentsByTfdt -InputPath $aPath }
        $targetHome = if (-not [string]::IsNullOrWhiteSpace($confPaths.homeDir)) { $confPaths.homeDir } else { Join-Path $PSScriptRoot "downloads" }
        if (-not (Test-Path -LiteralPath $targetHome)) {
            New-Item -ItemType Directory -Path $targetHome -Force -ErrorAction SilentlyContinue | Out-Null
        }

        $safeBase = ($displayTitle -replace '[\x00-\x1f"''|&<>*:?/\\]', ' ' -replace '\s+', ' ').Trim()
        if ([string]::IsNullOrWhiteSpace($safeBase)) { $safeBase = "未命名缓存视频" }
        $stamp = (Get-Date).ToString('yyyyMMdd_HHmmss')
        $ffmpegExe = Resolve-MediaTool -ToolName "ffmpeg"
        $ffprobeExe = Resolve-MediaTool -ToolName "ffprobe"
        $muxOut = ""
        $muxErr = ""

        try {
            if (-not [string]::IsNullOrWhiteSpace($vPath) -and -not [string]::IsNullOrWhiteSpace($aPath)) {
                $candMp4 = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}.mp4")
                # 使用 -shortest 裁剪双轨独立缓冲导致的多余尾段（消除画面定格声音继续播放）
                $e1 = & $ffmpegExe -y -v error -i $vPath -i $aPath -map 0:v:0 -map 1:a:0 -sn -dn -c copy -shortest -movflags +faststart $candMp4 2>&1
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candMp4) -and (Get-Item -LiteralPath $candMp4).Length -gt 0) {
                    $muxOut = $candMp4
                } else {
                    Remove-Item -LiteralPath $candMp4 -Force -ErrorAction SilentlyContinue
                    $candMkv = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}.mkv")
                    $e2 = & $ffmpegExe -y -v error -i $vPath -i $aPath -map 0:v:0 -map 1:a:0 -sn -dn -c copy -shortest $candMkv 2>&1
                    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candMkv) -and (Get-Item -LiteralPath $candMkv).Length -gt 0) {
                        $muxOut = $candMkv
                    } else {
                        Remove-Item -LiteralPath $candMkv -Force -ErrorAction SilentlyContinue
                        $muxErr = (($e1 | Out-String).Trim()) + " | " + (($e2 | Out-String).Trim())
                    }
                }
            } elseif (-not [string]::IsNullOrWhiteSpace($vPath)) {
                $srcExt = ([System.IO.Path]::GetExtension($vPath)).ToLower()
                $outExt = if ($srcExt -eq ".webm") { ".webm" } else { ".mp4" }
                $candOut = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}${outExt}")
                $e1 = if ($outExt -eq ".mp4") {
                    & $ffmpegExe -y -v error -i $vPath -map 0:v:0 -sn -dn -c copy -movflags +faststart $candOut 2>&1
                } else {
                    & $ffmpegExe -y -v error -i $vPath -map 0:v:0 -sn -dn -c copy $candOut 2>&1
                }
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candOut) -and (Get-Item -LiteralPath $candOut).Length -gt 0) {
                    $muxOut = $candOut
                } else {
                    Remove-Item -LiteralPath $candOut -Force -ErrorAction SilentlyContinue
                    $candMkv = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}.mkv")
                    $e2 = & $ffmpegExe -y -v error -i $vPath -map 0:v:0 -sn -dn -c copy $candMkv 2>&1
                    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candMkv) -and (Get-Item -LiteralPath $candMkv).Length -gt 0) {
                        $muxOut = $candMkv
                    } else {
                        Remove-Item -LiteralPath $candMkv -Force -ErrorAction SilentlyContinue
                        $muxErr = (($e1 | Out-String).Trim()) + " | " + (($e2 | Out-String).Trim())
                    }
                }
            } elseif (-not [string]::IsNullOrWhiteSpace($aPath)) {
                $srcExt = ([System.IO.Path]::GetExtension($aPath)).ToLower()
                $outExt = if ($srcExt -eq ".webm" -or $srcExt -eq ".ogg") { $srcExt } else { ".m4a" }
                $candOut = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}${outExt}")
                $e1 = & $ffmpegExe -y -v error -i $aPath -map 0:a:0 -sn -dn -c copy $candOut 2>&1
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candOut) -and (Get-Item -LiteralPath $candOut).Length -gt 0) {
                    $muxOut = $candOut
                } else {
                    Remove-Item -LiteralPath $candOut -Force -ErrorAction SilentlyContinue
                    $candMka = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBase}_${stamp}.mkv")
                    $e2 = & $ffmpegExe -y -v error -i $aPath -map 0:a:0 -sn -dn -c copy $candMka 2>&1
                    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $candMka) -and (Get-Item -LiteralPath $candMka).Length -gt 0) {
                        $muxOut = $candMka
                    } else {
                        Remove-Item -LiteralPath $candMka -Force -ErrorAction SilentlyContinue
                        $muxErr = (($e1 | Out-String).Trim()) + " | " + (($e2 | Out-String).Trim())
                    }
                }
            } else {
                $muxErr = "未找到有效缓存轨道文件 (v=$vId, a=$aId)"
            }

            if (-not [string]::IsNullOrWhiteSpace($muxOut)) {
                $types = @(& $ffprobeExe -v error -show_entries stream=codec_type -of csv=p=0 $muxOut 2>$null | ForEach-Object { ([string]$_).Trim().ToLower() } | Where-Object { -not [string]::IsNullOrEmpty($_) })
                $needV = -not [string]::IsNullOrWhiteSpace($vPath)
                $needA = -not [string]::IsNullOrWhiteSpace($aPath)
                if ($LASTEXITCODE -ne 0 -or ($needV -and ($types -notcontains "video")) -or ($needA -and ($types -notcontains "audio"))) {
                    $muxErr = "流校验失败: streams=$($types -join ',')"
                    Remove-Item -LiteralPath $muxOut -Force -ErrorAction SilentlyContinue
                    $muxOut = ""
                }
            }
        } catch {
            $muxErr = $_.Exception.Message
        }

        if (-not [string]::IsNullOrWhiteSpace($muxOut)) {
            # 基于有序成品真实关键帧间隔判断是否存在真缺段（>15s），避免前端乱序与长 GOP 误报
            $maxGopGapSec = 0.0
            if (-not [string]::IsNullOrWhiteSpace($vPath)) {
                try {
                    $prevPts = -1.0
                    $kfLines = & $ffprobeExe -v error -select_streams v:0 -skip_frame nokey -show_entries frame=pts_time -of csv=p=0 $muxOut 2>$null
                    foreach ($line in $kfLines) {
                        $t = 0.0
                        if ([double]::TryParse(([string]$line).Trim(), [System.Globalization.NumberStyles]::Float, [System.Globalization.CultureInfo]::InvariantCulture, [ref]$t)) {
                            if ($prevPts -ge 0.0) {
                                $gap = $t - $prevPts
                                if ($gap -gt $maxGopGapSec) { $maxGopGapSec = $gap }
                            }
                            $prevPts = $t
                        }
                    }
                } catch {}
            }
            $doneTitle = if ($maxGopGapSec -gt 15.0) {
                "缓存已保存（疑似缺段，最大间隔 $([math]::Round($maxGopGapSec, 1))s）"
            } else {
                "缓存已保存"
            }
            Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
            & $writeCacheState "completed" $muxOut
            try { Send-NativeToast -Id $taskId -Texts @($doneTitle, $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
        } else {
            $logDir = Join-Path $PSScriptRoot "logs"
            if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force -ErrorAction SilentlyContinue | Out-Null }
            $logFile = Join-Path $logDir "yt-dlp_error_$((Get-Date).ToString('yyyyMMdd_HHmmss'))_$taskId.log"
            $logText = "=== MSE 缓存合并异常日志 [$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] ===`r`n缓存ID: $cacheId`r`n视频轨: $vPath`r`n音轨: $aPath`r`n错误: $muxErr`r`n"
            try { [System.IO.File]::WriteAllText($logFile, $logText, (New-Object System.Text.UTF8Encoding($true))) } catch {}
            Remove-Item -LiteralPath $cacheDir -Recurse -Force -ErrorAction SilentlyContinue
            & $writeCacheState "failed" ""
            try { Send-NativeToast -Id $taskId -Texts @("缓存保存失败", $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
        }
        exit
    }

    # 按模式追加白名单参数（后置覆盖 yt-dlp.conf 中不适合直播的默认值；实测 yt-dlp 不支持 --no-limit-rate 与 0）
    $extraArgs = @("--progress-delta 1", '--downloader-args "ffmpeg:-stats_period 1"')
    if ($requestedMode -eq "live") {
        $extraArgs += "--limit-rate 100M"
        $extraArgs += "--no-embed-metadata"
        # 优先在同画质/同分辨率下选择 H.264/HEVC，避开 AV1 被 --hls-use-mpegts 封装为 bin_data 导致无画面
        $extraArgs += '-S "quality,res,vcodec:h264,vcodec:hevc"'
        $extraArgs += "--hls-use-mpegts"
        $extraArgs += "--fragment-retries 20"
        $extraArgs += "--retry-sleep fragment:exp=1:15"
    }
    $cmdArgs = $task.cmdArgs + " " + ($extraArgs -join " ") + " --newline --no-colors"

    $global:toastId = $taskId
    $global:startTime = Get-Date
    $global:isLiveMode = ($requestedMode -eq "live")
    $global:taskStatus = "starting"
    $global:stopRequested = $false
    $global:stopReason = ""
    $global:currentProgress = -1.0
    $global:sizeText = ""
    $global:speedText = ""
    $global:bitrateText = ""
    $global:fragText = ""
    $global:elapsedFromStream = 0
    $global:destFile = ""
    $global:actualWriteFile = ""
    $global:finalMergedFile = ""
    $global:detectedMuxer = ""
    $global:detectedVideoCodec = ""

    function Write-TaskState {
        param([string]$FinalOutput = "")
        $now = Get-Date
        $elapsed = $global:elapsedFromStream
        if ($global:isLiveMode -and $elapsed -le 0) {
            $elapsed = [int][math]::Max(0, ($now - $global:startTime).TotalSeconds)
        }
        $modeStr = if ($global:isLiveMode) { "live" } else { if ($requestedMode -eq "vod") { "vod" } else { "auto" } }
        $snap = [ordered]@{
            taskId = $taskId
            dedupKey = $dedupKey
            pageKey = $pageKey
            title = $displayTitle
            mode = $modeStr
            ext = $metaExt
            resolution = $metaResolution
            duration = $metaDuration
            isLive = ($global:isLiveMode -or $metaIsLive)
            hasAudioPair = $metaHasAudioPair
            status = $global:taskStatus
            workerPid = [int]$PID
            ytdlpPid = [int]$global:ytdlpPid
            startedAt = $global:startTime.ToString("o")
            updatedAt = $now.ToString("o")
            elapsedSec = [int]$elapsed
            progressPercent = [double]$global:currentProgress
            sizeText = [string]$global:sizeText
            speedText = [string]$global:speedText
            bitrateText = [string]$global:bitrateText
            fragText = [string]$global:fragText
            stopReason = [string]$global:stopReason
            outputFile = [string]$FinalOutput
        }
        Write-AtomicJson -TargetPath $taskJsonPath -Data $snap
    }

    $global:ytdlpPid = 0
    Write-TaskState

    $toastLiveShown = $false
    $toastSeq = 0
    try {
        if ($global:isLiveMode) {
            $toastLiveShown = $true
            Send-NativeToast -Id $global:toastId -Texts @($strRecordingHint, $displayTitle) -Icon $iconPath -ProgressStatus "$strRecording 00:00:00" -ActionLabel $strActStopLive -ActionUri $stopActionUri -Indeterminate -Timestamp $global:startTime -Silent -SuppressPopup
        } else {
            Send-NativeToast -Id $global:toastId -Texts @($strStatusHint, $displayTitle) -Icon $iconPath -ProgressStatus "$strStatus 0%" -ProgressValue 0.0 -ActionLabel $strActStopVod -ActionUri $stopActionUri -Timestamp $global:startTime -Silent -SuppressPopup
        }
    } catch {}

    $localYtdlp = Join-Path $PSScriptRoot "yt-dlp.exe"
    $ytdlpExe = if (Test-Path -LiteralPath $localYtdlp) { $localYtdlp } else { "yt-dlp" }

    # 双轨音视频自动下载 + ffmpeg 无损合并分支（适用于 B站 m4s / 字节系 / 通用 DASH 分离流）
    if (-not $global:isLiveMode -and -not [string]::IsNullOrWhiteSpace($audioUrl)) {
        $muxDir = Join-Path $PSScriptRoot "runtime\mux"
        if (-not (Test-Path -LiteralPath $muxDir)) {
            New-Item -ItemType Directory -Path $muxDir -Force -ErrorAction SilentlyContinue | Out-Null
        }
        $tmpVideoPath = Join-Path $muxDir "${taskId}_v.mp4"
        $tmpAudioPath = Join-Path $muxDir "${taskId}_a.m4a"
        $targetHome = if (-not [string]::IsNullOrWhiteSpace($confPaths.homeDir)) { $confPaths.homeDir } else { Join-Path $PSScriptRoot "downloads" }
        if (-not (Test-Path -LiteralPath $targetHome)) {
            New-Item -ItemType Directory -Path $targetHome -Force -ErrorAction SilentlyContinue | Out-Null
        }

        $safeBaseName = $displayTitle -replace '[\x00-\x1f"''|&<>*:?/\\]', ' '
        $safeBaseName = ($safeBaseName -replace '\s+', ' ').Trim()
        if ([string]::IsNullOrWhiteSpace($safeBaseName)) { $safeBaseName = "未命名媒体" }
        $muxStamp = if (-not [string]::IsNullOrWhiteSpace($outputStamp)) { $outputStamp } else { (Get-Date).ToString('yyyyMMdd_HHmmss') }
        $finalMuxPath = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBaseName}_${muxStamp}.mp4")

        # 从 cmdArgs 提取视频 URL 以及公共 --referer / --add-header 参数
        $videoUrl = ""
        if ($task.cmdArgs -match '^\s*"(https?://[^"]+)"') {
            $videoUrl = $matches[1]
        }
        $headerArgsList = @()
        if ($task.cmdArgs -match '--referer\s+"([^"]+)"') {
            $headerArgsList += '--referer "' + $matches[1] + '"'
        }
        $hdrMatches = [regex]::Matches($task.cmdArgs, '--add-header\s+"([^"]+)"')
        foreach ($hm in $hdrMatches) {
            $headerArgsList += '--add-header "' + $hm.Groups[1].Value + '"'
        }
        $commonHeaderStr = $headerArgsList -join " "

        $invokeTrackDownload = {
            param([string]$TrackUrl, [string]$OutPath, [string]$PhaseLabel)
            $trackArgs = "`"$TrackUrl`" $commonHeaderStr -o `"$OutPath`" --no-part --no-embed-metadata --fragment-retries 10 --progress-delta 1 --newline --no-colors"
            $tpinfo = New-Object System.Diagnostics.ProcessStartInfo
            $tpinfo.FileName = $ytdlpExe
            $tpinfo.Arguments = $trackArgs
            $tpinfo.UseShellExecute = $false
            $tpinfo.CreateNoWindow = $true
            $tpinfo.WorkingDirectory = $PSScriptRoot
            $tpinfo.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8"
            $tpinfo.EnvironmentVariables["PYTHONUTF8"] = "1"
            $tpinfo.RedirectStandardOutput = $true
            $tpinfo.RedirectStandardError = $true
            $tpinfo.StandardOutputEncoding = [System.Text.Encoding]::Default
            $tpinfo.StandardErrorEncoding = [System.Text.Encoding]::Default

            $tp = New-Object System.Diagnostics.Process
            $tp.StartInfo = $tpinfo
            $global:muxStdout = New-Object System.Collections.Generic.Queue[string]
            $global:muxStderr = New-Object System.Collections.Generic.Queue[string]
            $global:muxPct = -1.0
            $oe = Register-ObjectEvent -InputObject $tp -EventName 'OutputDataReceived' -Action {
                $l = $EventArgs.Data
                if (-not [string]::IsNullOrEmpty($l)) {
                    $global:muxStdout.Enqueue($l)
                    if ($global:muxStdout.Count -gt 200) { [void]$global:muxStdout.Dequeue() }
                    if ($l -match '\[download\]\s+([\d\.]+)%') {
                        $global:muxPct = [double]$matches[1]
                    }
                }
            }
            $ee = Register-ObjectEvent -InputObject $tp -EventName 'ErrorDataReceived' -Action {
                $l = $EventArgs.Data
                if (-not [string]::IsNullOrEmpty($l)) {
                    $global:muxStderr.Enqueue($l)
                    if ($global:muxStderr.Count -gt 200) { [void]$global:muxStderr.Dequeue() }
                }
            }
            $tp.Start() | Out-Null
            $global:ytdlpPid = [int]$tp.Id
            $tp.BeginOutputReadLine()
            $tp.BeginErrorReadLine()

            $lastPctSent = -1.0
            $lastTick = (Get-Date).AddSeconds(-2)
            while (-not $tp.HasExited) {
                Start-Sleep -Milliseconds 200
                if (-not $global:stopRequested -and (Test-Path -LiteralPath $stopFilePath)) {
                    $global:stopRequested = $true
                    $global:stopReason = "user"
                    $global:taskStatus = "stopping"
                    try { & taskkill.exe /T /F /PID $global:ytdlpPid 2>&1 | Out-Null } catch {}
                    break
                }
                $nowT = Get-Date
                if ($global:muxPct -ge 0 -and $global:muxPct -ne $lastPctSent -and ($nowT - $lastTick).TotalSeconds -ge 1) {
                    $lastPctSent = $global:muxPct
                    $lastTick = $nowT
                    $global:currentProgress = $global:muxPct
                    $toastSeq++
                    $pctVal = [math]::Round($global:muxPct / 100, 2)
                    try {
                        Update-NativeToastProgress -Id $global:toastId -Status "$PhaseLabel $global:muxPct%" -Percent $pctVal -Seq $toastSeq
                    } catch {}
                    Write-TaskState
                }
            }
            $tp.WaitForExit()
            Start-Sleep -Milliseconds 120
            $rc = $tp.ExitCode
            Unregister-Event -SourceIdentifier $oe.Name -ErrorAction SilentlyContinue
            Unregister-Event -SourceIdentifier $ee.Name -ErrorAction SilentlyContinue
            Remove-Job -Id $oe.Id, $ee.Id -Force -ErrorAction SilentlyContinue
            $tp.Dispose()
            return $rc
        }

        $muxErrMsg = ""
        $rcV = -1
        $rcA = -1
        try {
            if ([string]::IsNullOrWhiteSpace($videoUrl)) {
                $muxErrMsg = "无法从 cmdArgs 解析视频轨 URL"
            } else {
                $global:taskStatus = "downloading"
                $rcV = & $invokeTrackDownload -TrackUrl $videoUrl -OutPath $tmpVideoPath -PhaseLabel "下载视频轨"
                if ($global:stopRequested) {
                    $muxErrMsg = "user_stopped"
                } elseif ($rcV -ne 0 -or -not (Test-Path -LiteralPath $tmpVideoPath) -or (Get-Item -LiteralPath $tmpVideoPath).Length -le 0) {
                    $muxErrMsg = "视频轨下载失败 (rc=$rcV)"
                } else {
                    $rcA = & $invokeTrackDownload -TrackUrl $audioUrl -OutPath $tmpAudioPath -PhaseLabel "下载音轨"
                    if ($global:stopRequested) {
                        $muxErrMsg = "user_stopped"
                    } elseif ($rcA -ne 0 -or -not (Test-Path -LiteralPath $tmpAudioPath) -or (Get-Item -LiteralPath $tmpAudioPath).Length -le 0) {
                        $muxErrMsg = "音轨下载失败 (rc=$rcA)"
                    } else {
                        $global:taskStatus = "postprocess"
                        $toastSeq++
                        try { Update-NativeToastProgress -Id $global:toastId -Status "正在无损合并音视频..." -Percent 1.0 -Seq $toastSeq } catch {}
                        Write-TaskState

                        $ffmpegExe = Resolve-MediaTool -ToolName "ffmpeg"
                        $ffprobeExe = Resolve-MediaTool -ToolName "ffprobe"
                        # 显式映射首条视频轨与首条音频轨，剔除字幕/数据杂轨，防止哑巴音轨抢占或杂轨触发 muxer 报错
                        $ffErr = & $ffmpegExe -y -v error -i $tmpVideoPath -i $tmpAudioPath -map 0:v:0 -map 1:a:0 -sn -dn -c copy -movflags +faststart $finalMuxPath 2>&1
                        if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $finalMuxPath) -or (Get-Item -LiteralPath $finalMuxPath).Length -le 0) {
                            # 若 MP4 容器不兼容（如 VP9/AV1 + Opus/Vorbis/FLAC 或 ADTS AAC），自动无损回退为 MKV 容器
                            Remove-Item -LiteralPath $finalMuxPath -Force -ErrorAction SilentlyContinue
                            $finalMkvPath = Get-UniqueTargetPath -PathCandidate (Join-Path $targetHome "${safeBaseName}_${muxStamp}.mkv")
                            $ffErrMkv = & $ffmpegExe -y -v error -i $tmpVideoPath -i $tmpAudioPath -map 0:v:0 -map 1:a:0 -sn -dn -c copy $finalMkvPath 2>&1
                            if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $finalMkvPath) -and (Get-Item -LiteralPath $finalMkvPath).Length -gt 0) {
                                $finalMuxPath = $finalMkvPath
                            } else {
                                Remove-Item -LiteralPath $finalMkvPath -Force -ErrorAction SilentlyContinue
                                $muxErrMsg = "ffmpeg 合并失败(MP4/MKV): " + (($ffErr | Out-String).Trim()) + " | " + (($ffErrMkv | Out-String).Trim())
                            }
                        }
                        # 轻量流校验：确保最终产物真实包含 video 与 audio 轨，避免把异常页面当成完成
                        if ([string]::IsNullOrEmpty($muxErrMsg)) {
                            $streamTypes = @(& $ffprobeExe -v error -show_entries stream=codec_type -of csv=p=0 $finalMuxPath 2>$null | ForEach-Object { ([string]$_).Trim().ToLower() } | Where-Object { -not [string]::IsNullOrEmpty($_) })
                            if ($LASTEXITCODE -ne 0 -or ($streamTypes -notcontains "video") -or ($streamTypes -notcontains "audio")) {
                                $muxErrMsg = "合并结果流校验失败: streams=$($streamTypes -join ',')"
                                Remove-Item -LiteralPath $finalMuxPath -Force -ErrorAction SilentlyContinue
                            }
                        }
                    }
                }
            }
        } finally {
            Remove-Item -LiteralPath $tmpVideoPath -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $tmpAudioPath -Force -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $stopFilePath) {
                Remove-Item -LiteralPath $stopFilePath -Force -ErrorAction SilentlyContinue
            }
        }

        if ($global:stopRequested) {
            $global:taskStatus = "stopped"
            Write-TaskState
            try { Send-NativeToast -Id $global:toastId -Texts @($strVodStopped, $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
        } elseif ([string]::IsNullOrEmpty($muxErrMsg)) {
            $global:taskStatus = "completed"
            $global:currentProgress = 100.0
            Write-TaskState -FinalOutput $finalMuxPath
            try { Send-NativeToast -Id $global:toastId -Texts @($strSuccess, $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
        } else {
            $global:taskStatus = "failed"
            Write-TaskState
            $logDir = Join-Path $PSScriptRoot "logs"
            if (-not (Test-Path -Path $logDir)) { New-Item -ItemType Directory -Path $logDir -Force -ErrorAction SilentlyContinue | Out-Null }
            $tsStr = (Get-Date).ToString('yyyyMMdd_HHmmss')
            $eLog = Join-Path $logDir "yt-dlp_error_${tsStr}_$($global:toastId).log"
            $lc = "=== 音视频双轨合并异常日志 [$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] ===`r`n"
            $lc += "错误原因: $muxErrMsg`r`n视频轨: $videoUrl`r`n音轨: $audioUrl`r`n目标文件: $finalMuxPath`r`n"
            $lc += "视频退出码: $rcV | 音频退出码: $rcA`r`n"
            $lc += "--- 最近 stdout ---`r`n$($global:muxStdout -join "`r`n")`r`n--- 最近 stderr ---`r`n$($global:muxStderr -join "`r`n")`r`n"
            try { [System.IO.File]::WriteAllText($eLog, $lc, (New-Object System.Text.UTF8Encoding($true))) } catch {}
            try { Send-NativeToast -Id $global:toastId -Texts @($strFail, $displayTitle) -Icon $iconPath -ExpireHours 6 } catch {}
        }
        exit
    }

    $pinfo = New-Object System.Diagnostics.ProcessStartInfo
    $pinfo.FileName = $ytdlpExe
    $pinfo.Arguments = $cmdArgs
    $pinfo.UseShellExecute = $false
    $pinfo.CreateNoWindow = $true
    $pinfo.WorkingDirectory = $PSScriptRoot
    $pinfo.EnvironmentVariables["PYTHONIOENCODING"] = "utf-8"
    $pinfo.EnvironmentVariables["PYTHONUTF8"] = "1"
    $pinfo.RedirectStandardOutput = $true
    $pinfo.RedirectStandardError = $true
    # 实测 Windows 下 PyInstaller 版 yt-dlp 管道输出跟随系统 ACP（中文环境为 GBK/CP936），必须用 Default 解码防止中文路径变乱码
    $pinfo.StandardOutputEncoding = [System.Text.Encoding]::Default
    $pinfo.StandardErrorEncoding = [System.Text.Encoding]::Default

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $pinfo

    try {
        [System.Console]::OutputEncoding = [System.Text.Encoding]::UTF8
        [System.Console]::InputEncoding = [System.Text.Encoding]::UTF8
    } catch {}

    $global:stdoutQueue = New-Object System.Collections.Generic.Queue[string]
    $global:stderrQueue = New-Object System.Collections.Generic.Queue[string]
    $global:MAX_LOG_LINES = 500

    $ActionOut = {
        $line = $EventArgs.Data
        if (-not [string]::IsNullOrEmpty($line)) {
            $global:stdoutQueue.Enqueue($line)
            if ($global:stdoutQueue.Count -gt $global:MAX_LOG_LINES) {
                [void]$global:stdoutQueue.Dequeue()
            }
            Parse-OutputLine -Line $line
        }
    }

    $ActionErr = {
        $line = $EventArgs.Data
        if (-not [string]::IsNullOrEmpty($line)) {
            $global:stderrQueue.Enqueue($line)
            if ($global:stderrQueue.Count -gt $global:MAX_LOG_LINES) {
                [void]$global:stderrQueue.Dequeue()
            }
            Parse-OutputLine -Line $line
        }
    }

    $outEvent = Register-ObjectEvent -InputObject $process -EventName 'OutputDataReceived' -Action $ActionOut
    $errEvent = Register-ObjectEvent -InputObject $process -EventName 'ErrorDataReceived' -Action $ActionErr

    $process.Start() | Out-Null
    $global:ytdlpPid = [int]$process.Id
    $process.BeginOutputReadLine()
    $process.BeginErrorReadLine()
    Write-TaskState

    $lastToastUpdate = (Get-Date).AddSeconds(-3)
    $lastStateWrite = (Get-Date).AddSeconds(-3)
    $lastPercent = -1.0
    $lastToastText = ""
    $lastStatusSent = $global:taskStatus
    $stopSentAt = $null
    $forceKilled = $false

    while (-not $process.HasExited) {
        Start-Sleep -Milliseconds 200
        $now = Get-Date

        # 检查停止控制文件并执行双阶段停录
        if (-not $global:stopRequested -and (Test-Path -LiteralPath $stopFilePath)) {
            $global:stopRequested = $true
            $global:stopReason = "user"
            try {
                $stopRaw = [System.IO.File]::ReadAllText($stopFilePath, [System.Text.Encoding]::UTF8)
                $stopObj = $stopRaw | ConvertFrom-Json
                if ($null -ne $stopObj -and -not [string]::IsNullOrWhiteSpace($stopObj.reason)) {
                    $global:stopReason = [string]$stopObj.reason
                }
            } catch {}
            $global:taskStatus = "stopping"
            $stopSentAt = $now
            Write-TaskState
            [void](Send-GracefulCtrlC -TargetPid $global:ytdlpPid)
        } elseif ($global:stopRequested -and -not $forceKilled -and $null -ne $stopSentAt) {
            if (($now - $stopSentAt).TotalSeconds -ge 8) {
                $forceKilled = $true
                try {
                    & taskkill.exe /T /F /PID $global:ytdlpPid 2>&1 | Out-Null
                } catch {}
            }
        }

        # 动态切换至直播不确定性进度条（适用于 .PAGE 等 auto 模式）
        if ($global:isLiveMode -and -not $toastLiveShown -and -not $global:stopRequested) {
            $toastLiveShown = $true
            $toastSeq = 0
            try {
                Send-NativeToast -Id $global:toastId -Texts @($strRecordingHint, $displayTitle) -Icon $iconPath -ProgressStatus "$strRecording 00:00:00" -ActionLabel $strActStopLive -ActionUri $stopActionUri -Indeterminate -Timestamp $global:startTime -Silent -SuppressPopup
            } catch {}
        }

        # 节流刷新 WinRT Toast
        if ($global:stopRequested) {
            # 停止态已发提示，避免被覆盖
        } elseif ($global:isLiveMode) {
            if (($now - $lastToastUpdate).TotalSeconds -ge 2) {
                $elSec = if ($global:elapsedFromStream -gt 0) { $global:elapsedFromStream } else { [int][math]::Max(0, ($now - $global:startTime).TotalSeconds) }
                $elStr = Format-ElapsedSec -Sec $elSec
                $statusParts = @()
                if ($global:taskStatus -eq "waiting") {
                    $statusParts += "$strWaiting ($elStr)"
                } else {
                    $statusParts += "$strRecording $elStr"
                    if (-not [string]::IsNullOrWhiteSpace($global:sizeText)) { $statusParts += $global:sizeText }
                    if (-not [string]::IsNullOrWhiteSpace($global:speedText)) { $statusParts += $global:speedText }
                }
                $newToastText = $statusParts -join " | "
                if ($newToastText -ne $lastToastText) {
                    $lastToastText = $newToastText
                    $lastToastUpdate = $now
                    $toastSeq++
                    try {
                        Update-NativeToastProgress -Id $global:toastId -Status $newToastText -Seq $toastSeq -StatusOnly
                    } catch {}
                }
            }
        } else {
            $p = $global:currentProgress
            if ($p -ge 0 -and $p -ne $lastPercent -and ($now - $lastToastUpdate).TotalSeconds -ge 1) {
                $lastPercent = $p
                $lastToastUpdate = $now
                $percent = [math]::Round($p / 100, 2)
                $toastSeq++
                try {
                    Update-NativeToastProgress -Id $global:toastId -Status "$strStatus $p%" -Percent $percent -Seq $toastSeq
                } catch {}
            }
        }

        # 节流回写任务状态文件
        if ($global:taskStatus -ne $lastStatusSent -or ($now - $lastStateWrite).TotalSeconds -ge 1.5) {
            $lastStatusSent = $global:taskStatus
            $lastStateWrite = $now
            Write-TaskState
        }
    }

    # 等待异步重定向输出流刷空，防止末尾信息与报错丢失
    $process.WaitForExit()
    Start-Sleep -Milliseconds 150
    $exitCode = $process.ExitCode

    Unregister-Event -SourceIdentifier $outEvent.Name -ErrorAction SilentlyContinue
    Unregister-Event -SourceIdentifier $errEvent.Name -ErrorAction SilentlyContinue
    Remove-Job -Id $outEvent.Id, $errEvent.Id -Force -ErrorAction SilentlyContinue
    $process.Dispose()

    $stdout = $global:stdoutQueue -join "`r`n"
    $stderr = $global:stderrQueue -join "`r`n"

    # 若主动停录，清理控制文件
    if (Test-Path -LiteralPath $stopFilePath) {
        Remove-Item -LiteralPath $stopFilePath -Force -ErrorAction SilentlyContinue
    }

    $finalFile = Resolve-FinalOutputFile `
        -FinalMerged $global:finalMergedFile `
        -DestFile $global:destFile `
        -ActualWrite $global:actualWriteFile `
        -DetectedMuxer $global:detectedMuxer `
        -TempDir $confPaths.tempDir `
        -HomeDir $confPaths.homeDir `
        -OutputStamp $outputStamp `
        -TaskStartTime $global:startTime `
        -IsLiveMode $global:isLiveMode `
        -WasStopped $global:stopRequested

    # 兜底：若直播录到 AV1/VP9 或被 --hls-use-mpegts 封装成 bin_data 无视频轨，无损切封装为 .mkv
    if ($global:isLiveMode -and -not [string]::IsNullOrWhiteSpace($finalFile)) {
        $finalFile = Repair-LiveAv1Vp9ToMkv -SourcePath $finalFile -DetectedCodec $global:detectedVideoCodec
    }

    $writeErrorLog = {
        param([string]$ReasonLabel)
        $logDir = Join-Path $PSScriptRoot "logs"
        if (-not (Test-Path -Path $logDir)) {
            New-Item -ItemType Directory -Path $logDir -Force -ErrorAction SilentlyContinue | Out-Null
        }
        $timestampStr = (Get-Date).ToString('yyyyMMdd_HHmmss')
        $errorLogPath = Join-Path $logDir "yt-dlp_error_${timestampStr}_$($global:toastId).log"

        $logContent = "=== yt-dlp 异常日志 [$((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))] ===`r`n"
        $logContent += "任务模式: $(if ($global:isLiveMode) { 'live' } else { $requestedMode }) | 结束说明: $ReasonLabel`r`n"
        $logContent += "执行命令: yt-dlp $cmdArgs`r`n"
        $logContent += "退出代码: $exitCode`r`n`r`n"
        $logContent += "--- 标准输出 (stdout) ---`r`n$stdout`r`n"
        $logContent += "--- 错误输出 (stderr) ---`r`n$stderr`r`n"

        try {
            $utf8Bom = New-Object System.Text.UTF8Encoding($true)
            [System.IO.File]::WriteAllText($errorLogPath, $logContent, $utf8Bom)
            $logFiles = Get-ChildItem -Path $logDir -Filter "yt-dlp_error_*.log" | Sort-Object LastWriteTime -Descending
            if ($logFiles.Count -gt 9) {
                $logFiles | Select-Object -Skip 9 | Remove-Item -Force -ErrorAction SilentlyContinue
            }
        } catch {}
    }

    if ($global:stopRequested) {
        if (-not $global:isLiveMode) {
            # 点播任务主动点击「停止下载」：不记错误日志，静默提示已停止
            $global:taskStatus = "stopped"
            Write-TaskState -FinalOutput $finalFile
            try {
                Send-NativeToast -Id $global:toastId -Texts @($strVodStopped, $displayTitle) -Icon $iconPath -ExpireHours 6
            } catch {}
        } elseif (-not [string]::IsNullOrWhiteSpace($finalFile)) {
            $global:taskStatus = "stopped"
            Write-TaskState -FinalOutput $finalFile
            try {
                Send-NativeToast -Id $global:toastId -Texts @($strStopped, $displayTitle) -Icon $iconPath -ExpireHours 6
            } catch {}
        } else {
            $global:taskStatus = "failed"
            Write-TaskState
            & $writeErrorLog "主动停录但未生成有效输出文件"
            try {
                Send-NativeToast -Id $global:toastId -Texts @($strLiveFail, $displayTitle) -Icon $iconPath -ExpireHours 6
            } catch {}
        }
    } elseif ($exitCode -eq 0) {
        $global:taskStatus = "completed"
        if (-not $global:isLiveMode) { $global:currentProgress = 100.0 }
        Write-TaskState -FinalOutput $finalFile
        try {
            $doneTitle = if ($global:isLiveMode) { $strLiveComplete } else { $strSuccess }
            Send-NativeToast -Id $global:toastId -Texts @($doneTitle, $displayTitle) -Icon $iconPath -ExpireHours 6
        } catch {}
    } else {
        $global:taskStatus = "failed"
        Write-TaskState -FinalOutput $finalFile
        & $writeErrorLog "非零退出"
        try {
            $failTitle = if ($global:isLiveMode) { $strLiveFail } else { $strFail }
            Send-NativeToast -Id $global:toastId -Texts @($failTitle, $displayTitle) -Icon $iconPath -ExpireHours 6
        } catch {}
    }
} catch {
    try {
        if (-not [string]::IsNullOrWhiteSpace($taskJsonPath)) {
            $errSnap = [ordered]@{
                taskId = if ($taskId) { $taskId } else { "mh_dl_00000000" }
                dedupKey = if ($dedupKey) { $dedupKey } else { "" }
                title = if ($displayTitle) { $displayTitle } else { "未命名媒体" }
                mode = if ($global:isLiveMode) { "live" } else { "auto" }
                status = "failed"
                workerPid = [int]$PID
                ytdlpPid = [int]$global:ytdlpPid
                startedAt = (Get-Date).ToString("o")
                updatedAt = (Get-Date).ToString("o")
                elapsedSec = 0
                progressPercent = -1
                sizeText = ""
                speedText = ""
                bitrateText = ""
                fragText = ""
                stopReason = "exception"
                outputFile = ""
            }
            Write-AtomicJson -TargetPath $taskJsonPath -Data $errSnap
        }
    } catch {}
}

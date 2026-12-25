# Server.ps1 v2.10 纯净无跨域 + 任务状态管理 + 原生 StopTask.exe + 缓存流式写盘、统一真实落盘 diskBytes 口径与通知合并刷盘握手 + 跨页卡片快照透传
# 兼容基线：Windows PowerShell 5.1 / UTF-8 with BOM

$port = 23333
$listener = New-Object System.Net.HttpListener
$listener.Prefixes.Add("http://127.0.0.1:$port/")

try {
    $listener.Start()
} catch {
    Write-Host "Server failed to start. Port might be in use." -ForegroundColor Red
    exit 1
}

$workerPath = Join-Path $PSScriptRoot "Worker.ps1"
$taskDir = Join-Path $PSScriptRoot "runtime\tasks"
$cacheRootDir = Join-Path $PSScriptRoot "runtime\cache"
if (-not (Test-Path -Path $taskDir)) {
    New-Item -ItemType Directory -Path $taskDir -Force -ErrorAction SilentlyContinue | Out-Null
}
if (-not (Test-Path -Path $cacheRootDir)) {
    New-Item -ItemType Directory -Path $cacheRootDir -Force -ErrorAction SilentlyContinue | Out-Null
}

$activeStatuses = @("starting", "waiting", "downloading", "recording", "stopping", "postprocess")
$dangerousArgs = @("--exec", "--postprocessor-args", "--config-location", "--cookies-from-browser", "--netrc", "--downloader", "--downloader-args")
$taskIdPattern = '^mh_(?:dl|live|cache)_[0-9a-f]{8}$'
$cacheIdPattern = '^mh_cache_[0-9a-f]{8}$'
$trackIdPattern = '^[va]_\d{1,3}$'
$MAX_CACHE_CHUNK_BYTES = 16777216 # 16MB 单块上限
$iconPath = Join-Path $PSScriptRoot "icon.png"
$toastAppId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
$script:CacheToastState = @{}

function Format-CacheSize {
    param([long]$Bytes)
    if ($Bytes -lt 1024) { return "$Bytes B" }
    if ($Bytes -lt 1048576) { return ("{0:0.0}KB" -f ($Bytes / 1024.0)) }
    if ($Bytes -lt 1073741824) { return ("{0:0.0}MB" -f ($Bytes / 1048576.0)) }
    return ("{0:0.00}GB" -f ($Bytes / 1073741824.0))
}

# 统计缓存目录内轨道文件的真实落盘总字节数（唯一真值，避免内存计数与 X-Reset 漂移）
function Get-CacheDirBytes {
    param([string]$CacheDir)
    if ([string]::IsNullOrWhiteSpace($CacheDir) -or -not (Test-Path -LiteralPath $CacheDir)) { return [long]0 }
    $sum = [long]0
    try {
        $files = Get-ChildItem -LiteralPath $CacheDir -File -ErrorAction SilentlyContinue
        foreach ($f in $files) {
            $ext = $f.Extension.ToLower()
            if ($ext -eq ".json" -or $ext -eq ".req" -or $ext -eq ".ready") { continue }
            $sum += [long]$f.Length
        }
    } catch {}
    return $sum
}

function Sync-CacheToastBytes {
    param(
        [string]$CacheId,
        [long]$DiskBytes,
        [switch]$Force
    )
    if (-not $script:CacheToastState.ContainsKey($CacheId)) {
        $script:CacheToastState[$CacheId] = @{ bytes = [long]-1; seq = 0; lastAt = [datetime]::MinValue }
    }
    $ts = $script:CacheToastState[$CacheId]
    $nowToast = Get-Date
    if ($Force -or ($DiskBytes -ne [long]$ts.bytes -and ($nowToast - $ts.lastAt).TotalSeconds -ge 1.5)) {
        $ts.bytes = $DiskBytes
        $ts.lastAt = $nowToast
        $ts.seq = [int]$ts.seq + 1
        $sizeStr = Format-CacheSize -Bytes $DiskBytes
        Update-CacheToastStatus -CacheId $CacheId -Status "已捕获 $sizeStr" -Seq $ts.seq
    }
}

# 发送缓存捕捉 Win11 通知（带「保存合并」原生协议按钮，与 Worker.ps1 共用 Tag/Group 实现原地替换）
function Send-CacheToast {
    param(
        [string]$CacheId,
        [string]$Title,
        [string]$ProgressStatus
    )
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null

        $statusText = [System.Security.SecurityElement]::Escape("开始缓存捕捉（点 ∨ 保存合并）")
        $titleText = [System.Security.SecurityElement]::Escape($Title)
        $actionLabel = [System.Security.SecurityElement]::Escape("保存合并")
        $actionUri = [System.Security.SecurityElement]::Escape("mediahunter://cache_merge?cacheId=$CacheId")
        $isoTime = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")

        $xmlString = "<toast displayTimestamp=`"$isoTime`"><visual><binding template=`"ToastGeneric`">"
        $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"false`">$statusText</text>"
        $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"true`">$titleText</text>"
        if ([System.IO.File]::Exists($iconPath)) {
            $safeIcon = [System.Security.SecurityElement]::Escape("file:///" + $iconPath.Replace('\', '/'))
            $xmlString += "<image placement=`"appLogoOverride`" src=`"$safeIcon`" />"
        }
        $xmlString += "<progress status=`"{progressStatus}`" value=`"indeterminate`" />"
        $xmlString += "</binding></visual>"
        $xmlString += "<actions><action content=`"$actionLabel`" arguments=`"$actionUri`" activationType=`"protocol`" /></actions>"
        $xmlString += "<audio silent=`"true`"/></toast>"

        $xmlDoc = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xmlDoc.LoadXml($xmlString)

        $toast = [Windows.UI.Notifications.ToastNotification]::new($xmlDoc)
        $toastData = [Windows.UI.Notifications.NotificationData]::new()
        $dictType = [System.Collections.Generic.IDictionary[string, string]]
        $indexer = $dictType.GetProperty("Item")
        $indexer.SetValue($toastData.Values, $ProgressStatus, [object[]]@("progressStatus"))
        $toastData.SequenceNumber = [uint32]0
        $toast.Data = $toastData
        $toast.Tag = $CacheId.Substring(0, [math]::Min($CacheId.Length, 64))
        $toast.Group = "MediaHunter"
        # 与点播/直播通知对齐：静默挂入 Win11 右侧通知中心（不弹右下角横幅），保留进度与「保存合并」按钮
        $toast.SuppressPopup = $true

        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($toastAppId)
        $notifier.Show($toast)
    } catch {}
}

function Update-CacheToastStatus {
    param(
        [string]$CacheId,
        [string]$Status,
        [int]$Seq
    )
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $data = [Windows.UI.Notifications.NotificationData]::new()
        $dictType = [System.Collections.Generic.IDictionary[string, string]]
        $indexer = $dictType.GetProperty("Item")
        $indexer.SetValue($data.Values, $Status, [object[]]@("progressStatus"))
        $data.SequenceNumber = [uint32]([math]::Max(1, $Seq))
        $safeTag = $CacheId.Substring(0, [math]::Min($CacheId.Length, 64))
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($toastAppId)
        [void]$notifier.Update($data, $safeTag, "MediaHunter")
    } catch {}
}

function Remove-CacheToast {
    param([string]$CacheId)
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        $safeTag = $CacheId.Substring(0, [math]::Min($CacheId.Length, 64))
        [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($safeTag, "MediaHunter", $toastAppId)
    } catch {}
}

# 发送轻量通用 Win11 通知（用于后台捕捉失败等状态提示）
function Send-SimpleToast {
    param(
        [string]$Title,
        [string]$Body
    )
    try {
        [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
        [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime] | Out-Null
        $safeTitle = [System.Security.SecurityElement]::Escape($Title)
        $safeBody = [System.Security.SecurityElement]::Escape($Body)
        $xmlString = "<toast><visual><binding template=`"ToastGeneric`">"
        $xmlString += "<text hint-maxLines=`"1`" hint-wrap=`"false`">$safeTitle</text>"
        if (-not [string]::IsNullOrWhiteSpace($safeBody)) {
            $xmlString += "<text hint-maxLines=`"2`" hint-wrap=`"true`">$safeBody</text>"
        }
        if ([System.IO.File]::Exists($iconPath)) {
            $safeIcon = [System.Security.SecurityElement]::Escape("file:///" + $iconPath.Replace('\', '/'))
            $xmlString += "<image placement=`"appLogoOverride`" src=`"$safeIcon`" />"
        }
        $xmlString += "</binding></visual></toast>"
        $xmlDoc = New-Object Windows.Data.Xml.Dom.XmlDocument
        $xmlDoc.LoadXml($xmlString)
        $toast = [Windows.UI.Notifications.ToastNotification]::new($xmlDoc)
        $toast.Tag = "mh_msg_" + ([guid]::NewGuid().ToString("N").Substring(0, 8))
        $toast.Group = "MediaHunter"
        $toast.ExpirationTime = [System.DateTimeOffset]::Now.AddHours(6)
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($toastAppId)
        $notifier.Show($toast)
    } catch {}
}

# 清理超过 6 小时未更新的过期孤儿缓存目录，防止页面崩溃后残留占盘
function Clear-ExpiredCacheDirs {
    if (-not (Test-Path -LiteralPath $cacheRootDir)) { return }
    try {
        $expireBefore = (Get-Date).AddHours(-6)
        $dirs = Get-ChildItem -LiteralPath $cacheRootDir -Directory -ErrorAction SilentlyContinue
        foreach ($d in $dirs) {
            if ($d.Name -match $cacheIdPattern -and $d.LastWriteTime -lt $expireBefore) {
                Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {}
}

# 生成缓存轨道对应磁盘路径（仅放行白名单扩展名）
function Resolve-CacheTrackFile {
    param(
        [string]$CacheDir,
        [string]$TrackId,
        [string]$Ext
    )
    $safeExt = if ($Ext -match '^(?:mp4|m4a|webm|mkv|ts|flv|aac|ogg)$') { $Ext } else { "mp4" }
    return Join-Path $CacheDir "${TrackId}.${safeExt}"
}

function Send-JsonResponse {
    param(
        [System.Net.HttpListenerResponse]$Response,
        [int]$StatusCode,
        [string]$JsonBody
    )
    $buffer = [System.Text.Encoding]::UTF8.GetBytes($JsonBody)
    $Response.StatusCode = $StatusCode
    $Response.ContentType = "application/json; charset=utf-8"
    $Response.ContentLength64 = $buffer.Length
    $Response.OutputStream.Write($buffer, 0, $buffer.Length)
}

function Write-AtomicJson {
    param(
        [string]$TargetPath,
        [object]$Data
    )
    $jsonText = $Data | ConvertTo-Json -Depth 6 -Compress
    $tmpPath = "$TargetPath.tmp.$PID.$([guid]::NewGuid().ToString('N').Substring(0,6))"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tmpPath, $jsonText, $utf8NoBom)
    Move-Item -Path $tmpPath -Destination $TargetPath -Force
}

function Test-ProcessAlive {
    param([int]$ProcessId)
    if ($ProcessId -le 0) { return $false }
    try {
        $p = Get-Process -Id $ProcessId -ErrorAction Stop
        return ($null -ne $p -and -not $p.HasExited)
    } catch {
        return $false
    }
}

function Get-TaskSnapshots {
    if (-not (Test-Path -Path $taskDir)) {
        return ,@()
    }

    $now = Get-Date
    $items = New-Object System.Collections.ArrayList
    $files = Get-ChildItem -Path $taskDir -Filter "*.json" -File -ErrorAction SilentlyContinue

    foreach ($file in $files) {
        try {
            $raw = [System.IO.File]::ReadAllText($file.FullName, [System.Text.Encoding]::UTF8)
            if ([string]::IsNullOrWhiteSpace($raw)) { continue }
            $snap = $raw | ConvertFrom-Json
            if ($null -eq $snap -or [string]::IsNullOrWhiteSpace($snap.taskId)) { continue }
            if ($snap.taskId -notmatch $taskIdPattern) { continue }

            $isActive = ($activeStatuses -contains $snap.status)
            $startedAt = $now
            $updatedAt = $now
            try { $startedAt = [datetime]::Parse($snap.startedAt) } catch {}
            try { $updatedAt = [datetime]::Parse($snap.updatedAt) } catch {}

            # 僵尸任务自愈：Worker 启动超过 8 秒且进程已退出时修正为失败
            if ($isActive) {
                $wpid = 0
                try { $wpid = [int]$snap.workerPid } catch {}
                $ageSec = ($now - $startedAt).TotalSeconds
                if (($wpid -gt 0 -and -not (Test-ProcessAlive -ProcessId $wpid)) -or ($wpid -le 0 -and $ageSec -gt 15)) {
                    $snap.status = "failed"
                    $snap.stopReason = "process_exited"
                    $snap.updatedAt = $now.ToString("o")
                    $isActive = $false
                    try { Write-AtomicJson -TargetPath $file.FullName -Data $snap } catch {}
                    $stopFile = Join-Path $taskDir "$($snap.taskId).stop"
                    if (Test-Path -Path $stopFile) { Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue }
                }
            }

            # 终态任务保留 5 分钟供前端查看，超时后自动清理
            if (-not $isActive -and ($now - $updatedAt).TotalSeconds -gt 300) {
                Remove-Item -Path $file.FullName -Force -ErrorAction SilentlyContinue
                $stopFile = Join-Path $taskDir "$($snap.taskId).stop"
                if (Test-Path -Path $stopFile) { Remove-Item -Path $stopFile -Force -ErrorAction SilentlyContinue }
                continue
            }

            # 活跃直播实时补充已耗时，避免心跳间隙画面停顿
            $elapsed = 0
            try { $elapsed = [int]$snap.elapsedSec } catch {}
            if ($isActive -and $snap.mode -eq "live" -and $elapsed -le 0) {
                $elapsed = [int][math]::Max(0, ($now - $startedAt).TotalSeconds)
            }

            $isLiveVal = $false
            if ($null -ne $snap.isLive) { try { $isLiveVal = [bool]$snap.isLive } catch {} }
            $durVal = 0.0
            if ($null -ne $snap.duration) { try { $durVal = [double]$snap.duration } catch {} }
            $hasAudioPairVal = $false
            if ($null -ne $snap.hasAudioPair) { try { $hasAudioPairVal = [bool]$snap.hasAudioPair } catch {} }

            $sortRank = if ($isActive) { 0 } else { 1 }
            [void]$items.Add([pscustomobject]@{
                taskId = [string]$snap.taskId
                dedupKey = [string]$snap.dedupKey
                pageKey = [string]$snap.pageKey
                title = [string]$snap.title
                mode = [string]$snap.mode
                ext = [string]$snap.ext
                resolution = [string]$snap.resolution
                duration = $durVal
                isLive = $isLiveVal
                hasAudioPair = $hasAudioPairVal
                status = [string]$snap.status
                workerPid = [int]$snap.workerPid
                ytdlpPid = [int]$snap.ytdlpPid
                startedAt = [string]$snap.startedAt
                updatedAt = [string]$snap.updatedAt
                elapsedSec = $elapsed
                progressPercent = [double]$snap.progressPercent
                sizeText = [string]$snap.sizeText
                speedText = [string]$snap.speedText
                bitrateText = [string]$snap.bitrateText
                fragText = [string]$snap.fragText
                stopReason = [string]$snap.stopReason
                outputFile = [string]$snap.outputFile
                _sortRank = $sortRank
                _startedTicks = $startedAt.Ticks
            })
        } catch {}
    }

    $sorted = @($items | Sort-Object -Property _sortRank, @{ Expression = { $_._startedTicks }; Descending = $true })
    $cleanList = New-Object System.Collections.ArrayList
    foreach ($it in $sorted) {
        [void]$cleanList.Add([ordered]@{
            taskId = $it.taskId
            dedupKey = $it.dedupKey
            pageKey = $it.pageKey
            title = $it.title
            mode = $it.mode
            ext = $it.ext
            resolution = $it.resolution
            duration = $it.duration
            isLive = $it.isLive
            hasAudioPair = $it.hasAudioPair
            status = $it.status
            workerPid = $it.workerPid
            ytdlpPid = $it.ytdlpPid
            startedAt = $it.startedAt
            updatedAt = $it.updatedAt
            elapsedSec = $it.elapsedSec
            progressPercent = $it.progressPercent
            sizeText = $it.sizeText
            speedText = $it.speedText
            bitrateText = $it.bitrateText
            fragText = $it.fragText
            stopReason = $it.stopReason
            outputFile = $it.outputFile
        })
    }
    return ,$cleanList.ToArray()
}

# 自动编译原生 winexe 协议处理器 StopTask.exe 并注册 HKCU:\Software\Classes\mediahunter
# 实测 Win11 通知中心调用的 WinRT Launcher.LaunchUriAsync 会静默拒绝 wscript.exe/powershell.exe，必须使用原生 .exe
function Register-MediaHunterProtocol {
    try {
        $stopCs = Join-Path $PSScriptRoot "StopTask.cs"
        $stopExe = Join-Path $PSScriptRoot "StopTask.exe"

        $needBuild = $false
        if ((Test-Path -LiteralPath $stopCs) -and -not (Test-Path -LiteralPath $stopExe)) {
            $needBuild = $true
        } elseif ((Test-Path -LiteralPath $stopCs) -and (Test-Path -LiteralPath $stopExe)) {
            $csTime = (Get-Item -LiteralPath $stopCs).LastWriteTimeUtc
            $exeTime = (Get-Item -LiteralPath $stopExe).LastWriteTimeUtc
            if ($csTime -gt $exeTime) { $needBuild = $true }
        }

        if ($needBuild) {
            $cscCandidates = @(
                (Join-Path $env:SystemRoot "Microsoft.NET\Framework64\v4.0.30319\csc.exe"),
                (Join-Path $env:SystemRoot "Microsoft.NET\Framework\v4.0.30319\csc.exe")
            )
            $cscPath = ""
            foreach ($cand in $cscCandidates) {
                if (Test-Path -LiteralPath $cand) {
                    $cscPath = $cand
                    break
                }
            }
            if (-not [string]::IsNullOrEmpty($cscPath)) {
                & $cscPath /nologo /target:winexe /optimize+ "/out:$stopExe" $stopCs | Out-Null
            }
        }

        if (-not (Test-Path -LiteralPath $stopExe)) { return }

        $regRoot = "HKCU:\Software\Classes\mediahunter"
        $cmdKey = "$regRoot\shell\open\command"
        $cmdValue = "`"$stopExe`" `"%1`""

        if (-not (Test-Path -Path $regRoot)) {
            New-Item -Path $regRoot -Force | Out-Null
        }
        Set-ItemProperty -Path $regRoot -Name "(default)" -Value "URL:MediaHunter Protocol" -ErrorAction Stop
        Set-ItemProperty -Path $regRoot -Name "URL Protocol" -Value "" -ErrorAction Stop

        if (-not (Test-Path -Path $cmdKey)) {
            New-Item -Path $cmdKey -Force | Out-Null
        }
        Set-ItemProperty -Path $cmdKey -Name "(default)" -Value $cmdValue -ErrorAction Stop
    } catch {}
}

Register-MediaHunterProtocol
Clear-ExpiredCacheDirs

Write-Host "MediaHunter Server v2.10 is listening on port $port..." -ForegroundColor Green

while ($listener.IsListening) {
    try {
        $context = $listener.GetContext()
        $request = $context.Request
        $response = $context.Response

        # 仅放行 POST 请求，对 OPTIONS 预检与 GET 探测直接返回 405
        if ($request.HttpMethod -ne 'POST') {
            $response.StatusCode = 405
            $response.Close()
            continue
        }

        try {
            $path = $request.Url.AbsolutePath.TrimEnd('/')
            if ([string]::IsNullOrEmpty($path)) { $path = "/" }

            # 二进制缓存分片直写路由：必须绕开 UTF-8 StreamReader，直接从 Socket 流式拷贝到磁盘
            if ($path -eq "/cache/chunk") {
                $cacheId = if ($request.Headers["X-Cache-Id"]) { $request.Headers["X-Cache-Id"].Trim() } else { "" }
                $trackId = if ($request.Headers["X-Track-Id"]) { $request.Headers["X-Track-Id"].Trim() } else { "" }
                $rawExt = if ($request.Headers["X-Track-Ext"]) { $request.Headers["X-Track-Ext"].Trim().ToLower() } else { "mp4" }
                $resetFlag = if ($request.Headers["X-Reset"]) { $request.Headers["X-Reset"].Trim() } else { "0" }

                if ($cacheId -notmatch $cacheIdPattern -or $trackId -notmatch $trackIdPattern) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"invalid cacheId or trackId"}'
                    $response.Close()
                    continue
                }
                if ($request.ContentLength64 -gt $MAX_CACHE_CHUNK_BYTES) {
                    Send-JsonResponse -Response $response -StatusCode 413 -JsonBody '{"status":"error","message":"chunk too large"}'
                    $response.Close()
                    continue
                }

                $targetCacheDir = Join-Path $cacheRootDir $cacheId
                $metaPath = Join-Path $targetCacheDir "meta.json"
                if (-not (Test-Path -LiteralPath $metaPath)) {
                    Send-JsonResponse -Response $response -StatusCode 404 -JsonBody '{"status":"error","message":"cache session not found"}'
                    $response.Close()
                    continue
                }

                $safeExt = if ($rawExt -match '^(?:mp4|m4a|webm|mkv|ts|flv|aac|ogg)$') { $rawExt } else { "mp4" }
                $trackFile = Resolve-CacheTrackFile -CacheDir $targetCacheDir -TrackId $trackId -Ext $safeExt

                $fileMode = if ($resetFlag -eq "1") { [System.IO.FileMode]::Create } else { [System.IO.FileMode]::Append }
                $totalWritten = [long]0
                $tooLarge = $false
                $fs = $null
                try {
                    $fs = New-Object System.IO.FileStream($trackFile, $fileMode, [System.IO.FileAccess]::Write, [System.IO.FileShare]::Read)
                    $buf = New-Object byte[] 65536
                    while ($true) {
                        $read = $request.InputStream.Read($buf, 0, $buf.Length)
                        if ($read -le 0) { break }
                        $totalWritten += $read
                        if ($totalWritten -gt $MAX_CACHE_CHUNK_BYTES) {
                            $tooLarge = $true
                            break
                        }
                        $fs.Write($buf, 0, $read)
                    }
                    $fs.Flush()
                } finally {
                    if ($null -ne $fs) { $fs.Dispose() }
                }

                if ($tooLarge) {
                    Send-JsonResponse -Response $response -StatusCode 413 -JsonBody '{"status":"error","message":"chunk exceeded 16MB"}'
                    $response.Close()
                    continue
                }

                # 刷新目录时间戳，按真实落盘总字节数更新 Win11 通知（一并根治 X-Reset: 1 只加不减）
                try { (Get-Item -LiteralPath $targetCacheDir).LastWriteTime = Get-Date } catch {}
                $diskBytes = Get-CacheDirBytes -CacheDir $targetCacheDir
                if ($resetFlag -eq "1") {
                    Sync-CacheToastBytes -CacheId $cacheId -DiskBytes $diskBytes -Force
                } else {
                    Sync-CacheToastBytes -CacheId $cacheId -DiskBytes $diskBytes
                }

                $mergeRequested = Test-Path -LiteralPath (Join-Path $targetCacheDir "merge.req")
                $okChunk = (@{ status = "ok"; writtenBytes = $totalWritten; diskBytes = [long]$diskBytes; mergeRequested = [bool]$mergeRequested } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $okChunk
                $response.Close()
                continue
            }

            $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
            $rawBody = $reader.ReadToEnd()
            $reader.Close()

            if ($path -eq "/" -or $path -eq "/start") {
                if ([string]::IsNullOrWhiteSpace($rawBody)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"empty body"}'
                    $response.Close()
                    continue
                }

                $reqObj = $rawBody | ConvertFrom-Json
                if ($null -eq $reqObj -or [string]::IsNullOrWhiteSpace($reqObj.cmdArgs)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"missing cmdArgs"}'
                    $response.Close()
                    continue
                }

                # 预检危险参数，与 Worker.ps1 形成双重防线
                $blocked = $false
                foreach ($badArg in $dangerousArgs) {
                    if ($reqObj.cmdArgs -match "(?i)(?:^|\s)$badArg(?:\b|=)") {
                        $blocked = $true
                        break
                    }
                }
                if ($blocked) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"forbidden argument"}'
                    $response.Close()
                    continue
                }

                $mode = "auto"
                if ($null -ne $reqObj.mode) {
                    $m = ([string]$reqObj.mode).Trim().ToLower()
                    if ($m -eq "live" -or $m -eq "vod" -or $m -eq "auto") {
                        $mode = $m
                    }
                }

                $dedupKey = ""
                if ($null -ne $reqObj.dedupKey) {
                    $dedupKey = ([string]$reqObj.dedupKey).Trim()
                }

                # 接收可选的跨标签页卡片恢复快照字段（旧客户端不传时保持默认值）
                $pageKey = ""
                if ($null -ne $reqObj.pageKey) {
                    $pk = ([string]$reqObj.pageKey).Trim()
                    if ($pk.Length -gt 512) { $pk = $pk.Substring(0, 512) }
                    $pageKey = $pk
                }
                $metaExt = ""
                if ($null -ne $reqObj.ext) {
                    $candExt = ([string]$reqObj.ext).Trim().ToLower()
                    if ($candExt -match '^[a-z0-9]{1,12}$') { $metaExt = $candExt }
                }
                $metaResolution = ""
                if ($null -ne $reqObj.resolution) {
                    $candRes = ([string]$reqObj.resolution).Trim()
                    if ($candRes.Length -gt 32) { $candRes = $candRes.Substring(0, 32) }
                    $metaResolution = $candRes
                }
                $metaDuration = 0.0
                if ($null -ne $reqObj.duration) {
                    try {
                        $candDur = [double]$reqObj.duration
                        if (-not [double]::IsNaN($candDur) -and -not [double]::IsInfinity($candDur) -and $candDur -gt 0) {
                            $metaDuration = $candDur
                        }
                    } catch {}
                }
                $metaIsLive = ($mode -eq "live")
                if ($null -ne $reqObj.isLive) {
                    try { $metaIsLive = ([bool]$reqObj.isLive) -or ($mode -eq "live") } catch {}
                }
                $metaHasAudioPair = $false
                if ($null -ne $reqObj.hasAudioPair) {
                    try { $metaHasAudioPair = [bool]$reqObj.hasAudioPair } catch {}
                }

                # 重复录制/下载拦截（仅对同 dedupKey 的活跃任务拦截）
                $dupHandled = $false
                if (-not [string]::IsNullOrWhiteSpace($dedupKey)) {
                    $existing = Get-TaskSnapshots
                    foreach ($t in $existing) {
                        if ($t.dedupKey -eq $dedupKey -and ($activeStatuses -contains $t.status)) {
                            $dupJson = (@{ status = "duplicate"; taskId = $t.taskId; message = "task already running" } | ConvertTo-Json -Compress)
                            Send-JsonResponse -Response $response -StatusCode 409 -JsonBody $dupJson
                            $response.Close()
                            $dupHandled = $true
                            break
                        }
                    }
                    if ($dupHandled) {
                        $dupHandled = $false
                        continue
                    }
                }

                $prefix = if ($mode -eq "live") { "mh_live_" } else { "mh_dl_" }
                $taskId = $prefix + ([guid]::NewGuid().ToString("N").Substring(0, 8))
                $title = if ([string]::IsNullOrWhiteSpace($reqObj.title)) { "未命名媒体" } else { [string]$reqObj.title }
                $nowIso = (Get-Date).ToString("o")

                if (-not (Test-Path -Path $taskDir)) {
                    New-Item -ItemType Directory -Path $taskDir -Force -ErrorAction SilentlyContinue | Out-Null
                }

                $taskJsonPath = Join-Path $taskDir "$taskId.json"
                $initSnap = [ordered]@{
                    taskId = $taskId
                    dedupKey = $dedupKey
                    pageKey = $pageKey
                    title = $title
                    mode = $mode
                    ext = $metaExt
                    resolution = $metaResolution
                    duration = $metaDuration
                    isLive = $metaIsLive
                    hasAudioPair = $metaHasAudioPair
                    status = "starting"
                    workerPid = 0
                    ytdlpPid = 0
                    startedAt = $nowIso
                    updatedAt = $nowIso
                    elapsedSec = 0
                    progressPercent = -1
                    sizeText = ""
                    speedText = ""
                    bitrateText = ""
                    fragText = ""
                    stopReason = ""
                    outputFile = ""
                }
                Write-AtomicJson -TargetPath $taskJsonPath -Data $initSnap

                $audioUrl = ""
                if ($null -ne $reqObj.audioUrl) {
                    $candAudio = ([string]$reqObj.audioUrl).Trim()
                    if (-not [string]::IsNullOrWhiteSpace($candAudio)) {
                        # 仅放行不含控制字符、换行或引号的 HTTP(S) 音轨直链，防止参数注入
                        if ($candAudio -match '^https?://[^\x00-\x1f\s"]+$') {
                            $audioUrl = $candAudio
                        } else {
                            Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"invalid audioUrl"}'
                            $response.Close()
                            continue
                        }
                    }
                }

                $workerPayloadObj = [ordered]@{
                    taskId = $taskId
                    dedupKey = $dedupKey
                    pageKey = $pageKey
                    title = $title
                    cmdArgs = [string]$reqObj.cmdArgs
                    mode = $mode
                    ext = $metaExt
                    resolution = $metaResolution
                    duration = $metaDuration
                    isLive = $metaIsLive
                    hasAudioPair = $metaHasAudioPair
                    audioUrl = $audioUrl
                }
                $workerPayloadJson = $workerPayloadObj | ConvertTo-Json -Compress
                $base64Payload = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($workerPayloadJson))

                $argumentList = @(
                    "-NoProfile",
                    "-ExecutionPolicy", "Bypass",
                    "-WindowStyle", "Hidden",
                    "-File", $workerPath,
                    $base64Payload
                )

                $workerProc = Start-Process powershell.exe -ArgumentList $argumentList -WindowStyle Hidden -PassThru
                if ($null -ne $workerProc) {
                    $initSnap.workerPid = [int]$workerProc.Id
                    try { Write-AtomicJson -TargetPath $taskJsonPath -Data $initSnap } catch {}
                }

                $okJson = (@{ status = "ok"; taskId = $taskId; mode = $mode } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $okJson
            } elseif ($path -eq "/tasks") {
                $tasks = Get-TaskSnapshots
                $parts = New-Object System.Collections.ArrayList
                foreach ($t in $tasks) {
                    [void]$parts.Add(($t | ConvertTo-Json -Depth 4 -Compress))
                }
                $jsonBody = '{"status":"ok","tasks":[' + ($parts -join ',') + ']}'
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $jsonBody
            } elseif ($path -eq "/stop") {
                if ([string]::IsNullOrWhiteSpace($rawBody)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"empty body"}'
                    $response.Close()
                    continue
                }
                $stopReq = $rawBody | ConvertFrom-Json
                $targetId = if ($null -ne $stopReq.taskId) { ([string]$stopReq.taskId).Trim() } else { "" }
                if ($targetId -notmatch $taskIdPattern) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"invalid taskId"}'
                    $response.Close()
                    continue
                }

                $taskJsonPath = Join-Path $taskDir "$targetId.json"
                if (-not (Test-Path -Path $taskJsonPath)) {
                    Send-JsonResponse -Response $response -StatusCode 404 -JsonBody '{"status":"error","message":"task not found"}'
                    $response.Close()
                    continue
                }

                $rawSnap = [System.IO.File]::ReadAllText($taskJsonPath, [System.Text.Encoding]::UTF8)
                $snap = $rawSnap | ConvertFrom-Json
                if ($null -eq $snap -or -not ($activeStatuses -contains $snap.status)) {
                    Send-JsonResponse -Response $response -StatusCode 404 -JsonBody '{"status":"error","message":"task already finished"}'
                    $response.Close()
                    continue
                }

                $reason = "user"
                if ($null -ne $stopReq.reason -and ([string]$stopReq.reason) -eq "timeout") {
                    $reason = "timeout"
                }

                $stopPath = Join-Path $taskDir "$targetId.stop"
                $stopPayload = @{ reason = $reason; ts = (Get-Date).ToString("o") }
                Write-AtomicJson -TargetPath $stopPath -Data $stopPayload

                $resJson = (@{ status = "stopping"; taskId = $targetId } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $resJson
            } elseif ($path -eq "/cache/open") {
                Clear-ExpiredCacheDirs
                $reqObj = if (-not [string]::IsNullOrWhiteSpace($rawBody)) { $rawBody | ConvertFrom-Json } else { $null }
                $title = if ($null -ne $reqObj -and -not [string]::IsNullOrWhiteSpace($reqObj.title)) { [string]$reqObj.title } else { "未命名缓存视频" }
                $cacheId = "mh_cache_" + ([guid]::NewGuid().ToString("N").Substring(0, 8))
                $targetCacheDir = Join-Path $cacheRootDir $cacheId
                New-Item -ItemType Directory -Path $targetCacheDir -Force -ErrorAction Stop | Out-Null

                $metaObj = [ordered]@{
                    cacheId = $cacheId
                    title = $title
                    createdAt = (Get-Date).ToString("o")
                }
                Write-AtomicJson -TargetPath (Join-Path $targetCacheDir "meta.json") -Data $metaObj
                $script:CacheToastState[$cacheId] = @{ bytes = [long]0; seq = 0; lastAt = (Get-Date) }
                Send-CacheToast -CacheId $cacheId -Title $title -ProgressStatus "已捕获 0 B"

                $resJson = (@{ status = "ok"; cacheId = $cacheId } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $resJson
            } elseif ($path -eq "/cache/poll") {
                $pollObj = if (-not [string]::IsNullOrWhiteSpace($rawBody)) { $rawBody | ConvertFrom-Json } else { $null }
                $cacheId = if ($null -ne $pollObj -and $null -ne $pollObj.cacheId) { ([string]$pollObj.cacheId).Trim() } else { "" }
                if ($cacheId -notmatch $cacheIdPattern) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"invalid cacheId"}'
                    $response.Close()
                    continue
                }
                $targetCacheDir = Join-Path $cacheRootDir $cacheId
                $exists = Test-Path -LiteralPath $targetCacheDir
                $mergeReq = if ($exists) { Test-Path -LiteralPath (Join-Path $targetCacheDir "merge.req") } else { $false }
                $diskBytes = if ($exists) { Get-CacheDirBytes -CacheDir $targetCacheDir } else { [long]0 }
                if ($exists -and -not $mergeReq) {
                    Sync-CacheToastBytes -CacheId $cacheId -DiskBytes $diskBytes
                }
                $pollRes = (@{ status = "ok"; exists = [bool]$exists; diskBytes = [long]$diskBytes; mergeRequested = [bool]$mergeReq } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $pollRes
            } elseif ($path -eq "/cache/finish") {
                if ([string]::IsNullOrWhiteSpace($rawBody)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"empty body"}'
                    $response.Close()
                    continue
                }
                $finReq = $rawBody | ConvertFrom-Json
                $cacheId = if ($null -ne $finReq.cacheId) { ([string]$finReq.cacheId).Trim() } else { "" }
                $action = if ($null -ne $finReq.action) { ([string]$finReq.action).Trim().ToLower() } else { "" }
                if ($cacheId -notmatch $cacheIdPattern -or ($action -ne "merge" -and $action -ne "discard")) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"invalid cache finish params"}'
                    $response.Close()
                    continue
                }

                $targetCacheDir = Join-Path $cacheRootDir $cacheId
                $taskJsonPath = Join-Path $taskDir "$cacheId.json"
                if ($action -eq "discard") {
                    # 已进入合并流程或已合并完成时跳过清理，防止关页误删缓存目录与结果通知
                    if (Test-Path -LiteralPath $taskJsonPath) {
                        Send-JsonResponse -Response $response -StatusCode 200 -JsonBody '{"status":"ok","action":"discard","skipped":true}'
                        $response.Close()
                        continue
                    }
                    if (Test-Path -LiteralPath $targetCacheDir) {
                        Remove-Item -LiteralPath $targetCacheDir -Recurse -Force -ErrorAction SilentlyContinue
                    }
                    if ($script:CacheToastState.ContainsKey($cacheId)) { $script:CacheToastState.Remove($cacheId) }
                    Remove-CacheToast -CacheId $cacheId
                    Send-JsonResponse -Response $response -StatusCode 200 -JsonBody '{"status":"ok","action":"discard"}'
                    $response.Close()
                    continue
                }

                $videoTrackId = if ($null -ne $finReq.videoTrackId) { ([string]$finReq.videoTrackId).Trim() } else { "" }
                $audioTrackId = if ($null -ne $finReq.audioTrackId) { ([string]$finReq.audioTrackId).Trim() } else { "" }
                if (-not [string]::IsNullOrWhiteSpace($videoTrackId) -and $videoTrackId -notmatch $trackIdPattern) { $videoTrackId = "" }
                if (-not [string]::IsNullOrWhiteSpace($audioTrackId) -and $audioTrackId -notmatch $trackIdPattern) { $audioTrackId = "" }
                $isFromToast = ([string]::IsNullOrWhiteSpace($videoTrackId) -and [string]::IsNullOrWhiteSpace($audioTrackId))

                # 防重：若已由通知中心或网页提交合并任务；若是前端收到 merge.req 刷完尾块后回调，则写入 merge.ready 放行 Worker
                if (Test-Path -LiteralPath $taskJsonPath) {
                    if (-not $isFromToast -and (Test-Path -LiteralPath $targetCacheDir) -and (Test-Path -LiteralPath (Join-Path $targetCacheDir "merge.req"))) {
                        $readyObj = [ordered]@{
                            videoTrackId = $videoTrackId
                            audioTrackId = $audioTrackId
                            title = if (-not [string]::IsNullOrWhiteSpace($finReq.title)) { [string]$finReq.title } else { "" }
                            ts = (Get-Date).ToString("o")
                        }
                        Write-AtomicJson -TargetPath (Join-Path $targetCacheDir "merge.ready") -Data $readyObj
                    }
                    $okDup = (@{ status = "ok"; taskId = $cacheId; action = "merge"; duplicate = $true } | ConvertTo-Json -Compress)
                    Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $okDup
                    $response.Close()
                    continue
                }

                if (-not (Test-Path -LiteralPath $targetCacheDir)) {
                    Send-JsonResponse -Response $response -StatusCode 404 -JsonBody '{"status":"error","message":"cache session not found"}'
                    $response.Close()
                    continue
                }

                if ($isFromToast) {
                    # 通知中心触发时先落盘 merge.req，保留轨道 ID 为空交由 Worker 最多等待 2.5s 让前端刷完尾块后再选轨
                    Write-AtomicJson -TargetPath (Join-Path $targetCacheDir "merge.req") -Data ([ordered]@{ requestedAt = (Get-Date).ToString("o") })
                } elseif ([string]::IsNullOrWhiteSpace($videoTrackId) -and [string]::IsNullOrWhiteSpace($audioTrackId)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"no track selected"}'
                    $response.Close()
                    continue
                }
                if ($script:CacheToastState.ContainsKey($cacheId)) { $script:CacheToastState.Remove($cacheId) }

                $title = "未命名缓存视频"
                if (-not [string]::IsNullOrWhiteSpace($finReq.title)) {
                    $title = [string]$finReq.title
                } else {
                    $metaPath = Join-Path $targetCacheDir "meta.json"
                    if (Test-Path -LiteralPath $metaPath) {
                        try {
                            $metaSnap = [System.IO.File]::ReadAllText($metaPath, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
                            if (-not [string]::IsNullOrWhiteSpace($metaSnap.title)) { $title = [string]$metaSnap.title }
                        } catch {}
                    }
                }

                $taskId = $cacheId
                $nowIso = (Get-Date).ToString("o")
                $taskJsonPath = Join-Path $taskDir "$taskId.json"
                $initSnap = [ordered]@{
                    taskId = $taskId
                    dedupKey = "cache:$cacheId"
                    title = $title
                    mode = "cache_mux"
                    status = "postprocess"
                    workerPid = 0
                    ytdlpPid = 0
                    startedAt = $nowIso
                    updatedAt = $nowIso
                    elapsedSec = 0
                    progressPercent = 100
                    sizeText = ""
                    speedText = ""
                    bitrateText = ""
                    fragText = ""
                    stopReason = ""
                    outputFile = ""
                }
                Write-AtomicJson -TargetPath $taskJsonPath -Data $initSnap

                $workerPayloadObj = [ordered]@{
                    taskId = $taskId
                    dedupKey = "cache:$cacheId"
                    title = $title
                    cmdArgs = ""
                    mode = "cache_mux"
                    cacheId = $cacheId
                    videoTrackId = $videoTrackId
                    audioTrackId = $audioTrackId
                }
                $workerPayloadJson = $workerPayloadObj | ConvertTo-Json -Compress
                $base64Payload = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($workerPayloadJson))
                $argumentList = @(
                    "-NoProfile",
                    "-ExecutionPolicy", "Bypass",
                    "-WindowStyle", "Hidden",
                    "-File", $workerPath,
                    $base64Payload
                )
                $workerProc = Start-Process powershell.exe -ArgumentList $argumentList -WindowStyle Hidden -PassThru
                if ($null -ne $workerProc) {
                    $initSnap.workerPid = [int]$workerProc.Id
                    try { Write-AtomicJson -TargetPath $taskJsonPath -Data $initSnap } catch {}
                }

                $okFin = (@{ status = "ok"; taskId = $taskId; action = "merge" } | ConvertTo-Json -Compress)
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody $okFin
            } elseif ($path -eq "/notify") {
                if ([string]::IsNullOrWhiteSpace($rawBody)) {
                    Send-JsonResponse -Response $response -StatusCode 400 -JsonBody '{"status":"error","message":"empty body"}'
                    $response.Close()
                    continue
                }
                $nReq = $rawBody | ConvertFrom-Json
                $nTitle = if ($null -ne $nReq.title) { ([string]$nReq.title).Trim() } else { "媒体猎手" }
                $nBody = if ($null -ne $nReq.body) { ([string]$nReq.body).Trim() } else { "" }
                if ($nTitle.Length -gt 80) { $nTitle = $nTitle.Substring(0, 80) }
                if ($nBody.Length -gt 200) { $nBody = $nBody.Substring(0, 200) }
                Send-SimpleToast -Title $nTitle -Body $nBody
                Send-JsonResponse -Response $response -StatusCode 200 -JsonBody '{"status":"ok"}'
            } else {
                Send-JsonResponse -Response $response -StatusCode 404 -JsonBody '{"status":"error","message":"not found"}'
            }
        } catch {
            try {
                Send-JsonResponse -Response $response -StatusCode 500 -JsonBody '{"status":"error","message":"internal error"}'
            } catch {}
        }

        $response.Close()
    } catch {
        # 捕捉客户端强行断开连接导致的底层流异常，防止主监听循环崩溃
    }
}

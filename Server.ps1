# Server.ps1 v2.2 纯净无跨域 + 任务状态管理 + 原生 StopTask.exe 编译与协议自动注册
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
if (-not (Test-Path -Path $taskDir)) {
    New-Item -ItemType Directory -Path $taskDir -Force -ErrorAction SilentlyContinue | Out-Null
}

$activeStatuses = @("starting", "waiting", "downloading", "recording", "stopping", "postprocess")
$dangerousArgs = @("--exec", "--postprocessor-args", "--config-location", "--cookies-from-browser", "--netrc", "--downloader", "--downloader-args")
$taskIdPattern = '^mh_(?:dl|live)_[0-9a-f]{8}$'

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

            $sortRank = if ($isActive) { 0 } else { 1 }
            [void]$items.Add([pscustomobject]@{
                taskId = [string]$snap.taskId
                dedupKey = [string]$snap.dedupKey
                title = [string]$snap.title
                mode = [string]$snap.mode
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
            title = $it.title
            mode = $it.mode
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

Write-Host "MediaHunter Server v2.2 is listening on port $port..." -ForegroundColor Green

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
            $reader = New-Object System.IO.StreamReader($request.InputStream, [System.Text.Encoding]::UTF8)
            $rawBody = $reader.ReadToEnd()
            $reader.Close()

            $path = $request.Url.AbsolutePath.TrimEnd('/')
            if ([string]::IsNullOrEmpty($path)) { $path = "/" }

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
                    title = $title
                    mode = $mode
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
                    title = $title
                    cmdArgs = [string]$reqObj.cmdArgs
                    mode = $mode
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

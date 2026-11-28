# Baton 统一后台监督器（Windows）：单进程合并「环境注入 + 无窗口拉起 node + 崩溃退避重启 + HTTP 假死看门狗」。
#
# 推荐由 `baton service install` 注册为当前用户级 Windows 计划任务（免管理员、零黑框、OS 原生失败重启）：
#   wscript.exe //B //NoLogo <repo>\scripts\launch-hidden.vbs --wait
#
# 也可手动调试运行：
#   pwsh -NoProfile -File <repo>\scripts\start-daemon.ps1             # 前台/后台监督运行
#   pwsh -NoProfile -File <repo>\scripts\start-daemon.ps1 -Check      # 单次健康检查
#   pwsh -NoProfile -File <repo>\scripts\start-daemon.ps1 -DryRun     # 仅检查会注入/清理哪些环境变量名
#
# ## 为什么显式从注册表重建 agent 环境变量
# 凭据（ANTHROPIC_AUTH_TOKEN 等）可能写在用户级环境变量里，而从 IDE / Claude Code 终端拉起时会剥掉
# 或附带会话级变量（CLAUDE_CODE_ENTRYPOINT、CLAUDE_EFFORT 等）。按 User > Machine 注册表重建
# 这几族变量，可确保无论从计划任务还是命令行拉起，环境行为完全一致。

param(
  [switch]$DryRun,
  [switch]$Check,
  [ValidateRange(0, 65535)][int]$Port = 0,
  [string]$HostAddr = '',
  [switch]$ReadOnly,
  [ValidateRange(5, 3600)][int]$HealthIntervalSec = 30
)

$ErrorActionPreference = 'Stop'

$repo = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot 'windows-supervision.ps1')

$dataDir = if ($env:BATON_DIR) { $env:BATON_DIR } else { Join-Path $env:USERPROFILE '.baton' }
$dataDir = [IO.Path]::GetFullPath($dataDir)
$cfg = $null
try {
  $cfg = Get-Content (Join-Path $dataDir 'config.json') -Raw -ErrorAction Stop | ConvertFrom-Json
} catch {
  # 缺失或损坏时守护进程会回退默认 127.0.0.1:3002
}
$endpoint = Resolve-BatonEndpoint $Port $HostAddr $cfg
$effectivePort = $endpoint.Port
$wrapperRecord = Join-Path $dataDir 'daemon-wrapper.json'
$nodeRecord = Join-Path $dataDir 'daemon-process.json'
$nodeEntry = [IO.Path]::GetFullPath((Join-Path $repo 'src/cli.js'))

function ProbeHost([string]$address) {
  $clean = $address.Trim().Trim('[', ']')
  if ($clean -eq '0.0.0.0' -or !$clean) { return '127.0.0.1' }
  if ($clean -eq '::') { return '[::1]' }
  if ($clean.Contains(':')) { return "[$clean]" }
  return $clean
}

function ListenerPid([int]$targetPort) {
  (Get-NetTCPConnection -LocalPort $targetPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess
}

function Listening { [bool](ListenerPid $effectivePort) }

# 认的是 X-Baton 头，不是状态码：401 说明认证层在正常处理请求，依然活着。
function Healthy([int]$targetPort, [string]$address) {
  try {
    $h = ProbeHost $address
    $r = Invoke-WebRequest "http://${h}:${targetPort}/api/v1/health" -TimeoutSec 5 -SkipHttpErrorCheck -ErrorAction Stop
    return [bool]$r.Headers['X-Baton']
  } catch {
    return $false
  }
}

if ($Check) {
  $wrapper = Get-BatonOwnedProcess $wrapperRecord $PSCommandPath -Wrapper
  $ep = if ($wrapper) { Resolve-BatonEndpoint $wrapper.Record.port $wrapper.Record.address $null } else { $endpoint }
  $lp = ListenerPid $ep.Port
  $ok = Healthy $ep.Port $ep.Address
  $ownedNode = if ($lp) { Get-BatonOwnedProcess $nodeRecord $nodeEntry -ListenerId $lp } else { $null }
  "端口 $($ep.Port) 有人听: $([bool]$lp)$(if ($lp) { " (pid $lp)" })"
  "/api/v1/health 带 X-Baton: $ok"
  "监督器 start-daemon.ps1 在跑: $([bool]$wrapper)$(if ($wrapper) { " (pid $($wrapper.Record.pid))" })"
  "守护进程身份核验通过: $([bool]$ownedNode)"
  if ($wrapper) { $wrapper.Process.Dispose() }
  if ($ownedNode) { $ownedNode.Process.Dispose() }
  exit $(if ($ok) { 0 } else { 1 })
}

$family = '^(ANTHROPIC_|CLAUDE|_CLAUDE_CODE_|CODEX_|OPENAI_|ANTIGRAVITY_|AGY_)'
$names = @(
  @(Get-ChildItem Env: | ForEach-Object Name) +
  @([Environment]::GetEnvironmentVariables('User').Keys) +
  @([Environment]::GetEnvironmentVariables('Machine').Keys) |
    Where-Object { $_ -match $family } | Sort-Object -Unique
)

$loaded = @(); $loadedMachine = @(); $dropped = @()
foreach ($n in $names) {
  $v = [Environment]::GetEnvironmentVariable($n, 'User')
  $from = 'User'
  if (-not $v) { $v = [Environment]::GetEnvironmentVariable($n, 'Machine'); $from = 'Machine' }
  if ($v) {
    Set-Item -Path "Env:$n" -Value $v
    if ($from -eq 'User') { $loaded += $n } else { $loadedMachine += $n }
  } elseif (Test-Path "Env:$n") {
    Remove-Item -Path "Env:$n"
    $dropped += $n
  }
}

if ($DryRun) {
  "注入（用户级）: $($loaded -join ', ')"
  "注入（系统级）: $($loadedMachine -join ', ')"
  "清掉（继承来的）: $($dropped -join ', ')"
  exit 0
}

# 单实例互斥量（按用户数据目录隔离）：同一用户同一数据目录最多只运行一个监督器。
$dirHash = [BitConverter]::ToString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($dataDir.ToLowerInvariant()))).Replace('-', '').Substring(0, 12)
$mutex = [Threading.Mutex]::new($false, "Local\BatonSupervisor_$dirHash")
$acquired = $false
try {
  $acquired = $mutex.WaitOne(0)
} catch [Threading.AbandonedMutexException] {
  $acquired = $true
}
if (-not $acquired) {
  $mutex.Dispose()
  exit 0
}

try {
  # 端口已有进程监听时不抢占、不挪动已有日志；返回 0 避免计划任务误判失败重试。
  if (Listening) {
    exit 0
  }

  $log = Join-Path $dataDir 'daemon.out.log'
  $prevLog = Join-Path $dataDir 'daemon.out.prev.log'
  $maxLogBytes = 2MB
  New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
  if (Test-Path $log) { Move-Item -Force $log $prevLog }

  $utf8NoBom = [Text.UTF8Encoding]::new($false)
  function AppendLog([string]$line) {
    try {
      if ((Test-Path $log) -and (Get-Item $log).Length -gt $maxLogBytes) {
        Move-Item -Force $log $prevLog
      }
      [IO.File]::AppendAllText($log, "$line`r`n", $utf8NoBom)
    } catch {
      # 日志写盘异常不应打断守护进程监督循环
    }
  }

  function Note([string]$msg) {
    AppendLog "  $msg"
  }

  AppendLog "=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 启动（统一无窗口监督器） ==="
  Note "已注入用户级环境变量: $($loaded -join ', ')"
  if ($loadedMachine) { Note "已注入系统级环境变量: $($loadedMachine -join ', ')" }
  if ($dropped) { Note "已清掉继承来的: $($dropped -join ', ')" }

  $loggedIn = Test-Path (Join-Path $env:USERPROFILE '.claude\.credentials.json')
  if ($loaded -contains 'ANTHROPIC_AUTH_TOKEN') {
    Note "Claude 凭据: 环境变量（中转 $env:ANTHROPIC_BASE_URL）$(if ($loggedIn) { '——账号登录也在，但环境变量优先' })"
  } elseif ($loggedIn) {
    Note 'Claude 凭据: 账号登录（~/.claude/.credentials.json）'
  } else {
    Note '⚠ 没拿到 ANTHROPIC_AUTH_TOKEN，电脑上也没登录账号 —— Claude 会话将无法认证。'
  }
  Note "工作目录: $repo"
  Note "内置健康检查: 每 $HealthIntervalSec 秒核验 /api/v1/health（连续 4 次无响应自动重启）"

  Set-Location $repo
  $env:BATON_CODEX_LOGIN_ENV = '1'
  $env:BATON_DIR = $dataDir
  $env:BATON_WATCHDOG_MANAGED = '1'
  try { Write-BatonProcessRecord $wrapperRecord $PID $PSCommandPath $effectivePort $endpoint.Address }
  catch { Note '无法登记监督器进程身份，service stop 将仅依赖任务名停止。' }

  $nodeExe = (Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1).Source
  if (-not $nodeExe) { $nodeExe = 'node' }
  $cliArgs = @(Get-BatonStartArguments $nodeEntry $endpoint -ReadOnly:$ReadOnly)

  $fast = 0
  $round = 0
  $activeChild = $null

  try {
    while ($true) {
      $round += 1
      if ($round -gt 1) {
        AppendLog "=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') 重启（第 $round 次） ==="
      }

      $t0 = Get-Date
      $psi = [Diagnostics.ProcessStartInfo]::new($nodeExe)
      $psi.WorkingDirectory = $repo
      $psi.UseShellExecute = $false
      $psi.CreateNoWindow = $true
      $psi.RedirectStandardOutput = $true
      $psi.RedirectStandardError = $true
      $psi.StandardOutputEncoding = $utf8NoBom
      $psi.StandardErrorEncoding = $utf8NoBom
      foreach ($arg in $cliArgs) { $psi.ArgumentList.Add($arg) }

      $proc = [Diagnostics.Process]::Start($psi)
      $activeChild = $proc
      $outTask = $proc.StandardOutput.ReadLineAsync()
      $errTask = $proc.StandardError.ReadLineAsync()
      $nextProbeAt = (Get-Date).AddSeconds([Math]::Max(20, $HealthIntervalSec))
      $hungCount = 0
      $killedForHang = $false

      try {
        while (-not $proc.HasExited -or $null -ne $outTask -or $null -ne $errTask) {
          $waitList = [Collections.Generic.List[Threading.Tasks.Task]]::new()
          if ($null -ne $outTask) { $waitList.Add($outTask) }
          if ($null -ne $errTask) { $waitList.Add($errTask) }
          if ($waitList.Count -gt 0) {
            [void][Threading.Tasks.Task]::WaitAny($waitList.ToArray(), 1000)
          } else {
            [void]$proc.WaitForExit(1000)
          }

          if ($null -ne $outTask -and $outTask.IsCompleted) {
            $line = $outTask.GetAwaiter().GetResult()
            if ($null -eq $line) { $outTask = $null }
            else {
              AppendLog $line
              $outTask = $proc.StandardOutput.ReadLineAsync()
            }
          }
          if ($null -ne $errTask -and $errTask.IsCompleted) {
            $line = $errTask.GetAwaiter().GetResult()
            if ($null -eq $line) { $errTask = $null }
            else {
              AppendLog $line
              $errTask = $proc.StandardError.ReadLineAsync()
            }
          }

          if (-not $proc.HasExited -and (Get-Date) -ge $nextProbeAt) {
            $nextProbeAt = (Get-Date).AddSeconds($HealthIntervalSec)
            if (Healthy $effectivePort $endpoint.Address) {
              $hungCount = 0
            } else {
              $hungCount += 1
              if ($hungCount -ge 4) {
                Note "端口 $effectivePort 的 /api/v1/health 连续 $hungCount 次无响应（pid $($proc.Id)）——判为卡死，终止并重启。"
                $killedForHang = $true
                try { $proc.Kill($true) } catch { Note '终止卡死进程时其已退出。' }
                break
              }
            }
          }

          if ($proc.HasExited -and $null -eq $outTask -and $null -eq $errTask) { break }
        }
        if (-not $proc.HasExited) { [void]$proc.WaitForExit(5000) }
        $code = if ($proc.HasExited) { $proc.ExitCode } else { -1 }
      } finally {
        $activeChild = $null
        $proc.Dispose()
      }

      $ran = [int]((Get-Date) - $t0).TotalSeconds
      if (-not $killedForHang -and (Listening)) {
        Note "守护进程退出了（退出码 $code），但端口 $effectivePort 已被其他进程占用，停止重启。"
        exit 0
      }
      if ($ran -lt 30) { $fast += 1 } else { $fast = 0 }
      if ($fast -ge 5) {
        Note '守护进程连续 5 次启动不足 30 秒即退出，停止快速重启（交由计划任务稍后重试）。'
        exit 1
      }
      $wait = [Math]::Min(60, [Math]::Pow(2, $fast))
      Note "守护进程退出了（退出码 $code，运行 $ran 秒），$wait 秒后重启。"
      Start-Sleep -Seconds $wait
    }
  } finally {
    if ($activeChild -and -not $activeChild.HasExited) {
      try { $activeChild.Kill($true) } catch { }
      $activeChild.Dispose()
    }
  }
} finally {
  if ($acquired) {
    try { $mutex.ReleaseMutex() } catch { }
  }
  $mutex.Dispose()
}

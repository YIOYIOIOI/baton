# 已合并：Windows 监督与 /api/v1/health 卡死检测现已内置于 scripts/start-daemon.ps1，
# 并由 `baton service install` 通过用户级计划任务 + 无窗口启动器统一托管，不再需要单独常驻看门狗进程。
#
# 保留此脚本仅用于兼容 `-Check` 单次健康检查。

param([switch]$Check)

$ErrorActionPreference = 'Stop'
$startScript = Join-Path $PSScriptRoot 'start-daemon.ps1'

if ($Check) {
  & $startScript -Check
  exit $LASTEXITCODE
}

Write-Host 'Baton watchdog 已合并进统一的后台监督器（scripts/start-daemon.ps1），不再需要单独启动看门狗窗口。'
Write-Host '请执行：baton service install   （注册免管理员、零窗口的 Windows 计划任务）'
Write-Host '检查状态：baton service status  或 pwsh -NoProfile -File scripts\start-daemon.ps1 -Check'
exit 0

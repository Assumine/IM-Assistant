#Requires -Version 7.0
[CmdletBinding()]
param(
    [uri]$Server = 'https://my.r37387722.nyat.app:47072/',
    [switch]$EnableExecution,
    [ValidatePattern('^[A-Za-z0-9_-]{1,64}$')]
    [string]$DeviceId,
    [string]$Workspace,
    [string]$Journal,
    [ValidateSet('read', 'write')]
    [string]$Capability = 'read',
    [string]$TabBridgeDirectory,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'

if (-not $Server.IsAbsoluteUri -or $Server.UserInfo -or $Server.Query -or $Server.Fragment -or
    $Server.AbsolutePath -ne '/' -or
    ($Server.Scheme -ne 'https' -and -not ($Server.Scheme -eq 'http' -and $Server.IsLoopback))) {
    throw '服务端地址须为根路径的 HTTPS URL。本机测试可使用回环 HTTP。'
}

if (-not $EnableExecution) {
    if (-not $NoBrowser) {
        Start-Process -FilePath $Server.AbsoluteUri
    }
    return
}

if (-not $DeviceId -or -not $Workspace -or -not $Journal) {
    throw '启用本机执行时，请提供 DeviceId、Workspace 和 Journal。'
}

$workspaceItem = Get-Item -LiteralPath $Workspace
if (-not $workspaceItem.PSIsContainer) {
    throw 'Workspace 必须是已存在的文件夹。'
}

$worker = Join-Path $PSScriptRoot '../backend/pc_worker.py'
if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) {
    throw '找不到本机执行进程。请保留 client 和 backend 的相对目录。'
}
$python = Get-Command python -CommandType Application -ErrorAction Stop | Select-Object -First 1
& $python.Source -c 'import sys; sys.exit(sys.version_info < (3, 11))'
if ($LASTEXITCODE -ne 0) {
    throw '启用本机执行需要在 PATH 中配置 Python 3.11 或以上版本。'
}
$journalPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Journal)

if (-not $NoBrowser) {
    Start-Process -FilePath $Server.AbsoluteUri
}

$workerArgs = @(
    $worker
    '--server', $Server.AbsoluteUri
    '--device', $DeviceId
    '--root', $workspaceItem.FullName
    '--journal', $journalPath
    '--capability', $Capability
    '--prompt-token'
)
if ($TabBridgeDirectory) {
    $workerArgs += @('--tabbridge-dir', (Resolve-Path -LiteralPath $TabBridgeDirectory).Path)
}
& $python.Source @workerArgs
if ($LASTEXITCODE -ne 0) {
    throw "本机执行进程已退出（退出码 $LASTEXITCODE）。"
}

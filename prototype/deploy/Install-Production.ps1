#Requires -Version 7
param(
    [string] $TunnelMode = 'quick',
    [string] $PublicUrl = '',
    [string] $NamedConfig = ''
)

$ErrorActionPreference = 'Stop'
$prototypeRoot = Split-Path -Parent $PSScriptRoot
$deployRoot = Join-Path $prototypeRoot '.local\deploy'
$binRoot = Join-Path $deployRoot 'bin'
$logRoot = Join-Path $deployRoot 'logs'
New-Item -ItemType Directory -Path $binRoot, $logRoot -Force | Out-Null

if ($prototypeRoot.StartsWith('C:\', [StringComparison]::OrdinalIgnoreCase)) {
    throw '禁止在 C 盘部署或处理项目。'
}

$localRoot = Join-Path $prototypeRoot '.local'
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$acl = Get-Acl -LiteralPath $localRoot
$acl.SetAccessRuleProtection($true, $false)
foreach ($entry in @($acl.Access)) { [void]$acl.RemoveAccessRule($entry) }
foreach ($name in @('NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators', $identity)) {
    $rule = [System.Security.AccessControl.FileSystemAccessRule]::new(
        $name,
        [System.Security.AccessControl.FileSystemRights]::FullControl,
        [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit',
        [System.Security.AccessControl.PropagationFlags]::None,
        [System.Security.AccessControl.AccessControlType]::Allow
    )
    [void]$acl.AddAccessRule($rule)
}
Set-Acl -LiteralPath $localRoot -AclObject $acl

$productionFile = Join-Path $deployRoot 'production.json'
$python = (Get-Command python.exe -ErrorAction Stop).Source
$production = [ordered]@{
    host = '127.0.0.1'
    pythonPath = $python
    port = 19422
    allowedHosts = @()
    allowedOrigins = @()
    allowCloudflareQuickTunnel = ($TunnelMode -eq 'quick')
    tunnel = [ordered]@{
        mode = $TunnelMode
        publicUrl = $PublicUrl
        namedConfig = $NamedConfig
    }
}
$production | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $productionFile -Encoding utf8

$authFile = Join-Path $deployRoot 'basic-auth.json'
$passwordFile = Join-Path $deployRoot 'access-password.txt'
if (-not (Test-Path -LiteralPath $authFile -PathType Leaf)) {
    $username = 'codync'
    $bytes = [System.Security.Cryptography.RandomNumberGenerator]::GetBytes(24)
    $password = [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
    $plain = "${username}:${password}"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($plain))
    $credential = "Basic $encoded"
    $digest = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($credential))).ToLowerInvariant()
    [ordered]@{ realm = 'IM-Assistant'; credential_sha256 = $digest } |
        ConvertTo-Json | Set-Content -LiteralPath $authFile -Encoding utf8
    Set-Content -LiteralPath $passwordFile -Encoding utf8 -Value "username=$username`r`npassword=$password"
}

$cloudflared = Join-Path $binRoot 'cloudflared.exe'
if (-not (Test-Path -LiteralPath $cloudflared -PathType Leaf)) {
    $download = Join-Path $binRoot 'cloudflared.download.exe'
    Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' -OutFile $download
    $signature = Get-AuthenticodeSignature -LiteralPath $download
    if ($signature.Status -ne 'Valid') { throw "cloudflared 签名验证失败：$($signature.Status)" }
    Move-Item -LiteralPath $download -Destination $cloudflared -Force
}

Push-Location (Join-Path $prototypeRoot 'frontend')
try {
    npm run typecheck
    if ($LASTEXITCODE -ne 0) { throw "TypeScript 检查失败，退出码 $LASTEXITCODE" }
    npm run build
    if ($LASTEXITCODE -ne 0) { throw "前端构建失败，退出码 $LASTEXITCODE" }
}
finally {
    Pop-Location
}

$listeners = Get-NetTCPConnection -LocalPort 19422 -State Listen -ErrorAction SilentlyContinue
foreach ($listener in @($listeners)) {
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    if ($process.CommandLine -match 'prototype\\backend\\server\.py|backend[/\\]server\.py') {
        Stop-Process -Id $listener.OwningProcess -Force
    }
    else {
        throw "端口 19422 被其他程序占用：PID $($listener.OwningProcess)"
    }
}

$pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
$taskSettings = New-ScheduledTaskSettingsSet -RestartCount 99 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable -MultipleInstances IgnoreNew
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$trigger = New-ScheduledTaskTrigger -AtStartup

$serverAction = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'Start-Server.ps1')`"" -WorkingDirectory $prototypeRoot
Register-ScheduledTask -TaskName 'IM-Assistant Server' -Action $serverAction -Trigger $trigger -Principal $taskPrincipal -Settings $taskSettings -Description 'Codync / IM-Assistant local production API and web UI' -Force | Out-Null
$tunnelAction = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $PSScriptRoot 'Start-Tunnel.ps1')`"" -WorkingDirectory $prototypeRoot
Register-ScheduledTask -TaskName 'IM-Assistant Tunnel' -Action $tunnelAction -Trigger $trigger -Principal $taskPrincipal -Settings $taskSettings -Description 'Cloudflare Tunnel for IM-Assistant' -Force | Out-Null

Start-ScheduledTask -TaskName 'IM-Assistant Server'
$deadline = (Get-Date).AddSeconds(45)
do {
    Start-Sleep -Seconds 1
    try {
        $health = Invoke-RestMethod -Uri 'http://127.0.0.1:19422/health' -TimeoutSec 2
    }
    catch {
        $health = $null
    }
} until ($health.ok -or (Get-Date) -ge $deadline)
if (-not $health.ok) { throw '本机服务未在 45 秒内通过健康检查。' }

Start-ScheduledTask -TaskName 'IM-Assistant Tunnel'
$urlFile = Join-Path $deployRoot 'public-url.txt'
$deadline = (Get-Date).AddSeconds(60)
do {
    Start-Sleep -Seconds 2
    $publicUrl = if (Test-Path -LiteralPath $urlFile) { (Get-Content -LiteralPath $urlFile -Raw).Trim() } else { '' }
} until ($publicUrl -or (Get-Date) -ge $deadline)

Write-Output "LOCAL_URL=http://127.0.0.1:19422/"
Write-Output "PUBLIC_URL=$publicUrl"
Write-Output "CREDENTIALS_FILE=$passwordFile"
Write-Output "SERVER_TASK=IM-Assistant Server"
Write-Output "TUNNEL_TASK=IM-Assistant Tunnel"

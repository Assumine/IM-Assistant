#Requires -Version 7
param()

$ErrorActionPreference = 'Stop'
$prototypeRoot = Split-Path -Parent $PSScriptRoot
$productionFile = Join-Path $prototypeRoot '.local\deploy\production.json'
$dataRoot = Join-Path $prototypeRoot '.local\deploy'
$logRoot = Join-Path $prototypeRoot '.local\deploy\logs'
New-Item -ItemType Directory -Path $logRoot -Force | Out-Null

if (-not (Test-Path -LiteralPath $productionFile -PathType Leaf)) {
    throw "生产配置不存在：$productionFile"
}
$production = Get-Content -LiteralPath $productionFile -Raw | ConvertFrom-Json
$authFile = Join-Path $dataRoot 'basic-auth.json'
if (-not (Test-Path -LiteralPath $authFile -PathType Leaf)) {
    throw "访问凭据不存在：$authFile"
}

$python = if ($production.pythonPath -and (Test-Path -LiteralPath ([string]$production.pythonPath) -PathType Leaf)) {
    [string]$production.pythonPath
}
else {
    (Get-Command python.exe -ErrorAction Stop).Source
}
$backendRoot = Join-Path $prototypeRoot 'backend'
$frontendRoot = Join-Path $prototypeRoot 'frontend/dist'
if ($production.backendRelease) {
    $release = [string]$production.backendRelease
    if ($release -notmatch '^[a-zA-Z0-9_-]+$') { throw '后端发布目录名无效' }
    $releaseRoot = Join-Path $dataRoot "releases/$release"
    $backendRoot = Join-Path $releaseRoot 'backend'
    $releaseFrontend = Join-Path $releaseRoot 'frontend'
    if (Test-Path -LiteralPath (Join-Path $releaseFrontend 'index.html') -PathType Leaf) {
        $frontendRoot = $releaseFrontend
    }
}
if ($production.webSearchCredentialModel) {
    $env:IM_WEB_SEARCH_MODEL_ID = [string]$production.webSearchCredentialModel
}
if ($production.webSearchPublicDns -eq $true) {
    $env:IM_WEB_SEARCH_DOH = '1'
}
if ($production.webSearchDirectFetch -eq $true) {
    $env:IM_WEB_SEARCH_DIRECT_FETCH = '1'
}
if ($production.pythonRuntime) {
    $env:IM_PLUGIN_PYTHON_RUNTIME = [string]$production.pythonRuntime
}
$arguments = @(
    (Join-Path $backendRoot 'server.py'),
    '--host', [string]$production.host,
    '--port', [string]$production.port,
    '--database', (Join-Path $prototypeRoot '.local\workspace.sqlite'),
    '--models', (Join-Path $prototypeRoot '.local\models.json'),
    '--frontend', $frontendRoot,
    '--auth-file', $authFile,
    '--no-browser'
)
foreach ($hostName in @($production.allowedHosts)) {
    if (-not [string]::IsNullOrWhiteSpace($hostName)) { $arguments += @('--allowed-host', [string]$hostName) }
}
foreach ($origin in @($production.allowedOrigins)) {
    if (-not [string]::IsNullOrWhiteSpace($origin)) { $arguments += @('--allowed-origin', [string]$origin) }
}
if ($production.allowCloudflareQuickTunnel) {
    $arguments += '--allow-cloudflare-quick-tunnel'
}

$stdoutLog = Join-Path $logRoot 'server.stdout.log'
$stderrLog = Join-Path $logRoot 'server.stderr.log'
Set-Content -LiteralPath $stdoutLog -Encoding utf8 -Value "Codync production server started $(Get-Date -Format o)"
while ($true) {
    Add-Content -LiteralPath $stdoutLog -Encoding utf8 -Value "Starting Python server $(Get-Date -Format o)"
    & $python @arguments 2>> $stderrLog |
        Out-File -LiteralPath $stdoutLog -Append -Encoding utf8
    $exitCode = $LASTEXITCODE
    Add-Content -LiteralPath $stderrLog -Encoding utf8 -Value "Python server exited with code $exitCode at $(Get-Date -Format o)"
    Start-Sleep -Seconds 5
}

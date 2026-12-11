#Requires -Version 7
param()

$ErrorActionPreference = 'Stop'
$prototypeRoot = Split-Path -Parent $PSScriptRoot
$productionFile = Join-Path $prototypeRoot '.local\deploy\production.json'
$deployRoot = Join-Path $prototypeRoot '.local\deploy'
$logRoot = Join-Path $deployRoot 'logs'
$cloudflared = Join-Path $deployRoot 'bin\cloudflared.exe'
New-Item -ItemType Directory -Path $logRoot -Force | Out-Null

if (-not (Test-Path -LiteralPath $productionFile -PathType Leaf)) {
    throw "生产配置不存在：$productionFile"
}
if (-not (Test-Path -LiteralPath $cloudflared -PathType Leaf)) {
    throw "cloudflared 不存在：$cloudflared"
}
$production = Get-Content -LiteralPath $productionFile -Raw | ConvertFrom-Json
$stdoutLog = Join-Path $logRoot 'tunnel.stdout.log'
$stderrLog = Join-Path $logRoot 'tunnel.stderr.log'
$urlFile = Join-Path $deployRoot 'public-url.txt'
$namedConfig = [string]$production.tunnel.namedConfig

while ($true) {
    Add-Content -LiteralPath $stderrLog -Encoding utf8 -Value "Starting Cloudflare Tunnel $(Get-Date -Format o)"
    if (-not [string]::IsNullOrWhiteSpace($namedConfig) -and (Test-Path -LiteralPath $namedConfig -PathType Leaf)) {
        $process = Start-Process -FilePath $cloudflared -ArgumentList @('tunnel', '--no-autoupdate', '--config', $namedConfig, 'run') -PassThru -NoNewWindow -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
        if (-not [string]::IsNullOrWhiteSpace([string]$production.tunnel.publicUrl)) {
            Set-Content -LiteralPath $urlFile -Encoding utf8 -Value ([string]$production.tunnel.publicUrl)
        }
    }
    else {
        $process = Start-Process -FilePath $cloudflared -ArgumentList @('tunnel', '--no-autoupdate', '--url', "http://127.0.0.1:$($production.port)") -PassThru -NoNewWindow -RedirectStandardOutput $stdoutLog -RedirectStandardError $stderrLog
    }

    while (-not $process.HasExited) {
        if (-not [string]::IsNullOrWhiteSpace([string]$production.tunnel.publicUrl)) {
            Set-Content -LiteralPath $urlFile -Encoding utf8 -Value ([string]$production.tunnel.publicUrl)
        }
        else {
            $logText = ''
            foreach ($candidate in @($stdoutLog, $stderrLog)) {
                if (Test-Path -LiteralPath $candidate -PathType Leaf) {
                    $logText += Get-Content -LiteralPath $candidate -Raw -ErrorAction SilentlyContinue
                }
            }
            $urlMatch = [regex]::Match($logText, 'https://[a-z0-9-]+\.trycloudflare\.com')
            if ($urlMatch.Success) {
                Set-Content -LiteralPath $urlFile -Encoding utf8 -Value $urlMatch.Value
                Add-Content -LiteralPath $stderrLog -Encoding utf8 -Value "Public URL assigned at $(Get-Date -Format o)"
            }
        }
        Start-Sleep -Seconds 3
        $process.Refresh()
    }
    Add-Content -LiteralPath $stderrLog -Encoding utf8 -Value "Cloudflare Tunnel exited with code $($process.ExitCode) at $(Get-Date -Format o)"
    Start-Sleep -Seconds 5
}

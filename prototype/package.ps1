#Requires -Version 7
param(
    [Parameter(Mandatory)][string] $OutputDirectory,
    [string] $TempDirectory = 'D:\Codextemp'
)

$ErrorActionPreference = 'Stop'
$prototypeRoot = $PSScriptRoot
$frontendSource = Join-Path $prototypeRoot 'frontend'
$frontendBuild = Join-Path $frontendSource 'dist'
if (Test-Path -LiteralPath (Join-Path $frontendBuild 'index.html') -PathType Leaf) {
    $frontendSource = $frontendBuild
}
if (-not (Test-Path -LiteralPath (Join-Path $frontendSource 'index.html') -PathType Leaf)) {
    throw '前端入口不存在，无法打包交互界面。'
}

$output = (New-Item -ItemType Directory -Path $OutputDirectory -Force).FullName
$buildParent = [IO.Path]::GetFullPath($TempDirectory)
New-Item -ItemType Directory -Path $buildParent -Force | Out-Null
$buildPath = Join-Path $buildParent ('codync-prototype-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $buildPath | Out-Null

try {
    $pythonArgs = @(
        '-m', 'PyInstaller', '--noconfirm', '--onefile', '--name', 'Codync-Prototype',
        '--distpath', $output, '--workpath', (Join-Path $buildPath 'build'), '--specpath', $buildPath,
        '--add-data', "${frontendSource}:frontend",
        '--add-data', "$(Join-Path $prototypeRoot 'backend/plugin_repo'):plugin_repo",
        (Join-Path $prototypeRoot 'backend/server.py')
    )
    & python @pythonArgs
    if ($LASTEXITCODE -ne 0) { throw "PyInstaller 打包失败，退出码 $LASTEXITCODE" }
    Copy-Item -LiteralPath (Join-Path $prototypeRoot 'README.md') -Destination (Join-Path $output '使用说明.md')
    Get-Item -LiteralPath (Join-Path $output 'Codync-Prototype.exe')
} finally {
    $resolvedBuild = (Resolve-Path -LiteralPath $buildPath).Path
    if ($resolvedBuild -eq [IO.Path]::GetFullPath($buildPath) -and (Split-Path -Parent $resolvedBuild).TrimEnd('\') -eq $buildParent.TrimEnd('\')) {
        Remove-Item -LiteralPath $resolvedBuild -Recurse
    }
}

param(
    [switch]$RebuildIcon
)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

if ($RebuildIcon -or -not (Test-Path "assets\pishdada.ico")) {
    Write-Host "Building Pish Dada cat icon..." -ForegroundColor Cyan
    & powershell -ExecutionPolicy Bypass -File "scripts\build-cat-icon.ps1" -MascotRaw "assets\pishdada-cat-mascot-raw.jpg" -IconRaw "assets\pishdada-icon-raw.jpg"
}

$wvDir = Join-Path $Root "lib\webview2"
$coreDll = Join-Path $wvDir "Microsoft.Web.WebView2.Core.dll"
$winformsDll = Join-Path $wvDir "Microsoft.Web.WebView2.WinForms.dll"
$loaderDll = Join-Path $wvDir "WebView2Loader.dll"

if (-not (Test-Path $coreDll) -or -not (Test-Path $winformsDll) -or -not (Test-Path $loaderDll)) {
    Write-Host "Fetching Microsoft.Web.WebView2 NuGet package..." -ForegroundColor Cyan
    if (-not (Test-Path $wvDir)) { New-Item -ItemType Directory -Path $wvDir -Force | Out-Null }

    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
    $index = Invoke-RestMethod -Uri "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/index.json" -TimeoutSec 20
    $stable = $index.versions | Where-Object { $_ -notmatch '-' } | Select-Object -Last 1
    if (-not $stable) { $stable = $index.versions[-1] }
    Write-Host "Using WebView2 version: $stable" -ForegroundColor Gray

    $nupkgUrl = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$stable/microsoft.web.webview2.$stable.nupkg"
    $nupkgZip = Join-Path $wvDir "webview2.zip"
    $extractDir = Join-Path $wvDir "extracted"

    Invoke-WebRequest -Uri $nupkgUrl -OutFile $nupkgZip -UseBasicParsing -TimeoutSec 60
    if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
    Expand-Archive -Path $nupkgZip -DestinationPath $extractDir -Force

    $net462 = Join-Path $extractDir "lib\net462"
    if (-not (Test-Path $net462)) { $net462 = Join-Path $extractDir "lib\net45" }

    Copy-Item (Join-Path $net462 "Microsoft.Web.WebView2.Core.dll") $coreDll -Force
    Copy-Item (Join-Path $net462 "Microsoft.Web.WebView2.WinForms.dll") $winformsDll -Force
    Copy-Item (Join-Path $extractDir "runtimes\win-x64\native\WebView2Loader.dll") $loaderDll -Force

    Remove-Item $nupkgZip -Force -ErrorAction SilentlyContinue
    Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-Host "WebView2 binaries ready." -ForegroundColor Green
}

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
    throw "C# compiler not found at $csc"
}

$distDir = Join-Path $Root "dist"
if (-not (Test-Path $distDir)) { New-Item -ItemType Directory -Path $distDir -Force | Out-Null }

$csFiles = Get-ChildItem -Path (Join-Path $Root "src") -Filter "*.cs" | ForEach-Object { $_.FullName }
if ($csFiles.Count -eq 0) {
    throw "No C# source files found in src\"
}

$outExe = Join-Path $distDir "PishDada.exe"
$icoFile = Join-Path $Root "assets\pishdada.ico"

# Clean stale Tushdada artifacts in dist\
Remove-Item (Join-Path $distDir "Tushdada.exe") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $distDir "assets\tushdada*") -Force -ErrorAction SilentlyContinue

$cscArgs = @(
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/utf8output",
    "/out:$outExe",
    "/win32icon:$icoFile",
    "/reference:System.dll",
    "/reference:System.Core.dll",
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.Web.Extensions.dll",
    "/reference:$coreDll",
    "/reference:$winformsDll"
) + $csFiles

Write-Host "Compiling PishDada.exe..." -ForegroundColor Cyan
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) {
    throw "csc.exe failed with exit code $LASTEXITCODE"
}

# Copy runtime dependencies and UI assets to dist\
Copy-Item $coreDll $distDir -Force
Copy-Item $winformsDll $distDir -Force
Copy-Item $loaderDll $distDir -Force

$distAssets = Join-Path $distDir "assets"
if (-not (Test-Path $distAssets)) { New-Item -ItemType Directory -Path $distAssets -Force | Out-Null }
Copy-Item "assets\pishdada.ico" $distAssets -Force
Copy-Item "assets\pishdada-cat-mascot.png" $distAssets -Force
Copy-Item "assets\pishdada-avatar.png" $distAssets -Force

$distUi = Join-Path $distDir "ui"
if (Test-Path $distUi) { Remove-Item $distUi -Recurse -Force }
Copy-Item "ui" $distUi -Recurse -Force
Copy-Item "assets\pishdada-cat-mascot.png" (Join-Path $distUi "pishdada-cat-mascot.png") -Force
Copy-Item "assets\pishdada-avatar.png" (Join-Path $distUi "pishdada-avatar.png") -Force

$totalBytes = (Get-ChildItem -Path $distDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
$totalMb = [Math]::Round($totalBytes / 1MB, 2)
Write-Host "Build succeeded: $outExe (Total dist size: $totalMb MB)" -ForegroundColor Green

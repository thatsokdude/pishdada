$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

# 1. Ensure latest PishDada.exe is freshly built
Write-Host "1. Building latest dist\PishDada.exe..." -ForegroundColor Cyan
& powershell -ExecutionPolicy Bypass -File "build.ps1"
if ($LASTEXITCODE -ne 0) { throw "build.ps1 failed!" }

# 2. Pack clean dist payload into ZIP (exclude stale bee-logo.svg if present)
$stageDir = Join-Path $Root "installer\_stage"
$payloadZip = Join-Path $Root "installer\PishDadaPayload.zip"
if (Test-Path $stageDir) { Remove-Item $stageDir -Recurse -Force }
if (Test-Path $payloadZip) { Remove-Item $payloadZip -Force }

Copy-Item -Path (Join-Path $Root "dist") -Destination $stageDir -Recurse -Force
Remove-Item (Join-Path $stageDir "PishDada-Setup.exe") -Force -ErrorAction SilentlyContinue
Remove-Item (Join-Path $stageDir "ui\bee-logo.svg") -Force -ErrorAction SilentlyContinue

Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::CreateFromDirectory(
    $stageDir,
    $payloadZip,
    [System.IO.Compression.CompressionLevel]::Optimal,
    $false
)
Remove-Item $stageDir -Recurse -Force
$zipKb = [Math]::Round((Get-Item $payloadZip).Length / 1KB, 1)
Write-Host "2. Packed embedded payload: $zipKb KB" -ForegroundColor Gray

# 3. Compile single-file PishDada-Setup.exe (native C# 5.0, zero external dependencies!)
$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$outSetup = Join-Path $Root "dist\PishDada-Setup.exe"
$icoFile = Join-Path $Root "assets\pishdada.ico"
$mascotPng = Join-Path $Root "assets\pishdada-cat-mascot.png"
$setupCs = Join-Path $Root "installer\SetupApp.cs"

$cscArgs = @(
    "/nologo",
    "/target:winexe",
    "/platform:x64",
    "/optimize+",
    "/utf8output",
    "/out:$outSetup",
    "/win32icon:$icoFile",
    "/resource:$payloadZip,PishDadaPayload.zip",
    "/resource:$mascotPng,pishdada-cat-mascot.png",
    "/reference:System.dll",
    "/reference:System.Core.dll",
    "/reference:System.Drawing.dll",
    "/reference:System.Windows.Forms.dll",
    "/reference:System.IO.Compression.dll",
    "/reference:System.IO.Compression.FileSystem.dll",
    $setupCs
)

Write-Host "3. Compiling single-file PishDada-Setup.exe..." -ForegroundColor Cyan
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed building installer (code $LASTEXITCODE)" }

Remove-Item $payloadZip -Force -ErrorAction SilentlyContinue
$setupMb = [Math]::Round((Get-Item $outSetup).Length / 1MB, 2)
Write-Host "Installer built successfully: $outSetup ($setupMb MB)" -ForegroundColor Green

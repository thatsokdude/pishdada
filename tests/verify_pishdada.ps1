$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

$MediaDir = Join-Path $Root "tests\media"
$OutDir = Join-Path $Root "tests\output"
New-Item -ItemType Directory -Path $MediaDir, $OutDir -Force | Out-Null

Write-Host "1. Generating realistic test media (1080p, 4K UHD, silent, audio)..." -ForegroundColor Cyan

$clipA = Join-Path $MediaDir "clip_a_1080p.mp4"
$clipB = Join-Path $MediaDir "clip_b_1080p.mp4"
$clip4k = Join-Path $MediaDir "clip_4k_uhd.mp4"
$clipSilent = Join-Path $MediaDir "clip_noaudio.mp4"
$musicWav = Join-Path $MediaDir "music_bg.wav"

if (-not (Test-Path $clipA)) {
    & ffmpeg -y -v error -f lavfi -i "testsrc2=size=1920x1080:rate=30:duration=6" -f lavfi -i "sine=frequency=440:sample_rate=48000:duration=6" -c:v libx264 -b:v 10M -pix_fmt yuv420p -c:a aac -b:a 192k $clipA
}
if (-not (Test-Path $clipB)) {
    & ffmpeg -y -v error -f lavfi -i "smptehdbars=size=1920x1080:rate=30:duration=5" -f lavfi -i "sine=frequency=660:sample_rate=48000:duration=5" -c:v libx264 -b:v 9M -pix_fmt yuv420p -c:a aac -b:a 192k $clipB
}
if (-not (Test-Path $clip4k)) {
    & ffmpeg -y -v error -f lavfi -i "gradients=size=3840x2160:rate=30:duration=4" -f lavfi -i "sine=frequency=523:sample_rate=48000:duration=4" -c:v libx264 -b:v 28M -pix_fmt yuv420p -c:a aac -b:a 192k $clip4k
}
if (-not (Test-Path $clipSilent)) {
    & ffmpeg -y -v error -f lavfi -i "color=c=0x1e293b:size=1280x720:rate=30:duration=3" -c:v libx264 -pix_fmt yuv420p $clipSilent
}
if (-not (Test-Path $musicWav)) {
    & ffmpeg -y -v error -f lavfi -i "aevalsrc=0.15*sin(2*PI*220*t)+0.1*sin(2*PI*330*t):s=48000:d=6" $musicWav
}

Write-Host "2. Starting PishDada.exe --server-only --port 18765..." -ForegroundColor Cyan
$exe = Join-Path $Root "dist\PishDada.exe"
$srv = Start-Process -FilePath $exe -ArgumentList "--server-only --port 18765" -PassThru -NoNewWindow
Start-Sleep -Seconds 2

try {
    $base = "http://127.0.0.1:18765"
    $health = Invoke-RestMethod -Uri "$base/api/health" -TimeoutSec 10
    Write-Host "Health OK: $($health.app) $($health.version) | FFmpeg: $($health.ffmpegVersion)" -ForegroundColor Green
    $availEncs = ($health.encoders | Where-Object { $_.available } | ForEach-Object { $_.id }) -join ", "
    Write-Host "Available encoders: $availEncs" -ForegroundColor Gray

    # Import all test clips
    $importBody = @{ paths = @($clipA, $clipB, $clip4k, $clipSilent, $musicWav) } | ConvertTo-Json
    $imported = Invoke-RestMethod -Uri "$base/api/media/import-paths" -Method Post -ContentType "application/json" -Body $importBody
    $mA = $imported[0]
    $mB = $imported[1]
    $m4k = $imported[2]
    $mSilent = $imported[3]
    $mMusic = $imported[4]
    Write-Host "Imported 5 test media items. 4K size: $([Math]::Round($m4k.sizeBytes/1MB,2)) MB" -ForegroundColor Green

    function Wait-Export($jobId) {
        for ($i = 0; $i -lt 240; $i++) {
            Start-Sleep -Milliseconds 500
            $st = Invoke-RestMethod -Uri "$base/api/export/$jobId"
            if ($st.state -eq "done") { return $st }
            if ($st.state -eq "error" -or $st.state -eq "cancelled") { throw "Export failed ($($st.state)): $($st.error)" }
        }
        throw "Export timed out"
    }

    # Test A: 4K UHD HEVC High-Efficiency Export
    Write-Host "`n[Test A] 4K UHD HEVC (Max Quality / Small Size)..." -ForegroundColor Cyan
    $out4k = Join-Path $OutDir "test_4k_hevc.mp4"
    $req4k = @{
        clips = @(@{ id="c1"; mediaId=$m4k.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=4; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 })
        outputPath = $out4k
        codec = "hevc"
        preset = "max_quality"
        customCrf = 22
        resolution = "2160p"
        fps = "source"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 5
    $job4k = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $req4k).jobId
    $res4k = Wait-Export $job4k
    $probe4k = (& ffprobe -v quiet -print_format json -show_streams $out4k) | ConvertFrom-Json
    $v4k = $probe4k.streams | Where-Object { $_.codec_type -eq "video" } | Select-Object -First 1
    $ssimOut = (cmd /c "ffmpeg -v info -i `"$out4k`" -i `"$clip4k`" -lavfi ssim -f null - 2>&1") | Select-String "All:" | Select-Object -Last 1
    Write-Host "  4K Result: $($v4k.width)x$($v4k.height) $($v4k.codec_name) | $([Math]::Round($res4k.sourceSizeBytes/1MB,2)) MB -> $([Math]::Round($res4k.outputSizeBytes/1MB,2)) MB (Saved $($res4k.savingsPercent)%) | Encoder: $($res4k.encoderUsed) | $ssimOut" -ForegroundColor Green
    if ($v4k.width -ne 3840 -or $v4k.height -ne 2160) { throw "4K resolution mismatch!" }

    # Test B: AV1 Ultra Compact Export
    Write-Host "`n[Test B] AV1 Ultra Compact Export..." -ForegroundColor Cyan
    $outAv1 = Join-Path $OutDir "test_av1_compact.mp4"
    $reqAv1 = @{
        clips = @(@{ id="c2"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=4; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 })
        outputPath = $outAv1
        codec = "av1"
        preset = "ultra_compact"
        customCrf = 36
        resolution = "source"
        fps = "source"
        container = "mp4"
        useHardware = $false
    } | ConvertTo-Json -Depth 5
    $jobAv1 = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqAv1).jobId
    $resAv1 = Wait-Export $jobAv1
    Write-Host "  AV1 Result: $([Math]::Round($resAv1.sourceSizeBytes/1MB,2)) MB -> $([Math]::Round($resAv1.outputSizeBytes/1MB,2)) MB (Saved $($resAv1.savingsPercent)%) | Encoder: $($resAv1.encoderUsed)" -ForegroundColor Green

    # Test C: Lossless Stream Copy Cut & Merge
    Write-Host "`n[Test C] Lossless Stream Copy Cut & Merge..." -ForegroundColor Cyan
    $outCopy = Join-Path $OutDir "test_stream_copy.mp4"
    $reqCopy = @{
        clips = @(
            @{ id="c3a"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=1; trimEnd=3; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 },
            @{ id="c3b"; mediaId=$mA.id; track="v1"; timelineStart=2; trimStart=3.5; trimEnd=5.5; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 }
        )
        outputPath = $outCopy
        codec = "copy"
        preset = "max_quality"
        resolution = "source"
        fps = "source"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 5
    $jobCopy = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqCopy).jobId
    $resCopy = Wait-Export $jobCopy
    Write-Host "  Stream Copy Result: $([Math]::Round($resCopy.outputSizeBytes/1MB,2)) MB in $($resCopy.elapsedSeconds)s | Encoder: $($resCopy.encoderUsed)" -ForegroundColor Green

    # Test D: Multi-track Edit (Trim + Crop + Fade In/Out + Silent Video + Track A1 Audio Mix)
    Write-Host "`n[Test D] Multi-track Edit (Crop + Fades + Silent Clip + Track A1 Music)..." -ForegroundColor Cyan
    $outMulti = Join-Path $OutDir "test_multitrack.mp4"
    $reqMulti = @{
        clips = @(
            @{ id="m1"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=0.5; trimEnd=3.0; volume=0.7; muted=$false; fadeIn=0.5; fadeOut=0; cropX=0.1; cropY=0.1; cropW=0.8; cropH=0.8 },
            @{ id="m2"; mediaId=$mSilent.id; track="v1"; timelineStart=2.5; trimStart=0; trimEnd=1.5; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 },
            @{ id="m3"; mediaId=$mB.id; track="v1"; timelineStart=4.0; trimStart=0; trimEnd=2.0; volume=1; muted=$false; fadeIn=0; fadeOut=0.5; cropX=0; cropY=0; cropW=1; cropH=1 },
            @{ id="a1"; mediaId=$mMusic.id; track="a1"; timelineStart=0; trimStart=0; trimEnd=5.5; volume=0.5; muted=$false; fadeIn=0.5; fadeOut=0.5; cropX=0; cropY=0; cropW=1; cropH=1 }
        )
        outputPath = $outMulti
        codec = "h264"
        preset = "balanced"
        resolution = "1080p"
        fps = "30"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 5
    $jobMulti = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqMulti).jobId
    $resMulti = Wait-Export $jobMulti
    $probeMulti = (& ffprobe -v quiet -print_format json -show_format -show_streams $outMulti) | ConvertFrom-Json
    $durMulti = [double]$probeMulti.format.duration
    Write-Host "  Multi-track Result: Duration=${durMulti}s | $([Math]::Round($resMulti.outputSizeBytes/1MB,2)) MB | Encoder: $($resMulti.encoderUsed)" -ForegroundColor Green

    # Test E: Still Image Extended (4.0s) + Video Freeze-Extended (+2.0s past 3.0s source)
    Write-Host "`n[Test E] Extended Still Image (4.0s) + Freeze-Extended Video (5.0s from 3.0s clip)..." -ForegroundColor Cyan
    $imgPath = Join-Path $Root "assets\pishdada-cat-mascot.png"
    $imgImport = Invoke-RestMethod -Uri "$base/api/media/import-paths" -Method Post -ContentType "application/json" -Body (@{ paths = @($imgPath) } | ConvertTo-Json)
    $mImg = $imgImport[0]
    if (-not $mImg.isImage) { throw "Image was not detected as isImage=true!" }

    $outExt = Join-Path $OutDir "test_extended_img_vid.mp4"
    $reqExt = @{
        clips = @(
            @{ id="e1"; mediaId=$mImg.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=4.0; volume=1; muted=$false; fadeIn=0.4; fadeOut=0.4; cropX=0; cropY=0; cropW=1; cropH=1 },
            @{ id="e2"; mediaId=$mSilent.id; track="v1"; timelineStart=4.0; trimStart=0; trimEnd=5.0; volume=1; muted=$false; fadeIn=0; fadeOut=0.3; cropX=0; cropY=0; cropW=1; cropH=1 }
        )
        outputPath = $outExt
        codec = "h264"
        preset = "balanced"
        resolution = "720p"
        fps = "30"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 5
    $jobExt = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqExt).jobId
    $resExt = Wait-Export $jobExt
    $probeExt = (& ffprobe -v quiet -print_format json -show_format $outExt) | ConvertFrom-Json
    $durExt = [double]$probeExt.format.duration
    Write-Host "  Extended Image+Video Result: Duration=${durExt}s (expected ~9.0s) | $([Math]::Round($resExt.outputSizeBytes/1MB,2)) MB | Encoder: $($resExt.encoderUsed)" -ForegroundColor Green
    if ([Math]::Abs($durExt - 9.0) -gt 0.25) { throw "Extended duration mismatch! Got ${durExt}s, expected ~9.0s" }

    # Test F: Millisecond Trim (0.125s -> 2.625s = 2.500s) + Rate Stretch (2.0x -> expected ~1.25s)
    Write-Host "`n[Test F] Millisecond Trim + Rate Stretch 2.0x Export..." -ForegroundColor Cyan
    $outRate = Join-Path $OutDir "test_ms_ratestretch.mp4"
    $reqRate = @{
        clips = @(
            @{ id="r1"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=0.125; trimEnd=2.625; speed=2.0; volume=1; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1 }
        )
        outputPath = $outRate
        codec = "h264"
        preset = "balanced"
        resolution = "720p"
        fps = "30"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 5
    $jobRate = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqRate).jobId
    $resRate = Wait-Export $jobRate
    $probeRate = (& ffprobe -v quiet -print_format json -show_format $outRate) | ConvertFrom-Json
    $durRate = [double]$probeRate.format.duration
    Write-Host "  Rate Stretch Result: Duration=${durRate}s (expected ~1.25s) | $([Math]::Round($resRate.outputSizeBytes/1MB,2)) MB | Encoder: $($resRate.encoderUsed)" -ForegroundColor Green
    if ([Math]::Abs($durRate - 1.25) -gt 0.2) { throw "Rate stretch duration mismatch! Got ${durRate}s, expected ~1.25s" }

    # Test G: Multi-Layer V1 + V2 Keyframe-Animated Overlay + Dual Audio A1/A2 dB Mix + Cross Dissolve
    Write-Host "`n[Test G] Multi-Layer V1+V2 Keyframe-Animated Overlay + Dual Audio (dB) + Cross Dissolve..." -ForegroundColor Cyan
    $outLayer = Join-Path $OutDir "test_multilayer_kf_db.mp4"
    $reqLayer = @{
        clips = @(
            @{ id="v1a"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=3.0; speed=1.0; volume=1; volumeDb=0; hasVolumeDb=$true; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1; posX=0; posY=0; scale=100; rotation=0; opacity=100; keyframes=@(); transitionIn="none"; transitionDur=0.5 },
            @{ id="v2img"; mediaId=$mImg.id; track="v2"; timelineStart=0.5; trimStart=0; trimEnd=2.5; speed=1.0; volume=1; volumeDb=0; hasVolumeDb=$true; muted=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1; posX=-240; posY=-60; scale=45; rotation=-12; opacity=92; transitionIn="cross_dissolve"; transitionDur=0.5; keyframes=@(
                @{ time=0.0; posX=-240; posY=-60; scale=45; rotation=-12; opacity=92; easing="ease" },
                @{ time=2.0; posX=240; posY=60; scale=55; rotation=12; opacity=100; easing="ease" }
            ) },
            @{ id="a1mix"; mediaId=$mMusic.id; track="a1"; timelineStart=0; trimStart=0; trimEnd=3.0; speed=1.0; volume=1.4125; volumeDb=3.0; hasVolumeDb=$true; muted=$false; fadeIn=0.2; fadeOut=0.2; cropX=0; cropY=0; cropW=1; cropH=1 },
            @{ id="a2mix"; mediaId=$mB.id; track="a2"; timelineStart=0.5; trimStart=0; trimEnd=2.5; speed=1.0; volume=0.5012; volumeDb=-6.0; hasVolumeDb=$true; muted=$false; fadeIn=0.2; fadeOut=0.2; cropX=0; cropY=0; cropW=1; cropH=1 }
        )
        hiddenTracks = @()
        mutedTracks = @()
        outputPath = $outLayer
        codec = "h264"
        preset = "balanced"
        resolution = "720p"
        fps = "30"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 8
    $jobLayer = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqLayer).jobId
    $resLayer = Wait-Export $jobLayer
    $probeLayer = (& ffprobe -v quiet -print_format json -show_format -show_streams $outLayer) | ConvertFrom-Json
    $durLayer = [double]$probeLayer.format.duration
    $hasVidG = @($probeLayer.streams | Where-Object { $_.codec_type -eq "video" }).Count -gt 0
    $hasAudG = @($probeLayer.streams | Where-Object { $_.codec_type -eq "audio" }).Count -gt 0
    Write-Host "  Multi-Layer Result: Duration=${durLayer}s (expected ~3.0s) | Video=$hasVidG Audio=$hasAudG | $([Math]::Round($resLayer.outputSizeBytes/1MB,2)) MB | Encoder: $($resLayer.encoderUsed)" -ForegroundColor Green
    if (-not $hasVidG -or -not $hasAudG) { throw "Multi-layer export missing video or audio stream!" }
    if ([Math]::Abs($durLayer - 3.0) -gt 0.25) { throw "Multi-layer duration mismatch! Got ${durLayer}s, expected ~3.0s" }

    # Test H: Merged Batch Media Compressor (WAV -> MP3 Auto + Silent Video -> MP4 H.265 + Non-Clobber Check)
    Write-Host "`n[Test H] Batch Media Compressor (WAV->MP3 Auto + MP4 H.265 + Non-Clobber)..." -ForegroundColor Cyan
    $batchDir = Join-Path $OutDir "batch_out"
    New-Item -ItemType Directory -Path $batchDir -Force | Out-Null
    $batchReq = @{
        items = @(
            @{ jobId="bj1"; mediaId=$mMusic.id },
            @{ jobId="bj2"; mediaId=$mSilent.id }
        )
        preset = "balanced"
        audioFormat = "auto"
        videoFormat = "mp4_h265"
        outputDir = $batchDir
    } | ConvertTo-Json -Depth 5
    $batchId = (Invoke-RestMethod -Uri "$base/api/batch/start" -Method Post -ContentType "application/json" -Body $batchReq).batchId
    $batchRes = $null
    for ($i = 0; $i -lt 180; $i++) {
        Start-Sleep -Milliseconds 350
        $stB = Invoke-RestMethod -Uri "$base/api/batch/$batchId"
        if ($stB.state -ne "running") { $batchRes = $stB; break }
    }
    if ($null -eq $batchRes -or $batchRes.doneCount -ne 2 -or $batchRes.errorCount -ne 0) {
        throw "Batch compressor failed: $($batchRes | ConvertTo-Json -Depth 5)"
    }
    $jAudio = $batchRes.jobs[0]
    $jVideo = $batchRes.jobs[1]
    if (-not $jAudio.outputPath.EndsWith(".mp3") -or -not (Test-Path $jAudio.outputPath)) { throw "WAV->MP3 output missing or wrong ext: $($jAudio.outputPath)" }
    if (-not $jVideo.outputPath.EndsWith(".mp4") -or -not (Test-Path $jVideo.outputPath)) { throw "Video->MP4 H.265 output missing: $($jVideo.outputPath)" }
    if ($jAudio.outputSizeBytes -ge $jAudio.inputSizeBytes) { throw "WAV->MP3 did not shrink file!" }
    Write-Host "  Batch Audio (WAV->MP3): $([Math]::Round($jAudio.inputSizeBytes/1KB,1)) KB -> $([Math]::Round($jAudio.outputSizeBytes/1KB,1)) KB (Saved $($jAudio.savingsPercent)%)" -ForegroundColor Green
    Write-Host "  Batch Video (MP4 H.265): $([Math]::Round($jVideo.inputSizeBytes/1KB,1)) KB -> $([Math]::Round($jVideo.outputSizeBytes/1KB,1)) KB (Saved $($jVideo.savingsPercent)%)" -ForegroundColor Green

    # Second run to same folder must NOT clobber existing output!
    $batchId2 = (Invoke-RestMethod -Uri "$base/api/batch/start" -Method Post -ContentType "application/json" -Body (@{ items=@(@{ jobId="bj3"; mediaId=$mMusic.id }); preset="smallest"; audioFormat="auto"; videoFormat="mp4_h264"; outputDir=$batchDir } | ConvertTo-Json -Depth 5)).batchId
    $batchRes2 = $null
    for ($i = 0; $i -lt 120; $i++) {
        Start-Sleep -Milliseconds 300
        $stB2 = Invoke-RestMethod -Uri "$base/api/batch/$batchId2"
        if ($stB2.state -ne "running") { $batchRes2 = $stB2; break }
    }
    if ($batchRes2.jobs[0].outputPath -eq $jAudio.outputPath) { throw "Batch compressor clobbered existing output file!" }
    Write-Host "  Non-Clobber Verified: $($batchRes2.jobs[0].outputPath)" -ForegroundColor Green

    # Test I: YouTube 4K Ultra-Fast Profile (3840x2160 HEVC + BT.709 + 48kHz AAC)
    Write-Host "`n[Test I] YouTube 4K Fast Export (3840x2160 HEVC + BT.709)..." -ForegroundColor Cyan
    $outYt = Join-Path $OutDir "test_youtube_4k.mp4"
    $reqYt = @{
        clips = @(@{ id="yt1"; mediaId=$m4k.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=3.0; speed=1.0; volume=1; volumeDb=0; hasVolumeDb=$true; muted=$false; disabled=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1; posX=0; posY=0; scale=100; rotation=0; opacity=100; keyframes=@(); transitionIn="none"; transitionDur=0.5 })
        socialProfile = "youtube_4k"
        scaleMode = "fit"
        outputPath = $outYt
        codec = "hevc"
        preset = "max_quality"
        resolution = "2160p"
        fps = "source"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 6
    $jobYt = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqYt).jobId
    $resYt = Wait-Export $jobYt
    $probeYt = (& ffprobe -v quiet -print_format json -show_streams $outYt) | ConvertFrom-Json
    $vYt = $probeYt.streams | Where-Object { $_.codec_type -eq "video" } | Select-Object -First 1
    Write-Host "  YouTube 4K Result: $($vYt.width)x$($vYt.height) $($vYt.codec_name) color=$($vYt.color_primaries) | Saved $($resYt.savingsPercent)% | $([Math]::Round($resYt.outputSizeBytes/1MB,2)) MB" -ForegroundColor Green
    if ($vYt.width -ne 3840 -or $vYt.height -ne 2160) { throw "YouTube 4K resolution mismatch!" }

    # Test J: Instagram Reels 4K Vertical 9:16 (2160x3840 Smart Fill Crop) + In->Out Export Range (0.5s..2.5s = 2.0s)
    Write-Host "`n[Test J] Instagram Reels 4K 9:16 (2160x3840 Fill Crop) + In->Out Range (2.0s)..." -ForegroundColor Cyan
    $outIg = Join-Path $OutDir "test_instagram_reels_4k.mp4"
    $reqIg = @{
        clips = @(@{ id="ig1"; mediaId=$mA.id; track="v1"; timelineStart=0; trimStart=0; trimEnd=5.0; speed=1.0; volume=1; volumeDb=0; hasVolumeDb=$true; muted=$false; disabled=$false; fadeIn=0; fadeOut=0; cropX=0; cropY=0; cropW=1; cropH=1; posX=0; posY=0; scale=100; rotation=0; opacity=100; keyframes=@(); transitionIn="none"; transitionDur=0.5 })
        socialProfile = "instagram_reels_4k"
        scaleMode = "fill"
        rangeIn = 0.5
        rangeOut = 2.5
        outputPath = $outIg
        codec = "hevc"
        preset = "max_quality"
        resolution = "vertical_2160p"
        fps = "30"
        container = "mp4"
        useHardware = $true
    } | ConvertTo-Json -Depth 6
    $jobIg = (Invoke-RestMethod -Uri "$base/api/export" -Method Post -ContentType "application/json" -Body $reqIg).jobId
    $resIg = Wait-Export $jobIg
    $probeIg = (& ffprobe -v quiet -print_format json -show_format -show_streams $outIg) | ConvertFrom-Json
    $vIg = $probeIg.streams | Where-Object { $_.codec_type -eq "video" } | Select-Object -First 1
    $durIg = [double]$probeIg.format.duration
    Write-Host "  Instagram Reels 4K Result: $($vIg.width)x$($vIg.height) $($vIg.codec_name) | Duration=${durIg}s (expected ~2.0s) | $([Math]::Round($resIg.outputSizeBytes/1MB,2)) MB" -ForegroundColor Green
    if ($vIg.width -ne 2160 -or $vIg.height -ne 3840) { throw "Instagram Reels 4K resolution mismatch! Got $($vIg.width)x$($vIg.height)" }
    if ([Math]::Abs($durIg - 2.0) -gt 0.25) { throw "In->Out range export duration mismatch! Got ${durIg}s, expected ~2.0s" }

    Write-Host "`nALL AUTOMATED TESTS (A-J) PASSED!" -ForegroundColor Green
} finally {
    if ($srv -and -not $srv.HasExited) {
        Stop-Process -Id $srv.Id -Force -ErrorAction SilentlyContinue
    }
}

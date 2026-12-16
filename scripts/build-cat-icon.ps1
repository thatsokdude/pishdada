param(
    [string]$MascotRaw = "assets\pishdada-cat-mascot-raw.png",
    [string]$IconRaw = "assets\pishdada-icon-raw.png",
    [string]$MascotOut = "assets\pishdada-cat-mascot.png",
    [string]$AvatarOut = "assets\pishdada-avatar.png",
    [string]$IcoOut = "assets\pishdada.ico"
)

$ErrorActionPreference = "Stop"
Add-Type -AssemblyName System.Drawing

function Remove-ExteriorWhite {
    param([System.Drawing.Bitmap]$Src, [int]$TargetSize, [int]$Thresh = 236)

    # Convert to 32bppArgb
    $bmp = New-Object System.Drawing.Bitmap($Src.Width, $Src.Height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.DrawImage($Src, 0, 0, $Src.Width, $Src.Height)
    $g.Dispose()

    $w = $bmp.Width
    $h = $bmp.Height
    $rect = New-Object System.Drawing.Rectangle(0, 0, $w, $h)
    $data = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadWrite, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)

    try {
        $byteCount = $data.Stride * $h
        $bytes = New-Object byte[] $byteCount
        [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $byteCount)

        $visited = New-Object bool[] ($w * $h)
        $queue = New-Object System.Collections.Generic.Queue[int]

        # Seed all 4 border edges
        for ($x = 0; $x -lt $w; $x++) {
            $queue.Enqueue($x)
            $queue.Enqueue(($h - 1) * $w + $x)
        }
        for ($y = 0; $y -lt $h; $y++) {
            $queue.Enqueue($y * $w)
            $queue.Enqueue($y * $w + ($w - 1))
        }

        $stride = $data.Stride
        while ($queue.Count -gt 0) {
            $idx = $queue.Dequeue()
            if ($visited[$idx]) { continue }
            $visited[$idx] = $true

            $px = $idx % $w
            $py = [Math]::Floor($idx / $w)
            $off = $py * $stride + $px * 4

            $b = $bytes[$off]
            $gr = $bytes[$off + 1]
            $r = $bytes[$off + 2]

            if ($r -ge $Thresh -and $gr -ge $Thresh -and $b -ge ($Thresh - 4)) {
                $bytes[$off + 3] = 0
                if ($px -gt 0 -and -not $visited[$idx - 1]) { $queue.Enqueue($idx - 1) }
                if ($px -lt ($w - 1) -and -not $visited[$idx + 1]) { $queue.Enqueue($idx + 1) }
                if ($py -gt 0 -and -not $visited[$idx - $w]) { $queue.Enqueue($idx - $w) }
                if ($py -lt ($h - 1) -and -not $visited[$idx + $w]) { $queue.Enqueue($idx + $w) }
            }
        }

        # Soft 1px alpha feather on pixels adjacent to transparent background
        for ($y = 1; $y -lt ($h - 1); $y++) {
            for ($x = 1; $x -lt ($w - 1); $x++) {
                $idx = $y * $w + $x
                $off = $y * $stride + $x * 4
                if ($bytes[$off + 3] -gt 0) {
                    $hasTransNeighbor = (
                        $bytes[$off - 4 + 3] -eq 0 -or
                        $bytes[$off + 4 + 3] -eq 0 -or
                        $bytes[$off - $stride + 3] -eq 0 -or
                        $bytes[$off + $stride + 3] -eq 0
                    )
                    if ($hasTransNeighbor) {
                        $lum = ($bytes[$off + 2] + $bytes[$off + 1] + $bytes[$off]) / 3.0
                        if ($lum -gt 215) {
                            $bytes[$off + 3] = [byte]([Math]::Max(40, 255 - (($lum - 215) * 4.5)))
                        }
                    }
                }
            }
        }

        [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $data.Scan0, $byteCount)
    } finally {
        $bmp.UnlockBits($data)
    }

    # Resize to TargetSize
    $outBmp = New-Object System.Drawing.Bitmap($TargetSize, $TargetSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $gOut = [System.Drawing.Graphics]::FromImage($outBmp)
    $gOut.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $gOut.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gOut.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $gOut.Clear([System.Drawing.Color]::Transparent)
    $gOut.DrawImage($bmp, 0, 0, $TargetSize, $TargetSize)
    $gOut.Dispose()
    $bmp.Dispose()
    return $outBmp
}

if (-not (Test-Path $MascotRaw)) { throw "Missing $MascotRaw" }
if (-not (Test-Path $IconRaw)) { throw "Missing $IconRaw" }

$mSrc = New-Object System.Drawing.Bitmap([System.IO.Path]::GetFullPath($MascotRaw))
try {
    $mascot512 = Remove-ExteriorWhite -Src $mSrc -TargetSize 512 -Thresh 238
    $mascot512.Save([System.IO.Path]::GetFullPath($MascotOut), [System.Drawing.Imaging.ImageFormat]::Png)
    $mascot512.Dispose()
} finally {
    $mSrc.Dispose()
}

$iSrc = New-Object System.Drawing.Bitmap([System.IO.Path]::GetFullPath($IconRaw))
try {
    $icon256 = Remove-ExteriorWhite -Src $iSrc -TargetSize 256 -Thresh 238
    try {
        # Save 64x64 avatar
        $avatar64 = New-Object System.Drawing.Bitmap(64, 64, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
        $gA = [System.Drawing.Graphics]::FromImage($avatar64)
        $gA.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
        $gA.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $gA.Clear([System.Drawing.Color]::Transparent)
        $gA.DrawImage($icon256, 0, 0, 64, 64)
        $gA.Dispose()
        $avatar64.Save([System.IO.Path]::GetFullPath($AvatarOut), [System.Drawing.Imaging.ImageFormat]::Png)
        $avatar64.Dispose()

        # Pack multi-size PNG-in-ICO
        $sizes = @(16, 32, 48, 64, 128, 256)
        $pngBlobs = New-Object System.Collections.Generic.List[byte[]]
        foreach ($sz in $sizes) {
            $b = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
            $gb = [System.Drawing.Graphics]::FromImage($b)
            $gb.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
            $gb.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $gb.Clear([System.Drawing.Color]::Transparent)
            $gb.DrawImage($icon256, 0, 0, $sz, $sz)
            $gb.Dispose()
            $ms = New-Object System.IO.MemoryStream
            $b.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
            $pngBlobs.Add($ms.ToArray())
            $ms.Dispose()
            $b.Dispose()
        }

        $fs = [System.IO.File]::Create([System.IO.Path]::GetFullPath($IcoOut))
        $bw = New-Object System.IO.BinaryWriter($fs)
        try {
            $bw.Write([uint16]0)
            $bw.Write([uint16]1)
            $bw.Write([uint16]$sizes.Count)
            $offset = 6 + (16 * $sizes.Count)
            for ($i = 0; $i -lt $sizes.Count; $i++) {
                $sz = $sizes[$i]
                $dim = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
                $blob = $pngBlobs[$i]
                $bw.Write($dim)
                $bw.Write($dim)
                $bw.Write([byte]0)
                $bw.Write([byte]0)
                $bw.Write([uint16]1)
                $bw.Write([uint16]32)
                $bw.Write([uint32]$blob.Length)
                $bw.Write([uint32]$offset)
                $offset += $blob.Length
            }
            foreach ($blob in $pngBlobs) { $bw.Write($blob) }
        } finally {
            $bw.Dispose()
            $fs.Dispose()
        }
    } finally {
        $icon256.Dispose()
    }
} finally {
    $iSrc.Dispose()
}

Write-Output "Generated $MascotOut, $AvatarOut, and $IcoOut"

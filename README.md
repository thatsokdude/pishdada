<div align="center">

<img src="assets/banner.jpg" alt="Pish Dada — Video Editor & Batch Media Compressor" width="100%" />

# Pish Dada

**Lightweight Multi-Layer Video Editor & Perceptually Lossless Batch Media Compressor for Windows**

[![Platform](https://img.shields.io/badge/Platform-Windows%20x64-f4c8a3?style=flat-square&labelColor=221d19)](https://github.com/thatsokdude/pishdada)
[![Version](https://img.shields.io/badge/Version-2.1.0-c9dcf6?style=flat-square&labelColor=221d19)](https://github.com/thatsokdude/pishdada/releases/latest)
[![Runtime](https://img.shields.io/badge/Shell-.NET%20WinForms%20%2B%20WebView2-bde7db?style=flat-square&labelColor=221d19)](https://github.com/thatsokdude/pishdada)
[![Engine](https://img.shields.io/badge/Engine-FFmpeg%20%2F%20FFprobe-fde9d6?style=flat-square&labelColor=221d19)](https://ffmpeg.org/)
[![License](https://img.shields.io/badge/License-MIT-d96b86?style=flat-square&labelColor=221d19)](LICENSE)

</div>

---

## Download (Windows x64)

| Package | Direct Download | Notes |
| --- | --- | --- |
| **Windows Installer** *(Recommended)* | [**Download `PishDada-Setup.exe`**](https://github.com/thatsokdude/pishdada/releases/latest/download/PishDada-Setup.exe) | ~1.1 MB single-file installer · No admin rights required · Start Menu/Desktop shortcuts & clean uninstaller |
| **Portable App** *(Direct Run)* | [**Download `PishDada-Portable-win-x64.zip`**](https://github.com/thatsokdude/pishdada/releases/latest/download/PishDada-Portable-win-x64.zip) | ~860 KB · Unzip anywhere and run `PishDada.exe` directly |

Browse all versions and SHA-256 checksums on the [**Releases**](https://github.com/thatsokdude/pishdada/releases) page.

> **Prerequisite:** Requires FFmpeg & FFprobe on `PATH` (install in one command: `winget install Gyan.FFmpeg`).

---

## What is Pish Dada?

**Pish Dada** is an open-source, ultra-lightweight (~1.7 MB installed, no admin rights required) Windows desktop studio that combines two everyday creator tools in a warm frosted Liquid Glass interface:

1. **Multi-Layer Video Editor** — A Premiere-inspired timeline editor with unlimited video/audio layers, filmstrip thumbnails, live stereo VU meter, sequence markers, In/Out export ranges, keyframe motion controls, audio-sample precision stepping (down to `20.8 µs`), interactive cropping, transitions, and one-click YouTube/Instagram 4K export profiles.
2. **Batch Media Compressor** — A fast drag-and-drop queue for shrinking folders of video and audio files (WAV/FLAC to MP3/M4A/Opus/FLAC, and MP4/MOV/MKV/AVI/WebM to H.264/H.265) with perceptually lossless presets and real-time savings tracking.

Instead of bundling a heavy browser runtime, Pish Dada compiles into a tiny native C# WinForms + **Microsoft WebView2** shell backed by an embedded local HTTP server (`LocalServer.cs`) and **FFmpeg / FFprobe**.

---

## Features

### Video Editor Studio
- **Project Assets Bin**: Search imported media, filter by `All` / `Video` / `Img` / `Audio`, and switch between List and Grid views.
- **Dynamic Multi-Track Timeline**: Unlimited Video overlay tracks (`V1`, `V2`, `V3`...) and simultaneous Audio tracks (`A1`, `A2`, `A3`...) with filmstrip video thumbnails, adjustable track height (`↕-`/`↕+`), color labels, clip enable/disable (`Shift+E`), and track hide/mute/solo controls.
- **10-Tool Premiere-Style Dock + Pro Fast Cuts**:
  - Selection (`V`), Track Select Forward (`A`), Ripple Edit (`B`), Rolling Edit (`N`), Rate Stretch (`R`), Razor (`C` — `Shift+Click` cuts all tracks), Slip (`Y`), Crop Frame (`K`), Hand (`H`), and Zoom (`Z`).
  - Instant **Ripple Trim Left / Right to Playhead** (`Q` / `W`), **In/Out Export Range** (`I` / `O` / `Alt+X`), **Sequence Markers** (`Shift+M`), **Alt+Drag** clip duplication, and **Copy/Paste** (`Ctrl+C` / `Ctrl+V`).
- **Live Stereo Audio Level Meter**: Real-time left/right master dB VU meter beside the timeline, paired with dB gain (`-48 dB` to `+12 dB`), mute, Fade In/Out, and one-click **Detach Audio to Track A1**.
- **Sample-Accurate Precision**: Step and zoom down to **1 audio sample (`20.8 µs`)**, `1 ms`, `10 ms`, or `1 frame`, with magnetic snapping, ripple mode, gap closing, and Undo/Redo history.
- **Motion, Transform & Keyframes**: Position X/Y (with direct drag-to-reposition on the preview canvas), Scale (`10–300%`), Rotation (`-180°` to `+180°`), Opacity (`0–100%`), and Linear/Ease keyframe interpolation.
- **Transitions & Interactive Crop**: Cross Dissolve and Dip to Black edit-point transitions, plus an on-preview interactive crop box with `Source`, `16:9`, `9:16`, `1:1`, and `4:5` aspect presets.

### Smart High-Efficiency Export & Social Profiles
- **One-Click Platform Profiles**:
  - **YouTube 4K Fast** (`3840×2160` HEVC, BT.709, ~80% smaller) & **YouTube 1080p**
  - **Instagram Reels 4K** (`2160×3840` 9:16 Smart Fill), **Instagram Reels HD** (`1080×1920` H.264 High), and **Instagram Feed 4:5** (`1080×1350` Smart Fill)
  - Supports **In → Out range-only export** and **Fit vs. Smart Fill Crop (No Bars)** framing.
- **Modern Codecs**: **H.265 / HEVC**, **AV1 (SVT-AV1 / Hardware)**, **Optimized H.264**, and instant **Lossless Stream Copy** (zero re-encode cuts & merges).
- **Auto Hardware Acceleration**: Automatically probes and uses **NVIDIA NVENC**, **Intel QuickSync (QSV)**, **AMD AMF**, or **Windows MediaFoundation** with graceful software (`libx265`, `libsvtav1`, `libx264`) fallback.
- **Live Size & SSIM Estimator**: Preview estimated output file size, percentage savings, and SSIM quality rating before exporting, with `Max Quality`, `Balanced`, `Ultra Compact`, and `Custom CRF` modes.

### Batch Media Compressor
- **Drag-and-Drop Files or Entire Folders**: Queue mixed audio and video files in one go.
- **Smart Audio Compression**: Convert `WAV`, `FLAC`, `AIFF`, and more to `Auto (Smart MP3)`, `MP3`, `M4A / AAC`, `Opus`, or lossless `FLAC` with smart bitrate capping so already-compressed files never bloat.
- **Batch Video Compression**: Compress `MP4`, `MOV`, `MKV`, `AVI`, and `WebM` to `MP4` or `MKV` (`H.264` or `H.265 / HEVC`) using **Maximum Quality**, **Balanced**, or **Smallest Size** presets.
- **Live Progress & Savings**: Per-item progress, speed, ETA, and total MB / percentage saved.

---

## Keyboard Shortcuts

| Shortcut | Action |
| --- | --- |
| `Space` | Play / Pause |
| `Q` / `W` | Ripple Trim Left / Right to Playhead |
| `I` / `O` / `Alt+X` | Set Export In / Out Range / Clear Range |
| `Shift+M` | Add Sequence Marker at Playhead |
| `Alt+Drag` | Duplicate Clip on Timeline |
| `Ctrl+C` / `Ctrl+V` | Copy / Paste Clip at Playhead |
| `Shift+E` | Enable / Disable Clip |
| `Left` / `Right` | Step playhead 1 unit (`20.8 µs` / `1 ms` / `10 ms` / `1f`) |
| `Shift+Left` / `Shift+Right` | Step playhead 10 units |
| `Up` / `Down` | Jump to Previous / Next Edit Point |
| `Alt+Left` / `Alt+Right` | Nudge selected clip `±1` unit |
| `Mouse Wheel` | Zoom to cursor (down to audio samples) |
| `V` / `A` / `B` / `N` / `R` | Select / Track Select / Ripple / Roll / Rate Stretch |
| `C` / `Y` / `K` / `H` / `Z` | Razor / Slip / Crop / Hand / Zoom |
| `S` / `Del` / `M` | Split at playhead / Delete clip or gap / Mute |
| `Ctrl+D` | Apply Cross Dissolve transition |
| `Ctrl+Z` / `Ctrl+Y` | Undo / Redo |
| `Ctrl+I` / `Ctrl+E` | Add Files / Export Video |

---

## Requirements

- **Windows 10 / 11 (x64)**
- **Microsoft Edge WebView2 Runtime** (pre-installed on Windows 11 and modern Windows 10)
- **FFmpeg & FFprobe** available on `PATH`, installed via WinGet, or placed next to `PishDada.exe`:
  ```powershell
  winget install Gyan.FFmpeg
  ```
- **.NET Framework 4.x** (built into Windows — `build.ps1` compiles directly with `csc.exe`, no Visual Studio installation required)

---

## Building from Source

Clone the repository and run the PowerShell build script:

```powershell
git clone https://github.com/thatsokdude/pishdada.git
cd pishdada

# Build dist\PishDada.exe (automatically downloads Microsoft.Web.WebView2 from NuGet)
powershell -ExecutionPolicy Bypass -File .\build.ps1
```

Launch the compiled app:

```powershell
.\dist\PishDada.exe
```

You can also run the backend API server standalone (useful for headless testing or browser UI debugging):

```powershell
.\dist\PishDada.exe --server-only --port 18765
```

### Building the Single-File Windows Installer

To compile `dist\PishDada-Setup.exe` (a self-contained native C# installer with embedded payload, Start Menu/Desktop shortcuts, and Add/Remove Programs uninstaller support):

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\build-installer.ps1
```

Silent install/uninstall flags supported by `PishDada-Setup.exe`:
- `--silent` / `/s` — Unattended install (`--dir <path>`, `--no-launch`, `--no-desktop`, `--no-startmenu`)
- `--uninstall` / `/u` — Cleanly remove Pish Dada and its shortcuts

### Running Verification Tests

The end-to-end verification suite generates synthetic 1080p, 4K UHD, silent, and WAV test assets and verifies HEVC, AV1, Stream Copy, multi-track export, and batch compression via the local API:

```powershell
powershell -ExecutionPolicy Bypass -File .\tests\verify_pishdada.ps1
```

---

## Project Structure

```text
pishdada/
├── assets/                     # Banner, app icon (.ico), mascot & avatar artwork
├── installer/
│   └── SetupApp.cs             # Native single-file Windows installer & uninstaller
├── scripts/
│   ├── build-cat-icon.ps1      # Multi-size Windows icon generator
│   └── build-installer.ps1     # Packages dist/ and compiles PishDada-Setup.exe
├── src/
│   ├── Program.cs              # Entry point (Desktop GUI or --server-only mode)
│   ├── MainForm.cs             # Native WinForms + WebView2 host window
│   ├── LocalServer.cs          # Embedded HTTP API & static UI server
│   ├── MediaProbe.cs           # FFprobe metadata extraction & GPU encoder detection
│   ├── ExportEngine.cs         # Multi-track FFmpeg filtergraph builder & size estimator
│   ├── BatchCompressor.cs      # Concurrent batch audio/video compression queue
│   └── Models.cs               # Shared API data models
├── tests/
│   └── verify_pishdada.ps1     # Automated FFmpeg/API end-to-end test suite
├── ui/
│   ├── index.html              # Video Studio & Batch Compressor layout
│   ├── styles.css              # Warm Pearl & Frosted Liquid Glass design system
│   └── app.js                  # Timeline engine, preview compositing, & state management
├── build.ps1                   # Zero-IDE build script using built-in Windows csc.exe
└── LICENSE                     # MIT License
```

---

## Contributing

Contributions, bug reports, and feature ideas are welcome! Feel free to open an issue or submit a pull request.

## License

This project is open source and licensed under the [MIT License](LICENSE).

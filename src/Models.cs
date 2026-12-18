using System;
using System.Collections.Generic;

namespace Tushdada
{
    public class MediaItem
    {
        public string id { get; set; }
        public string name { get; set; }
        public string path { get; set; }
        public long sizeBytes { get; set; }
        public double duration { get; set; }
        public int width { get; set; }
        public int height { get; set; }
        public double fps { get; set; }
        public string videoCodec { get; set; }
        public string audioCodec { get; set; }
        public int sampleRate { get; set; }
        public int audioBitrateKbps { get; set; }
        public long bitrate { get; set; }
        public bool hasVideo { get; set; }
        public bool hasAudio { get; set; }
        public bool isImage { get; set; }
        public bool browserPlayable { get; set; }
        public string thumbUrl { get; set; }
        public string streamUrl { get; set; }
    }

    public class EncoderInfo
    {
        public string id { get; set; }
        public string name { get; set; }
        public string codec { get; set; }
        public bool isHardware { get; set; }
        public string vendor { get; set; }
        public bool available { get; set; }
        public string detail { get; set; }
    }

    public class TransformKeyframe
    {
        public double time { get; set; }
        public double posX { get; set; }
        public double posY { get; set; }
        public double scale { get; set; }
        public double rotation { get; set; }
        public double opacity { get; set; }
        public string easing { get; set; }
    }

    public class TimelineClip
    {
        public string id { get; set; }
        public string mediaId { get; set; }
        public string track { get; set; } // v1, v2, v3... or a1, a2, a3...
        public double timelineStart { get; set; }
        public double trimStart { get; set; }
        public double trimEnd { get; set; }
        public double volume { get; set; }     // linear gain (fallback if volumeDb omitted)
        public double volumeDb { get; set; }   // Premiere dB (-48..+12, 0 = unity)
        public bool hasVolumeDb { get; set; }
        public bool muted { get; set; }
        public bool disabled { get; set; }
        public string labelColor { get; set; }
        public double fadeIn { get; set; }
        public double fadeOut { get; set; }
        public double speed { get; set; }
        public double cropX { get; set; }
        public double cropY { get; set; }
        public double cropW { get; set; }
        public double cropH { get; set; }

        // Premiere Motion / Transform properties
        public double posX { get; set; }
        public double posY { get; set; }
        public double scale { get; set; }      // percent (100 = 100%)
        public double rotation { get; set; }   // degrees
        public double opacity { get; set; }    // percent (100 = 100%)
        public List<TransformKeyframe> keyframes { get; set; }

        // Edit-point transition ("none" | "dissolve" | "dip_black")
        public string transitionIn { get; set; }
        public double transitionDur { get; set; }
    }

    public class ExportRequest
    {
        public List<TimelineClip> clips { get; set; }
        public List<string> hiddenTracks { get; set; }
        public List<string> mutedTracks { get; set; }
        public string outputPath { get; set; }
        public string codec { get; set; }
        public string preset { get; set; }
        public int customCrf { get; set; }
        public string resolution { get; set; }
        public string fps { get; set; }
        public string container { get; set; }
        public bool useHardware { get; set; }
        public string socialProfile { get; set; } // custom | youtube_4k | youtube_1080p | instagram_reels_4k | instagram_reels_1080p | instagram_feed_4x5
        public string scaleMode { get; set; }     // fit | fill
        public double rangeIn { get; set; }       // optional In/Out export start (s)
        public double rangeOut { get; set; }      // optional In/Out export end (s); <=0 means full timeline
    }

    public class EstimateResult
    {
        public long sourceSizeBytes { get; set; }
        public long estimatedSizeBytes { get; set; }
        public double savingsPercent { get; set; }
        public string qualityLabel { get; set; }
        public string ssimEstimate { get; set; }
        public bool streamCopyEligible { get; set; }
        public string streamCopyReason { get; set; }
        public int targetWidth { get; set; }
        public int targetHeight { get; set; }
        public double totalDuration { get; set; }
        public string selectedEncoder { get; set; }
        public bool selectedIsHardware { get; set; }
    }

    public class ExportJobStatus
    {
        public string jobId { get; set; }
        public string state { get; set; }
        public double progress { get; set; }
        public double currentTime { get; set; }
        public double totalDuration { get; set; }
        public string speed { get; set; }
        public double etaSeconds { get; set; }
        public string encoderUsed { get; set; }
        public string fallbackNotice { get; set; }
        public string outputPath { get; set; }
        public long outputSizeBytes { get; set; }
        public long sourceSizeBytes { get; set; }
        public double savingsPercent { get; set; }
        public double elapsedSeconds { get; set; }
        public string error { get; set; }
    }

    public class HealthResponse
    {
        public string app { get; set; }
        public string version { get; set; }
        public string ffmpegPath { get; set; }
        public string ffprobePath { get; set; }
        public string ffmpegVersion { get; set; }
        public List<EncoderInfo> encoders { get; set; }
        public string defaultExportDir { get; set; }
        public bool desktopMode { get; set; }
    }

    // ---------- Batch Media Compressor (SlimMedia Merged Feature) ----------
    public class BatchJobInput
    {
        public string jobId { get; set; }
        public string mediaId { get; set; }
    }

    public class BatchStartRequest
    {
        public List<BatchJobInput> items { get; set; }
        public string preset { get; set; }       // "maximum" | "balanced" | "smallest"
        public string audioFormat { get; set; }  // "auto" | "mp3" | "m4a" | "opus" | "flac"
        public string videoFormat { get; set; }  // "mp4_h264" | "mp4_h265" | "mkv_h264" | "mkv_h265"
        public string outputDir { get; set; }    // empty/null = Same as source
    }

    public class BatchJobStatus
    {
        public string jobId { get; set; }
        public string mediaId { get; set; }
        public string state { get; set; }        // "queued" | "running" | "done" | "error" | "cancelled"
        public double progress { get; set; }     // 0..100 (-1 indeterminate)
        public string speed { get; set; }
        public double etaSeconds { get; set; }
        public long inputSizeBytes { get; set; }
        public long outputSizeBytes { get; set; }
        public double savingsPercent { get; set; }
        public string outputPath { get; set; }
        public string error { get; set; }
    }

    public class BatchRunStatus
    {
        public string batchId { get; set; }
        public string state { get; set; }        // "running" | "done" | "cancelled"
        public int totalCount { get; set; }
        public int doneCount { get; set; }
        public int errorCount { get; set; }
        public int cancelledCount { get; set; }
        public long totalInputBytes { get; set; }
        public long totalOutputBytes { get; set; }
        public double totalSavingsPercent { get; set; }
        public List<BatchJobStatus> jobs { get; set; }
    }
}

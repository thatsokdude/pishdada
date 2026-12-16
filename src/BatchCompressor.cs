using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;

namespace Tushdada
{
    public static class BatchCompressor
    {
        private class ActiveBatch
        {
            public BatchRunStatus Status;
            public BatchStartRequest Request;
            public volatile bool CancelRequested;
            public readonly object SyncLock = new object();
            public Process CurrentProcess;
        }

        private static readonly ConcurrentDictionary<string, ActiveBatch> Batches =
            new ConcurrentDictionary<string, ActiveBatch>();

        private static readonly HashSet<string> LosslessAudioExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".wav", ".flac", ".aiff", ".aif", ".alac"
        };

        public static string StartBatch(BatchStartRequest req)
        {
            if (req == null || req.items == null || req.items.Count == 0)
            {
                throw new InvalidOperationException("No files in compression queue.");
            }

            string batchId = "b_" + Guid.NewGuid().ToString("N").Substring(0, 10);
            var jobs = new List<BatchJobStatus>();
            foreach (BatchJobInput item in req.items)
            {
                MediaItem m = MediaProbe.GetMedia(item.mediaId);
                jobs.Add(new BatchJobStatus
                {
                    jobId = string.IsNullOrEmpty(item.jobId) ? Guid.NewGuid().ToString("N").Substring(0, 8) : item.jobId,
                    mediaId = item.mediaId,
                    state = "queued",
                    progress = 0,
                    speed = "",
                    etaSeconds = -1,
                    inputSizeBytes = m != null ? m.sizeBytes : 0,
                    outputSizeBytes = 0,
                    savingsPercent = 0,
                    outputPath = "",
                    error = ""
                });
            }

            var batch = new ActiveBatch
            {
                Request = req,
                Status = new BatchRunStatus
                {
                    batchId = batchId,
                    state = "running",
                    totalCount = jobs.Count,
                    doneCount = 0,
                    errorCount = 0,
                    cancelledCount = 0,
                    totalInputBytes = 0,
                    totalOutputBytes = 0,
                    totalSavingsPercent = 0,
                    jobs = jobs
                }
            };

            Batches[batchId] = batch;

            var worker = new Thread(delegate() { RunBatchWorker(batch); });
            worker.IsBackground = true;
            worker.Start();

            return batchId;
        }

        public static BatchRunStatus GetBatchStatus(string batchId)
        {
            ActiveBatch b;
            if (batchId != null && Batches.TryGetValue(batchId, out b))
            {
                lock (b.SyncLock)
                {
                    var cloneJobs = new List<BatchJobStatus>();
                    foreach (BatchJobStatus j in b.Status.jobs)
                    {
                        cloneJobs.Add(new BatchJobStatus
                        {
                            jobId = j.jobId,
                            mediaId = j.mediaId,
                            state = j.state,
                            progress = j.progress,
                            speed = j.speed,
                            etaSeconds = j.etaSeconds,
                            inputSizeBytes = j.inputSizeBytes,
                            outputSizeBytes = j.outputSizeBytes,
                            savingsPercent = j.savingsPercent,
                            outputPath = j.outputPath,
                            error = j.error
                        });
                    }
                    return new BatchRunStatus
                    {
                        batchId = b.Status.batchId,
                        state = b.Status.state,
                        totalCount = b.Status.totalCount,
                        doneCount = b.Status.doneCount,
                        errorCount = b.Status.errorCount,
                        cancelledCount = b.Status.cancelledCount,
                        totalInputBytes = b.Status.totalInputBytes,
                        totalOutputBytes = b.Status.totalOutputBytes,
                        totalSavingsPercent = b.Status.totalSavingsPercent,
                        jobs = cloneJobs
                    };
                }
            }
            return null;
        }

        public static bool CancelBatch(string batchId)
        {
            ActiveBatch b;
            if (batchId != null && Batches.TryGetValue(batchId, out b))
            {
                b.CancelRequested = true;
                lock (b.SyncLock)
                {
                    if (b.CurrentProcess != null)
                    {
                        try
                        {
                            if (!b.CurrentProcess.HasExited) b.CurrentProcess.Kill();
                        }
                        catch { }
                    }
                }
                return true;
            }
            return false;
        }

        private static void RunBatchWorker(ActiveBatch batch)
        {
            foreach (BatchJobStatus job in batch.Status.jobs)
            {
                if (batch.CancelRequested)
                {
                    lock (batch.SyncLock)
                    {
                        job.state = "cancelled";
                        job.progress = 0;
                        batch.Status.cancelledCount++;
                    }
                    continue;
                }

                CompressSingleJob(batch, job);
            }

            lock (batch.SyncLock)
            {
                batch.Status.state = batch.CancelRequested ? "cancelled" : "done";
                if (batch.Status.totalInputBytes > 0)
                {
                    double pct = ((double)(batch.Status.totalInputBytes - batch.Status.totalOutputBytes) / batch.Status.totalInputBytes) * 100.0;
                    batch.Status.totalSavingsPercent = Math.Round(pct, 1);
                }
            }
        }

        private static void CompressSingleJob(ActiveBatch batch, BatchJobStatus job)
        {
            MediaItem media = MediaProbe.GetMedia(job.mediaId);
            if (media == null)
            {
                MarkJobError(batch, job, "Media file is no longer registered.");
                return;
            }
            if (media.isImage || (!media.hasAudio && !media.hasVideo))
            {
                MarkJobError(batch, job, "Batch compressor supports audio and video files only (use Video Editor for images).");
                return;
            }

            string inputPath = media.path;
            string outputDir = !string.IsNullOrWhiteSpace(batch.Request.outputDir)
                ? batch.Request.outputDir.Trim()
                : Path.GetDirectoryName(inputPath);

            // If file came from browser upload temp dir and no explicit outputDir was set, save to Videos\PishDada_Compressed
            string uploadTemp = Path.Combine(Path.GetTempPath(), "PishDada", "uploads");
            if (string.IsNullOrWhiteSpace(batch.Request.outputDir) &&
                inputPath.StartsWith(uploadTemp, StringComparison.OrdinalIgnoreCase))
            {
                string videos = Environment.GetFolderPath(Environment.SpecialFolder.MyVideos);
                if (string.IsNullOrEmpty(videos) || !Directory.Exists(videos))
                    videos = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                outputDir = Path.Combine(videos, "PishDada_Compressed");
            }

            string preflightErr;
            long inputSize;
            if (!PreflightCheck(inputPath, outputDir, media.hasVideo, out inputSize, out preflightErr))
            {
                MarkJobError(batch, job, preflightErr);
                return;
            }

            string preset = NormalizePreset(batch.Request.preset);
            string audioFmt = NormalizeAudioFormat(batch.Request.audioFormat);
            string videoFmt = NormalizeVideoFormat(batch.Request.videoFormat);

            bool isVideo = media.hasVideo;
            string targetExt = ResolveTargetExtension(inputPath, isVideo, audioFmt, videoFmt);
            string outputPath = ResolveOutputPath(inputPath, targetExt, outputDir);
            string tempPath = Path.Combine(outputDir, "." + Path.GetFileNameWithoutExtension(outputPath) + ".pishdada_tmp" + targetExt);

            SafeDelete(tempPath);

            string ffArgs = BuildFfmpegArgs(inputPath, tempPath, media, preset, targetExt, videoFmt);

            lock (batch.SyncLock)
            {
                job.state = "running";
                job.progress = 0;
                job.inputSizeBytes = inputSize;
                job.outputPath = outputPath;
            }

            var stderrTail = new Queue<string>();
            object stderrLock = new object();

            try
            {
                var psi = new ProcessStartInfo();
                psi.FileName = MediaProbe.FfmpegPath;
                psi.Arguments = ffArgs;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;

                using (var proc = Process.Start(psi))
                {
                    lock (batch.SyncLock) { batch.CurrentProcess = proc; }

                    Thread errThread = new Thread(delegate()
                    {
                        try
                        {
                            string line;
                            while ((line = proc.StandardError.ReadLine()) != null)
                            {
                                string s = line.Trim();
                                if (s.Length > 0)
                                {
                                    lock (stderrLock)
                                    {
                                        if (stderrTail.Count >= 50) stderrTail.Dequeue();
                                        stderrTail.Enqueue(s);
                                    }
                                }
                            }
                        }
                        catch { }
                    });
                    errThread.IsBackground = true;
                    errThread.Start();

                    double outTimeSec = 0.0;
                    string speedStr = "";
                    double speedVal = 0.0;
                    double durSec = media.duration > 0.0 ? media.duration : 0.0;

                    string outLine;
                    while ((outLine = proc.StandardOutput.ReadLine()) != null)
                    {
                        if (batch.CancelRequested)
                        {
                            try { if (!proc.HasExited) proc.Kill(); } catch { }
                            break;
                        }

                        int eq = outLine.IndexOf('=');
                        if (eq <= 0) continue;
                        string key = outLine.Substring(0, eq).Trim();
                        string val = outLine.Substring(eq + 1).Trim();

                        if (key == "out_time_us" && val != "N/A" && val.Length > 0)
                        {
                            long us;
                            if (long.TryParse(val, NumberStyles.Any, CultureInfo.InvariantCulture, out us) && us >= 0)
                                outTimeSec = us / 1000000.0;
                        }
                        else if (key == "out_time_ms" && val != "N/A" && val.Length > 0 && outTimeSec <= 0.0)
                        {
                            long ms;
                            if (long.TryParse(val, NumberStyles.Any, CultureInfo.InvariantCulture, out ms) && ms >= 0)
                                outTimeSec = ms / 1000000.0;
                        }
                        else if (key == "speed" && val != "N/A" && val.Length > 0)
                        {
                            speedStr = val;
                            string numPart = val.TrimEnd('x', 'X');
                            double sp;
                            if (double.TryParse(numPart, NumberStyles.Any, CultureInfo.InvariantCulture, out sp) && sp > 0)
                                speedVal = sp;
                        }
                        else if (key == "progress")
                        {
                            lock (batch.SyncLock)
                            {
                                job.speed = speedStr;
                                if (durSec > 0.0)
                                {
                                    double pct = Math.Min(99.5, Math.Max(0.0, (outTimeSec / durSec) * 100.0));
                                    job.progress = Math.Round(pct, 1);
                                    job.etaSeconds = speedVal > 0.0 ? Math.Max(0.0, (durSec - outTimeSec) / speedVal) : -1;
                                }
                                else
                                {
                                    job.progress = -1;
                                    job.etaSeconds = -1;
                                }
                            }
                        }
                    }

                    proc.WaitForExit();
                    errThread.Join(2000);
                    lock (batch.SyncLock) { batch.CurrentProcess = null; }

                    if (batch.CancelRequested)
                    {
                        SafeDelete(tempPath);
                        lock (batch.SyncLock)
                        {
                            job.state = "cancelled";
                            job.progress = 0;
                            batch.Status.cancelledCount++;
                        }
                        return;
                    }

                    if (proc.ExitCode != 0)
                    {
                        SafeDelete(tempPath);
                        string detail = PickErrorLine(stderrTail, stderrLock);
                        MarkJobError(batch, job, "FFmpeg failed (code " + proc.ExitCode + "): " + detail);
                        return;
                    }
                }

                if (!File.Exists(tempPath) || new FileInfo(tempPath).Length <= 0)
                {
                    SafeDelete(tempPath);
                    MarkJobError(batch, job, "FFmpeg finished without producing a valid output file.");
                    return;
                }

                // Atomic move into destination
                if (File.Exists(outputPath)) File.Delete(outputPath);
                File.Move(tempPath, outputPath);

                long outputSize = new FileInfo(outputPath).Length;
                double savings = inputSize > 0 ? Math.Round(((double)(inputSize - outputSize) / inputSize) * 100.0, 1) : 0.0;

                lock (batch.SyncLock)
                {
                    job.state = "done";
                    job.progress = 100.0;
                    job.etaSeconds = 0;
                    job.outputPath = outputPath;
                    job.outputSizeBytes = outputSize;
                    job.savingsPercent = savings;
                    batch.Status.doneCount++;
                    batch.Status.totalInputBytes += inputSize;
                    batch.Status.totalOutputBytes += outputSize;
                    if (batch.Status.totalInputBytes > 0)
                    {
                        batch.Status.totalSavingsPercent = Math.Round(
                            ((double)(batch.Status.totalInputBytes - batch.Status.totalOutputBytes) / batch.Status.totalInputBytes) * 100.0, 1);
                    }
                }
            }
            catch (Exception ex)
            {
                SafeDelete(tempPath);
                lock (batch.SyncLock) { batch.CurrentProcess = null; }
                MarkJobError(batch, job, "Compression error: " + ex.Message);
            }
        }

        private static void MarkJobError(ActiveBatch batch, BatchJobStatus job, string message)
        {
            lock (batch.SyncLock)
            {
                job.state = "error";
                job.progress = 100;
                job.error = message;
                batch.Status.errorCount++;
            }
        }

        private static bool PreflightCheck(string inputPath, string outputDir, bool isVideo, out long inputSize, out string err)
        {
            inputSize = 0;
            err = "";

            if (!File.Exists(inputPath))
            {
                err = "Source file does not exist or is no longer accessible.";
                return false;
            }

            try
            {
                inputSize = new FileInfo(inputPath).Length;
            }
            catch (Exception ex)
            {
                err = "Cannot read source file info: " + ex.Message;
                return false;
            }

            if (inputSize <= 0)
            {
                err = "Source file is empty (0 bytes).";
                return false;
            }

            try
            {
                Directory.CreateDirectory(outputDir);
            }
            catch (Exception ex)
            {
                err = "Cannot create output folder: " + ex.Message;
                return false;
            }

            // Write permission probe
            string probeFile = Path.Combine(outputDir, ".pishdada_write_test_" + Process.GetCurrentProcess().Id + "_" + Guid.NewGuid().ToString("N").Substring(0, 4) + ".tmp");
            try
            {
                File.WriteAllBytes(probeFile, new byte[] { 0x6F, 0x6B });
            }
            catch
            {
                err = "Permission denied: cannot write to output folder '" + outputDir + "'.";
                return false;
            }
            finally
            {
                SafeDelete(probeFile);
            }

            // Disk space check
            try
            {
                string root = Path.GetPathRoot(Path.GetFullPath(outputDir));
                if (!string.IsNullOrEmpty(root))
                {
                    var drive = new DriveInfo(root);
                    long required = isVideo
                        ? Math.Max((long)(inputSize * 1.1), 50L * 1024 * 1024)
                        : Math.Max((long)(inputSize * 0.5), 20L * 1024 * 1024);
                    if (drive.AvailableFreeSpace < required)
                    {
                        err = string.Format(CultureInfo.InvariantCulture,
                            "Insufficient disk space: need {0:0.0} MB, only {1:0.0} MB available.",
                            required / (1024.0 * 1024.0), drive.AvailableFreeSpace / (1024.0 * 1024.0));
                        return false;
                    }
                }
            }
            catch { }

            return true;
        }

        public static string ResolveTargetExtension(string inputPath, bool isVideo, string audioFmt, string videoFmt)
        {
            if (isVideo)
            {
                if (videoFmt == "mkv_h264" || videoFmt == "mkv_h265") return ".mkv";
                return ".mp4";
            }

            string ext = (Path.GetExtension(inputPath) ?? "").ToLowerInvariant();
            if (audioFmt == "auto")
            {
                if (ext == ".m4a" || ext == ".aac") return ".m4a";
                if (ext == ".ogg" || ext == ".opus") return ".opus";
                return ".mp3";
            }
            return "." + audioFmt;
        }

        public static string ResolveOutputPath(string inputPath, string targetExt, string outputDir)
        {
            string stem = Path.GetFileNameWithoutExtension(inputPath);
            string srcExt = Path.GetExtension(inputPath) ?? "";
            string normExt = targetExt.StartsWith(".") ? targetExt : "." + targetExt;
            string fullInput = Path.GetFullPath(inputPath);

            // When converting to a different format (e.g. track.wav -> track.mp3), prefer clean <stem>.mp3
            if (!string.Equals(normExt, srcExt, StringComparison.OrdinalIgnoreCase))
            {
                string cleanCand = Path.Combine(outputDir, stem + normExt);
                if (!File.Exists(cleanCand) && !string.Equals(Path.GetFullPath(cleanCand), fullInput, StringComparison.OrdinalIgnoreCase))
                {
                    return cleanCand;
                }
            }

            string baseCand = Path.Combine(outputDir, stem + "_compressed" + normExt);
            if (!File.Exists(baseCand) && !string.Equals(Path.GetFullPath(baseCand), fullInput, StringComparison.OrdinalIgnoreCase))
            {
                return baseCand;
            }

            int counter = 2;
            while (true)
            {
                string numbered = Path.Combine(outputDir, string.Format(CultureInfo.InvariantCulture, "{0}_compressed ({1}){2}", stem, counter, normExt));
                if (!File.Exists(numbered) && !string.Equals(Path.GetFullPath(numbered), fullInput, StringComparison.OrdinalIgnoreCase))
                {
                    return numbered;
                }
                counter++;
            }
        }

        private static string BuildFfmpegArgs(
            string inputPath,
            string tempOutputPath,
            MediaItem media,
            string preset,
            string targetExt,
            string videoFmt)
        {
            var args = new List<string>();
            args.Add("-hide_banner");
            args.Add("-y");
            args.Add("-nostdin");
            args.Add("-i");
            args.Add(Quote(inputPath));

            if (!media.hasVideo)
            {
                // Audio-only compression (exact SlimMedia smart bitrate cap!)
                args.Add("-vn");
                args.Add("-map");
                args.Add("0:a:0");
                args.Add("-map_metadata");
                args.Add("0");
                AppendAudioCodecArgs(args, Path.GetExtension(inputPath) ?? "", targetExt, media, preset);
            }
            else
            {
                // Video compression (exact SlimMedia CRF + even-dim + silent-video safe mapping)
                args.Add("-map");
                args.Add("0:v:0");
                args.Add("-map");
                args.Add("0:a:0?");
                args.Add("-vf");
                args.Add("\"scale=trunc(iw/2)*2:trunc(ih/2)*2\"");
                args.Add("-pix_fmt");
                args.Add("yuv420p");
                args.Add("-map_metadata");
                args.Add("0");

                bool useH265 = (videoFmt == "mp4_h265" || videoFmt == "mkv_h265");
                if (useH265)
                {
                    string crf = preset == "maximum" ? "22" : (preset == "smallest" ? "31" : "26");
                    args.Add("-c:v");
                    args.Add("libx265");
                    args.Add("-crf");
                    args.Add(crf);
                    args.Add("-preset");
                    args.Add("medium");
                    args.Add("-x265-params");
                    args.Add("log-level=error");
                    if (string.Equals(targetExt, ".mp4", StringComparison.OrdinalIgnoreCase))
                    {
                        args.Add("-tag:v");
                        args.Add("hvc1");
                    }
                }
                else
                {
                    string crf = preset == "maximum" ? "18" : (preset == "smallest" ? "28" : "23");
                    string spd = preset == "balanced" ? "medium" : "slow";
                    args.Add("-c:v");
                    args.Add("libx264");
                    args.Add("-crf");
                    args.Add(crf);
                    args.Add("-preset");
                    args.Add(spd);
                }

                if (media.hasAudio)
                {
                    string aKbps = preset == "maximum" ? "192k" : (preset == "smallest" ? "96k" : "128k");
                    args.Add("-c:a");
                    args.Add("aac");
                    args.Add("-b:a");
                    args.Add(aKbps);
                }
                else
                {
                    args.Add("-an");
                }

                if (string.Equals(targetExt, ".mp4", StringComparison.OrdinalIgnoreCase))
                {
                    args.Add("-movflags");
                    args.Add("+faststart");
                }
            }

            args.Add("-progress");
            args.Add("pipe:1");
            args.Add("-nostats");
            args.Add(Quote(tempOutputPath));

            return string.Join(" ", args.ToArray());
        }

        private static void AppendAudioCodecArgs(List<string> args, string inputExt, string targetExt, MediaItem media, string preset)
        {
            int srcBr = media.audioBitrateKbps > 0
                ? media.audioBitrateKbps
                : (media.bitrate > 0 ? (int)Math.Round(media.bitrate / 1000.0) : 0);
            bool isLossless = LosslessAudioExts.Contains(inputExt);

            if (targetExt == ".mp3")
            {
                if (isLossless || srcBr <= 0 || srcBr >= 260)
                {
                    string q = preset == "maximum" ? "0" : (preset == "smallest" ? "5" : "2");
                    args.Add("-c:a"); args.Add("libmp3lame"); args.Add("-q:a"); args.Add(q);
                    return;
                }
                if (srcBr >= 192)
                {
                    string q = preset == "maximum" ? "2" : (preset == "smallest" ? "6" : "4");
                    args.Add("-c:a"); args.Add("libmp3lame"); args.Add("-q:a"); args.Add(q);
                    return;
                }
                double factor = preset == "maximum" ? 0.85 : (preset == "smallest" ? 0.58 : 0.72);
                int floorKbps = preset == "smallest" ? 48 : 64;
                int targetKbps = Math.Max(floorKbps, (int)(srcBr * factor));
                args.Add("-c:a"); args.Add("libmp3lame"); args.Add("-b:a"); args.Add(targetKbps + "k");
                return;
            }

            if (targetExt == ".m4a")
            {
                int targetKbps = preset == "maximum" ? 256 : (preset == "smallest" ? 96 : 160);
                if (!isLossless && srcBr > 0 && srcBr < targetKbps)
                {
                    double factor = preset == "maximum" ? 0.85 : (preset == "smallest" ? 0.58 : 0.72);
                    targetKbps = Math.Max(64, (int)(srcBr * factor));
                }
                args.Add("-c:a"); args.Add("aac"); args.Add("-b:a"); args.Add(targetKbps + "k");
                args.Add("-movflags"); args.Add("+faststart");
                return;
            }

            if (targetExt == ".opus")
            {
                int targetKbps = preset == "maximum" ? 160 : (preset == "smallest" ? 64 : 112);
                if (!isLossless && srcBr > 0 && srcBr < targetKbps)
                {
                    double factor = preset == "maximum" ? 0.85 : (preset == "smallest" ? 0.55 : 0.70);
                    targetKbps = Math.Max(48, (int)(srcBr * factor));
                }
                args.Add("-c:a"); args.Add("libopus"); args.Add("-b:a"); args.Add(targetKbps + "k");
                return;
            }

            if (targetExt == ".flac")
            {
                string lvl = preset == "smallest" ? "12" : "8";
                args.Add("-c:a"); args.Add("flac"); args.Add("-compression_level"); args.Add(lvl);
                return;
            }

            args.Add("-c:a"); args.Add("libmp3lame"); args.Add("-q:a"); args.Add("2");
        }

        private static string NormalizePreset(string p)
        {
            string s = (p ?? "").Trim().ToLowerInvariant();
            if (s == "maximum" || s == "max_quality") return "maximum";
            if (s == "smallest" || s == "ultra_compact") return "smallest";
            return "balanced";
        }

        private static string NormalizeAudioFormat(string f)
        {
            string s = (f ?? "").Trim().ToLowerInvariant();
            if (s == "mp3" || s == "m4a" || s == "opus" || s == "flac") return s;
            return "auto";
        }

        private static string NormalizeVideoFormat(string f)
        {
            string s = (f ?? "").Trim().ToLowerInvariant();
            if (s == "mp4_h265" || s == "mkv_h264" || s == "mkv_h265") return s;
            return "mp4_h264";
        }

        private static string Quote(string s)
        {
            return "\"" + s.Replace("\"", "\\\"") + "\"";
        }

        private static void SafeDelete(string p)
        {
            try { if (File.Exists(p)) File.Delete(p); } catch { }
        }

        private static string PickErrorLine(Queue<string> lines, object sync)
        {
            lock (sync)
            {
                if (lines.Count == 0) return "Unknown error";
                string[] arr = lines.ToArray();
                for (int i = arr.Length - 1; i >= 0; i--)
                {
                    string low = arr[i].ToLowerInvariant();
                    if (low.Contains("error") || low.Contains("invalid") || low.Contains("failed") ||
                        low.Contains("permission") || low.Contains("no such") || low.Contains("could not"))
                    {
                        return arr[i];
                    }
                }
                return arr[arr.Length - 1];
            }
        }
    }
}

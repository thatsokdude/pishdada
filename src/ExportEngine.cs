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
    public static class ExportEngine
    {
        private class ActiveJob
        {
            public ExportJobStatus Status;
            public Process Process;
            public volatile bool Cancelled;
        }

        private static readonly ConcurrentDictionary<string, ActiveJob> Jobs = new ConcurrentDictionary<string, ActiveJob>();

        private static bool IsVideoTrack(string track)
        {
            return !string.IsNullOrEmpty(track) && track.StartsWith("v", StringComparison.OrdinalIgnoreCase);
        }

        private static bool IsAudioTrack(string track)
        {
            return !string.IsNullOrEmpty(track) && track.StartsWith("a", StringComparison.OrdinalIgnoreCase);
        }

        private static int ParseTrackIndex(string track)
        {
            if (string.IsNullOrEmpty(track) || track.Length < 2) return 1;
            int idx;
            if (int.TryParse(track.Substring(1), out idx) && idx > 0) return idx;
            return 1;
        }

        private static double GetEffectiveGain(TimelineClip c)
        {
            if (c.muted || c.disabled) return 0.0;
            if (c.hasVolumeDb)
            {
                if (c.volumeDb <= -47.5) return 0.0;
                return Math.Pow(10.0, c.volumeDb / 20.0);
            }
            return c.volume;
        }

        private static bool HasExportRange(ExportRequest req, double fullDur, out double rIn, out double rOut)
        {
            rIn = 0.0;
            rOut = fullDur;
            if (req != null && req.rangeOut > req.rangeIn + 0.05 && req.rangeIn >= 0.0)
            {
                rIn = Math.Max(0.0, Math.Min(req.rangeIn, Math.Max(0.0, fullDur - 0.05)));
                rOut = Math.Max(rIn + 0.05, Math.Min(req.rangeOut, fullDur));
                return (rIn > 0.01 || rOut < fullDur - 0.01);
            }
            return false;
        }

        public static EstimateResult EstimateExport(ExportRequest req)
        {
            var res = new EstimateResult();
            if (req == null || req.clips == null || req.clips.Count == 0)
            {
                res.qualityLabel = "No clips on timeline";
                res.streamCopyReason = "Timeline is empty";
                return res;
            }

            List<TimelineClip> videoClips = GetVideoClipsSorted(req.clips, req.hiddenTracks);
            List<TimelineClip> audioClips = GetAudioOnlyClipsSorted(req.clips, req.mutedTracks);

            double fullDur = ComputeTotalDuration(req.clips);
            double rIn, rOut;
            bool useRange = HasExportRange(req, fullDur, out rIn, out rOut);
            double totalDur = useRange ? Math.Max(0.05, rOut - rIn) : fullDur;
            long srcBytes = ComputeTrimmedSourceBytes(req.clips);
            if (useRange && fullDur > 0.05) srcBytes = (long)Math.Max(1024, srcBytes * (totalDur / fullDur));

            int targetW, targetH;
            double targetFps;
            ResolveTargetGeometry(videoClips, req, out targetW, out targetH, out targetFps);

            string copyReason;
            bool copyEligible = CheckStreamCopyEligibility(videoClips, audioClips, req, out copyReason);

            string codec = (req.codec ?? "hevc").ToLowerInvariant();
            string preset = (req.preset ?? "max_quality").ToLowerInvariant();
            EncoderInfo enc = SelectEncoder(codec, req.useHardware);

            res.sourceSizeBytes = srcBytes;
            res.totalDuration = Math.Round(totalDur, 3);
            res.targetWidth = targetW;
            res.targetHeight = targetH;
            res.streamCopyEligible = copyEligible;
            res.streamCopyReason = copyReason;
            res.selectedEncoder = codec == "copy" ? "Stream Copy (No Re-encode)" : (enc != null ? enc.name : codec);
            res.selectedIsHardware = codec != "copy" && enc != null && enc.isHardware;

            if (codec == "copy")
            {
                res.estimatedSizeBytes = Math.Max(1024, srcBytes);
                res.savingsPercent = 0;
                res.qualityLabel = "100% Bit-Exact Lossless";
                res.ssimEstimate = "SSIM 1.000";
                return res;
            }

            if (targetW <= 0 || targetH <= 0)
            {
                long audioOnlyBytes = (long)(totalDur * (128000.0 / 8.0));
                res.estimatedSizeBytes = Math.Max(1024, audioOnlyBytes);
                res.savingsPercent = srcBytes > 0 ? Math.Round((1.0 - (double)audioOnlyBytes / srcBytes) * 100.0, 1) : 0;
                res.qualityLabel = "High Clarity Audio";
                res.ssimEstimate = "Audio Only";
                return res;
            }

            double bpp;
            if (codec == "av1")
            {
                bpp = preset == "max_quality" ? 0.036 : (preset == "ultra_compact" ? 0.017 : 0.025);
            }
            else if (codec == "hevc")
            {
                bpp = preset == "max_quality" ? 0.044 : (preset == "ultra_compact" ? 0.021 : 0.031);
            }
            else
            {
                bpp = preset == "max_quality" ? 0.074 : (preset == "ultra_compact" ? 0.036 : 0.052);
            }

            if (preset == "custom")
            {
                int crf = Math.Max(14, Math.Min(42, req.customCrf > 0 ? req.customCrf : 24));
                double refCrf = codec == "av1" ? 30.0 : (codec == "hevc" ? 24.0 : 21.0);
                bpp = bpp * Math.Pow(1.08, refCrf - crf);
            }

            double pixels = (double)targetW * targetH;
            double resScale = pixels >= 3800 * 2100 ? 0.62 : (pixels >= 2500 * 1400 ? 0.74 : (pixels >= 1900 * 1000 ? 0.88 : 1.0));
            double videoBps = pixels * targetFps * bpp * resScale;

            double avgSrcBps = totalDur > 0.1 ? (srcBytes * 8.0) / totalDur : 8000000.0;
            if (avgSrcBps > 100000.0)
            {
                double maxRatio = preset == "max_quality" ? 0.68 : (preset == "ultra_compact" ? 0.35 : 0.50);
                if (codec == "h264") maxRatio += 0.15;
                videoBps = Math.Min(videoBps, Math.Max(350000.0, avgSrcBps * maxRatio));
            }

            double audioBps = preset == "ultra_compact" ? 96000.0 : (preset == "balanced" ? 128000.0 : 192000.0);
            long estBytes = (long)Math.Max(8192, ((videoBps + audioBps) / 8.0) * totalDur);

            res.estimatedSizeBytes = estBytes;
            res.savingsPercent = srcBytes > 0 ? Math.Round((1.0 - (double)estBytes / srcBytes) * 100.0, 1) : 0;

            if (preset == "max_quality")
            {
                res.qualityLabel = "Visually Lossless (~98%)";
                res.ssimEstimate = "SSIM ~0.985";
            }
            else if (preset == "ultra_compact")
            {
                res.qualityLabel = "Ultra Compact (~91%)";
                res.ssimEstimate = "SSIM ~0.945";
            }
            else if (preset == "custom")
            {
                res.qualityLabel = string.Format("Custom CRF {0}", req.customCrf);
                res.ssimEstimate = "Custom";
            }
            else
            {
                res.qualityLabel = "High Efficiency (~95%)";
                res.ssimEstimate = "SSIM ~0.970";
            }

            return res;
        }

        public static string StartExport(ExportRequest req)
        {
            string jobId = "exp_" + Guid.NewGuid().ToString("N").Substring(0, 10);
            var status = new ExportJobStatus();
            status.jobId = jobId;
            status.state = "running";
            status.progress = 0;
            status.speed = "0x";
            status.outputPath = req.outputPath;
            status.sourceSizeBytes = ComputeTrimmedSourceBytes(req.clips);

            var job = new ActiveJob { Status = status };
            Jobs[jobId] = job;

            var thread = new Thread(delegate()
            {
                RunExportJob(job, req);
            });
            thread.IsBackground = true;
            thread.Start();

            return jobId;
        }

        public static ExportJobStatus GetJobStatus(string jobId)
        {
            ActiveJob job;
            if (jobId != null && Jobs.TryGetValue(jobId, out job))
            {
                return job.Status;
            }
            return null;
        }

        public static bool CancelExport(string jobId)
        {
            ActiveJob job;
            if (jobId != null && Jobs.TryGetValue(jobId, out job))
            {
                job.Cancelled = true;
                try
                {
                    if (job.Process != null && !job.Process.HasExited) job.Process.Kill();
                }
                catch { }
                job.Status.state = "cancelled";
                return true;
            }
            return false;
        }

        public static void CancelAll()
        {
            foreach (ActiveJob job in Jobs.Values)
            {
                if (job.Status.state == "running")
                {
                    job.Cancelled = true;
                    try
                    {
                        if (job.Process != null && !job.Process.HasExited) job.Process.Kill();
                    }
                    catch { }
                }
            }
        }

        private static void RunExportJob(ActiveJob job, ExportRequest req)
        {
            var sw = Stopwatch.StartNew();
            string workDir = Path.Combine(MediaProbe.TempCacheDir, job.Status.jobId);
            Directory.CreateDirectory(workDir);

            try
            {
                List<TimelineClip> videoClips = GetVideoClipsSorted(req.clips, req.hiddenTracks);
                List<TimelineClip> audioOnlyClips = GetAudioOnlyClipsSorted(req.clips, req.mutedTracks);
                if (videoClips.Count == 0 && audioOnlyClips.Count == 0)
                {
                    throw new InvalidOperationException("No active clips on timeline to export.");
                }

                double totalDur = ComputeTotalDuration(req.clips);
                job.Status.totalDuration = Math.Round(totalDur, 3);

                string outDir = Path.GetDirectoryName(req.outputPath);
                if (!string.IsNullOrEmpty(outDir) && !Directory.Exists(outDir))
                {
                    Directory.CreateDirectory(outDir);
                }

                string codec = (req.codec ?? "hevc").ToLowerInvariant();
                if (codec == "copy")
                {
                    string reason;
                    if (!CheckStreamCopyEligibility(videoClips, audioOnlyClips, req, out reason))
                    {
                        throw new InvalidOperationException("Stream Copy unavailable: " + reason);
                    }
                    job.Status.encoderUsed = "Stream Copy";
                    ExecuteStreamCopy(job, videoClips, req.outputPath, workDir, totalDur);
                }
                else
                {
                    int targetW, targetH;
                    double targetFps;
                    ResolveTargetGeometry(videoClips, req, out targetW, out targetH, out targetFps);

                    string filterScriptPath = Path.Combine(workDir, "filter_complex.txt");
                    List<string> inputArgs;
                    string videoMap;
                    string audioMap;
                    bool hasAudioOut;

                    BuildFilterGraph(req, videoClips, audioOnlyClips, targetW, targetH, targetFps, totalDur, filterScriptPath, out inputArgs, out videoMap, out audioMap, out hasAudioOut);

                    EncoderInfo primaryEnc = SelectEncoder(codec, req.useHardware);
                    EncoderInfo swEnc = SelectEncoder(codec, false);

                    string encId = primaryEnc != null ? primaryEnc.id : (codec == "av1" ? "libsvtav1" : (codec == "h264" ? "libx264" : "libx265"));
                    job.Status.encoderUsed = primaryEnc != null ? primaryEnc.name : encId;

                    string errOut;
                    int exitCode = ExecuteEncode(job, inputArgs, filterScriptPath, videoMap, audioMap, hasAudioOut, encId, codec, req, totalDur, out errOut);

                    if (exitCode != 0 && !job.Cancelled && primaryEnc != null && primaryEnc.isHardware && swEnc != null && swEnc.id != encId)
                    {
                        job.Status.fallbackNotice = string.Format("Hardware encoder ({0}) fell back to {1} for reliability.", primaryEnc.name, swEnc.name);
                        job.Status.encoderUsed = swEnc.name;
                        job.Status.progress = 0;
                        exitCode = ExecuteEncode(job, inputArgs, filterScriptPath, videoMap, audioMap, hasAudioOut, swEnc.id, codec, req, totalDur, out errOut);
                    }

                    if (job.Cancelled)
                    {
                        job.Status.state = "cancelled";
                        return;
                    }

                    if (exitCode != 0 || !File.Exists(req.outputPath))
                    {
                        throw new InvalidOperationException(string.IsNullOrWhiteSpace(errOut) ? "FFmpeg export failed." : TailError(errOut));
                    }
                }

                sw.Stop();
                if (File.Exists(req.outputPath))
                {
                    long outSize = new FileInfo(req.outputPath).Length;
                    job.Status.outputSizeBytes = outSize;
                    if (job.Status.sourceSizeBytes > 0)
                    {
                        job.Status.savingsPercent = Math.Round((1.0 - (double)outSize / job.Status.sourceSizeBytes) * 100.0, 1);
                    }
                }
                job.Status.progress = 100;
                job.Status.elapsedSeconds = Math.Round(sw.Elapsed.TotalSeconds, 2);
                job.Status.state = "done";
            }
            catch (Exception ex)
            {
                sw.Stop();
                if (job.Cancelled)
                {
                    job.Status.state = "cancelled";
                }
                else
                {
                    job.Status.state = "error";
                    job.Status.error = ex.Message;
                }
            }
            finally
            {
                try
                {
                    if (Directory.Exists(workDir)) Directory.Delete(workDir, true);
                }
                catch { }
            }
        }

        private static void ExecuteStreamCopy(ActiveJob job, List<TimelineClip> v1Clips, string outputPath, string workDir, double totalDur)
        {
            string ext = Path.GetExtension(outputPath);
            if (string.IsNullOrEmpty(ext)) ext = ".mp4";
            bool isMp4 = ext.Equals(".mp4", StringComparison.OrdinalIgnoreCase) || ext.Equals(".mov", StringComparison.OrdinalIgnoreCase);

            if (v1Clips.Count == 1)
            {
                TimelineClip c = v1Clips[0];
                MediaItem m = MediaProbe.GetMedia(c.mediaId);
                double dur = Math.Max(0.05, c.trimEnd - c.trimStart);
                var sb = new StringBuilder();
                sb.Append("-y -v error -progress pipe:1 -nostats ");
                if (c.trimStart > 0.01) sb.AppendFormat(CultureInfo.InvariantCulture, "-ss {0:0.###} ", c.trimStart);
                sb.AppendFormat(CultureInfo.InvariantCulture, "-t {0:0.###} -i \"{1}\" -c copy -avoid_negative_ts make_zero ", dur, m.path);
                if (isMp4) sb.Append("-movflags +faststart ");
                sb.AppendFormat("\"{0}\"", outputPath);

                string errOut;
                int code = RunFfmpegWithProgress(job, sb.ToString(), totalDur, out errOut);
                if (code != 0 && !job.Cancelled) throw new InvalidOperationException(TailError(errOut));
                return;
            }

            var listLines = new List<string>();
            for (int i = 0; i < v1Clips.Count; i++)
            {
                if (job.Cancelled) return;
                TimelineClip c = v1Clips[i];
                MediaItem m = MediaProbe.GetMedia(c.mediaId);
                double dur = Math.Max(0.05, c.trimEnd - c.trimStart);
                string segPath = Path.Combine(workDir, string.Format("seg_{0:000}{1}", i, ext));
                string segArgs = string.Format(
                    CultureInfo.InvariantCulture,
                    "-y -v error -ss {0:0.###} -t {1:0.###} -i \"{2}\" -c copy -avoid_negative_ts make_zero \"{3}\"",
                    c.trimStart, dur, m.path, segPath
                );
                string outT, errT;
                int segCode = MediaProbe.RunProcess(MediaProbe.FfmpegPath, segArgs, 120000, out outT, out errT);
                if (segCode != 0) throw new InvalidOperationException("Segment trim failed: " + TailError(errT));

                listLines.Add(string.Format("file '{0}'", segPath.Replace("'", "'\\''")));
                job.Status.progress = Math.Round(((i + 1.0) / (v1Clips.Count + 1.0)) * 60.0, 1);
            }

            string listPath = Path.Combine(workDir, "concat.txt");
            File.WriteAllLines(listPath, listLines.ToArray(), new UTF8Encoding(false));

            string concatArgs = string.Format(
                "-y -v error -progress pipe:1 -nostats -f concat -safe 0 -i \"{0}\" -c copy {1}\"{2}\"",
                listPath,
                isMp4 ? "-movflags +faststart " : "",
                outputPath
            );
            string finalErr;
            int codeFinal = RunFfmpegWithProgress(job, concatArgs, totalDur, out finalErr);
            if (codeFinal != 0 && !job.Cancelled) throw new InvalidOperationException(TailError(finalErr));
        }

        // Unified Premiere-Style Multi-Layer Video Overlay + Keyframe Animation + Multi-Track Audio Mix
        private static void BuildFilterGraph(
            ExportRequest req,
            List<TimelineClip> videoClips,
            List<TimelineClip> audioOnlyClips,
            int targetW,
            int targetH,
            double targetFps,
            double totalDur,
            string scriptPath,
            out List<string> inputArgs,
            out string videoMap,
            out string audioMap,
            out bool hasAudioOut)
        {
            var localInputs = new List<string>();
            var mediaIndexMap = new Dictionary<string, int>();
            Func<string, int> getInputIdx = delegate(string mediaId)
            {
                int idx;
                if (mediaIndexMap.TryGetValue(mediaId, out idx)) return idx;
                MediaItem m = MediaProbe.GetMedia(mediaId);
                if (m == null) throw new InvalidOperationException("Referenced media missing.");
                idx = localInputs.Count;
                localInputs.Add(string.Format("-i \"{0}\"", m.path));
                mediaIndexMap[mediaId] = idx;
                return idx;
            };

            var mutedSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (req.mutedTracks != null)
            {
                foreach (string t in req.mutedTracks) mutedSet.Add(t);
            }

            var fc = new StringBuilder();
            string fpsStr = targetFps.ToString("0.###", CultureInfo.InvariantCulture);

            // 1. Multi-layer Video Compositing (V1 bottom -> V2 -> V3... top)
            if (videoClips.Count > 0 && targetW > 0 && targetH > 0)
            {
                // Base black canvas for exact timeline duration (handles gaps automatically!)
                fc.AppendFormat(
                    CultureInfo.InvariantCulture,
                    "color=c=black:s={0}x{1}:r={2}:d={3:0.###},format=yuv420p[base];\n",
                    targetW, targetH, fpsStr, Math.Max(0.05, totalDur)
                );

                // Sort by layer ascending (v1, v2, v3...), then timelineStart ascending
                var layered = new List<TimelineClip>(videoClips);
                layered.Sort(delegate(TimelineClip a, TimelineClip b)
                {
                    int la = ParseTrackIndex(a.track);
                    int lb = ParseTrackIndex(b.track);
                    if (la != lb) return la.CompareTo(lb);
                    return a.timelineStart.CompareTo(b.timelineStart);
                });

                string prevComposite = "base";
                for (int i = 0; i < layered.Count; i++)
                {
                    TimelineClip c = layered[i];
                    MediaItem m = MediaProbe.GetMedia(c.mediaId);
                    if (m == null) continue;

                    int inIdx = getInputIdx(c.mediaId);
                    double spd = (c.speed > 0.05 && c.speed <= 8.0) ? c.speed : 1.0;
                    double dur = ClipPlayDuration(c);
                    double startT = Math.Max(0.0, c.timelineStart);
                    double endT = startT + dur;

                    double scalePct = (c.scale > 1.0) ? c.scale : 100.0;
                    double rotDeg = c.rotation;
                    double opacityPct = (c.opacity > 0.0) ? Math.Min(100.0, c.opacity) : 100.0;
                    if (c.keyframes != null && c.keyframes.Count > 0)
                    {
                        scalePct = c.keyframes[0].scale > 1.0 ? c.keyframes[0].scale : scalePct;
                        rotDeg = c.keyframes[0].rotation;
                        opacityPct = c.keyframes[0].opacity > 0.0 ? Math.Min(100.0, c.keyframes[0].opacity) : opacityPct;
                    }

                    string vLbl = "vc_" + i;
                    var vChain = new StringBuilder();
                    double actualEnd = Math.Min(c.trimEnd, m.duration);
                    double extraHold = m.isImage ? 0.0 : Math.Max(0.0, c.trimEnd - m.duration);

                    if (m.isImage)
                    {
                        vChain.AppendFormat(
                            CultureInfo.InvariantCulture,
                            "[{0}:v]loop=loop=-1:size=1:start=0,fps={1},trim=duration={2:0.###},setpts=PTS-STARTPTS",
                            inIdx, fpsStr, dur
                        );
                    }
                    else
                    {
                        vChain.AppendFormat(
                            CultureInfo.InvariantCulture,
                            "[{0}:v]trim=start={1:0.###}:end={2:0.###},setpts=PTS-STARTPTS",
                            inIdx, c.trimStart, Math.Max(c.trimStart + 0.01, actualEnd)
                        );
                        if (extraHold > 0.005)
                        {
                            vChain.AppendFormat(CultureInfo.InvariantCulture, ",tpad=stop_mode=clone:stop_duration={0:0.###}", extraHold);
                        }
                        if (Math.Abs(spd - 1.0) > 0.01)
                        {
                            vChain.AppendFormat(CultureInfo.InvariantCulture, ",setpts=(PTS-STARTPTS)/{0:0.####}", spd);
                        }
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",fps={0},trim=duration={1:0.###},setpts=PTS-STARTPTS", fpsStr, dur);
                    }

                    // Crop
                    if (c.cropW > 0.01 && c.cropH > 0.01 && (c.cropW < 0.999 || c.cropH < 0.999 || c.cropX > 0.001 || c.cropY > 0.001))
                    {
                        int cw = Math.Max(16, (((int)Math.Round(m.width * c.cropW)) / 2) * 2);
                        int ch = Math.Max(16, (((int)Math.Round(m.height * c.cropH)) / 2) * 2);
                        int cx = Math.Max(0, Math.Min(m.width - cw, (int)Math.Round(m.width * c.cropX)));
                        int cy = Math.Max(0, Math.Min(m.height - ch, (int)Math.Round(m.height * c.cropY)));
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",crop={0}:{1}:{2}:{3}", cw, ch, cx, cy);
                    }

                    // Scale to fit (or center-fill crop for vertical 9:16 Reels / 4:5 Feed!) * Motion Scale %
                    bool fillCanvas = string.Equals(req.scaleMode ?? "fit", "fill", StringComparison.OrdinalIgnoreCase) && ParseTrackIndex(c.track) == 1;
                    int scaledBoxW = Math.Max(16, (((int)Math.Round(targetW * (scalePct / 100.0))) / 2) * 2);
                    int scaledBoxH = Math.Max(16, (((int)Math.Round(targetH * (scalePct / 100.0))) / 2) * 2);
                    if (fillCanvas)
                    {
                        vChain.AppendFormat(
                            CultureInfo.InvariantCulture,
                            ",scale={0}:{1}:force_original_aspect_ratio=increase:flags=lanczos,crop={0}:{1},setsar=1,format=yuva420p",
                            scaledBoxW, scaledBoxH
                        );
                    }
                    else
                    {
                        vChain.AppendFormat(
                            CultureInfo.InvariantCulture,
                            ",scale={0}:{1}:force_original_aspect_ratio=decrease:flags=lanczos,setsar=1,format=yuva420p",
                            scaledBoxW, scaledBoxH
                        );
                    }

                    // Rotation (static or animated keyframe expression!)
                    bool hasAnimRot = HasAnimatedProperty(c.keyframes, "rotation");
                    if (hasAnimRot)
                    {
                        string rotExpr = BuildKeyframeExpr(c, "rotation", startT, Math.PI / 180.0);
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",rotate='{0}':c=none:ow=rotw(iw):oh=roth(ih)", rotExpr);
                    }
                    else if (Math.Abs(rotDeg) > 0.05)
                    {
                        double rad = rotDeg * Math.PI / 180.0;
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",rotate={0:0.####}:c=none:ow=rotw(iw):oh=roth(ih)", rad);
                    }

                    // Opacity
                    if (opacityPct < 99.5)
                    {
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",colorchannelmixer=aa={0:0.###}", opacityPct / 100.0);
                    }

                    // Shift PTS to clip's timeline position so fades & overlay enable='between(t,...)' align identically
                    vChain.AppendFormat(CultureInfo.InvariantCulture, ",setpts=PTS-STARTPTS+{0:0.###}/TB", startT);

                    // Effective Fade-In (explicit fadeIn OR edit-point Cross Dissolve / Dip to Black)
                    double effFadeIn = c.fadeIn;
                    bool alphaFadeIn = true;
                    if (!string.IsNullOrEmpty(c.transitionIn) && c.transitionIn != "none" && c.transitionDur > 0.02)
                    {
                        effFadeIn = Math.Max(effFadeIn, c.transitionDur);
                        alphaFadeIn = (c.transitionIn == "dissolve" || c.transitionIn == "cross_dissolve");
                    }
                    if (effFadeIn > 0.02)
                    {
                        double fi = Math.Min(effFadeIn, dur * 0.5);
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",fade=t=in:st={0:0.###}:d={1:0.###}{2}", startT, fi, alphaFadeIn ? ":alpha=1" : "");
                    }
                    if (c.fadeOut > 0.02)
                    {
                        double fo = Math.Min(c.fadeOut, dur * 0.5);
                        double foStart = Math.Max(startT, endT - fo);
                        vChain.AppendFormat(CultureInfo.InvariantCulture, ",fade=t=out:st={0:0.###}:d={1:0.###}:alpha=1", foStart, fo);
                    }

                    vChain.AppendFormat("[{0}];\n", vLbl);
                    fc.Append(vChain.ToString());

                    // Compute overlay X / Y expressions (relative to 1920x1080 logical coordinate space scaled to targetW x targetH)
                    double xRatio = targetW / 1920.0;
                    double yRatio = targetH / 1080.0;
                    string xExpr = HasAnimatedProperty(c.keyframes, "posX")
                        ? string.Format(CultureInfo.InvariantCulture, "(W-w)/2+({0})", BuildKeyframeExpr(c, "posX", startT, xRatio))
                        : string.Format(CultureInfo.InvariantCulture, "(W-w)/2+{0:0.##}", c.posX * xRatio);
                    string yExpr = HasAnimatedProperty(c.keyframes, "posY")
                        ? string.Format(CultureInfo.InvariantCulture, "(H-h)/2+({0})", BuildKeyframeExpr(c, "posY", startT, yRatio))
                        : string.Format(CultureInfo.InvariantCulture, "(H-h)/2+{0:0.##}", c.posY * yRatio);

                    string nextComp = (i == layered.Count - 1) ? "vout_pre" : ("comp_" + i);
                    fc.AppendFormat(
                        CultureInfo.InvariantCulture,
                        "[{0}][{1}]overlay=x='{2}':y='{3}':eof_action=pass:enable='between(t,{4:0.###},{5:0.###})'[{6}];\n",
                        prevComposite, vLbl, xExpr, yExpr, startT, endT, nextComp
                    );
                    prevComposite = nextComp;
                }

                double rInV, rOutV;
                if (HasExportRange(req, totalDur, out rInV, out rOutV))
                {
                    fc.AppendFormat(
                        CultureInfo.InvariantCulture,
                        "[{0}]trim=start={1:0.###}:end={2:0.###},setpts=PTS-STARTPTS,format=yuv420p[vout];\n",
                        prevComposite, rInV, rOutV
                    );
                }
                else
                {
                    fc.AppendFormat("[{0}]format=yuv420p[vout];\n", prevComposite);
                }
                videoMap = "[vout]";
            }
            else
            {
                videoMap = null;
            }

            // 2. Multi-Track Audio Mixing (all unmuted V1/V2/... video audio + all A1/A2/A3... audio tracks simultaneously!)
            var audioMixInputs = new List<string>();
            int aIdx = 0;

            var allAudioCandidates = new List<TimelineClip>();
            if (req.clips != null)
            {
                foreach (TimelineClip c in req.clips)
                {
                    if (c.disabled || mutedSet.Contains(c.track ?? "v1")) continue;
                    allAudioCandidates.Add(c);
                }
            }

            foreach (TimelineClip ac in allAudioCandidates)
            {
                MediaItem am = MediaProbe.GetMedia(ac.mediaId);
                double gain = GetEffectiveGain(ac);
                if (am == null || !am.hasAudio || gain <= 0.0005) continue;

                int inIdx = getInputIdx(ac.mediaId);
                double spd = (ac.speed > 0.05 && ac.speed <= 8.0) ? ac.speed : 1.0;
                double dur = ClipPlayDuration(ac);
                double actualEnd = Math.Min(ac.trimEnd, am.duration);
                double extraHold = Math.Max(0.0, ac.trimEnd - am.duration);
                int delayMs = Math.Max(0, (int)Math.Round(ac.timelineStart * 1000.0));
                string label = "aud_" + (aIdx++);

                var aChain = new StringBuilder();
                aChain.AppendFormat(
                    CultureInfo.InvariantCulture,
                    "[{0}:a]atrim=start={1:0.###}:end={2:0.###},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo",
                    inIdx, ac.trimStart, Math.Max(ac.trimStart + 0.01, actualEnd)
                );
                if (Math.Abs(spd - 1.0) > 0.01)
                {
                    aChain.Append(BuildAtempoChain(spd));
                }
                if (extraHold > 0.005 || Math.Abs(spd - 1.0) > 0.01)
                {
                    aChain.AppendFormat(CultureInfo.InvariantCulture, ",apad=whole_dur={0:0.###},atrim=0:{0:0.###}", dur);
                }

                // Exact Premiere dB volume or linear gain
                if (ac.hasVolumeDb)
                {
                    if (Math.Abs(ac.volumeDb) > 0.05)
                    {
                        aChain.AppendFormat(CultureInfo.InvariantCulture, ",volume={0:0.##}dB", ac.volumeDb);
                    }
                }
                else if (Math.Abs(gain - 1.0) > 0.01)
                {
                    aChain.AppendFormat(CultureInfo.InvariantCulture, ",volume={0:0.###}", gain);
                }

                double effFadeIn = ac.fadeIn;
                if (!string.IsNullOrEmpty(ac.transitionIn) && ac.transitionIn != "none" && ac.transitionDur > 0.02)
                {
                    effFadeIn = Math.Max(effFadeIn, ac.transitionDur);
                }
                if (effFadeIn > 0.02)
                {
                    aChain.AppendFormat(CultureInfo.InvariantCulture, ",afade=t=in:st=0:d={0:0.###}", Math.Min(effFadeIn, dur * 0.5));
                }
                if (ac.fadeOut > 0.02)
                {
                    double fo = Math.Min(ac.fadeOut, dur * 0.5);
                    aChain.AppendFormat(CultureInfo.InvariantCulture, ",afade=t=out:st={0:0.###}:d={1:0.###}", Math.Max(0, dur - fo), fo);
                }
                if (delayMs > 0)
                {
                    aChain.AppendFormat(CultureInfo.InvariantCulture, ",adelay={0}|{0}", delayMs);
                }
                aChain.AppendFormat(CultureInfo.InvariantCulture, ",apad=whole_dur={0:0.###},atrim=0:{0:0.###}[{1}];\n", Math.Max(0.05, totalDur), label);
                fc.Append(aChain.ToString());
                audioMixInputs.Add("[" + label + "]");
            }

            if (audioMixInputs.Count == 0)
            {
                if (videoClips.Count > 0)
                {
                    fc.AppendFormat(CultureInfo.InvariantCulture, "anullsrc=r=48000:cl=stereo,atrim=0:{0:0.###},asetpts=PTS-STARTPTS[aout_pre];\n", Math.Max(0.05, totalDur));
                    hasAudioOut = true;
                    audioMap = "[aout_pre]";
                }
                else
                {
                    hasAudioOut = false;
                    audioMap = null;
                }
            }
            else if (audioMixInputs.Count == 1)
            {
                hasAudioOut = true;
                audioMap = audioMixInputs[0];
            }
            else
            {
                hasAudioOut = true;
                foreach (string ai in audioMixInputs) fc.Append(ai);
                fc.AppendFormat("amix=inputs={0}:duration=longest:dropout_transition=0:normalize=0[aout_pre];\n", audioMixInputs.Count);
                audioMap = "[aout_pre]";
            }

            double rInA, rOutA;
            if (hasAudioOut && !string.IsNullOrEmpty(audioMap) && HasExportRange(req, totalDur, out rInA, out rOutA))
            {
                fc.AppendFormat(
                    CultureInfo.InvariantCulture,
                    "{0}atrim=start={1:0.###}:end={2:0.###},asetpts=PTS-STARTPTS[aout_rng];\n",
                    audioMap, rInA, rOutA
                );
                audioMap = "[aout_rng]";
            }

            inputArgs = localInputs;
            File.WriteAllText(scriptPath, fc.ToString().TrimEnd('\r', '\n', ';') + "\n", new UTF8Encoding(false));
        }

        private static bool HasAnimatedProperty(List<TransformKeyframe> kfs, string prop)
        {
            if (kfs == null || kfs.Count < 2) return false;
            double first = GetKeyframeProp(kfs[0], prop);
            for (int i = 1; i < kfs.Count; i++)
            {
                if (Math.Abs(GetKeyframeProp(kfs[i], prop) - first) > 0.01) return true;
            }
            return false;
        }

        private static double GetKeyframeProp(TransformKeyframe kf, string prop)
        {
            if (prop == "posX") return kf.posX;
            if (prop == "posY") return kf.posY;
            if (prop == "rotation") return kf.rotation;
            if (prop == "scale") return kf.scale;
            return kf.opacity;
        }

        private static string BuildKeyframeExpr(TimelineClip clip, string prop, double clipStartT, double factor)
        {
            var sorted = new List<TransformKeyframe>(clip.keyframes);
            sorted.Sort(delegate(TransformKeyframe a, TransformKeyframe b) { return a.time.CompareTo(b.time); });

            double firstVal = GetKeyframeProp(sorted[0], prop) * factor;
            double lastVal = GetKeyframeProp(sorted[sorted.Count - 1], prop) * factor;
            double firstT = clipStartT + sorted[0].time;

            string expr = lastVal.ToString("0.####", CultureInfo.InvariantCulture);
            for (int i = sorted.Count - 2; i >= 0; i--)
            {
                double t0 = clipStartT + sorted[i].time;
                double t1 = clipStartT + sorted[i + 1].time;
                double dt = Math.Max(0.001, t1 - t0);
                double v0 = GetKeyframeProp(sorted[i], prop) * factor;
                double v1 = GetKeyframeProp(sorted[i + 1], prop) * factor;
                bool isEase = string.Equals(sorted[i].easing ?? "ease", "ease", StringComparison.OrdinalIgnoreCase);

                string seg;
                if (isEase)
                {
                    seg = string.Format(
                        CultureInfo.InvariantCulture,
                        "{0:0.####}+({1:0.####})*(1-cos(PI*(t-{2:0.###})/{3:0.###}))/2",
                        v0, v1 - v0, t0, dt
                    );
                }
                else
                {
                    seg = string.Format(
                        CultureInfo.InvariantCulture,
                        "{0:0.####}+({1:0.####})*(t-{2:0.###})/{3:0.###}",
                        v0, v1 - v0, t0, dt
                    );
                }
                expr = string.Format(CultureInfo.InvariantCulture, "if(between(t,{0:0.###},{1:0.###}),{2},{3})", t0, t1, seg, expr);
            }
            expr = string.Format(CultureInfo.InvariantCulture, "if(lt(t,{0:0.###}),{1:0.####},{2})", firstT, firstVal, expr);
            return expr;
        }

        private static int ExecuteEncode(
            ActiveJob job,
            List<string> inputArgs,
            string filterScriptPath,
            string videoMap,
            string audioMap,
            bool hasAudioOut,
            string encId,
            string codec,
            ExportRequest req,
            double totalDur,
            out string errOut)
        {
            string preset = (req.preset ?? "max_quality").ToLowerInvariant();
            string container = (req.container ?? "mp4").ToLowerInvariant();
            string social = (req.socialProfile ?? "custom").ToLowerInvariant();

            int crf = GetCrfForPreset(codec, preset, req.customCrf);
            string audioBitrate = preset == "ultra_compact" ? "96k" : (preset == "balanced" ? "128k" : "192k");
            if (social == "youtube_4k") audioBitrate = "256k";
            else if (social.StartsWith("instagram_") || social == "youtube_1080p") audioBitrate = "192k";

            var args = new StringBuilder();
            args.Append("-y -v error -progress pipe:1 -nostats ");
            foreach (string ia in inputArgs)
            {
                args.Append(ia).Append(" ");
            }
            args.AppendFormat("-/filter_complex \"{0}\" ", filterScriptPath);

            if (!string.IsNullOrEmpty(videoMap))
            {
                args.AppendFormat("-map \"{0}\" ", videoMap);
                args.Append(GetVideoEncoderArgs(encId, crf, container)).Append(" ");
                // Tag Rec.709 color space so YouTube & Instagram never shift/wash out colors!
                if (container == "mp4" || social != "custom")
                {
                    args.Append("-color_primaries bt709 -color_trc bt709 -colorspace bt709 ");
                }
            }

            if (hasAudioOut && !string.IsNullOrEmpty(audioMap))
            {
                args.AppendFormat("-map \"{0}\" ", audioMap);
                if (container == "webm")
                {
                    args.AppendFormat("-c:a libopus -b:a {0} ", audioBitrate);
                }
                else
                {
                    args.AppendFormat("-c:a aac -ar 48000 -b:a {0} ", audioBitrate);
                }
            }

            if (container == "mp4")
            {
                args.Append("-movflags +faststart ");
            }

            args.AppendFormat("\"{0}\"", req.outputPath);

            double rInE, rOutE;
            double effDur = HasExportRange(req, totalDur, out rInE, out rOutE) ? Math.Max(0.05, rOutE - rInE) : totalDur;
            return RunFfmpegWithProgress(job, args.ToString(), effDur, out errOut);
        }

        private static int GetCrfForPreset(string codec, string preset, int customCrf)
        {
            if (preset == "custom" && customCrf > 0) return Math.Max(10, Math.Min(45, customCrf));

            if (codec == "av1")
            {
                if (preset == "max_quality") return 26;
                if (preset == "ultra_compact") return 36;
                return 31;
            }
            if (codec == "hevc")
            {
                if (preset == "max_quality") return 23;
                if (preset == "ultra_compact") return 30;
                return 26;
            }
            if (preset == "max_quality") return 19;
            if (preset == "ultra_compact") return 26;
            return 22;
        }

        private static string GetVideoEncoderArgs(string encId, int crf, string container)
        {
            string tag = (container == "mp4" && (encId.Contains("hevc") || encId == "libx265")) ? " -tag:v hvc1" : "";
            int hwCq = Math.Min(42, crf + 2);

            switch (encId)
            {
                case "hevc_nvenc":
                    return string.Format("-c:v hevc_nvenc -rc vbr -cq {0} -b:v 0 -preset p5 -spatial-aq 1 -pix_fmt yuv420p{1}", hwCq, tag);
                case "hevc_qsv":
                    return string.Format("-c:v hevc_qsv -global_quality {0} -preset medium -pix_fmt nv12{1}", hwCq, tag);
                case "hevc_amf":
                    return string.Format("-c:v hevc_amf -rc cqp -qp_i {0} -qp_p {0} -pix_fmt yuv420p{1}", hwCq, tag);
                case "libx265":
                    return string.Format("-c:v libx265 -crf {0} -preset medium -x265-params aq-mode=3 -pix_fmt yuv420p{1}", crf, tag);

                case "av1_nvenc":
                    return string.Format("-c:v av1_nvenc -rc vbr -cq {0} -b:v 0 -preset p5 -pix_fmt yuv420p", crf);
                case "av1_qsv":
                    return string.Format("-c:v av1_qsv -global_quality {0} -preset medium -pix_fmt nv12", crf);
                case "av1_amf":
                    return string.Format("-c:v av1_amf -rc cqp -qp_i {0} -qp_p {0} -pix_fmt yuv420p", crf);
                case "libsvtav1":
                    return string.Format("-c:v libsvtav1 -crf {0} -preset 6 -pix_fmt yuv420p", crf);

                case "h264_nvenc":
                    return string.Format("-c:v h264_nvenc -rc vbr -cq {0} -b:v 0 -preset p5 -spatial-aq 1 -pix_fmt yuv420p", crf);
                case "h264_qsv":
                    return string.Format("-c:v h264_qsv -global_quality {0} -preset medium -pix_fmt nv12", crf);
                case "h264_amf":
                    return string.Format("-c:v h264_amf -rc cqp -qp_i {0} -qp_p {0} -pix_fmt yuv420p", crf);
                case "h264_mf":
                    return string.Format("-c:v h264_mf -rate_control quality -quality {0} -pix_fmt yuv420p", Math.Max(30, 100 - crf * 2));
                default:
                    return string.Format("-c:v libx264 -crf {0} -preset medium -pix_fmt yuv420p", crf);
            }
        }

        private static int RunFfmpegWithProgress(ActiveJob job, string args, double totalDur, out string stderr)
        {
            var psi = new ProcessStartInfo();
            psi.FileName = MediaProbe.FfmpegPath;
            psi.Arguments = args;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            var sbErr = new StringBuilder();
            var sw = Stopwatch.StartNew();

            using (var proc = Process.Start(psi))
            {
                job.Process = proc;
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null) sbErr.AppendLine(e.Data);
                };
                proc.BeginErrorReadLine();

                string line;
                while ((line = proc.StandardOutput.ReadLine()) != null)
                {
                    if (job.Cancelled)
                    {
                        try { if (!proc.HasExited) proc.Kill(); } catch { }
                        break;
                    }
                    if (line.StartsWith("out_time_us="))
                    {
                        long us;
                        if (long.TryParse(line.Substring(12).Trim(), out us) && totalDur > 0.01)
                        {
                            double curSec = us / 1000000.0;
                            double pct = Math.Max(0, Math.Min(99.5, (curSec / totalDur) * 100.0));
                            job.Status.currentTime = Math.Round(curSec, 2);
                            job.Status.progress = Math.Round(pct, 1);
                            if (pct > 1.0)
                            {
                                double elapsed = sw.Elapsed.TotalSeconds;
                                job.Status.etaSeconds = Math.Round((elapsed / pct) * (100.0 - pct), 1);
                            }
                        }
                    }
                    else if (line.StartsWith("speed="))
                    {
                        job.Status.speed = line.Substring(6).Trim();
                    }
                }

                proc.WaitForExit();
                stderr = sbErr.ToString();
                return proc.ExitCode;
            }
        }

        private static bool CheckStreamCopyEligibility(List<TimelineClip> videoClips, List<TimelineClip> audioOnlyClips, ExportRequest req, out string reason)
        {
            if (videoClips.Count == 0)
            {
                reason = "Requires at least one video clip on Track V1";
                return false;
            }
            if (audioOnlyClips.Count > 0)
            {
                reason = "Separate audio tracks require re-encoding";
                return false;
            }
            if ((req.resolution ?? "source") != "source" || (req.fps ?? "source") != "source")
            {
                reason = "Resolution or FPS override requires re-encoding";
                return false;
            }
            if (req.rangeOut > req.rangeIn + 0.05)
            {
                reason = "In/Out export range requires re-encoding";
                return false;
            }
            if (!string.IsNullOrEmpty(req.socialProfile) && req.socialProfile != "custom")
            {
                reason = "Social media profile optimizes encoding for platform uploads";
                return false;
            }

            foreach (TimelineClip c in videoClips)
            {
                if (ParseTrackIndex(c.track) > 1)
                {
                    reason = "Multi-layer video compositing (V2+) requires re-encoding";
                    return false;
                }
            }

            MediaItem first = MediaProbe.GetMedia(videoClips[0].mediaId);
            if (first == null)
            {
                reason = "Missing source media";
                return false;
            }

            double cursor = 0.0;
            foreach (TimelineClip c in videoClips)
            {
                if (c.timelineStart - cursor > 0.05)
                {
                    reason = "Timeline gaps require re-encoding";
                    return false;
                }
                if (c.muted || Math.Abs(GetEffectiveGain(c) - 1.0) > 0.02)
                {
                    reason = "Volume or mute changes require re-encoding";
                    return false;
                }
                if (c.fadeIn > 0.02 || c.fadeOut > 0.02 || (!string.IsNullOrEmpty(c.transitionIn) && c.transitionIn != "none"))
                {
                    reason = "Transitions or fades require re-encoding";
                    return false;
                }
                if (c.cropW > 0.01 && (c.cropW < 0.999 || c.cropH < 0.999 || c.cropX > 0.001 || c.cropY > 0.001))
                {
                    reason = "Crop/resize is active on a clip";
                    return false;
                }
                if (Math.Abs(c.posX) > 0.5 || Math.Abs(c.posY) > 0.5 || (c.scale > 0.5 && Math.Abs(c.scale - 100.0) > 0.5) || Math.Abs(c.rotation) > 0.1 || (c.opacity > 0.5 && c.opacity < 99.5) || (c.keyframes != null && c.keyframes.Count > 0))
                {
                    reason = "Motion / Transform animation requires re-encoding";
                    return false;
                }
                MediaItem m = MediaProbe.GetMedia(c.mediaId);
                if (m == null)
                {
                    reason = "Missing source media";
                    return false;
                }
                if (m.isImage || c.trimEnd > m.duration + 0.05)
                {
                    reason = "Still images or extended freeze-frames require re-encoding";
                    return false;
                }
                if (c.speed > 0.05 && Math.Abs(c.speed - 1.0) > 0.01)
                {
                    reason = "Rate Stretch / speed changes require re-encoding";
                    return false;
                }
                if (m.videoCodec != first.videoCodec || Math.Abs(m.width - first.width) > 2 || Math.Abs(m.height - first.height) > 2 || m.audioCodec != first.audioCodec)
                {
                    reason = "All clips must share matching codec & resolution for Stream Copy";
                    return false;
                }
                cursor = c.timelineStart + ClipPlayDuration(c);
            }

            reason = "Ready for instant bit-exact Stream Copy";
            return true;
        }

        private static EncoderInfo SelectEncoder(string codec, bool useHardware)
        {
            List<EncoderInfo> all = MediaProbe.GetEncoders();
            if (useHardware)
            {
                foreach (EncoderInfo e in all)
                {
                    if (e.codec == codec && e.isHardware && e.available) return e;
                }
            }
            foreach (EncoderInfo e in all)
            {
                if (e.codec == codec && !e.isHardware && e.available) return e;
            }
            return null;
        }

        private static List<TimelineClip> GetVideoClipsSorted(List<TimelineClip> clips, List<string> hiddenTracks)
        {
            var hidden = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (hiddenTracks != null) foreach (string t in hiddenTracks) hidden.Add(t);

            var list = new List<TimelineClip>();
            if (clips == null) return list;
            foreach (TimelineClip c in clips)
            {
                if (c.disabled) continue;
                string tr = c.track ?? "v1";
                if (IsVideoTrack(tr) && !hidden.Contains(tr)) list.Add(c);
            }
            list.Sort(delegate(TimelineClip a, TimelineClip b) { return a.timelineStart.CompareTo(b.timelineStart); });
            return list;
        }

        private static List<TimelineClip> GetAudioOnlyClipsSorted(List<TimelineClip> clips, List<string> mutedTracks)
        {
            var muted = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            if (mutedTracks != null) foreach (string t in mutedTracks) muted.Add(t);

            var list = new List<TimelineClip>();
            if (clips == null) return list;
            foreach (TimelineClip c in clips)
            {
                if (c.disabled) continue;
                string tr = c.track ?? "v1";
                if (IsAudioTrack(tr) && !muted.Contains(tr)) list.Add(c);
            }
            list.Sort(delegate(TimelineClip a, TimelineClip b) { return a.timelineStart.CompareTo(b.timelineStart); });
            return list;
        }

        private static string BuildAtempoChain(double speed)
        {
            var sb = new StringBuilder();
            double rem = Math.Max(0.25, Math.Min(8.0, speed));
            while (rem > 2.0)
            {
                sb.Append(",atempo=2.0");
                rem /= 2.0;
            }
            while (rem < 0.5)
            {
                sb.Append(",atempo=0.5");
                rem /= 0.5;
            }
            sb.AppendFormat(CultureInfo.InvariantCulture, ",atempo={0:0.####}", rem);
            return sb.ToString();
        }

        private static double ClipPlayDuration(TimelineClip c)
        {
            double spd = (c.speed > 0.05 && c.speed <= 8.0) ? c.speed : 1.0;
            return Math.Max(0.01, (c.trimEnd - c.trimStart) / spd);
        }

        private static double ComputeTotalDuration(List<TimelineClip> clips)
        {
            double maxEnd = 0.0;
            if (clips == null) return 0.0;
            foreach (TimelineClip c in clips)
            {
                maxEnd = Math.Max(maxEnd, c.timelineStart + ClipPlayDuration(c));
            }
            return maxEnd;
        }

        private static long ComputeTrimmedSourceBytes(List<TimelineClip> clips)
        {
            long sum = 0;
            if (clips == null) return 0;

            var videoMediaIds = new HashSet<string>();
            foreach (TimelineClip c in clips)
            {
                if (IsVideoTrack(c.track ?? "v1")) videoMediaIds.Add(c.mediaId);
            }

            foreach (TimelineClip c in clips)
            {
                bool isAudio = IsAudioTrack(c.track ?? "v1");
                if (isAudio && videoMediaIds.Contains(c.mediaId)) continue;

                MediaItem m = MediaProbe.GetMedia(c.mediaId);
                if (m == null || m.duration <= 0.0) continue;
                double dur = Math.Max(0.05, c.trimEnd - c.trimStart);
                double frac = Math.Min(1.0, dur / m.duration);
                sum += (long)(m.sizeBytes * frac);
            }
            return sum;
        }

        private static void ResolveTargetGeometry(List<TimelineClip> videoClips, ExportRequest req, out int w, out int h, out double fps)
        {
            w = 0;
            h = 0;
            fps = 30.0;
            if (videoClips.Count == 0) return;

            // Prefer first V1 clip as base sequence geometry
            TimelineClip baseClip = videoClips[0];
            foreach (TimelineClip c in videoClips)
            {
                if (ParseTrackIndex(c.track) == 1) { baseClip = c; break; }
            }

            MediaItem first = MediaProbe.GetMedia(baseClip.mediaId);
            if (first == null) return;

            double aspect = first.height > 0 ? (double)first.width / first.height : 16.0 / 9.0;
            if (baseClip.cropW > 0.05 && baseClip.cropH > 0.05 && (baseClip.cropW < 0.999 || baseClip.cropH < 0.999))
            {
                aspect = (first.width * baseClip.cropW) / (first.height * baseClip.cropH);
            }

            string resOpt = (req.resolution ?? "source").ToLowerInvariant();
            if (resOpt == "vertical_2160p") { w = 2160; h = 3840; }
            else if (resOpt == "vertical_1080p") { w = 1080; h = 1920; }
            else if (resOpt == "portrait_4x5") { w = 1080; h = 1350; }
            else if (resOpt == "2160p") h = 2160;
            else if (resOpt == "1440p") h = 1440;
            else if (resOpt == "1080p") h = 1080;
            else if (resOpt == "720p") h = 720;
            else
            {
                w = first.width;
                h = first.height;
                if (baseClip.cropW > 0.05 && baseClip.cropH > 0.05 && (baseClip.cropW < 0.999 || baseClip.cropH < 0.999))
                {
                    w = (int)Math.Round(first.width * baseClip.cropW);
                    h = (int)Math.Round(first.height * baseClip.cropH);
                }
            }

            if (w == 0 && h > 0)
            {
                w = (int)Math.Round(h * aspect);
            }

            // Cap max dimension at 4K UHD (3840x2160 landscape OR 2160x3840 vertical!)
            bool isPortraitOut = h > w;
            int maxW = isPortraitOut ? 2160 : 3840;
            int maxH = isPortraitOut ? 3840 : 2160;
            if (w > maxW)
            {
                h = (int)Math.Round(h * ((double)maxW / w));
                w = maxW;
            }
            if (h > maxH)
            {
                w = (int)Math.Round(w * ((double)maxH / h));
                h = maxH;
            }
            w = Math.Max(2, (w / 2) * 2);
            h = Math.Max(2, (h / 2) * 2);

            string fpsOpt = (req.fps ?? "source").ToLowerInvariant();
            double parsedFps;
            if (fpsOpt != "source" && double.TryParse(fpsOpt, NumberStyles.Any, CultureInfo.InvariantCulture, out parsedFps) && parsedFps > 0)
            {
                fps = parsedFps;
            }
            else
            {
                fps = first.fps > 1.0 ? first.fps : 30.0;
            }
        }

        private static string TailError(string err)
        {
            if (string.IsNullOrEmpty(err)) return "Unknown error";
            string[] lines = err.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length == 0) return "Unknown error";
            int start = Math.Max(0, lines.Length - 2);
            return string.Join(" | ", lines, start, lines.Length - start);
        }
    }
}

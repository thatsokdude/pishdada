using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Tushdada
{
    public static class MediaProbe
    {
        private static readonly string CacheDir = Path.Combine(Path.GetTempPath(), "PishDada", "cache");
        private static readonly ConcurrentDictionary<string, MediaItem> MediaStore = new ConcurrentDictionary<string, MediaItem>();
        private static readonly object EncoderLock = new object();
        private static List<EncoderInfo> _cachedEncoders;
        private static string _ffmpegPath;
        private static string _ffprobePath;
        private static string _ffmpegVersion;

        static MediaProbe()
        {
            Directory.CreateDirectory(CacheDir);
            ResolveTools();
        }

        public static string FfmpegPath { get { return _ffmpegPath; } }
        public static string FfprobePath { get { return _ffprobePath; } }
        public static string FfmpegVersion { get { return _ffmpegVersion ?? "unknown"; } }
        public static string TempCacheDir { get { return CacheDir; } }

        private static void ResolveTools()
        {
            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            _ffmpegPath = FindExecutable("ffmpeg.exe", baseDir) ?? "ffmpeg";
            _ffprobePath = FindExecutable("ffprobe.exe", baseDir) ?? "ffprobe";

            try
            {
                string outText;
                string errText;
                int code = RunProcess(_ffmpegPath, "-version", 4000, out outText, out errText);
                if (code == 0 && !string.IsNullOrEmpty(outText))
                {
                    string[] lines = outText.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
                    if (lines.Length > 0)
                    {
                        _ffmpegVersion = lines[0].Trim();
                    }
                }
            }
            catch
            {
                _ffmpegVersion = "unavailable";
            }
        }

        private static string FindExecutable(string exeName, string baseDir)
        {
            string local = Path.Combine(baseDir, exeName);
            if (File.Exists(local)) return local;

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] parts = pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string p in parts)
            {
                try
                {
                    string candidate = Path.Combine(p.Trim(), exeName);
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            string winget = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WinGet", "Links", exeName);
            if (File.Exists(winget)) return winget;

            return null;
        }

        public static List<EncoderInfo> GetEncoders()
        {
            if (_cachedEncoders != null) return _cachedEncoders;
            lock (EncoderLock)
            {
                if (_cachedEncoders != null) return _cachedEncoders;
                _cachedEncoders = ProbeAllEncoders();
                return _cachedEncoders;
            }
        }

        private static List<EncoderInfo> ProbeAllEncoders()
        {
            var candidates = new List<EncoderInfo>
            {
                new EncoderInfo { id = "hevc_nvenc", name = "NVIDIA NVENC HEVC", codec = "hevc", isHardware = true, vendor = "NVIDIA" },
                new EncoderInfo { id = "hevc_qsv", name = "Intel QuickSync HEVC", codec = "hevc", isHardware = true, vendor = "Intel" },
                new EncoderInfo { id = "hevc_amf", name = "AMD AMF HEVC", codec = "hevc", isHardware = true, vendor = "AMD" },
                new EncoderInfo { id = "libx265", name = "x265 Software HEVC", codec = "hevc", isHardware = false, vendor = "CPU" },

                new EncoderInfo { id = "av1_nvenc", name = "NVIDIA NVENC AV1", codec = "av1", isHardware = true, vendor = "NVIDIA" },
                new EncoderInfo { id = "av1_qsv", name = "Intel QuickSync AV1", codec = "av1", isHardware = true, vendor = "Intel" },
                new EncoderInfo { id = "av1_amf", name = "AMD AMF AV1", codec = "av1", isHardware = true, vendor = "AMD" },
                new EncoderInfo { id = "libsvtav1", name = "SVT-AV1 Software", codec = "av1", isHardware = false, vendor = "CPU" },

                new EncoderInfo { id = "h264_nvenc", name = "NVIDIA NVENC H.264", codec = "h264", isHardware = true, vendor = "NVIDIA" },
                new EncoderInfo { id = "h264_qsv", name = "Intel QuickSync H.264", codec = "h264", isHardware = true, vendor = "Intel" },
                new EncoderInfo { id = "h264_amf", name = "AMD AMF H.264", codec = "h264", isHardware = true, vendor = "AMD" },
                new EncoderInfo { id = "h264_mf", name = "MediaFoundation H.264", codec = "h264", isHardware = true, vendor = "Windows" },
                new EncoderInfo { id = "libx264", name = "x264 Software H.264", codec = "h264", isHardware = false, vendor = "CPU" }
            };

            var threads = new List<Thread>();
            foreach (EncoderInfo enc in candidates)
            {
                EncoderInfo target = enc;
                var t = new Thread(delegate()
                {
                    string outText;
                    string errText;
                    string args = string.Format(
                        "-v error -f lavfi -i color=c=black:s=256x144:d=0.1 -frames:v 2 -c:v {0} -f null -",
                        target.id
                    );
                    int code = RunProcess(_ffmpegPath, args, 5000, out outText, out errText);
                    target.available = (code == 0);
                    target.detail = target.available ? "Ready" : FirstLine(errText);
                });
                t.IsBackground = true;
                t.Start();
                threads.Add(t);
            }

            foreach (Thread t in threads)
            {
                t.Join(6000);
            }

            return candidates;
        }

        private static string FirstLine(string text)
        {
            if (string.IsNullOrEmpty(text)) return "Unavailable";
            string[] lines = text.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);
            if (lines.Length == 0) return "Unavailable";
            string line = lines[0].Trim();
            return line.Length > 90 ? line.Substring(0, 90) : line;
        }

        public static MediaItem GetMedia(string id)
        {
            MediaItem item;
            if (id != null && MediaStore.TryGetValue(id, out item))
            {
                return item;
            }
            return null;
        }

        public static MediaItem ProbeAndRegister(string filePath)
        {
            if (string.IsNullOrEmpty(filePath) || !File.Exists(filePath))
            {
                throw new FileNotFoundException("Media file not found", filePath);
            }

            string fullPath = Path.GetFullPath(filePath);
            foreach (MediaItem existing in MediaStore.Values)
            {
                if (string.Equals(existing.path, fullPath, StringComparison.OrdinalIgnoreCase))
                {
                    return existing;
                }
            }

            string outJson;
            string errText;
            string args = string.Format("-v quiet -print_format json -show_format -show_streams \"{0}\"", fullPath);
            int code = RunProcess(_ffprobePath, args, 15000, out outJson, out errText);
            if (code != 0 || string.IsNullOrWhiteSpace(outJson))
            {
                throw new InvalidOperationException("ffprobe failed for " + Path.GetFileName(fullPath));
            }

            var ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            var root = ser.Deserialize<Dictionary<string, object>>(outJson);

            var item = new MediaItem();
            item.id = "m_" + Guid.NewGuid().ToString("N").Substring(0, 10);
            item.name = Path.GetFileName(fullPath);
            item.path = fullPath;
            item.sizeBytes = new FileInfo(fullPath).Length;
            item.videoCodec = "";
            item.audioCodec = "";

            Dictionary<string, object> format = GetDict(root, "format");
            if (format != null)
            {
                item.duration = ParseDouble(format, "duration");
                item.bitrate = ParseLong(format, "bit_rate");
            }

            object streamsObj;
            if (root != null && root.TryGetValue("streams", out streamsObj))
            {
                var streams = streamsObj as System.Collections.ArrayList;
                if (streams != null)
                {
                    foreach (object sObj in streams)
                    {
                        var stream = sObj as Dictionary<string, object>;
                        if (stream == null) continue;
                        string codecType = GetStr(stream, "codec_type");
                        if (codecType == "video" && !item.hasVideo)
                        {
                            // Skip attached cover art pictures
                            var disp = GetDict(stream, "disposition");
                            if (disp != null && ParseLong(disp, "attached_pic") == 1) continue;

                            item.hasVideo = true;
                            item.width = (int)ParseLong(stream, "width");
                            item.height = (int)ParseLong(stream, "height");
                            item.videoCodec = GetStr(stream, "codec_name");
                            item.fps = ParseFps(GetStr(stream, "avg_frame_rate"));
                            if (item.fps <= 0.1) item.fps = ParseFps(GetStr(stream, "r_frame_rate"));
                            if (item.fps <= 0.1) item.fps = 30.0;
                            if (item.duration <= 0.0) item.duration = ParseDouble(stream, "duration");
                        }
                        else if (codecType == "audio" && !item.hasAudio)
                        {
                            item.hasAudio = true;
                            item.audioCodec = GetStr(stream, "codec_name");
                            item.sampleRate = (int)ParseLong(stream, "sample_rate");
                            long aBr = ParseLong(stream, "bit_rate");
                            if (aBr > 0) item.audioBitrateKbps = (int)Math.Round(aBr / 1000.0);
                            if (item.duration <= 0.0) item.duration = ParseDouble(stream, "duration");
                        }
                    }
                }
            }

            string ext = Path.GetExtension(fullPath).ToLowerInvariant();
            bool isImg = ext == ".png" || ext == ".jpg" || ext == ".jpeg" || ext == ".webp" || ext == ".bmp" || ext == ".gif" || ext == ".tif" || ext == ".tiff";
            if (isImg)
            {
                item.isImage = true;
                item.hasVideo = true;
                item.hasAudio = false;
                item.duration = 5.0;
                item.fps = 30.0;
                if (string.IsNullOrEmpty(item.videoCodec)) item.videoCodec = ext.TrimStart('.');
                item.browserPlayable = true;
            }
            else
            {
                if (item.duration <= 0.0) item.duration = 1.0;
                bool containerOk = ext == ".mp4" || ext == ".m4v" || ext == ".mov" || ext == ".webm" || ext == ".mp3" || ext == ".wav" || ext == ".ogg" || ext == ".aac";
                bool vCodecOk = !item.hasVideo || item.videoCodec == "h264" || item.videoCodec == "vp8" || item.videoCodec == "vp9" || item.videoCodec == "av1";
                item.browserPlayable = containerOk && vCodecOk;
            }

            item.thumbUrl = "/api/media/" + item.id + "/thumb";
            item.streamUrl = "/api/media/" + item.id;

            MediaStore[item.id] = item;
            return item;
        }

        public static string EnsureThumbnail(MediaItem item)
        {
            string thumbPath = Path.Combine(CacheDir, item.id + ".jpg");
            if (File.Exists(thumbPath)) return thumbPath;

            if (!item.hasVideo) return null;

            string outText;
            string errText;
            string args;
            if (!item.isImage)
            {
                double seekSec = Math.Min(1.5, Math.Max(0.0, item.duration * 0.15));
                string seekStr = seekSec.ToString("0.###", CultureInfo.InvariantCulture);
                args = string.Format(
                    "-y -v error -ss {0} -i \"{1}\" -frames:v 1 -vf \"scale=320:-2\" -q:v 4 \"{2}\"",
                    seekStr, item.path, thumbPath
                );
                int code = RunProcess(_ffmpegPath, args, 10000, out outText, out errText);
                if (code == 0 && File.Exists(thumbPath)) return thumbPath;
            }

            // Frame 0 (images or fallback if seek failed)
            args = string.Format("-y -v error -i \"{0}\" -frames:v 1 -vf \"scale=320:-2\" -q:v 4 \"{1}\"", item.path, thumbPath);
            RunProcess(_ffmpegPath, args, 10000, out outText, out errText);
            return File.Exists(thumbPath) ? thumbPath : null;
        }

        public static string EnsurePreviewProxy(MediaItem item)
        {
            if (item.browserPlayable) return item.path;
            string proxyPath = Path.Combine(CacheDir, item.id + "_proxy.mp4");
            if (File.Exists(proxyPath) && new FileInfo(proxyPath).Length > 1024) return proxyPath;

            string tmpProxy = proxyPath + ".tmp.mp4";
            string args = string.Format(
                "-y -v error -i \"{0}\" -vf \"scale='min(1280,iw)':-2\" -c:v libx264 -preset ultrafast -crf 24 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart \"{1}\"",
                item.path, tmpProxy
            );
            string outText;
            string errText;
            int code = RunProcess(_ffmpegPath, args, 60000, out outText, out errText);
            if (code == 0 && File.Exists(tmpProxy))
            {
                if (File.Exists(proxyPath)) File.Delete(proxyPath);
                File.Move(tmpProxy, proxyPath);
                return proxyPath;
            }
            return item.path;
        }

        public static float[] ExtractAudioPeaks(MediaItem item, int buckets)
        {
            float[] result = new float[buckets];
            if (!item.hasAudio) return result;

            string cacheFile = Path.Combine(CacheDir, item.id + "_peaks.json");
            var ser = new JavaScriptSerializer();
            if (File.Exists(cacheFile))
            {
                try
                {
                    var cached = ser.Deserialize<float[]>(File.ReadAllText(cacheFile, Encoding.UTF8));
                    if (cached != null && cached.Length == buckets) return cached;
                }
                catch { }
            }

            try
            {
                var psi = new ProcessStartInfo();
                psi.FileName = _ffmpegPath;
                psi.Arguments = string.Format("-v error -i \"{0}\" -vn -ac 1 -ar 4000 -f s16le pipe:1", item.path);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;

                using (var proc = Process.Start(psi))
                using (var ms = new MemoryStream())
                {
                    proc.StandardOutput.BaseStream.CopyTo(ms);
                    proc.WaitForExit(15000);
                    byte[] pcm = ms.ToArray();
                    int totalSamples = pcm.Length / 2;
                    if (totalSamples > 0)
                    {
                        double samplesPerBucket = (double)totalSamples / buckets;
                        float maxPeak = 0.01f;
                        for (int b = 0; b < buckets; b++)
                        {
                            int start = (int)(b * samplesPerBucket);
                            int end = Math.Min(totalSamples, (int)((b + 1) * samplesPerBucket));
                            if (end <= start) end = Math.Min(totalSamples, start + 1);
                            float peak = 0f;
                            for (int i = start; i < end; i++)
                            {
                                short sample = BitConverter.ToInt16(pcm, i * 2);
                                float norm = Math.Abs(sample / 32768f);
                                if (norm > peak) peak = norm;
                            }
                            result[b] = peak;
                            if (peak > maxPeak) maxPeak = peak;
                        }
                        for (int b = 0; b < buckets; b++)
                        {
                            result[b] = (float)Math.Round(Math.Min(1.0, result[b] / maxPeak), 3);
                        }
                    }
                }
                File.WriteAllText(cacheFile, ser.Serialize(result), Encoding.UTF8);
            }
            catch { }

            return result;
        }

        public static int RunProcess(string exe, string args, int timeoutMs, out string stdout, out string stderr)
        {
            var psi = new ProcessStartInfo();
            psi.FileName = exe;
            psi.Arguments = args;
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            var sbOut = new StringBuilder();
            var sbErr = new StringBuilder();

            using (var proc = Process.Start(psi))
            {
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null) sbOut.AppendLine(e.Data);
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs e)
                {
                    if (e.Data != null) sbErr.AppendLine(e.Data);
                };
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();

                if (!proc.WaitForExit(timeoutMs))
                {
                    try { proc.Kill(); } catch { }
                    stdout = sbOut.ToString();
                    stderr = "Process timed out";
                    return -1;
                }
                proc.WaitForExit();
                stdout = sbOut.ToString();
                stderr = sbErr.ToString();
                return proc.ExitCode;
            }
        }

        private static Dictionary<string, object> GetDict(Dictionary<string, object> parent, string key)
        {
            object val;
            if (parent != null && parent.TryGetValue(key, out val))
            {
                return val as Dictionary<string, object>;
            }
            return null;
        }

        private static string GetStr(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                return val.ToString();
            }
            return "";
        }

        private static double ParseDouble(Dictionary<string, object> dict, string key)
        {
            string s = GetStr(dict, key);
            double v;
            if (double.TryParse(s, NumberStyles.Any, CultureInfo.InvariantCulture, out v)) return v;
            return 0.0;
        }

        private static long ParseLong(Dictionary<string, object> dict, string key)
        {
            string s = GetStr(dict, key);
            long v;
            if (long.TryParse(s, NumberStyles.Any, CultureInfo.InvariantCulture, out v)) return v;
            return 0;
        }

        private static double ParseFps(string frac)
        {
            if (string.IsNullOrEmpty(frac)) return 0.0;
            string[] parts = frac.Split('/');
            if (parts.Length == 2)
            {
                double num, den;
                if (double.TryParse(parts[0], NumberStyles.Any, CultureInfo.InvariantCulture, out num) &&
                    double.TryParse(parts[1], NumberStyles.Any, CultureInfo.InvariantCulture, out den) && den > 0)
                {
                    return Math.Round(num / den, 3);
                }
            }
            double val;
            if (double.TryParse(frac, NumberStyles.Any, CultureInfo.InvariantCulture, out val)) return Math.Round(val, 3);
            return 0.0;
        }
    }
}

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace Tushdada
{
    public class LocalServer
    {
        private readonly int _port;
        private readonly HttpListener _listener;
        private readonly string _uiRoot;
        private readonly string _uploadDir;
        private readonly Control _uiInvoker;
        private volatile bool _running;
        private Thread _acceptThread;

        public int Port { get { return _port; } }
        public string BaseUrl { get { return "http://127.0.0.1:" + _port + "/"; } }
        public bool IsDesktopMode { get { return _uiInvoker != null; } }

        public LocalServer(int preferredPort, Control uiInvoker)
        {
            _port = preferredPort > 0 ? preferredPort : FindFreePort();
            _uiInvoker = uiInvoker;
            _listener = new HttpListener();
            _listener.Prefixes.Add(BaseUrl);

            string baseDir = AppDomain.CurrentDomain.BaseDirectory;
            string distUi = Path.Combine(baseDir, "ui");
            _uiRoot = Directory.Exists(distUi) ? distUi : Path.GetFullPath("ui");

            _uploadDir = Path.Combine(Path.GetTempPath(), "PishDada", "uploads");
            Directory.CreateDirectory(_uploadDir);
        }

        private static int FindFreePort()
        {
            var l = new TcpListener(IPAddress.Loopback, 0);
            l.Start();
            int port = ((IPEndPoint)l.LocalEndpoint).Port;
            l.Stop();
            return port;
        }

        public void Start()
        {
            if (_running) return;
            _listener.Start();
            _running = true;

            // Pre-warm hardware encoder probe in background
            ThreadPool.QueueUserWorkItem(delegate { MediaProbe.GetEncoders(); });

            _acceptThread = new Thread(AcceptLoop);
            _acceptThread.IsBackground = true;
            _acceptThread.Start();
        }

        public void Stop()
        {
            _running = false;
            try { _listener.Stop(); } catch { }
            try { _listener.Close(); } catch { }
        }

        private void AcceptLoop()
        {
            while (_running)
            {
                try
                {
                    HttpListenerContext ctx = _listener.GetContext();
                    ThreadPool.QueueUserWorkItem(delegate { HandleContext(ctx); });
                }
                catch
                {
                    if (!_running) break;
                }
            }
        }

        private void HandleContext(HttpListenerContext ctx)
        {
            HttpListenerRequest req = ctx.Request;
            HttpListenerResponse resp = ctx.Response;
            resp.AddHeader("Access-Control-Allow-Origin", "*");
            resp.AddHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
            resp.AddHeader("Access-Control-Allow-Headers", "Content-Type, X-Filename");

            if (req.HttpMethod == "OPTIONS")
            {
                resp.StatusCode = 204;
                resp.Close();
                return;
            }

            string path = req.Url.AbsolutePath;
            try
            {
                if (req.HttpMethod == "GET" && path == "/api/health")
                {
                    HandleHealth(resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/dialog/open")
                {
                    HandleDialogOpen(resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/dialog/open-folder")
                {
                    HandleDialogOpenFolder(resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/dialog/choose-folder")
                {
                    HandleDialogChooseFolder(resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/dialog/save")
                {
                    HandleDialogSave(req, resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/media/import-paths")
                {
                    HandleImportPaths(req, resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/media/import-upload")
                {
                    HandleImportUpload(req, resp);
                    return;
                }
                if (req.HttpMethod == "GET" && path.StartsWith("/api/media/"))
                {
                    HandleMediaRoute(req, resp, path);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/estimate")
                {
                    HandleEstimate(req, resp);
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/export")
                {
                    HandleStartExport(req, resp);
                    return;
                }
                if (req.HttpMethod == "GET" && path.StartsWith("/api/export/"))
                {
                    string jobId = path.Substring("/api/export/".Length).Trim('/');
                    ExportJobStatus st = ExportEngine.GetJobStatus(jobId);
                    if (st == null) { SendError(resp, 404, "Job not found"); return; }
                    SendJson(resp, 200, st);
                    return;
                }
                if (req.HttpMethod == "POST" && path.StartsWith("/api/export/") && path.EndsWith("/cancel"))
                {
                    string inner = path.Substring("/api/export/".Length);
                    string jobId = inner.Substring(0, inner.Length - "/cancel".Length).Trim('/');
                    bool ok = ExportEngine.CancelExport(jobId);
                    SendJson(resp, 200, new Dictionary<string, object> { { "cancelled", ok } });
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/batch/start")
                {
                    HandleBatchStart(req, resp);
                    return;
                }
                if (req.HttpMethod == "GET" && path.StartsWith("/api/batch/"))
                {
                    string batchId = path.Substring("/api/batch/".Length).Trim('/');
                    BatchRunStatus st = BatchCompressor.GetBatchStatus(batchId);
                    if (st == null) { SendError(resp, 404, "Batch not found"); return; }
                    SendJson(resp, 200, st);
                    return;
                }
                if (req.HttpMethod == "POST" && path.StartsWith("/api/batch/") && path.EndsWith("/cancel"))
                {
                    string inner = path.Substring("/api/batch/".Length);
                    string batchId = inner.Substring(0, inner.Length - "/cancel".Length).Trim('/');
                    bool ok = BatchCompressor.CancelBatch(batchId);
                    SendJson(resp, 200, new Dictionary<string, object> { { "cancelled", ok } });
                    return;
                }
                if (req.HttpMethod == "POST" && path == "/api/reveal")
                {
                    HandleReveal(req, resp);
                    return;
                }

                // Static UI files
                ServeStatic(resp, path);
            }
            catch (Exception ex)
            {
                try { SendError(resp, 500, ex.Message); } catch { }
            }
        }

        private void HandleHealth(HttpListenerResponse resp)
        {
            string videosDir = Environment.GetFolderPath(Environment.SpecialFolder.MyVideos);
            if (string.IsNullOrEmpty(videosDir) || !Directory.Exists(videosDir))
            {
                videosDir = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
            }

            var h = new HealthResponse
            {
                app = "Pish Dada",
                version = "2.0.0",
                ffmpegPath = MediaProbe.FfmpegPath,
                ffprobePath = MediaProbe.FfprobePath,
                ffmpegVersion = MediaProbe.FfmpegVersion,
                encoders = MediaProbe.GetEncoders(),
                defaultExportDir = videosDir,
                desktopMode = IsDesktopMode
            };
            SendJson(resp, 200, h);
        }

        private void HandleDialogOpen(HttpListenerResponse resp)
        {
            if (_uiInvoker == null)
            {
                SendError(resp, 400, "Native file dialog unavailable in server-only mode");
                return;
            }

            string[] selected = null;
            _uiInvoker.Invoke((MethodInvoker)delegate
            {
                using (var dlg = new OpenFileDialog())
                {
                    dlg.Title = "Import Video or Audio Clips — Pish Dada";
                    dlg.Multiselect = true;
                    dlg.Filter = "Media Files|*.mp4;*.mkv;*.mov;*.avi;*.webm;*.m4v;*.ts;*.mts;*.flv;*.wmv;*.png;*.jpg;*.jpeg;*.webp;*.bmp;*.gif;*.mp3;*.wav;*.aac;*.m4a;*.flac;*.ogg;*.opus;*.wma;*.aiff;*.aif;*.alac|All Files|*.*";
                    if (dlg.ShowDialog(_uiInvoker) == DialogResult.OK)
                    {
                        selected = dlg.FileNames;
                    }
                }
            });

            var items = new List<MediaItem>();
            if (selected != null)
            {
                foreach (string f in selected)
                {
                    items.Add(MediaProbe.ProbeAndRegister(f));
                }
            }
            SendJson(resp, 200, items);
        }

        private void HandleDialogOpenFolder(HttpListenerResponse resp)
        {
            if (_uiInvoker == null)
            {
                SendError(resp, 400, "Native folder dialog unavailable in server-only mode");
                return;
            }

            string folderPath = null;
            _uiInvoker.Invoke((MethodInvoker)delegate
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "Select a folder with video or audio files — Pish Dada";
                    dlg.ShowNewFolderButton = false;
                    if (dlg.ShowDialog(_uiInvoker) == DialogResult.OK)
                    {
                        folderPath = dlg.SelectedPath;
                    }
                }
            });

            var items = new List<MediaItem>();
            if (!string.IsNullOrEmpty(folderPath) && Directory.Exists(folderPath))
            {
                var exts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
                {
                    ".mp4", ".mkv", ".mov", ".avi", ".webm", ".m4v", ".ts", ".mts", ".flv", ".wmv",
                    ".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif",
                    ".mp3", ".wav", ".flac", ".aac", ".m4a", ".ogg", ".opus", ".wma", ".aiff", ".aif", ".alac"
                };
                foreach (string f in Directory.GetFiles(folderPath, "*.*", SearchOption.AllDirectories))
                {
                    if (exts.Contains(Path.GetExtension(f)))
                    {
                        try { items.Add(MediaProbe.ProbeAndRegister(f)); } catch { }
                    }
                }
            }
            SendJson(resp, 200, items);
        }

        private void HandleDialogChooseFolder(HttpListenerResponse resp)
        {
            if (_uiInvoker == null)
            {
                string fallback = Environment.GetFolderPath(Environment.SpecialFolder.MyVideos);
                SendJson(resp, 200, new Dictionary<string, object> { { "path", fallback } });
                return;
            }

            string folderPath = null;
            _uiInvoker.Invoke((MethodInvoker)delegate
            {
                using (var dlg = new FolderBrowserDialog())
                {
                    dlg.Description = "Choose export destination folder — Pish Dada";
                    dlg.ShowNewFolderButton = true;
                    if (dlg.ShowDialog(_uiInvoker) == DialogResult.OK)
                    {
                        folderPath = dlg.SelectedPath;
                    }
                }
            });
            SendJson(resp, 200, new Dictionary<string, object> { { "path", folderPath ?? "" } });
        }

        private void HandleDialogSave(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<Dictionary<string, object>>(req);
            string suggested = body != null && body.ContainsKey("suggestedName") ? Convert.ToString(body["suggestedName"]) : "PishDada_Export.mp4";
            string container = body != null && body.ContainsKey("container") ? Convert.ToString(body["container"]) : "mp4";

            if (_uiInvoker == null)
            {
                string fallback = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.MyVideos), suggested);
                SendJson(resp, 200, new Dictionary<string, object> { { "path", fallback } });
                return;
            }

            string chosen = null;
            _uiInvoker.Invoke((MethodInvoker)delegate
            {
                using (var dlg = new SaveFileDialog())
                {
                    dlg.Title = "Export Video — Pish Dada";
                    dlg.FileName = suggested;
                    dlg.DefaultExt = container;
                    dlg.Filter = string.Format("{0} Video|*.{1}|All Files|*.*", container.ToUpperInvariant(), container);
                    if (dlg.ShowDialog(_uiInvoker) == DialogResult.OK)
                    {
                        chosen = dlg.FileName;
                    }
                }
            });

            SendJson(resp, 200, new Dictionary<string, object> { { "path", chosen ?? "" } });
        }

        private void HandleImportPaths(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<Dictionary<string, object>>(req);
            var items = new List<MediaItem>();
            if (body != null && body.ContainsKey("paths"))
            {
                var arr = body["paths"] as System.Collections.ArrayList;
                if (arr != null)
                {
                    foreach (object p in arr)
                    {
                        string filePath = Convert.ToString(p);
                        if (!string.IsNullOrWhiteSpace(filePath) && File.Exists(filePath))
                        {
                            items.Add(MediaProbe.ProbeAndRegister(filePath));
                        }
                    }
                }
            }
            SendJson(resp, 200, items);
        }

        private void HandleImportUpload(HttpListenerRequest req, HttpListenerResponse resp)
        {
            string rawName = req.Headers["X-Filename"];
            if (string.IsNullOrWhiteSpace(rawName)) rawName = "upload_" + DateTime.UtcNow.Ticks + ".mp4";
            string safeName = Path.GetFileName(Uri.UnescapeDataString(rawName));
            string dest = Path.Combine(_uploadDir, Guid.NewGuid().ToString("N").Substring(0, 6) + "_" + safeName);

            using (var fs = File.Create(dest))
            {
                req.InputStream.CopyTo(fs);
            }
            MediaItem item = MediaProbe.ProbeAndRegister(dest);
            SendJson(resp, 200, item);
        }

        private void HandleMediaRoute(HttpListenerRequest req, HttpListenerResponse resp, string path)
        {
            string rest = path.Substring("/api/media/".Length);
            string[] parts = rest.Split(new[] { '/' }, StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length == 0) { SendError(resp, 404, "Missing media id"); return; }

            string id = parts[0];
            MediaItem item = MediaProbe.GetMedia(id);
            if (item == null) { SendError(resp, 404, "Media not found"); return; }

            if (parts.Length == 2 && parts[1] == "thumb")
            {
                string thumb = MediaProbe.EnsureThumbnail(item);
                if (thumb == null || !File.Exists(thumb)) { SendError(resp, 404, "No thumbnail"); return; }
                byte[] bytes = File.ReadAllBytes(thumb);
                resp.StatusCode = 200;
                resp.ContentType = "image/jpeg";
                resp.ContentLength64 = bytes.Length;
                resp.OutputStream.Write(bytes, 0, bytes.Length);
                resp.Close();
                return;
            }

            if (parts.Length == 2 && parts[1] == "peaks")
            {
                float[] peaks = MediaProbe.ExtractAudioPeaks(item, 120);
                SendJson(resp, 200, peaks);
                return;
            }

            bool useProxy = req.QueryString["proxy"] == "1";
            string fileToStream = (useProxy || !item.browserPlayable) ? MediaProbe.EnsurePreviewProxy(item) : item.path;
            StreamFileWithRange(req, resp, fileToStream);
        }

        private void StreamFileWithRange(HttpListenerRequest req, HttpListenerResponse resp, string filePath)
        {
            if (!File.Exists(filePath)) { SendError(resp, 404, "File missing"); return; }

            var fi = new FileInfo(filePath);
            long totalLen = fi.Length;
            string mime = GetMimeType(Path.GetExtension(filePath));

            resp.AddHeader("Accept-Ranges", "bytes");
            resp.ContentType = mime;

            long start = 0;
            long end = totalLen - 1;
            string rangeHeader = req.Headers["Range"];

            if (!string.IsNullOrEmpty(rangeHeader) && rangeHeader.StartsWith("bytes="))
            {
                string spec = rangeHeader.Substring(6).Trim();
                int dash = spec.IndexOf('-');
                if (dash >= 0)
                {
                    string sPart = spec.Substring(0, dash).Trim();
                    string ePart = spec.Substring(dash + 1).Trim();
                    if (sPart.Length > 0) long.TryParse(sPart, out start);
                    if (ePart.Length > 0) long.TryParse(ePart, out end);
                    else end = totalLen - 1;
                }
                if (start < 0) start = 0;
                if (end >= totalLen) end = totalLen - 1;
                if (start > end)
                {
                    resp.StatusCode = 416;
                    resp.AddHeader("Content-Range", "bytes */" + totalLen);
                    resp.Close();
                    return;
                }
                resp.StatusCode = 206;
                resp.AddHeader("Content-Range", string.Format("bytes {0}-{1}/{2}", start, end, totalLen));
            }
            else
            {
                resp.StatusCode = 200;
            }

            long len = (end - start) + 1;
            resp.ContentLength64 = len;

            byte[] buffer = new byte[65536];
            try
            {
                using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                {
                    fs.Seek(start, SeekOrigin.Begin);
                    long remaining = len;
                    while (remaining > 0)
                    {
                        int toRead = (int)Math.Min(buffer.Length, remaining);
                        int read = fs.Read(buffer, 0, toRead);
                        if (read <= 0) break;
                        resp.OutputStream.Write(buffer, 0, read);
                        remaining -= read;
                    }
                }
            }
            catch { }
            finally
            {
                try { resp.Close(); } catch { }
            }
        }

        private void HandleEstimate(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<ExportRequest>(req);
            EstimateResult est = ExportEngine.EstimateExport(body);
            SendJson(resp, 200, est);
        }

        private void HandleStartExport(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<ExportRequest>(req);
            if (body == null || body.clips == null || body.clips.Count == 0)
            {
                SendError(resp, 400, "No clips provided");
                return;
            }
            if (string.IsNullOrWhiteSpace(body.outputPath))
            {
                string ext = string.IsNullOrWhiteSpace(body.container) ? "mp4" : body.container.ToLowerInvariant();
                string dir = Environment.GetFolderPath(Environment.SpecialFolder.MyVideos);
                if (string.IsNullOrEmpty(dir) || !Directory.Exists(dir)) dir = Path.GetTempPath();
                body.outputPath = Path.Combine(dir, "PishDada_" + DateTime.Now.ToString("yyyyMMdd_HHmmss") + "." + ext);
            }
            string jobId = ExportEngine.StartExport(body);
            SendJson(resp, 200, new Dictionary<string, object> { { "jobId", jobId }, { "outputPath", body.outputPath } });
        }

        private void HandleBatchStart(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<BatchStartRequest>(req);
            if (body == null || body.items == null || body.items.Count == 0)
            {
                SendError(resp, 400, "No files queued for compression");
                return;
            }
            string batchId = BatchCompressor.StartBatch(body);
            SendJson(resp, 200, new Dictionary<string, object> { { "batchId", batchId } });
        }

        private void HandleReveal(HttpListenerRequest req, HttpListenerResponse resp)
        {
            var body = ReadJsonBody<Dictionary<string, object>>(req);
            string target = body != null && body.ContainsKey("path") ? Convert.ToString(body["path"]) : "";
            if (!string.IsNullOrWhiteSpace(target))
            {
                if (File.Exists(target))
                {
                    Process.Start("explorer.exe", string.Format("/select,\"{0}\"", target));
                }
                else
                {
                    string dir = Path.GetDirectoryName(target);
                    if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir))
                    {
                        Process.Start("explorer.exe", string.Format("\"{0}\"", dir));
                    }
                }
            }
            SendJson(resp, 200, new Dictionary<string, object> { { "ok", true } });
        }

        private void ServeStatic(HttpListenerResponse resp, string reqPath)
        {
            string rel = reqPath.TrimStart('/');
            if (string.IsNullOrEmpty(rel)) rel = "index.html";
            rel = rel.Replace('/', Path.DirectorySeparatorChar);

            string full = Path.GetFullPath(Path.Combine(_uiRoot, rel));
            if (!full.StartsWith(Path.GetFullPath(_uiRoot), StringComparison.OrdinalIgnoreCase) || !File.Exists(full))
            {
                SendError(resp, 404, "Not found");
                return;
            }

            byte[] data = File.ReadAllBytes(full);
            resp.StatusCode = 200;
            resp.ContentType = GetMimeType(Path.GetExtension(full));
            resp.ContentLength64 = data.Length;
            resp.OutputStream.Write(data, 0, data.Length);
            resp.Close();
        }

        private static T ReadJsonBody<T>(HttpListenerRequest req)
        {
            using (var sr = new StreamReader(req.InputStream, Encoding.UTF8))
            {
                string json = sr.ReadToEnd();
                var ser = new JavaScriptSerializer();
                ser.MaxJsonLength = int.MaxValue;
                return ser.Deserialize<T>(json);
            }
        }

        private static void SendJson(HttpListenerResponse resp, int statusCode, object obj)
        {
            var ser = new JavaScriptSerializer();
            ser.MaxJsonLength = int.MaxValue;
            byte[] data = Encoding.UTF8.GetBytes(ser.Serialize(obj));
            resp.StatusCode = statusCode;
            resp.ContentType = "application/json; charset=utf-8";
            resp.ContentLength64 = data.Length;
            resp.OutputStream.Write(data, 0, data.Length);
            resp.Close();
        }

        private static void SendError(HttpListenerResponse resp, int statusCode, string message)
        {
            SendJson(resp, statusCode, new Dictionary<string, object> { { "error", message } });
        }

        private static string GetMimeType(string ext)
        {
            switch ((ext ?? "").ToLowerInvariant())
            {
                case ".html": return "text/html; charset=utf-8";
                case ".css": return "text/css; charset=utf-8";
                case ".js": return "application/javascript; charset=utf-8";
                case ".svg": return "image/svg+xml";
                case ".png": return "image/png";
                case ".jpg":
                case ".jpeg": return "image/jpeg";
                case ".webp": return "image/webp";
                case ".bmp": return "image/bmp";
                case ".gif": return "image/gif";
                case ".ico": return "image/x-icon";
                case ".mp4":
                case ".m4v": return "video/mp4";
                case ".webm": return "video/webm";
                case ".mov": return "video/quicktime";
                case ".mkv": return "video/x-matroska";
                case ".mp3": return "audio/mpeg";
                case ".wav": return "audio/wav";
                case ".ogg": return "audio/ogg";
                case ".aac": return "audio/aac";
                default: return "application/octet-stream";
            }
        }
    }
}

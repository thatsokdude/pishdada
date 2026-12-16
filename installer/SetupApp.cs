using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace PishDadaSetup
{
    internal static class Program
    {
        public const string AppName = "Pish Dada";
        public const string AppVersion = "2.0.0";
        public const string Publisher = "Pish Dada Studio";
        public const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\PishDada";

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool uninstallMode = false;
            bool silentMode = false;
            bool noLaunch = false;
            bool createDesktop = true;
            bool createStartMenu = true;
            string customDir = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = (args[i] ?? "").Trim().ToLowerInvariant();
                if (a == "--uninstall" || a == "/uninstall" || a == "/u") uninstallMode = true;
                else if (a == "--silent" || a == "/s" || a == "/quiet") silentMode = true;
                else if (a == "--no-launch") noLaunch = true;
                else if (a == "--no-desktop") createDesktop = false;
                else if (a == "--no-startmenu") createStartMenu = false;
                else if ((a == "--dir" || a == "/dir") && i + 1 < args.Length)
                {
                    customDir = args[++i];
                }
            }

            string defaultDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "PishDada"
            );

            if (uninstallMode)
            {
                string targetDir = !string.IsNullOrWhiteSpace(customDir)
                    ? customDir
                    : InstallerEngine.ReadRegisteredInstallDir() ?? Path.GetDirectoryName(Application.ExecutablePath);
                if (silentMode)
                {
                    string err;
                    return InstallerEngine.Uninstall(targetDir, true, out err) ? 0 : 1;
                }
                return RunInteractiveUninstall(targetDir);
            }

            if (silentMode)
            {
                string targetDir = !string.IsNullOrWhiteSpace(customDir) ? customDir : defaultDir;
                string err;
                bool ok = InstallerEngine.Install(targetDir, createDesktop, createStartMenu, null, out err);
                if (ok && !noLaunch)
                {
                    InstallerEngine.LaunchInstalledApp(targetDir);
                }
                return ok ? 0 : 1;
            }

            string initialDir = !string.IsNullOrWhiteSpace(customDir)
                ? customDir
                : (InstallerEngine.ReadRegisteredInstallDir() ?? defaultDir);

            using (var form = new SetupForm(initialDir))
            {
                Application.Run(form);
                return form.InstallSucceeded ? 0 : 0;
            }
        }

        private static int RunInteractiveUninstall(string targetDir)
        {
            DialogResult dr = MessageBox.Show(
                "Remove Pish Dada and its shortcuts from this computer?\n\nFolder: " + targetDir,
                "Uninstall Pish Dada",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (dr != DialogResult.Yes) return 0;

            string err;
            if (InstallerEngine.Uninstall(targetDir, false, out err))
            {
                MessageBox.Show(
                    "Pish Dada has been cleanly uninstalled.",
                    "Uninstall Complete",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Information
                );
                return 0;
            }

            MessageBox.Show(
                "Uninstall encountered an error:\n\n" + err,
                "Uninstall Error",
                MessageBoxButtons.OK,
                MessageBoxIcon.Error
            );
            return 1;
        }
    }

    internal delegate void ProgressReport(int percent, string message);

    internal static class InstallerEngine
    {
        public static string ReadRegisteredInstallDir()
        {
            try
            {
                using (RegistryKey key = Registry.CurrentUser.OpenSubKey(Program.UninstallRegKey))
                {
                    if (key != null)
                    {
                        string val = key.GetValue("InstallLocation") as string;
                        if (!string.IsNullOrWhiteSpace(val)) return val;
                    }
                }
            }
            catch { }
            return null;
        }

        public static bool IsWebView2Installed()
        {
            string[] regPaths = new[]
            {
                @"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
                @"SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
            };
            foreach (string p in regPaths)
            {
                try
                {
                    using (RegistryKey k = Registry.LocalMachine.OpenSubKey(p))
                    {
                        if (k != null && !string.IsNullOrWhiteSpace(k.GetValue("pv") as string)) return true;
                    }
                }
                catch { }
                try
                {
                    using (RegistryKey k = Registry.CurrentUser.OpenSubKey(p))
                    {
                        if (k != null && !string.IsNullOrWhiteSpace(k.GetValue("pv") as string)) return true;
                    }
                }
                catch { }
            }
            return false;
        }

        public static bool IsFfmpegAvailable()
        {
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    if (File.Exists(Path.Combine(dir.Trim(), "ffmpeg.exe"))) return true;
                }
                catch { }
            }
            string winget = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                @"Microsoft\WinGet\Links\ffmpeg.exe"
            );
            return File.Exists(winget);
        }

        public static void StopRunningPishDada()
        {
            try
            {
                Process[] procs = Process.GetProcessesByName("PishDada");
                foreach (Process p in procs)
                {
                    try
                    {
                        if (!p.HasExited)
                        {
                            p.CloseMainWindow();
                            if (!p.WaitForExit(1500))
                            {
                                p.Kill();
                                p.WaitForExit(2000);
                            }
                        }
                    }
                    catch { }
                    finally { try { p.Dispose(); } catch { } }
                }
            }
            catch { }
        }

        public static bool Install(
            string installDir,
            bool createDesktopShortcut,
            bool createStartMenuShortcut,
            ProgressReport onProgress,
            out string errorMessage)
        {
            errorMessage = "";
            try
            {
                if (string.IsNullOrWhiteSpace(installDir))
                {
                    errorMessage = "Please choose a valid installation folder.";
                    return false;
                }

                string fullDir = Path.GetFullPath(installDir.Trim());
                string rootPath = Path.GetPathRoot(fullDir);
                if (string.Equals(fullDir.TrimEnd('\\'), (rootPath ?? "").TrimEnd('\\'), StringComparison.OrdinalIgnoreCase))
                {
                    errorMessage = "Cannot install directly into a drive root. Please choose a subfolder (e.g. C:\\Users\\...\\PishDada).";
                    return false;
                }

                Report(onProgress, 5, "Checking running instances...");
                StopRunningPishDada();

                Report(onProgress, 12, "Preparing installation folder...");
                Directory.CreateDirectory(fullDir);

                // Verify write permission
                string writeProbe = Path.Combine(fullDir, ".pishdada_setup_probe.tmp");
                try
                {
                    File.WriteAllBytes(writeProbe, new byte[] { 1, 2, 3 });
                    File.Delete(writeProbe);
                }
                catch (Exception ex)
                {
                    errorMessage = "Cannot write to folder '" + fullDir + "': " + ex.Message;
                    return false;
                }

                // Extract embedded payload ZIP
                Report(onProgress, 20, "Extracting Pish Dada files...");
                Assembly asm = Assembly.GetExecutingAssembly();
                long totalExtractedBytes = 0;

                using (Stream resStream = asm.GetManifestResourceStream("PishDadaPayload.zip"))
                {
                    if (resStream == null)
                    {
                        errorMessage = "Installer payload is missing or corrupted.";
                        return false;
                    }

                    using (var zip = new ZipArchive(resStream, ZipArchiveMode.Read))
                    {
                        int totalEntries = Math.Max(1, zip.Entries.Count);
                        int doneEntries = 0;
                        string normRoot = fullDir.EndsWith("\\") ? fullDir : fullDir + "\\";

                        foreach (ZipArchiveEntry entry in zip.Entries)
                        {
                            doneEntries++;
                            if (string.IsNullOrEmpty(entry.Name)) continue; // Directory entry

                            string relPath = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                            string destPath = Path.GetFullPath(Path.Combine(fullDir, relPath));
                            if (!destPath.StartsWith(normRoot, StringComparison.OrdinalIgnoreCase))
                            {
                                continue; // Path traversal safety
                            }

                            string parentDir = Path.GetDirectoryName(destPath);
                            if (!string.IsNullOrEmpty(parentDir)) Directory.CreateDirectory(parentDir);

                            using (Stream src = entry.Open())
                            using (FileStream dst = File.Create(destPath))
                            {
                                src.CopyTo(dst);
                            }

                            totalExtractedBytes += entry.Length;
                            int pct = 20 + (int)((doneEntries * 55.0) / totalEntries);
                            Report(onProgress, pct, "Installing " + entry.Name + "...");
                        }
                    }
                }

                // Copy self as Uninstall.exe inside installDir
                Report(onProgress, 78, "Creating uninstaller...");
                string uninstallExe = Path.Combine(fullDir, "Uninstall.exe");
                string selfPath = Application.ExecutablePath;
                if (!string.Equals(Path.GetFullPath(selfPath), Path.GetFullPath(uninstallExe), StringComparison.OrdinalIgnoreCase))
                {
                    File.Copy(selfPath, uninstallExe, true);
                }

                string appExe = Path.Combine(fullDir, "PishDada.exe");
                string icoPath = Path.Combine(fullDir, "assets", "pishdada.ico");
                if (!File.Exists(icoPath)) icoPath = appExe;

                // Shortcuts
                if (createDesktopShortcut)
                {
                    Report(onProgress, 85, "Creating Desktop shortcut...");
                    string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
                    CreateShortcut(
                        Path.Combine(desktop, "Pish Dada.lnk"),
                        appExe,
                        "",
                        fullDir,
                        icoPath,
                        "Pish Dada — Video Editor & Batch Media Compressor"
                    );
                }

                if (createStartMenuShortcut)
                {
                    Report(onProgress, 90, "Creating Start Menu shortcuts...");
                    string programs = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    string menuFolder = Path.Combine(programs, "Pish Dada");
                    Directory.CreateDirectory(menuFolder);

                    CreateShortcut(
                        Path.Combine(menuFolder, "Pish Dada.lnk"),
                        appExe,
                        "",
                        fullDir,
                        icoPath,
                        "Pish Dada — Video Editor & Batch Media Compressor"
                    );
                    CreateShortcut(
                        Path.Combine(menuFolder, "Uninstall Pish Dada.lnk"),
                        uninstallExe,
                        "--uninstall --dir \"" + fullDir + "\"",
                        fullDir,
                        icoPath,
                        "Uninstall Pish Dada"
                    );
                }

                // Register in Windows Apps & Features (per-user HKCU — no UAC required)
                Report(onProgress, 95, "Registering in Windows Apps...");
                long sizeKb = Math.Max(1024, (totalExtractedBytes + new FileInfo(uninstallExe).Length) / 1024);
                using (RegistryKey key = Registry.CurrentUser.CreateSubKey(Program.UninstallRegKey))
                {
                    if (key != null)
                    {
                        key.SetValue("DisplayName", Program.AppName);
                        key.SetValue("DisplayVersion", Program.AppVersion);
                        key.SetValue("Publisher", Program.Publisher);
                        key.SetValue("DisplayIcon", icoPath);
                        key.SetValue("InstallLocation", fullDir);
                        key.SetValue("UninstallString", "\"" + uninstallExe + "\" --uninstall --dir \"" + fullDir + "\"");
                        key.SetValue("QuietUninstallString", "\"" + uninstallExe + "\" --uninstall --silent --dir \"" + fullDir + "\"");
                        key.SetValue("EstimatedSize", (int)sizeKb, RegistryValueKind.DWord);
                        key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                        key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                    }
                }

                Report(onProgress, 100, "Pish Dada installed successfully!");
                return true;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return false;
            }
        }

        public static bool Uninstall(string installDir, bool silent, out string errorMessage)
        {
            errorMessage = "";
            try
            {
                StopRunningPishDada();

                // Remove Desktop shortcut
                try
                {
                    string desktopLnk = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory),
                        "Pish Dada.lnk"
                    );
                    if (File.Exists(desktopLnk)) File.Delete(desktopLnk);
                }
                catch { }

                // Remove Start Menu folder
                try
                {
                    string menuFolder = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                        "Pish Dada"
                    );
                    if (Directory.Exists(menuFolder)) Directory.Delete(menuFolder, true);
                }
                catch { }

                // Remove Uninstall registry entry
                try
                {
                    Registry.CurrentUser.DeleteSubKeyTree(Program.UninstallRegKey, false);
                }
                catch { }

                // Remove installed files (except running self, cleaned up right after exit)
                if (!string.IsNullOrWhiteSpace(installDir) && Directory.Exists(installDir))
                {
                    string fullDir = Path.GetFullPath(installDir);
                    string selfPath = Path.GetFullPath(Application.ExecutablePath);
                    bool runningInsideInstallDir = selfPath.StartsWith(fullDir, StringComparison.OrdinalIgnoreCase);

                    foreach (string subDir in Directory.GetDirectories(fullDir))
                    {
                        try { Directory.Delete(subDir, true); } catch { }
                    }
                    foreach (string file in Directory.GetFiles(fullDir))
                    {
                        if (string.Equals(Path.GetFullPath(file), selfPath, StringComparison.OrdinalIgnoreCase)) continue;
                        try { File.Delete(file); } catch { }
                    }

                    if (runningInsideInstallDir)
                    {
                        // Schedule clean self-delete of remaining Uninstall.exe + folder after exit
                        var psi = new ProcessStartInfo();
                        psi.FileName = "cmd.exe";
                        psi.Arguments = "/c ping 127.0.0.1 -n 3 >nul & rmdir /s /q \"" + fullDir + "\"";
                        psi.UseShellExecute = false;
                        psi.CreateNoWindow = true;
                        psi.WindowStyle = ProcessWindowStyle.Hidden;
                        Process.Start(psi);
                    }
                    else
                    {
                        try { Directory.Delete(fullDir, true); } catch { }
                    }
                }

                return true;
            }
            catch (Exception ex)
            {
                errorMessage = ex.Message;
                return false;
            }
        }

        public static void LaunchInstalledApp(string installDir)
        {
            try
            {
                string exe = Path.Combine(installDir, "PishDada.exe");
                if (File.Exists(exe))
                {
                    var psi = new ProcessStartInfo();
                    psi.FileName = exe;
                    psi.WorkingDirectory = installDir;
                    psi.UseShellExecute = true;
                    Process.Start(psi);
                }
            }
            catch { }
        }

        private static void CreateShortcut(
            string shortcutPath,
            string targetPath,
            string arguments,
            string workingDir,
            string iconPath,
            string description)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            object shell = Activator.CreateInstance(shellType);
            try
            {
                object shortcut = shellType.InvokeMember(
                    "CreateShortcut",
                    BindingFlags.InvokeMethod,
                    null,
                    shell,
                    new object[] { shortcutPath }
                );
                Type scType = shortcut.GetType();
                scType.InvokeMember("TargetPath", BindingFlags.SetProperty, null, shortcut, new object[] { targetPath });
                scType.InvokeMember("Arguments", BindingFlags.SetProperty, null, shortcut, new object[] { arguments ?? "" });
                scType.InvokeMember("WorkingDirectory", BindingFlags.SetProperty, null, shortcut, new object[] { workingDir ?? "" });
                scType.InvokeMember("IconLocation", BindingFlags.SetProperty, null, shortcut, new object[] { iconPath + ",0" });
                scType.InvokeMember("Description", BindingFlags.SetProperty, null, shortcut, new object[] { description ?? "" });
                scType.InvokeMember("Save", BindingFlags.InvokeMethod, null, shortcut, null);
            }
            finally
            {
                try { Marshal.FinalReleaseComObject(shell); } catch { }
            }
        }

        private static void Report(ProgressReport cb, int pct, string msg)
        {
            if (cb != null) cb(pct, msg);
        }
    }

    internal class SetupForm : Form
    {
        private readonly TextBox _dirBox;
        private readonly Button _browseBtn;
        private readonly CheckBox _chkDesktop;
        private readonly CheckBox _chkStartMenu;
        private readonly CheckBox _chkLaunch;
        private readonly ProgressBar _progressBar;
        private readonly Label _statusLabel;
        private readonly Button _installBtn;
        private readonly Button _cancelBtn;
        private bool _installing;
        private bool _done;

        public bool InstallSucceeded { get; private set; }

        public SetupForm(string defaultInstallDir)
        {
            Text = "Pish Dada Setup";
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            StartPosition = FormStartPosition.CenterScreen;
            ClientSize = new Size(540, 420);
            BackColor = Color.FromArgb(245, 241, 234);
            Font = new Font("Segoe UI", 9.5f);

            try
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch { }

            // Header Banner (Warm Frosted Pearl)
            var header = new Panel();
            header.Dock = DockStyle.Top;
            header.Height = 114;
            header.BackColor = Color.FromArgb(255, 253, 249);
            header.Paint += delegate(object s, PaintEventArgs e)
            {
                using (var pen = new Pen(Color.FromArgb(224, 214, 202), 1))
                {
                    e.Graphics.DrawLine(pen, 0, header.Height - 1, header.Width, header.Height - 1);
                }
            };

            var catBox = new PictureBox();
            catBox.Size = new Size(84, 84);
            catBox.Location = new Point(22, 15);
            catBox.SizeMode = PictureBoxSizeMode.Zoom;
            catBox.BackColor = Color.Transparent;
            LoadMascotImage(catBox);
            header.Controls.Add(catBox);

            var titleLbl = new Label();
            titleLbl.Text = "Install Pish Dada";
            titleLbl.Font = new Font("Segoe UI", 17f, FontStyle.Bold);
            titleLbl.ForeColor = Color.FromArgb(34, 29, 25);
            titleLbl.AutoSize = true;
            titleLbl.Location = new Point(118, 22);
            header.Controls.Add(titleLbl);

            var subLbl = new Label();
            subLbl.Text = "Lightweight Multi-Layer Video Editor & Batch Media Compressor\nVersion " + Program.AppVersion + "  ·  Fast, ~1.7 MB install, no admin rights required";
            subLbl.Font = new Font("Segoe UI", 9f);
            subLbl.ForeColor = Color.FromArgb(95, 86, 77);
            subLbl.AutoSize = true;
            subLbl.Location = new Point(120, 56);
            header.Controls.Add(subLbl);

            Controls.Add(header);

            // Card Body
            var card = new Panel();
            card.Location = new Point(20, 128);
            card.Size = new Size(500, 214);
            card.BackColor = Color.FromArgb(253, 251, 247);
            card.Paint += delegate(object s, PaintEventArgs e)
            {
                using (var pen = new Pen(Color.FromArgb(220, 210, 198), 1))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
                }
            };
            Controls.Add(card);

            // Runtime readiness strip
            bool hasWv2 = InstallerEngine.IsWebView2Installed();
            bool hasFf = InstallerEngine.IsFfmpegAvailable();
            var envLbl = new Label();
            envLbl.Location = new Point(16, 14);
            envLbl.Size = new Size(468, 22);
            envLbl.Font = new Font("Segoe UI", 8.5f, FontStyle.Bold);
            envLbl.ForeColor = (hasWv2 && hasFf) ? Color.FromArgb(31, 107, 65) : Color.FromArgb(148, 86, 28);
            envLbl.Text = string.Format(
                "System Check:  WebView2 {0}   ·   FFmpeg {1}",
                hasWv2 ? "✓ Ready" : "⚠ Required",
                hasFf ? "✓ Ready" : "⚠ Install via winget install Gyan.FFmpeg"
            );
            card.Controls.Add(envLbl);

            // Destination Folder
            var dirLbl = new Label();
            dirLbl.Text = "Install Location:";
            dirLbl.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            dirLbl.ForeColor = Color.FromArgb(65, 58, 51);
            dirLbl.AutoSize = true;
            dirLbl.Location = new Point(16, 44);
            card.Controls.Add(dirLbl);

            _dirBox = new TextBox();
            _dirBox.Text = defaultInstallDir;
            _dirBox.Location = new Point(16, 66);
            _dirBox.Size = new Size(374, 26);
            _dirBox.Font = new Font("Consolas", 9f);
            card.Controls.Add(_dirBox);

            _browseBtn = new Button();
            _browseBtn.Text = "Browse...";
            _browseBtn.Location = new Point(398, 65);
            _browseBtn.Size = new Size(86, 27);
            _browseBtn.FlatStyle = FlatStyle.Flat;
            _browseBtn.BackColor = Color.White;
            _browseBtn.FlatAppearance.BorderColor = Color.FromArgb(196, 184, 170);
            _browseBtn.Click += OnBrowseClicked;
            card.Controls.Add(_browseBtn);

            // Checkboxes
            _chkDesktop = new CheckBox();
            _chkDesktop.Text = "Create Desktop shortcut (Pish Dada)";
            _chkDesktop.Checked = true;
            _chkDesktop.AutoSize = true;
            _chkDesktop.Location = new Point(18, 104);
            _chkDesktop.ForeColor = Color.FromArgb(34, 29, 25);
            card.Controls.Add(_chkDesktop);

            _chkStartMenu = new CheckBox();
            _chkStartMenu.Text = "Add to Start Menu & Windows Installed Apps";
            _chkStartMenu.Checked = true;
            _chkStartMenu.AutoSize = true;
            _chkStartMenu.Location = new Point(18, 128);
            _chkStartMenu.ForeColor = Color.FromArgb(34, 29, 25);
            card.Controls.Add(_chkStartMenu);

            _chkLaunch = new CheckBox();
            _chkLaunch.Text = "Launch Pish Dada when setup finishes";
            _chkLaunch.Checked = true;
            _chkLaunch.AutoSize = true;
            _chkLaunch.Location = new Point(18, 152);
            _chkLaunch.ForeColor = Color.FromArgb(34, 29, 25);
            card.Controls.Add(_chkLaunch);

            // Progress Bar & Status
            _progressBar = new ProgressBar();
            _progressBar.Location = new Point(16, 182);
            _progressBar.Size = new Size(468, 12);
            _progressBar.Minimum = 0;
            _progressBar.Maximum = 100;
            _progressBar.Value = 0;
            card.Controls.Add(_progressBar);

            // Footer Bar
            _statusLabel = new Label();
            _statusLabel.Text = "Ready to install Pish Dada";
            _statusLabel.ForeColor = Color.FromArgb(95, 86, 77);
            _statusLabel.Location = new Point(22, 368);
            _statusLabel.Size = new Size(280, 24);
            Controls.Add(_statusLabel);

            _cancelBtn = new Button();
            _cancelBtn.Text = "Cancel";
            _cancelBtn.Location = new Point(316, 360);
            _cancelBtn.Size = new Size(88, 34);
            _cancelBtn.FlatStyle = FlatStyle.Flat;
            _cancelBtn.BackColor = Color.White;
            _cancelBtn.FlatAppearance.BorderColor = Color.FromArgb(196, 184, 170);
            _cancelBtn.Click += delegate { if (!_installing) Close(); };
            Controls.Add(_cancelBtn);

            _installBtn = new Button();
            _installBtn.Text = "Install";
            _installBtn.Location = new Point(414, 360);
            _installBtn.Size = new Size(106, 34);
            _installBtn.FlatStyle = FlatStyle.Flat;
            _installBtn.BackColor = Color.FromArgb(244, 200, 163);
            _installBtn.ForeColor = Color.FromArgb(42, 30, 22);
            _installBtn.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            _installBtn.FlatAppearance.BorderColor = Color.FromArgb(206, 144, 94);
            _installBtn.Click += OnInstallClicked;
            Controls.Add(_installBtn);

            AcceptButton = _installBtn;
        }

        private static void LoadMascotImage(PictureBox box)
        {
            try
            {
                using (Stream s = Assembly.GetExecutingAssembly().GetManifestResourceStream("pishdada-cat-mascot.png"))
                {
                    if (s != null)
                    {
                        box.Image = Image.FromStream(s);
                    }
                }
            }
            catch { }
        }

        private void OnBrowseClicked(object sender, EventArgs e)
        {
            using (var dlg = new FolderBrowserDialog())
            {
                dlg.Description = "Choose folder to install Pish Dada";
                dlg.ShowNewFolderButton = true;
                if (Directory.Exists(_dirBox.Text)) dlg.SelectedPath = _dirBox.Text;
                if (dlg.ShowDialog(this) == DialogResult.OK)
                {
                    string chosen = dlg.SelectedPath;
                    if (!chosen.EndsWith("PishDada", StringComparison.OrdinalIgnoreCase))
                    {
                        chosen = Path.Combine(chosen, "PishDada");
                    }
                    _dirBox.Text = chosen;
                }
            }
        }

        private void OnInstallClicked(object sender, EventArgs e)
        {
            if (_done)
            {
                if (_chkLaunch.Checked) InstallerEngine.LaunchInstalledApp(_dirBox.Text.Trim());
                Close();
                return;
            }
            if (_installing) return;

            string targetDir = _dirBox.Text.Trim();
            bool desktop = _chkDesktop.Checked;
            bool startMenu = _chkStartMenu.Checked;

            _installing = true;
            _dirBox.Enabled = false;
            _browseBtn.Enabled = false;
            _chkDesktop.Enabled = false;
            _chkStartMenu.Enabled = false;
            _cancelBtn.Enabled = false;
            _installBtn.Enabled = false;
            _installBtn.Text = "Installing...";

            var worker = new Thread(delegate()
            {
                string err;
                bool ok = InstallerEngine.Install(
                    targetDir,
                    desktop,
                    startMenu,
                    delegate(int pct, string msg)
                    {
                        if (IsHandleCreated)
                        {
                            BeginInvoke((MethodInvoker)delegate
                            {
                                _progressBar.Value = Math.Max(0, Math.Min(100, pct));
                                _statusLabel.Text = msg;
                            });
                        }
                    },
                    out err
                );

                if (IsHandleCreated)
                {
                    BeginInvoke((MethodInvoker)delegate
                    {
                        _installing = false;
                        if (ok)
                        {
                            _done = true;
                            InstallSucceeded = true;
                            _progressBar.Value = 100;
                            _statusLabel.Text = "Installation complete!";
                            _statusLabel.ForeColor = Color.FromArgb(31, 107, 65);
                            _installBtn.Text = "Finish";
                            _installBtn.Enabled = true;
                            _cancelBtn.Visible = false;
                        }
                        else
                        {
                            _dirBox.Enabled = true;
                            _browseBtn.Enabled = true;
                            _chkDesktop.Enabled = true;
                            _chkStartMenu.Enabled = true;
                            _cancelBtn.Enabled = true;
                            _installBtn.Enabled = true;
                            _installBtn.Text = "Retry Install";
                            _statusLabel.Text = "Installation failed.";
                            _statusLabel.ForeColor = Color.FromArgb(158, 47, 75);
                            MessageBox.Show(
                                "Installation failed:\n\n" + err,
                                "Pish Dada Setup Error",
                                MessageBoxButtons.OK,
                                MessageBoxIcon.Error
                            );
                        }
                    });
                }
            });
            worker.IsBackground = true;
            worker.Start();
        }
    }
}

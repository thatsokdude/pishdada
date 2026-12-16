using System;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Tushdada
{
    public class MainForm : Form
    {
        private readonly LocalServer _server;
        private readonly WebView2 _webView;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        public MainForm(int preferredPort)
        {
            this.Text = "Pish Dada — Video Editor & Compressor";
            this.MinimumSize = new Size(1024, 660);
            this.Size = new Size(1380, 860);
            this.StartPosition = FormStartPosition.CenterScreen;
            this.BackColor = Color.FromArgb(244, 241, 235);

            string icoPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "assets", "pishdada.ico");
            if (File.Exists(icoPath))
            {
                this.Icon = new Icon(icoPath);
            }

            ApplyLightTitleBar();

            _server = new LocalServer(preferredPort, this);
            _server.Start();

            _webView = new WebView2();
            _webView.Dock = DockStyle.Fill;
            _webView.DefaultBackgroundColor = Color.FromArgb(244, 241, 235);
            this.Controls.Add(_webView);

            this.Load += OnFormLoad;
            this.FormClosing += OnFormClosing;
        }

        private void ApplyLightTitleBar()
        {
            try
            {
                int dark = 0;
                DwmSetWindowAttribute(this.Handle, 20, ref dark, sizeof(int));
                // Warm pearl caption color (#ECE7DF in BGR: 0x00DFE7EC)
                int captionColor = 0x00DFE7EC;
                DwmSetWindowAttribute(this.Handle, 35, ref captionColor, sizeof(int));
            }
            catch { }
        }

        private async void OnFormLoad(object sender, EventArgs e)
        {
            try
            {
                string userData = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "PishDada",
                    "WebView2"
                );
                Directory.CreateDirectory(userData);
                var env = await CoreWebView2Environment.CreateAsync(null, userData);
                await _webView.EnsureCoreWebView2Async(env);

                _webView.CoreWebView2.Settings.AreDefaultContextMenusEnabled = false;
                _webView.CoreWebView2.Settings.IsSwipeNavigationEnabled = false;
                _webView.CoreWebView2.Settings.IsStatusBarEnabled = false;
                _webView.CoreWebView2.Settings.AreDevToolsEnabled = true;

                _webView.Source = new Uri(_server.BaseUrl);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "WebView2 initialization failed: " + ex.Message,
                    "Pish Dada",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }

        private void OnFormClosing(object sender, FormClosingEventArgs e)
        {
            ExportEngine.CancelAll();
            _server.Stop();
        }
    }
}

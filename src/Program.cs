using System;
using System.Threading;
using System.Windows.Forms;

namespace Tushdada
{
    internal static class Program
    {
        [STAThread]
        static void Main(string[] args)
        {
            bool serverOnly = false;
            int port = 0;

            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == "--server-only") serverOnly = true;
                else if (args[i] == "--port" && i + 1 < args.Length)
                {
                    int.TryParse(args[i + 1], out port);
                    i++;
                }
            }

            if (serverOnly)
            {
                var server = new LocalServer(port, null);
                server.Start();
                var quit = new ManualResetEvent(false);
                Console.CancelKeyPress += delegate(object s, ConsoleCancelEventArgs e)
                {
                    e.Cancel = true;
                    quit.Set();
                };
                quit.WaitOne();
                ExportEngine.CancelAll();
                server.Stop();
                return;
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(port));
        }
    }
}

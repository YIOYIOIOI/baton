using System;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("Baton Desktop")]
[assembly: AssemblyDescription("Baton — Local-first AI Coding Session Workspace & Daemon Host")]
[assembly: AssemblyCompany("Baton Open Source")]
[assembly: AssemblyProduct("Baton")]
[assembly: AssemblyCopyright("Copyright (c) Baton Contributors. MIT License.")]

namespace Baton.Desktop
{
    internal static class Program
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            AppDomain.CurrentDomain.AssemblyResolve += ResolveEmbeddedAssembly;

            try { SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            var options = AppOptions.Parse(args);
            RuntimePaths paths;
            try
            {
                paths = RuntimeBootstrap.Initialize(options);
            }
            catch (Exception ex)
            {
                MessageBox.Show("初始化 Baton 运行环境失败：\n" + ex.Message, "Baton 启动错误", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }

            string instanceKey = NativeInterop.BuildSingleInstanceKey(paths.BatonDataDir);
            string mutexName = @"Local\BatonDesktopApp_" + instanceKey;
            string pipeName = "BatonDesktopActivate_" + instanceKey;

            bool createdNew;
            using (var mutex = new Mutex(true, mutexName, out createdNew))
            {
                if (!createdNew && string.IsNullOrEmpty(options.SmokeTestReportPath))
                {
                    NativeInterop.SignalExistingInstance(pipeName);
                    return 0;
                }

                Icon appIcon = LoadApplicationIcon();
                using (var pipeCts = new CancellationTokenSource())
                {
                    MainForm mainForm = null;
                    if (string.IsNullOrEmpty(options.SmokeTestReportPath))
                    {
                        NativeInterop.StartActivationServer(pipeName, () =>
                        {
                            try { if (mainForm != null) mainForm.RestoreFromTray(); } catch { }
                        }, pipeCts.Token);
                    }

                    mainForm = new MainForm(paths, options, appIcon);
                    Application.Run(mainForm);
                    pipeCts.Cancel();
                }
            }

            return 0;
        }

        private static Assembly ResolveEmbeddedAssembly(object sender, ResolveEventArgs args)
        {
            string shortName = new AssemblyName(args.Name).Name;
            string resourceName = shortName + ".dll";
            var executing = Assembly.GetExecutingAssembly();
            using (var stream = executing.GetManifestResourceStream(resourceName))
            {
                if (stream == null) return null;
                byte[] raw = new byte[stream.Length];
                int read = 0;
                while (read < raw.Length)
                {
                    int n = stream.Read(raw, read, raw.Length - read);
                    if (n <= 0) break;
                    read += n;
                }
                return Assembly.Load(raw);
            }
        }

        private static Icon LoadApplicationIcon()
        {
            try
            {
                var executing = Assembly.GetExecutingAssembly();
                using (var s = executing.GetManifestResourceStream("Baton.ico"))
                {
                    if (s != null) return new Icon(s);
                }
                return Icon.ExtractAssociatedIcon(executing.Location) ?? SystemIcons.Application;
            }
            catch
            {
                return SystemIcons.Application;
            }
        }
    }
}

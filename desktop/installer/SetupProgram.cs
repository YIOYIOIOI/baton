using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Management;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Baton Setup")]
[assembly: AssemblyDescription("Baton Windows Desktop Installer & Uninstaller")]
[assembly: AssemblyCompany("Baton Open Source")]
[assembly: AssemblyProduct("Baton")]
[assembly: AssemblyCopyright("Copyright (c) Baton Contributors. MIT License.")]

namespace Baton.Setup
{
    internal sealed class SetupArgs
    {
        public bool Silent { get; set; }
        public bool Uninstall { get; set; }
        public string InstallDir { get; set; }
        public bool ExplicitInstallDir { get; set; }
        public bool CreateDesktopShortcut { get; set; }
        public bool CreateStartMenuShortcut { get; set; }
        public bool EnableAutostart { get; set; }
        public bool PreserveAutostart { get; set; }
        public int? WaitPid { get; set; }
        public bool LaunchAfterInstall { get; set; }
        public bool IsolatedTest { get; set; }

        public SetupArgs()
        {
            CreateDesktopShortcut = true;
            CreateStartMenuShortcut = true;
            EnableAutostart = false;
            LaunchAfterInstall = true;
        }

        private static string ResolveLocalAppData()
        {
            string envLad = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (!string.IsNullOrWhiteSpace(envLad))
            {
                try
                {
                    if (Path.IsPathRooted(envLad)) return Path.GetFullPath(envLad);
                }
                catch { }
            }
            return Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        }

        public static SetupArgs Parse(string[] args)
        {
            var res = new SetupArgs();
            string exeName = Path.GetFileName(Process.GetCurrentProcess().MainModule.FileName);
            if (exeName.StartsWith("Uninstall", StringComparison.OrdinalIgnoreCase))
            {
                res.Uninstall = true;
            }

            res.InstallDir = Path.Combine(ResolveLocalAppData(), "Programs", "Baton");

            if (args == null) return res;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? string.Empty;
                if (a == "--silent" || a == "/S" || a == "/quiet") res.Silent = true;
                else if (a == "--uninstall" || a == "/uninstall") res.Uninstall = true;
                else if (a == "--install-dir" && i + 1 < args.Length)
                {
                    res.InstallDir = Path.GetFullPath(args[++i]);
                    res.ExplicitInstallDir = true;
                }
                else if (a == "--no-shortcuts") { res.CreateDesktopShortcut = false; res.CreateStartMenuShortcut = false; }
                else if (a == "--no-launch") res.LaunchAfterInstall = false;
                else if (a == "--autostart") res.EnableAutostart = true;
                else if (a == "--preserve-autostart") res.PreserveAutostart = true;
                else if (a == "--wait-pid" && i + 1 < args.Length)
                {
                    int pidVal;
                    if (int.TryParse(args[++i], out pidVal) && pidVal > 4) res.WaitPid = pidVal;
                }
                else if (a == "--isolated-test")
                {
                    res.IsolatedTest = true;
                    res.CreateDesktopShortcut = false;
                    res.CreateStartMenuShortcut = false;
                    res.EnableAutostart = false;
                    res.LaunchAfterInstall = false;
                }
            }
            return res;
        }
    }

    internal static class SetupEngine
    {
        private const string UninstallRegKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\Baton";
        private const string RunRegKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunValueName = "BatonDesktop";

        private static string DetectArch()
        {
            string arch = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? string.Empty;
            string archW64 = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITEW6432") ?? string.Empty;
            if (arch.IndexOf("ARM64", StringComparison.OrdinalIgnoreCase) >= 0 ||
                archW64.IndexOf("ARM64", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                return "arm64";
            }
            return "x64";
        }

        public static void PerformInstall(SetupArgs opts, Action<int, string> progress = null)
        {
            string targetDir = Path.GetFullPath(opts.InstallDir);
            if (opts.WaitPid.HasValue)
            {
                if (progress != null) progress(5, "等待旧版本 Baton 退出...");
                try
                {
                    using (var parent = Process.GetProcessById(opts.WaitPid.Value))
                    {
                        parent.WaitForExit(8000);
                    }
                }
                catch { }
            }
            if (progress != null) progress(10, "正在检查运行中的旧版本进程与守护进程...");
            StopRunningProcessesInDirectory(targetDir);

            if (progress != null) progress(25, "正在创建安装目录...");
            Directory.CreateDirectory(targetDir);

            string appExePath = Path.Combine(targetDir, "Baton.exe");
            string uninstallerPath = Path.Combine(targetDir, "Uninstall Baton.exe");
            string runtimeDir = Path.Combine(targetDir, "runtime");
            string nativeDir = Path.Combine(targetDir, "native");

            if (progress != null) progress(45, "正在写入主程序与原生加载器...");
            ExtractResourceToFile("BatonApp.exe", appExePath);

            Directory.CreateDirectory(nativeDir);
            string arch = DetectArch();
            ExtractResourceToFile("WebView2Loader." + arch + ".dll", Path.Combine(nativeDir, "WebView2Loader.dll"));

            if (progress != null) progress(65, "正在解压 Baton 守护进程与 Web 工作台资源...");
            if (Directory.Exists(runtimeDir))
            {
                try { Directory.Delete(runtimeDir, true); } catch { }
            }
            Directory.CreateDirectory(runtimeDir);
            using (var zipStream = Assembly.GetExecutingAssembly().GetManifestResourceStream("BatonPayload.zip"))
            {
                if (zipStream == null) throw new InvalidOperationException("安装包缺少内置资源 BatonPayload.zip。");
                using (var archive = new ZipArchive(zipStream, ZipArchiveMode.Read))
                {
                    ExtractArchiveSafely(archive, runtimeDir);
                }
            }

            if (progress != null) progress(85, "正在配置卸载程序与快捷方式...");
            string selfExe = Process.GetCurrentProcess().MainModule.FileName;
            if (!string.Equals(Path.GetFullPath(selfExe), Path.GetFullPath(uninstallerPath), StringComparison.OrdinalIgnoreCase))
            {
                File.Copy(selfExe, uninstallerPath, true);
            }

            if (!opts.IsolatedTest)
            {
                if (opts.CreateDesktopShortcut)
                {
                    string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Baton.lnk");
                    CreateShortcut(desktopLnk, appExePath, "", "Baton — AI 编程会话远程工作台");
                }
                if (opts.CreateStartMenuShortcut)
                {
                    string programsDir = Environment.GetFolderPath(Environment.SpecialFolder.Programs);
                    string startLnk = Path.Combine(programsDir, "Baton.lnk");
                    CreateShortcut(startLnk, appExePath, "", "Baton — AI 编程会话远程工作台");
                }
                if (opts.PreserveAutostart)
                {
                    try
                    {
                        using (var runKey = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                        {
                            string existing = runKey != null ? runKey.GetValue(RunValueName) as string : null;
                            if (!string.IsNullOrWhiteSpace(existing))
                            {
                                runKey.SetValue(RunValueName, "\"" + appExePath + "\" --tray", RegistryValueKind.String);
                            }
                        }
                    }
                    catch { }
                }
                else if (opts.EnableAutostart)
                {
                    using (var runKey = Registry.CurrentUser.CreateSubKey(RunRegKey))
                    {
                        if (runKey != null) runKey.SetValue(RunValueName, "\"" + appExePath + "\" --tray", RegistryValueKind.String);
                    }
                }
                RegisterUninstaller(targetDir, appExePath, uninstallerPath);
            }

            if (progress != null) progress(100, "安装完成！");

            if (opts.LaunchAfterInstall && !opts.IsolatedTest)
            {
                Process.Start(new ProcessStartInfo(appExePath)
                {
                    WorkingDirectory = targetDir,
                    UseShellExecute = true
                });
            }
        }

        public static void PerformUninstall(SetupArgs opts)
        {
            string selfExe = Path.GetFullPath(Process.GetCurrentProcess().MainModule.FileName);
            string selfDir = Path.GetDirectoryName(selfExe) ?? opts.InstallDir;

            string targetDir;
            if (opts.ExplicitInstallDir)
            {
                targetDir = Path.GetFullPath(opts.InstallDir);
            }
            else if (File.Exists(Path.Combine(selfDir, "Baton.exe")))
            {
                targetDir = selfDir;
            }
            else
            {
                string regInstallDir = !opts.IsolatedTest ? ReadRegisteredInstallLocation() : null;
                targetDir = !string.IsNullOrWhiteSpace(regInstallDir) ? Path.GetFullPath(regInstallDir) : Path.GetFullPath(opts.InstallDir);
            }

            StopRunningProcessesInDirectory(targetDir);

            if (!opts.IsolatedTest)
            {
                try
                {
                    string desktopLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory), "Baton.lnk");
                    if (File.Exists(desktopLnk)) File.Delete(desktopLnk);

                    string startLnk = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Programs), "Baton.lnk");
                    if (File.Exists(startLnk)) File.Delete(startLnk);

                    using (var runKey = Registry.CurrentUser.OpenSubKey(RunRegKey, true))
                    {
                        if (runKey != null) runKey.DeleteValue(RunValueName, false);
                    }
                    Registry.CurrentUser.DeleteSubKeyTree(UninstallRegKey, false);
                }
                catch { }
            }

            // Strictly delete ONLY Baton's known installed files/folders; NEVER recursive-delete targetDir!
            string runtimeDir = Path.Combine(targetDir, "runtime");
            string nativeDir = Path.Combine(targetDir, "native");
            string appExe = Path.Combine(targetDir, "Baton.exe");
            string uninstallerExe = Path.Combine(targetDir, "Uninstall Baton.exe");

            try { if (Directory.Exists(runtimeDir)) Directory.Delete(runtimeDir, true); } catch { }
            try { if (Directory.Exists(nativeDir)) Directory.Delete(nativeDir, true); } catch { }
            try { if (File.Exists(appExe)) File.Delete(appExe); } catch { }

            if (!string.Equals(Path.GetFullPath(selfExe), Path.GetFullPath(uninstallerExe), StringComparison.OrdinalIgnoreCase))
            {
                try { if (File.Exists(uninstallerExe)) File.Delete(uninstallerExe); } catch { }
                // Remove targetDir ONLY if it is now completely empty (never destroy user's unrelated files!)
                try { if (Directory.Exists(targetDir)) Directory.Delete(targetDir, false); } catch { }
            }
            else
            {
                // Safe self-delete via environment variables (no %VAR% command-string injection; rmdir without /s only deletes empty dir)
                var psi = new ProcessStartInfo
                {
                    FileName = "cmd.exe",
                    Arguments = "/d /c ping 127.0.0.1 -n 2 > nul & del /f /q \"%_BATON_SELF%\" & rmdir \"%_BATON_DIR%\"",
                    WorkingDirectory = Path.GetTempPath(),
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["_BATON_SELF"] = selfExe;
                psi.EnvironmentVariables["_BATON_DIR"] = targetDir.TrimEnd(Path.DirectorySeparatorChar);
                try { Process.Start(psi); } catch { }
            }
        }

        private static string ReadRegisteredInstallLocation()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(UninstallRegKey, false))
                {
                    if (key == null) return null;
                    string loc = key.GetValue("InstallLocation") as string;
                    return !string.IsNullOrWhiteSpace(loc) && Path.IsPathRooted(loc) ? loc : null;
                }
            }
            catch
            {
                return null;
            }
        }

        private static string CurrentVersionString()
        {
            var v = Assembly.GetExecutingAssembly().GetName().Version;
            return v != null ? v.ToString(3) : "0.3.0";
        }

        private static void RegisterUninstaller(string targetDir, string appExePath, string uninstallerPath)
        {
            long totalBytes = 0;
            try
            {
                foreach (var f in new DirectoryInfo(targetDir).GetFiles("*", SearchOption.AllDirectories))
                    totalBytes += f.Length;
            }
            catch { }

            using (var key = Registry.CurrentUser.CreateSubKey(UninstallRegKey))
            {
                if (key == null) return;
                key.SetValue("DisplayName", "Baton", RegistryValueKind.String);
                key.SetValue("DisplayVersion", CurrentVersionString(), RegistryValueKind.String);
                key.SetValue("Publisher", "Baton Open Source", RegistryValueKind.String);
                key.SetValue("DisplayIcon", appExePath + ",0", RegistryValueKind.String);
                key.SetValue("InstallLocation", targetDir, RegistryValueKind.String);
                key.SetValue("UninstallString", "\"" + uninstallerPath + "\" --uninstall", RegistryValueKind.String);
                key.SetValue("QuietUninstallString", "\"" + uninstallerPath + "\" --uninstall --silent", RegistryValueKind.String);
                key.SetValue("NoModify", 1, RegistryValueKind.DWord);
                key.SetValue("NoRepair", 1, RegistryValueKind.DWord);
                key.SetValue("EstimatedSize", (int)Math.Max(1024, totalBytes / 1024), RegistryValueKind.DWord);
            }
        }

        private static void StopRunningProcessesInDirectory(string targetDir)
        {
            string fullTarget = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
            string runtimeCli = Path.Combine(targetDir, "runtime", "src", "cli.js");
            int myPid = Process.GetCurrentProcess().Id;

            foreach (var p in Process.GetProcessesByName("Baton"))
            {
                try
                {
                    if (p.Id == myPid) continue;
                    string file = p.MainModule != null ? p.MainModule.FileName : null;
                    if (!string.IsNullOrEmpty(file) && file.StartsWith(fullTarget, StringComparison.OrdinalIgnoreCase))
                    {
                        p.Kill();
                        p.WaitForExit(3000);
                    }
                }
                catch { }
                finally { p.Dispose(); }
            }

            // Also stop any node.exe daemon running from <targetDir>\runtime\src\cli.js so runtime\ is never locked
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'node.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = (mo["CommandLine"] ?? string.Empty).ToString();
                        if (cmd.IndexOf(runtimeCli, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            int pid = Convert.ToInt32(mo["ProcessId"]);
                            if (pid > 4 && pid != myPid)
                            {
                                try
                                {
                                    using (var np = Process.GetProcessById(pid))
                                    {
                                        np.Kill();
                                        np.WaitForExit(3000);
                                    }
                                }
                                catch { }
                            }
                        }
                    }
                }
            }
            catch { }
        }

        private static void ExtractResourceToFile(string resourceName, string targetFile)
        {
            string parent = Path.GetDirectoryName(targetFile);
            if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);

            Exception lastErr = null;
            for (int attempt = 0; attempt < 10; attempt++)
            {
                try
                {
                    using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream(resourceName))
                    {
                        if (s == null) throw new FileNotFoundException("缺少安装包嵌入资源: " + resourceName);
                        using (var fs = new FileStream(targetFile, FileMode.Create, FileAccess.Write, FileShare.None))
                        {
                            s.CopyTo(fs);
                        }
                    }
                    return;
                }
                catch (IOException ex)
                {
                    lastErr = ex;
                    System.Threading.Thread.Sleep(250);
                }
                catch (UnauthorizedAccessException ex)
                {
                    lastErr = ex;
                    System.Threading.Thread.Sleep(250);
                }
            }
            if (lastErr != null) throw lastErr;
        }

        private static void ExtractArchiveSafely(ZipArchive archive, string destinationRoot)
        {
            string fullRoot = Path.GetFullPath(destinationRoot);
            if (!fullRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
                fullRoot += Path.DirectorySeparatorChar;

            foreach (var entry in archive.Entries)
            {
                if (string.IsNullOrEmpty(entry.FullName)) continue;
                string normalized = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                string destPath = Path.GetFullPath(Path.Combine(fullRoot, normalized));
                if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Unsafe archive path rejected.");

                if (entry.FullName.EndsWith("/", StringComparison.Ordinal) || entry.FullName.EndsWith("\\", StringComparison.Ordinal))
                {
                    Directory.CreateDirectory(destPath);
                    continue;
                }
                string parent = Path.GetDirectoryName(destPath);
                if (!string.IsNullOrEmpty(parent)) Directory.CreateDirectory(parent);
                entry.ExtractToFile(destPath, true);
            }
        }

        private static void CreateShortcut(string lnkPath, string targetPath, string arguments, string description)
        {
            Type shellType = Type.GetTypeFromProgID("WScript.Shell");
            if (shellType == null) return;
            dynamic shell = Activator.CreateInstance(shellType);
            try
            {
                dynamic shortcut = shell.CreateShortcut(lnkPath);
                try
                {
                    shortcut.TargetPath = targetPath;
                    shortcut.Arguments = arguments ?? "";
                    shortcut.WorkingDirectory = Path.GetDirectoryName(targetPath) ?? "";
                    shortcut.Description = description ?? "Baton";
                    shortcut.IconLocation = targetPath + ",0";
                    shortcut.Save();
                }
                finally { Marshal.FinalReleaseComObject(shortcut); }
            }
            finally { Marshal.FinalReleaseComObject(shell); }
        }
    }

    internal sealed class SetupWizardForm : Form
    {
        private readonly SetupArgs _opts;
        private readonly TextBox _dirBox;
        private readonly CheckBox _desktopChk;
        private readonly CheckBox _startMenuChk;
        private readonly CheckBox _autostartChk;
        private readonly CheckBox _launchChk;
        private readonly ProgressBar _progress;
        private readonly Label _statusLbl;
        private readonly Button _installBtn;
        private readonly Button _cancelBtn;

        public SetupWizardForm(SetupArgs opts, Icon icon)
        {
            _opts = opts;
            var asmVer = Assembly.GetExecutingAssembly().GetName().Version;
            Text = "安装 Baton 桌面版 v" + (asmVer != null ? asmVer.ToString(3) : "0.3.0");
            Icon = icon;
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ClientSize = new Size(540, 410);
            BackColor = Color.FromArgb(247, 245, 240);
            ForeColor = Color.FromArgb(25, 24, 22);
            Font = new Font("Microsoft YaHei UI", 9.2f);

            var banner = new Panel
            {
                Dock = DockStyle.Top,
                Height = 84,
                BackColor = Color.White
            };
            banner.Paint += (s, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                using (var pen = new Pen(Color.FromArgb(25, 24, 22), 5f))
                {
                    e.Graphics.DrawArc(pen, 28, 22, 30, 30, 180, 180);
                    e.Graphics.DrawLine(pen, 28, 37, 28, 60);
                }
                using (var b = new SolidBrush(Color.FromArgb(36, 85, 255)))
                {
                    e.Graphics.FillEllipse(b, 42, 40, 20, 20);
                }
                using (var borderPen = new Pen(Color.FromArgb(222, 218, 209), 1f))
                {
                    e.Graphics.DrawLine(borderPen, 0, banner.Height - 1, banner.Width, banner.Height - 1);
                }
            };

            var title = new Label
            {
                Text = "Baton 桌面端安装向导",
                Font = new Font("Microsoft YaHei UI", 13f, FontStyle.Bold),
                AutoSize = true,
                BackColor = Color.White,
                Location = new Point(78, 18)
            };
            var subtitle = new Label
            {
                Text = "本地优先的 Claude Code / Codex / Antigravity 远程工作台与托盘守护助手",
                Font = new Font("Microsoft YaHei UI", 8.8f),
                ForeColor = Color.FromArgb(94, 91, 84),
                AutoSize = true,
                BackColor = Color.White,
                Location = new Point(80, 48)
            };
            banner.Controls.Add(title);
            banner.Controls.Add(subtitle);

            var dirLabel = new Label { Text = "安装位置（无需管理员权限）：", AutoSize = true, Location = new Point(28, 104) };
            _dirBox = new TextBox { Text = _opts.InstallDir, Location = new Point(28, 128), Size = new Size(392, 26), BackColor = Color.White };
            var browseBtn = new Button { Text = "浏览...", Location = new Point(428, 126), Size = new Size(84, 28), FlatStyle = FlatStyle.System };
            browseBtn.Click += (s, e) =>
            {
                using (var fbd = new FolderBrowserDialog { SelectedPath = _dirBox.Text, Description = "选择 Baton 安装目录" })
                {
                    if (fbd.ShowDialog(this) == DialogResult.OK)
                    {
                        string chosen = fbd.SelectedPath.TrimEnd(Path.DirectorySeparatorChar);
                        if (!chosen.EndsWith(Path.DirectorySeparatorChar + "Baton", StringComparison.OrdinalIgnoreCase) &&
                            !string.Equals(Path.GetFileName(chosen), "Baton", StringComparison.OrdinalIgnoreCase))
                        {
                            chosen = Path.Combine(chosen, "Baton");
                        }
                        _dirBox.Text = chosen;
                    }
                }
            };

            _desktopChk = new CheckBox { Text = "创建桌面快捷方式", Checked = true, AutoSize = true, Location = new Point(28, 174) };
            _startMenuChk = new CheckBox { Text = "创建「开始」菜单快捷方式", Checked = true, AutoSize = true, Location = new Point(28, 204) };
            _autostartChk = new CheckBox { Text = "开机登录 Windows 时自动启动并驻留系统托盘（超低内存模式）", Checked = true, AutoSize = true, Location = new Point(28, 234) };
            _launchChk = new CheckBox { Text = "安装完成后立即启动 Baton", Checked = true, AutoSize = true, Location = new Point(28, 264) };

            _progress = new ProgressBar { Location = new Point(28, 306), Size = new Size(484, 18), Visible = false };
            _statusLbl = new Label { Text = "准备就绪", AutoSize = true, ForeColor = Color.FromArgb(94, 91, 84), Location = new Point(28, 330) };

            _installBtn = new Button
            {
                Text = "立即安装",
                Location = new Point(304, 358),
                Size = new Size(104, 34),
                BackColor = Color.FromArgb(36, 85, 255),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat
            };
            _installBtn.FlatAppearance.BorderSize = 0;
            _installBtn.Click += async (s, e) => await RunInstallUiAsync();

            _cancelBtn = new Button { Text = "取消", Location = new Point(418, 358), Size = new Size(94, 34), FlatStyle = FlatStyle.System };
            _cancelBtn.Click += (s, e) => Close();

            Controls.AddRange(new Control[]
            {
                banner, dirLabel, _dirBox, browseBtn,
                _desktopChk, _startMenuChk, _autostartChk, _launchChk,
                _progress, _statusLbl, _installBtn, _cancelBtn
            });
        }

        private async Task RunInstallUiAsync()
        {
            if (IsDisposed || Disposing) return;
            _opts.InstallDir = _dirBox.Text.Trim();
            _opts.CreateDesktopShortcut = _desktopChk.Checked;
            _opts.CreateStartMenuShortcut = _startMenuChk.Checked;
            _opts.EnableAutostart = _autostartChk.Checked;
            _opts.LaunchAfterInstall = _launchChk.Checked;

            _installBtn.Enabled = false;
            _cancelBtn.Enabled = false;
            _dirBox.Enabled = false;
            _progress.Visible = true;

            try
            {
                await Task.Run(() => SetupEngine.PerformInstall(_opts, (pct, msg) =>
                {
                    if (!IsDisposed && !Disposing && IsHandleCreated)
                    {
                        try
                        {
                            BeginInvoke((Action)(() =>
                            {
                                if (!IsDisposed && !Disposing)
                                {
                                    _progress.Value = Math.Min(100, Math.Max(0, pct));
                                    _statusLbl.Text = msg;
                                }
                            }));
                        }
                        catch { }
                    }
                }));
                if (!IsDisposed && !Disposing) Close();
            }
            catch (Exception ex)
            {
                if (!IsDisposed && !Disposing)
                {
                    MessageBox.Show(this, "安装失败：\n" + ex.Message, "Baton 安装程序", MessageBoxButtons.OK, MessageBoxIcon.Error);
                    _installBtn.Enabled = true;
                    _cancelBtn.Enabled = true;
                    _dirBox.Enabled = true;
                }
            }
        }
    }

    internal static class SetupProgram
    {
        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            try { SetProcessDPIAware(); } catch { }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            var opts = SetupArgs.Parse(args);
            Icon icon = LoadEmbeddedIcon();

            try
            {
                if (opts.Uninstall)
                {
                    if (!opts.Silent)
                    {
                        var ans = MessageBox.Show(
                            "确定要从电脑卸载 Baton 桌面端吗？\n（您的 ~/.baton 会话与配置数据将安全保留）",
                            "卸载 Baton",
                            MessageBoxButtons.YesNo,
                            MessageBoxIcon.Question);
                        if (ans != DialogResult.Yes) return 0;
                    }
                    SetupEngine.PerformUninstall(opts);
                    if (!opts.Silent)
                    {
                        MessageBox.Show("Baton 已成功卸载。", "卸载 Baton", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    }
                    return 0;
                }

                if (opts.Silent)
                {
                    SetupEngine.PerformInstall(opts);
                    return 0;
                }

                Application.Run(new SetupWizardForm(opts, icon));
                return 0;
            }
            catch (Exception ex)
            {
                if (!opts.Silent)
                {
                    MessageBox.Show(ex.Message, "Baton Setup", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                else
                {
                    Console.Error.WriteLine(ex);
                }
                return 1;
            }
        }

        private static Icon LoadEmbeddedIcon()
        {
            try
            {
                using (var s = Assembly.GetExecutingAssembly().GetManifestResourceStream("Baton.ico"))
                {
                    if (s != null) return new Icon(s);
                }
            }
            catch { }
            return SystemIcons.Application;
        }
    }
}

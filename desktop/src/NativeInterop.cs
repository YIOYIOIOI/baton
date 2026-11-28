using System;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

namespace Baton.Desktop
{
    internal sealed class Win32JobObject : IDisposable
    {
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private IntPtr _handle;

        public Win32JobObject()
        {
            _handle = CreateJobObject(IntPtr.Zero, null);
            if (_handle == IntPtr.Zero) return;

            var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
            IntPtr ptr = Marshal.AllocHGlobal(length);
            try
            {
                Marshal.StructureToPtr(info, ptr, false);
                SetInformationJobObject(_handle, JobObjectExtendedLimitInformation, ptr, (uint)length);
            }
            finally
            {
                Marshal.FreeHGlobal(ptr);
            }
        }

        public void TryAssign(Process proc)
        {
            if (_handle == IntPtr.Zero || proc == null) return;
            try
            {
                AssignProcessToJobObject(_handle, proc.Handle);
            }
            catch
            {
                // Older nested job configurations may reject reassignment; non-fatal.
            }
        }

        public void Dispose()
        {
            if (_handle != IntPtr.Zero)
            {
                CloseHandle(_handle);
                _handle = IntPtr.Zero;
            }
        }
    }

    internal static class NativeInterop
    {
        private const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;
        private const int DWMWA_WINDOW_CORNER_PREFERENCE = 33;
        private const int DWMWCP_ROUND = 2;

        public const string RunRegistryPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        public const string AutostartValueName = "BatonDesktop";

        public const int WM_NCCALCSIZE = 0x0083;
        public const int WM_NCHITTEST = 0x0084;
        public const int WM_NCLBUTTONDOWN = 0x00A1;
        public const int WM_SYSCOMMAND = 0x0112;

        public const int HTCLIENT = 1;
        public const int HTCAPTION = 2;
        public const int HTLEFT = 10;
        public const int HTRIGHT = 11;
        public const int HTTOP = 12;
        public const int HTTOPLEFT = 13;
        public const int HTTOPRIGHT = 14;
        public const int HTBOTTOM = 15;
        public const int HTBOTTOMLEFT = 16;
        public const int HTBOTTOMRIGHT = 17;

        public const int SM_CXFRAME = 32;
        public const int SM_CYFRAME = 33;
        public const int SM_CXPADDEDBORDER = 92;

        private const int VK_LBUTTON = 0x01;
        private const uint TPM_LEFTALIGN = 0x0000;
        private const uint TPM_RETURNCMD = 0x0100;
        private const uint SWP_NOSIZE = 0x0001;
        private const uint SWP_NOMOVE = 0x0002;
        private const uint SWP_NOZORDER = 0x0004;
        private const uint SWP_NOACTIVATE = 0x0010;
        private const uint SWP_FRAMECHANGED = 0x0020;

        [StructLayout(LayoutKind.Sequential)]
        public struct MARGINS
        {
            public int Left;
            public int Right;
            public int Top;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct NCCALCSIZE_PARAMS
        {
            public RECT rgrc0;
            public RECT rgrc1;
            public RECT rgrc2;
            public IntPtr lppos;
        }

        [DllImport("dwmapi.dll", PreserveSig = true)]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

        [DllImport("dwmapi.dll", PreserveSig = true)]
        private static extern int DwmExtendFrameIntoClientArea(IntPtr hwnd, ref MARGINS margins);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool SetDllDirectory(string lpPathName);

        [DllImport("psapi.dll")]
        private static extern bool EmptyWorkingSet(IntPtr hProcess);

        [DllImport("user32.dll")]
        public static extern bool SetForegroundWindow(IntPtr hWnd);

        [DllImport("user32.dll")]
        public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool ReleaseCapture();

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr SendMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll", CharSet = CharSet.Auto)]
        private static extern bool PostMessage(IntPtr hWnd, int msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr GetSystemMenu(IntPtr hWnd, bool bRevert);

        [DllImport("user32.dll")]
        private static extern uint TrackPopupMenu(IntPtr hMenu, uint uFlags, int x, int y, int nReserved, IntPtr hWnd, IntPtr prcRect);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

        public const int SW_RESTORE = 9;

        public static bool IsFullyQualifiedPath(string p)
        {
            if (string.IsNullOrWhiteSpace(p)) return false;
            if (p.Length >= 3 && char.IsLetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/')) return true;
            if (p.Length >= 2 && p[0] == '\\' && p[1] == '\\') return true;
            return false;
        }

        public static string ResolveUserProfilePath()
        {
            string envProf = Environment.GetEnvironmentVariable("USERPROFILE");
            if (IsFullyQualifiedPath(envProf))
            {
                try { return Path.GetFullPath(envProf); }
                catch { }
            }
            return Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }

        public static string ResolveLocalAppDataPath()
        {
            string envLad = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (IsFullyQualifiedPath(envLad))
            {
                try { return Path.GetFullPath(envLad); }
                catch { }
            }
            string known = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrWhiteSpace(known)) return known;
            return Path.Combine(ResolveUserProfilePath(), "AppData", "Local");
        }

        public static string DetectCpuArch()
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

        /// <summary>
        /// Escapes a single command-line argument following Win32 CommandLineToArgvW rules.
        /// </summary>
        public static string QuoteCommandLineArg(string value)
        {
            if (string.IsNullOrEmpty(value)) return "\"\"";
            bool needsQuotes = false;
            for (int i = 0; i < value.Length; i++)
            {
                char ch = value[i];
                if (char.IsWhiteSpace(ch) || ch == '"' || char.IsControl(ch))
                {
                    needsQuotes = true;
                    break;
                }
            }
            if (!needsQuotes) return value;

            var sb = new StringBuilder(value.Length + 8);
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < value.Length; i++)
            {
                char ch = value[i];
                if (ch == '\\')
                {
                    backslashes++;
                }
                else if (ch == '"')
                {
                    sb.Append('\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(ch);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        public static bool SafeSetClipboard(string text)
        {
            if (string.IsNullOrEmpty(text)) return false;
            for (int attempt = 0; attempt < 3; attempt++)
            {
                try
                {
                    Clipboard.SetText(text);
                    return true;
                }
                catch
                {
                    Thread.Sleep(40);
                }
            }
            return false;
        }

        public static void ApplyWindowChrome(IntPtr hwnd, bool dark)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                int useDark = dark ? 1 : 0;
                DwmSetWindowAttribute(hwnd, DWMWA_USE_IMMERSIVE_DARK_MODE, ref useDark, sizeof(int));
                int corner = DWMWCP_ROUND;
                DwmSetWindowAttribute(hwnd, DWMWA_WINDOW_CORNER_PREFERENCE, ref corner, sizeof(int));
            }
            catch
            {
            }
        }

        public static void ApplyFramelessWindowFrame(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                var margins = new MARGINS { Left = 0, Right = 0, Top = 1, Bottom = 0 };
                DwmExtendFrameIntoClientArea(hwnd, ref margins);
                SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                    SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
            }
            catch
            {
            }
        }

        public static void BeginNativeWindowDrag(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                if ((GetAsyncKeyState(VK_LBUTTON) & 0x8000) == 0) return;
                ReleaseCapture();
                SendMessage(hwnd, WM_NCLBUTTONDOWN, (IntPtr)HTCAPTION, IntPtr.Zero);
            }
            catch
            {
            }
        }

        public static void ShowNativeSystemMenu(IntPtr hwnd, int screenX, int screenY)
        {
            if (hwnd == IntPtr.Zero) return;
            try
            {
                IntPtr menu = GetSystemMenu(hwnd, false);
                if (menu == IntPtr.Zero) return;
                uint cmd = TrackPopupMenu(menu, TPM_LEFTALIGN | TPM_RETURNCMD, screenX, screenY, 0, hwnd, IntPtr.Zero);
                if (cmd != 0)
                {
                    PostMessage(hwnd, WM_SYSCOMMAND, (IntPtr)cmd, IntPtr.Zero);
                }
            }
            catch
            {
            }
        }

        public static bool? LoadSavedDarkTheme(string storageDir)
        {
            if (string.IsNullOrWhiteSpace(storageDir)) return null;
            try
            {
                string file = Path.Combine(storageDir, "desktop-prefs.json");
                if (!File.Exists(file)) return null;
                string raw = File.ReadAllText(file, Encoding.UTF8);
                if (raw.IndexOf("\"dark\":true", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    raw.IndexOf("\"dark\": true", StringComparison.OrdinalIgnoreCase) >= 0)
                    return true;
                if (raw.IndexOf("\"dark\":false", StringComparison.OrdinalIgnoreCase) >= 0 ||
                    raw.IndexOf("\"dark\": false", StringComparison.OrdinalIgnoreCase) >= 0)
                    return false;
            }
            catch
            {
            }
            return null;
        }

        public static void SaveDarkTheme(string storageDir, bool dark)
        {
            if (string.IsNullOrWhiteSpace(storageDir)) return;
            try
            {
                Directory.CreateDirectory(storageDir);
                string file = Path.Combine(storageDir, "desktop-prefs.json");
                string tmp = file + ".tmp-" + Process.GetCurrentProcess().Id;
                string json = "{\"dark\":" + (dark ? "true" : "false") + "}\n";
                File.WriteAllText(tmp, json, new UTF8Encoding(false));
                if (File.Exists(file))
                {
                    try { File.Replace(tmp, file, null, true); }
                    catch { File.Copy(tmp, file, true); File.Delete(tmp); }
                }
                else
                {
                    File.Move(tmp, file);
                }
            }
            catch
            {
            }
        }

        public static void TrimProcessMemory()
        {
            try
            {
                GC.Collect(2, GCCollectionMode.Forced, true);
                GC.WaitForPendingFinalizers();
                GC.Collect(2, GCCollectionMode.Forced, true);
                using (var proc = Process.GetCurrentProcess())
                {
                    EmptyWorkingSet(proc.Handle);
                }
            }
            catch
            {
            }
        }

        public static double GetWorkingSetMb()
        {
            try
            {
                using (var proc = Process.GetCurrentProcess())
                {
                    proc.Refresh();
                    return Math.Round(proc.WorkingSet64 / (1024.0 * 1024.0), 2);
                }
            }
            catch
            {
                return 0;
            }
        }

        public static bool IsWindowsDarkTheme()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize"))
                {
                    if (key != null)
                    {
                        object val = key.GetValue("AppsUseLightTheme");
                        if (val is int) return ((int)val) == 0;
                    }
                }
            }
            catch
            {
            }
            return false;
        }

        public static bool IsAutostartEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegistryPath, false))
                {
                    if (key == null) return false;
                    string val = key.GetValue(AutostartValueName) as string;
                    return !string.IsNullOrWhiteSpace(val);
                }
            }
            catch
            {
                return false;
            }
        }

        public static void SetAutostartEnabled(bool enabled, string exePath)
        {
            using (var key = Registry.CurrentUser.CreateSubKey(RunRegistryPath))
            {
                if (key == null) throw new InvalidOperationException("无法打开当前用户的开机自启注册表项。");
                if (enabled)
                {
                    string cmd = QuoteCommandLineArg(Path.GetFullPath(exePath)) + " --tray";
                    key.SetValue(AutostartValueName, cmd, RegistryValueKind.String);
                }
                else
                {
                    key.DeleteValue(AutostartValueName, false);
                }
            }
        }

        public static byte[] ProtectBytes(string plainText)
        {
            byte[] raw = Encoding.UTF8.GetBytes(plainText ?? string.Empty);
            return ProtectedData.Protect(raw, Encoding.UTF8.GetBytes("BatonDesktop.OwnerDevice.v1"), DataProtectionScope.CurrentUser);
        }

        public static string UnprotectBytes(byte[] cipherBytes)
        {
            byte[] raw = ProtectedData.Unprotect(cipherBytes, Encoding.UTF8.GetBytes("BatonDesktop.OwnerDevice.v1"), DataProtectionScope.CurrentUser);
            return Encoding.UTF8.GetString(raw);
        }

        public static string BuildSingleInstanceKey(string batonDir)
        {
            string norm = Path.GetFullPath(batonDir ?? "default").ToLowerInvariant();
            using (var sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.UTF8.GetBytes(norm));
                var sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2"));
                return sb.ToString();
            }
        }

        public static bool SignalExistingInstance(string pipeName)
        {
            try
            {
                using (var client = new NamedPipeClientStream(".", pipeName, PipeDirection.Out))
                {
                    client.Connect(600);
                    byte[] msg = Encoding.UTF8.GetBytes("ACTIVATE\n");
                    client.Write(msg, 0, msg.Length);
                    client.Flush();
                    return true;
                }
            }
            catch
            {
                return false;
            }
        }

        private static NamedPipeServerStream CreateCurrentUserPipeServer(string pipeName)
        {
            try
            {
                var security = new PipeSecurity();
                var currentUser = WindowsIdentity.GetCurrent().User;
                if (currentUser != null)
                {
                    security.AddAccessRule(new PipeAccessRule(currentUser, PipeAccessRights.FullControl, AccessControlType.Allow));
                    return new NamedPipeServerStream(
                        pipeName,
                        PipeDirection.In,
                        1,
                        PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous,
                        64,
                        64,
                        security);
                }
            }
            catch
            {
            }
            return new NamedPipeServerStream(pipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        }

        public static Thread StartActivationServer(string pipeName, Action onActivate, CancellationToken token)
        {
            var thread = new Thread(() =>
            {
                while (!token.IsCancellationRequested)
                {
                    try
                    {
                        using (var server = CreateCurrentUserPipeServer(pipeName))
                        {
                            var ar = server.BeginWaitForConnection(null, null);
                            int idx = WaitHandle.WaitAny(new[] { ar.AsyncWaitHandle, token.WaitHandle });
                            if (idx == 1) break;
                            server.EndWaitForConnection(ar);

                            byte[] buf = new byte[32];
                            var readTask = server.ReadAsync(buf, 0, buf.Length);
                            if (readTask.Wait(1000) && readTask.Result > 0)
                            {
                                string msg = Encoding.UTF8.GetString(buf, 0, readTask.Result).Trim();
                                if (msg == "ACTIVATE" && onActivate != null) onActivate();
                            }
                        }
                    }
                    catch
                    {
                        if (token.IsCancellationRequested) break;
                        Thread.Sleep(250);
                    }
                }
            });
            thread.IsBackground = true;
            thread.Name = "BatonActivationPipe";
            thread.Start();
            return thread;
        }
    }
}

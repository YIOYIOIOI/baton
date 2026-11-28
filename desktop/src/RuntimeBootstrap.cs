using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Baton.Desktop
{
    internal sealed class AppOptions
    {
        public bool StartInTray { get; set; }
        public string BatonDirOverride { get; set; }
        public int? PortOverride { get; set; }
        public string HostOverride { get; set; }
        public string SmokeTestReportPath { get; set; }

        public static AppOptions Parse(string[] args)
        {
            var opts = new AppOptions();
            if (args == null) return opts;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? string.Empty;
                int portVal;
                if (a == "--tray" || a == "--minimized" || a == "-m")
                {
                    opts.StartInTray = true;
                }
                else if (a == "--baton-dir" && i + 1 < args.Length)
                {
                    opts.BatonDirOverride = Path.GetFullPath(args[++i]);
                }
                else if (a == "--port" && i + 1 < args.Length && int.TryParse(args[++i], out portVal) && portVal > 0 && portVal <= 65535)
                {
                    opts.PortOverride = portVal;
                }
                else if (a == "--host" && i + 1 < args.Length)
                {
                    opts.HostOverride = args[++i];
                }
                else if (a == "--smoke-test" && i + 1 < args.Length)
                {
                    opts.SmokeTestReportPath = Path.GetFullPath(args[++i]);
                }
            }
            return opts;
        }
    }

    internal sealed class RuntimePaths
    {
        public string AppVersion { get; set; }
        public string ExecutablePath { get; set; }
        public string ExecutableDir { get; set; }
        public string RuntimeRoot { get; set; }
        public string CliScriptPath { get; set; }
        public string NativeLoaderDir { get; set; }
        public string BatonDataDir { get; set; }
        public string LocalAppStorageDir { get; set; }
        public string WebViewUserDataDir { get; set; }
        public string NodeExePath { get; set; }
        public string NodeVersion { get; set; }
        public bool IsInstalledLayout { get; set; }
        public bool IsPortable { get { return !IsInstalledLayout; } }
    }

    internal static class RuntimeBootstrap
    {
        public static RuntimePaths Initialize(AppOptions options)
        {
            string exePath = Process.GetCurrentProcess().MainModule.FileName;
            string exeDir = Path.GetDirectoryName(exePath) ?? AppDomain.CurrentDomain.BaseDirectory;
            Version asmVer = Assembly.GetExecutingAssembly().GetName().Version;
            string version = asmVer != null ? asmVer.ToString(3) : "0.3.0";

            string envBatonDir = Environment.GetEnvironmentVariable("BATON_DIR");
            string userProfile = NativeInterop.ResolveUserProfilePath();
            string portableDataDir = Path.Combine(exeDir, "baton-data");

            string batonDir;
            if (options != null && !string.IsNullOrWhiteSpace(options.BatonDirOverride))
            {
                batonDir = Path.GetFullPath(options.BatonDirOverride);
            }
            else if (!string.IsNullOrWhiteSpace(envBatonDir))
            {
                batonDir = Path.GetFullPath(envBatonDir);
            }
            else if (Directory.Exists(portableDataDir))
            {
                batonDir = Path.GetFullPath(portableDataDir);
            }
            else
            {
                batonDir = Path.Combine(userProfile, ".baton");
            }
            Directory.CreateDirectory(batonDir);

            string localAppData = NativeInterop.ResolveLocalAppDataPath();
            string storageDir = Path.Combine(localAppData, "Baton");
            Directory.CreateDirectory(storageDir);

            string dirKey = NativeInterop.BuildSingleInstanceKey(batonDir);
            string webViewDataDir = Path.Combine(storageDir, "webview2-" + dirKey);

            string installedRuntime = Path.Combine(exeDir, "runtime");
            string devRepoRoot = Path.GetFullPath(Path.Combine(exeDir, "..", ".."));
            string runtimeRoot;
            string nativeLoaderDir;
            bool isInstalled = false;

            if (File.Exists(Path.Combine(installedRuntime, "src", "cli.js")))
            {
                runtimeRoot = installedRuntime;
                nativeLoaderDir = Path.Combine(exeDir, "native");
                if (!File.Exists(Path.Combine(nativeLoaderDir, "WebView2Loader.dll")))
                {
                    nativeLoaderDir = EnsureNativeLoaderExtracted(storageDir, version);
                }
                isInstalled = true;
            }
            else
            {
                runtimeRoot = EnsureEmbeddedPayloadExtracted(storageDir, version, devRepoRoot);
                nativeLoaderDir = EnsureNativeLoaderExtracted(storageDir, version);
            }

            if (Directory.Exists(nativeLoaderDir))
            {
                NativeInterop.SetDllDirectory(nativeLoaderDir);
            }

            string nodeExe;
            string nodeVer;
            FindNodeExecutable(exeDir, runtimeRoot, isInstalled, out nodeExe, out nodeVer);

            return new RuntimePaths
            {
                AppVersion = version,
                ExecutablePath = exePath,
                ExecutableDir = exeDir,
                RuntimeRoot = runtimeRoot,
                CliScriptPath = Path.Combine(runtimeRoot, "src", "cli.js"),
                NativeLoaderDir = nativeLoaderDir,
                BatonDataDir = batonDir,
                LocalAppStorageDir = storageDir,
                WebViewUserDataDir = webViewDataDir,
                NodeExePath = nodeExe,
                NodeVersion = nodeVer,
                IsInstalledLayout = isInstalled
            };
        }

        private static string EnsureEmbeddedPayloadExtracted(string storageDir, string version, string fallbackDevRoot)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream("BatonPayload.zip"))
            {
                if (stream == null)
                {
                    if (File.Exists(Path.Combine(fallbackDevRoot, "src", "cli.js")))
                    {
                        return fallbackDevRoot;
                    }
                    throw new FileNotFoundException("未找到内置的 Baton 运行时资源包（BatonPayload.zip）。");
                }

                string hashPrefix;
                using (var sha = SHA256.Create())
                {
                    byte[] digest = sha.ComputeHash(stream);
                    var sb = new StringBuilder(12);
                    for (int i = 0; i < 6; i++) sb.Append(digest[i].ToString("x2"));
                    hashPrefix = sb.ToString();
                }
                stream.Position = 0;

                string cacheParent = Path.Combine(storageDir, "runtime");
                Directory.CreateDirectory(cacheParent);
                string targetDir = Path.Combine(cacheParent, version + "-" + hashPrefix);
                string readyMarker = Path.Combine(targetDir, ".ready");

                if (!File.Exists(readyMarker) || !File.Exists(Path.Combine(targetDir, "src", "cli.js")))
                {
                    string tempDir = targetDir + ".tmp-" + Process.GetCurrentProcess().Id;
                    try
                    {
                        if (Directory.Exists(tempDir)) Directory.Delete(tempDir, true);
                        Directory.CreateDirectory(tempDir);
                        using (var archive = new ZipArchive(stream, ZipArchiveMode.Read, true))
                        {
                            ExtractArchiveSafely(archive, tempDir);
                        }
                        File.WriteAllText(Path.Combine(tempDir, ".ready"), DateTime.UtcNow.ToString("O"), new UTF8Encoding(false));
                        if (Directory.Exists(targetDir))
                        {
                            try { Directory.Delete(targetDir, true); } catch { }
                        }
                        if (!Directory.Exists(targetDir))
                        {
                            Directory.Move(tempDir, targetDir);
                        }
                    }
                    finally
                    {
                        if (Directory.Exists(tempDir))
                        {
                            try { Directory.Delete(tempDir, true); } catch { }
                        }
                    }
                }

                PruneOldCacheDirectories(cacheParent, targetDir);
                return targetDir;
            }
        }

        private static void ExtractArchiveSafely(ZipArchive archive, string destinationRoot)
        {
            string fullRoot = Path.GetFullPath(destinationRoot);
            if (!fullRoot.EndsWith(Path.DirectorySeparatorChar.ToString(), StringComparison.Ordinal))
            {
                fullRoot += Path.DirectorySeparatorChar;
            }

            foreach (var entry in archive.Entries)
            {
                if (string.IsNullOrEmpty(entry.FullName)) continue;
                string normalized = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                string destPath = Path.GetFullPath(Path.Combine(fullRoot, normalized));
                if (!destPath.StartsWith(fullRoot, StringComparison.OrdinalIgnoreCase))
                {
                    throw new InvalidDataException("Refusing zip-slip entry outside target root.");
                }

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

        private static void PruneOldCacheDirectories(string cacheParent, string activeDir)
        {
            try
            {
                if (!Directory.Exists(cacheParent)) return;
                var dirs = new DirectoryInfo(cacheParent).GetDirectories();
                Array.Sort(dirs, (a, b) => b.LastWriteTimeUtc.CompareTo(a.LastWriteTimeUtc));
                int kept = 0;
                foreach (var d in dirs)
                {
                    if (string.Equals(d.FullName, activeDir, StringComparison.OrdinalIgnoreCase))
                    {
                        kept++;
                        continue;
                    }
                    if (kept < 2)
                    {
                        kept++;
                        continue;
                    }
                    try { d.Delete(true); } catch { }
                }
            }
            catch
            {
            }
        }

        private static string EnsureNativeLoaderExtracted(string storageDir, string version)
        {
            string arch = NativeInterop.DetectCpuArch();
            string resName = "WebView2Loader." + arch + ".dll";
            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream(resName))
            {
                string nativeParent = Path.Combine(storageDir, "native");
                string nativeDir = Path.Combine(nativeParent, version + "-" + arch);
                Directory.CreateDirectory(nativeDir);
                string dllPath = Path.Combine(nativeDir, "WebView2Loader.dll");
                if (stream != null && !File.Exists(dllPath))
                {
                    string tmp = dllPath + ".tmp-" + Process.GetCurrentProcess().Id;
                    using (var fs = new FileStream(tmp, FileMode.Create, FileAccess.Write, FileShare.None))
                    {
                        stream.CopyTo(fs);
                    }
                    try
                    {
                        if (!File.Exists(dllPath)) File.Move(tmp, dllPath);
                        else File.Delete(tmp);
                    }
                    catch
                    {
                        try { File.Delete(tmp); } catch { }
                    }
                }
                PruneOldCacheDirectories(nativeParent, nativeDir);
                return nativeDir;
            }
        }

        private static void FindNodeExecutable(string exeDir, string runtimeRoot, bool isInstalled, out string nodeExe, out string nodeVersion)
        {
            var candidates = new List<string>
            {
                Path.Combine(runtimeRoot, "node.exe")
            };
            // Never probe exeDir\node.exe in portable mode (mitigates Downloads\node.exe binary planting)
            if (isInstalled)
            {
                candidates.Add(Path.Combine(exeDir, "node.exe"));
            }

            string progFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string localApp = NativeInterop.ResolveLocalAppDataPath();
            string userProf = NativeInterop.ResolveUserProfilePath();
            if (!string.IsNullOrEmpty(progFiles)) candidates.Add(Path.Combine(progFiles, "nodejs", "node.exe"));
            if (!string.IsNullOrEmpty(localApp))
            {
                candidates.Add(Path.Combine(localApp, "Programs", "nodejs", "node.exe"));
                candidates.Add(Path.Combine(localApp, "fnm_multishells", "node.exe"));
            }
            if (!string.IsNullOrEmpty(userProf))
            {
                candidates.Add(Path.Combine(userProf, ".volta", "bin", "node.exe"));
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            string userPath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? string.Empty;
            string machinePath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? string.Empty;
            foreach (string rawDir in (pathEnv + ";" + userPath + ";" + machinePath).Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string clean = rawDir.Trim().Trim('"');
                    // Reject relative or drive-relative PATH segments to prevent working-directory binary hijacking (REVIEW.md #2)
                    if (NativeInterop.IsFullyQualifiedPath(clean))
                    {
                        candidates.Add(Path.Combine(clean, "node.exe"));
                    }
                }
                catch { }
            }

            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string fallbackNode = null;
            string fallbackVer = null;

            foreach (string cand in candidates)
            {
                string full;
                try
                {
                    if (!NativeInterop.IsFullyQualifiedPath(cand)) continue;
                    full = Path.GetFullPath(cand);
                }
                catch { continue; }
                if (!seen.Add(full) || !File.Exists(full)) continue;

                string ver = ProbeNodeVersion(full);
                if (string.IsNullOrEmpty(ver)) continue;
                var m = Regex.Match(ver, @"^v?(\d+)\.");
                int major;
                if (m.Success && int.TryParse(m.Groups[1].Value, out major))
                {
                    if (major >= 24)
                    {
                        nodeExe = full;
                        nodeVersion = ver;
                        return;
                    }
                    if (fallbackNode == null)
                    {
                        fallbackNode = full;
                        fallbackVer = ver;
                    }
                }
            }

            nodeExe = fallbackNode;
            nodeVersion = fallbackVer;
        }

        private static string ProbeNodeVersion(string exePath)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = exePath,
                    Arguments = "--version",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true,
                    StandardOutputEncoding = Encoding.UTF8,
                    StandardErrorEncoding = Encoding.UTF8
                };
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return null;
                    var outTask = proc.StandardOutput.ReadToEndAsync();
                    var errTask = proc.StandardError.ReadToEndAsync();
                    if (!proc.WaitForExit(3000) || !Task.WaitAll(new Task[] { outTask, errTask }, 1000))
                    {
                        try { proc.Kill(); } catch { }
                        return null;
                    }
                    return proc.ExitCode == 0 ? outTask.Result.Trim() : null;
                }
            }
            catch
            {
                return null;
            }
        }
    }
}

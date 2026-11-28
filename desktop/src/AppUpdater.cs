using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Baton.Desktop
{
    internal sealed class AppUpdater : IDisposable
    {
        public const string PublicRepo = "YIOYIOIOI/baton";
        private const string LatestReleaseApiUrl = "https://api.github.com/repos/" + PublicRepo + "/releases/latest";

        private static readonly Regex SafeTagRegex = new Regex(@"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$", RegexOptions.Compiled);
        private static readonly Regex ShaLineRegex = new Regex(@"^([0-9a-fA-F]{64})\s+\*?(.+)$", RegexOptions.Compiled);

        private readonly RuntimePaths _paths;
        private readonly bool _isolatedTestMode;
        private readonly HttpClient _http;
        private readonly SemaphoreSlim _opLock = new SemaphoreSlim(1, 1);

        private string _downloadUrl;
        private string _checksumsUrl;
        private string _assetName;
        private string _releaseTag;
        private string _downloadedPath;
        private bool _disposed;

        public string State { get; private set; }
        public string LatestVersion { get; private set; }
        public int Progress { get; private set; }
        public string Error { get; private set; }
        public string ReleaseUrl { get; private set; }

        public event Action StateChanged;

        static AppUpdater()
        {
            try
            {
                ServicePointManager.SecurityProtocol |= SecurityProtocolType.Tls12 | (SecurityProtocolType)3072;
            }
            catch
            {
            }
        }

        public AppUpdater(RuntimePaths paths, AppOptions options)
        {
            _paths = paths;
            _isolatedTestMode = (options != null && !string.IsNullOrEmpty(options.SmokeTestReportPath)) ||
                string.Equals(Environment.GetEnvironmentVariable("BATON_NO_CLI_PROBES"), "1", StringComparison.Ordinal);

            State = "idle";
            var handler = new HttpClientHandler
            {
                AllowAutoRedirect = true,
                AutomaticDecompression = DecompressionMethods.GZip | DecompressionMethods.Deflate
            };
            _http = new HttpClient(handler)
            {
                Timeout = TimeSpan.FromMinutes(10)
            };
            _http.DefaultRequestHeaders.TryAddWithoutValidation("User-Agent", "BatonDesktop/" + (_paths.AppVersion ?? "0.3.0"));
            _http.DefaultRequestHeaders.TryAddWithoutValidation("Accept", "application/vnd.github+json");
        }

        public async Task<bool> CheckForUpdateAsync(bool silent = false)
        {
            if (_isolatedTestMode || _disposed) return false;
            if (!await _opLock.WaitAsync(0).ConfigureAwait(false)) return false;

            try
            {
                if (State == "downloading" || State == "installing") return false;
                if (!silent)
                {
                    SetState("checking", LatestVersion, 0, null, ReleaseUrl);
                }

                using (var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15)))
                using (var req = new HttpRequestMessage(HttpMethod.Get, LatestReleaseApiUrl))
                using (var res = await _http.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false))
                {
                    if (res.StatusCode == HttpStatusCode.NotFound)
                    {
                        SetState("upToDate", _paths.AppVersion, 0, null, "https://github.com/" + PublicRepo + "/releases");
                        return false;
                    }
                    if (!res.IsSuccessStatusCode)
                    {
                        string msg = "检查更新失败 (HTTP " + (int)res.StatusCode + ")";
                        if (!silent) SetState("error", LatestVersion, 0, msg, ReleaseUrl);
                        return false;
                    }

                    string body = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var obj = ParseJsonObject(body);
                    if (obj == null)
                    {
                        if (!silent) SetState("error", LatestVersion, 0, "GitHub Release 响应格式异常", ReleaseUrl);
                        return false;
                    }

                    string tag = GetStr(obj, "tag_name") ?? string.Empty;
                    string htmlUrl = GetStr(obj, "html_url") ?? ("https://github.com/" + PublicRepo + "/releases");
                    string latestVer = NormalizeVersion(tag);
                    if (string.IsNullOrEmpty(latestVer))
                    {
                        if (!silent) SetState("upToDate", _paths.AppVersion, 0, null, htmlUrl);
                        return false;
                    }

                    if (CompareSemver(latestVer, _paths.AppVersion) <= 0)
                    {
                        _downloadUrl = null;
                        _checksumsUrl = null;
                        _assetName = null;
                        _releaseTag = tag;
                        SetState("upToDate", latestVer, 0, null, htmlUrl);
                        return false;
                    }

                    string wantAsset = _paths.IsPortable ? "Baton-Portable.exe" : "Baton-Setup.exe";
                    string foundAssetUrl = null;
                    string foundChecksumsUrl = null;

                    object assetsObj;
                    if (obj.TryGetValue("assets", out assetsObj) && assetsObj is IEnumerable)
                    {
                        foreach (object item in (IEnumerable)assetsObj)
                        {
                            var a = item as IDictionary<string, object>;
                            if (a == null) continue;
                            string name = GetStr(a, "name");
                            string url = GetStr(a, "browser_download_url");
                            if (string.Equals(name, wantAsset, StringComparison.OrdinalIgnoreCase) && IsTrustedGitHubHttpsUrl(url))
                            {
                                foundAssetUrl = url;
                            }
                            else if (string.Equals(name, "SHA256SUMS.txt", StringComparison.OrdinalIgnoreCase) && IsTrustedGitHubHttpsUrl(url))
                            {
                                foundChecksumsUrl = url;
                            }
                        }
                    }

                    _releaseTag = SafeTagRegex.IsMatch(tag) && !tag.Contains("..") ? tag : ("v" + latestVer);
                    _assetName = wantAsset;
                    _downloadUrl = foundAssetUrl;
                    _checksumsUrl = foundChecksumsUrl;

                    if (string.IsNullOrEmpty(foundAssetUrl))
                    {
                        string msg = "发现新版本 v" + latestVer + "，但当前 Release 尚未附带 " + wantAsset + "。";
                        SetState("error", latestVer, 0, msg, htmlUrl);
                        return false;
                    }
                    if (string.IsNullOrEmpty(foundChecksumsUrl))
                    {
                        string msg = "发现新版本 v" + latestVer + "，但当前 Release 缺少 SHA256SUMS.txt 校验文件，已拒绝自动安装。";
                        SetState("error", latestVer, 0, msg, htmlUrl);
                        return false;
                    }

                    string cachedFile = GetCachedAssetPath(_releaseTag, wantAsset);
                    if (!string.IsNullOrEmpty(cachedFile) && File.Exists(cachedFile) && new FileInfo(cachedFile).Length > 100 * 1024)
                    {
                        _downloadedPath = cachedFile;
                        SetState("available", latestVer, 0, null, htmlUrl);
                        return true;
                    }

                    _downloadedPath = null;
                    SetState("available", latestVer, 0, null, htmlUrl);
                    return true;
                }
            }
            catch (Exception ex)
            {
                if (!silent)
                {
                    SetState("error", LatestVersion, 0, "检查更新失败：" + ex.Message, ReleaseUrl);
                }
                return false;
            }
            finally
            {
                try { if (!_disposed) _opLock.Release(); } catch { }
            }
        }

        public async Task StartDownloadAndInstallAsync(Func<Task> exitHostAsync)
        {
            if (_isolatedTestMode || _disposed) return;

            if (string.IsNullOrEmpty(_downloadUrl) || string.IsNullOrEmpty(_assetName))
            {
                bool found = await CheckForUpdateAsync(false).ConfigureAwait(false);
                if (!found || string.IsNullOrEmpty(_downloadUrl)) return;
            }

            if (!await _opLock.WaitAsync(0).ConfigureAwait(false)) return;
            bool lockHeld = true;
            bool shouldExit = false;
            try
            {
                if (State == "downloading" || State == "installing") return;
                if (!IsTrustedGitHubHttpsUrl(_downloadUrl) || !IsTrustedGitHubHttpsUrl(_checksumsUrl))
                {
                    SetState("error", LatestVersion, 0, "更新包或校验文件下载地址不受信任，已中止。", ReleaseUrl);
                    return;
                }

                SetState("downloading", LatestVersion, 1, null, ReleaseUrl);

                string expectedSha = await FetchExpectedSha256Async(_checksumsUrl, _assetName).ConfigureAwait(false);
                if (string.IsNullOrEmpty(expectedSha))
                {
                    SetState("error", LatestVersion, 0, "无法获取或解析 SHA256SUMS.txt 校验值，已拒绝安装未校验的更新包。", ReleaseUrl);
                    return;
                }

                string targetFile = GetCachedAssetPath(_releaseTag, _assetName);
                string targetDir = Path.GetDirectoryName(targetFile);
                if (!string.IsNullOrEmpty(targetDir)) Directory.CreateDirectory(targetDir);

                bool needDownload = true;
                if (File.Exists(targetFile) && IsValidPeExecutable(targetFile))
                {
                    if (string.Equals(ComputeSha256Hex(targetFile), expectedSha, StringComparison.OrdinalIgnoreCase))
                    {
                        needDownload = false;
                        SetState("downloading", LatestVersion, 95, null, ReleaseUrl);
                    }
                    else
                    {
                        try { File.Delete(targetFile); } catch { }
                    }
                }

                if (needDownload)
                {
                    string partFile = targetFile + ".part-" + Process.GetCurrentProcess().Id;
                    try
                    {
                        using (var req = new HttpRequestMessage(HttpMethod.Get, _downloadUrl))
                        using (var res = await _http.SendAsync(req, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false))
                        {
                            if (!res.IsSuccessStatusCode)
                            {
                                throw new InvalidOperationException("下载更新包失败 (HTTP " + (int)res.StatusCode + ")");
                            }
                            if (res.RequestMessage != null && res.RequestMessage.RequestUri != null &&
                                !IsTrustedGitHubHttpsUrl(res.RequestMessage.RequestUri.AbsoluteUri))
                            {
                                throw new InvalidOperationException("更新包重定向到非受信域名，已中止。");
                            }

                            long total = res.Content.Headers.ContentLength ?? -1;
                            long readTotal = 0;
                            int lastReportedPct = 1;

                            using (var netStream = await res.Content.ReadAsStreamAsync().ConfigureAwait(false))
                            using (var fs = new FileStream(partFile, FileMode.Create, FileAccess.Write, FileShare.None, 65536, true))
                            {
                                byte[] buf = new byte[65536];
                                int n;
                                while ((n = await netStream.ReadAsync(buf, 0, buf.Length).ConfigureAwait(false)) > 0)
                                {
                                    await fs.WriteAsync(buf, 0, n).ConfigureAwait(false);
                                    readTotal += n;
                                    if (total > 0)
                                    {
                                        int pct = (int)Math.Min(95, Math.Max(2, (readTotal * 95L) / total));
                                        if (pct >= lastReportedPct + 4 || pct == 95)
                                        {
                                            lastReportedPct = pct;
                                            SetState("downloading", LatestVersion, pct, null, ReleaseUrl);
                                        }
                                    }
                                }
                            }
                        }

                        if (!IsValidPeExecutable(partFile))
                        {
                            throw new InvalidOperationException("下载的更新文件不是有效的 Windows 可执行程序。");
                        }

                        string actualSha = ComputeSha256Hex(partFile);
                        if (!string.Equals(actualSha, expectedSha, StringComparison.OrdinalIgnoreCase))
                        {
                            throw new InvalidOperationException("更新包 SHA-256 校验未通过，已拒绝安装。");
                        }

                        if (File.Exists(targetFile))
                        {
                            try { File.Replace(partFile, targetFile, null, true); }
                            catch { File.Copy(partFile, targetFile, true); File.Delete(partFile); }
                        }
                        else
                        {
                            File.Move(partFile, targetFile);
                        }
                    }
                    finally
                    {
                        try { if (File.Exists(partFile)) File.Delete(partFile); } catch { }
                    }
                }

                _downloadedPath = targetFile;
                SetState("installing", LatestVersion, 100, null, ReleaseUrl);

                LaunchInstallAndRestart(targetFile);
                shouldExit = true;
            }
            catch (Exception ex)
            {
                SetState("error", LatestVersion, 0, "自动更新失败：" + ex.Message, ReleaseUrl);
            }
            finally
            {
                if (lockHeld)
                {
                    lockHeld = false;
                    try { if (!_disposed) _opLock.Release(); } catch { }
                }
            }

            if (shouldExit && exitHostAsync != null)
            {
                await exitHostAsync().ConfigureAwait(false);
            }
        }

        private void LaunchInstallAndRestart(string downloadedExe)
        {
            int currentPid = Process.GetCurrentProcess().Id;
            if (!_paths.IsPortable)
            {
                string installDir = _paths.ExecutableDir ?? Path.GetDirectoryName(Process.GetCurrentProcess().MainModule.FileName);
                string args = "--silent --preserve-autostart --wait-pid " + currentPid +
                    " --install-dir " + NativeInterop.QuoteCommandLineArg(installDir);
                var psi = new ProcessStartInfo
                {
                    FileName = downloadedExe,
                    Arguments = args,
                    WorkingDirectory = Path.GetDirectoryName(downloadedExe) ?? Path.GetTempPath(),
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                Process.Start(psi);
                return;
            }

            // Portable self-replace helper: passes all file paths strictly via environment variables (no command-string injection).
            string currentExe = _paths.ExecutablePath ?? Process.GetCurrentProcess().MainModule.FileName;
            string pwshPath = FindPowerShell7();
            if (!string.IsNullOrEmpty(pwshPath))
            {
                string script =
                    "$ErrorActionPreference = 'SilentlyContinue'; " +
                    "$p = [int]$env:_BATON_UPD_PID; " +
                    "if ($p -gt 4) { Wait-Process -Id $p -Timeout 15 }; " +
                    "$ok = $false; " +
                    "for ($i = 0; $i -lt 20; $i++) { " +
                    "  try { Copy-Item -LiteralPath $env:_BATON_UPD_SRC -Destination $env:_BATON_UPD_DST -Force -ErrorAction Stop; $ok = $true; break } catch { Start-Sleep -Milliseconds 300 } " +
                    "}; " +
                    "if ($ok) { Start-Process -FilePath $env:_BATON_UPD_DST -WorkingDirectory (Split-Path -Parent $env:_BATON_UPD_DST) }";
                var psi = new ProcessStartInfo
                {
                    FileName = pwshPath,
                    Arguments = "-NoProfile -NonInteractive -WindowStyle Hidden -Command " + NativeInterop.QuoteCommandLineArg(script),
                    WorkingDirectory = Path.GetTempPath(),
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["_BATON_UPD_PID"] = currentPid.ToString();
                psi.EnvironmentVariables["_BATON_UPD_SRC"] = downloadedExe;
                psi.EnvironmentVariables["_BATON_UPD_DST"] = currentExe;
                Process.Start(psi);
            }
            else
            {
                string cmdExe = Path.Combine(Environment.SystemDirectory, "cmd.exe");
                var psi = new ProcessStartInfo
                {
                    FileName = cmdExe,
                    Arguments = "/d /c for /L %i in (1,1,30) do (copy /y \"%_BATON_UPD_SRC%\" \"%_BATON_UPD_DST%\" > nul 2>&1 && (start \"\" \"%_BATON_UPD_DST%\" & exit /b 0) || ping 127.0.0.1 -n 2 > nul)",
                    WorkingDirectory = Path.GetTempPath(),
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                psi.EnvironmentVariables["_BATON_UPD_SRC"] = downloadedExe;
                psi.EnvironmentVariables["_BATON_UPD_DST"] = currentExe;
                Process.Start(psi);
            }
        }

        private async Task<string> FetchExpectedSha256Async(string checksumsUrl, string assetName)
        {
            using (var cts = new CancellationTokenSource(TimeSpan.FromSeconds(15)))
            using (var req = new HttpRequestMessage(HttpMethod.Get, checksumsUrl))
            using (var res = await _http.SendAsync(req, HttpCompletionOption.ResponseContentRead, cts.Token).ConfigureAwait(false))
            {
                if (!res.IsSuccessStatusCode) return null;
                if (res.RequestMessage != null && res.RequestMessage.RequestUri != null &&
                    !IsTrustedGitHubHttpsUrl(res.RequestMessage.RequestUri.AbsoluteUri))
                {
                    throw new InvalidOperationException("校验文件重定向到非受信域名，已中止。");
                }
                string text = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                foreach (string rawLine in text.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    var m = ShaLineRegex.Match(rawLine.Trim());
                    if (!m.Success) continue;
                    string hex = m.Groups[1].Value;
                    string name = m.Groups[2].Value.Trim();
                    if (string.Equals(name, assetName, StringComparison.OrdinalIgnoreCase))
                    {
                        return hex.ToLowerInvariant();
                    }
                }
            }
            return null;
        }

        private string GetCachedAssetPath(string tag, string assetName)
        {
            string safeTag = !string.IsNullOrEmpty(tag) && SafeTagRegex.IsMatch(tag) && !tag.Contains("..") ? tag : "latest";
            return Path.Combine(_paths.LocalAppStorageDir, "updates", safeTag, assetName);
        }

        private static bool IsValidPeExecutable(string path)
        {
            try
            {
                var fi = new FileInfo(path);
                if (!fi.Exists || fi.Length < 100 * 1024) return false;
                using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read))
                {
                    int b0 = fs.ReadByte();
                    int b1 = fs.ReadByte();
                    return b0 == 0x4D && b1 == 0x5A; // 'M','Z'
                }
            }
            catch
            {
                return false;
            }
        }

        private static string ComputeSha256Hex(string filePath)
        {
            using (var sha = SHA256.Create())
            using (var fs = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                byte[] digest = sha.ComputeHash(fs);
                var sb = new StringBuilder(digest.Length * 2);
                for (int i = 0; i < digest.Length; i++) sb.Append(digest[i].ToString("x2"));
                return sb.ToString();
            }
        }

        public static bool IsTrustedGitHubHttpsUrl(string url)
        {
            Uri uri;
            if (string.IsNullOrWhiteSpace(url) || !Uri.TryCreate(url, UriKind.Absolute, out uri)) return false;
            if (!string.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) return false;
            string host = (uri.DnsSafeHost ?? string.Empty).ToLowerInvariant();
            return host == "github.com" ||
                   host == "api.github.com" ||
                   host == "githubusercontent.com" ||
                   host.EndsWith(".githubusercontent.com", StringComparison.Ordinal);
        }

        public static string NormalizeVersion(string raw)
        {
            if (string.IsNullOrWhiteSpace(raw)) return string.Empty;
            string s = raw.Trim();
            if (s.StartsWith("v", StringComparison.OrdinalIgnoreCase)) s = s.Substring(1);
            return s.Trim();
        }

        public static int CompareSemver(string a, string b)
        {
            string na = NormalizeVersion(a);
            string nb = NormalizeVersion(b);
            string[] pa = na.Split(new[] { '-' }, 2);
            string[] pb = nb.Split(new[] { '-' }, 2);

            int[] va = ParseCoreVersion(pa[0]);
            int[] vb = ParseCoreVersion(pb[0]);
            for (int i = 0; i < 3; i++)
            {
                if (va[i] != vb[i]) return va[i] > vb[i] ? 1 : -1;
            }

            bool aPre = pa.Length > 1 && !string.IsNullOrEmpty(pa[1]);
            bool bPre = pb.Length > 1 && !string.IsNullOrEmpty(pb[1]);
            if (aPre == bPre) return aPre ? string.CompareOrdinal(pa[1], pb[1]) : 0;
            return aPre ? -1 : 1;
        }

        private static int[] ParseCoreVersion(string s)
        {
            var res = new int[3];
            if (string.IsNullOrWhiteSpace(s)) return res;
            string[] parts = s.Split('.');
            for (int i = 0; i < 3 && i < parts.Length; i++)
            {
                int n;
                if (int.TryParse(parts[i], out n) && n >= 0) res[i] = n;
            }
            return res;
        }

        private static string FindPowerShell7()
        {
            try
            {
                string pf = Environment.GetEnvironmentVariable("ProgramW6432");
                if (string.IsNullOrWhiteSpace(pf)) pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                if (!string.IsNullOrWhiteSpace(pf))
                {
                    string candidate = Path.Combine(pf, "PowerShell", "7", "pwsh.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
                foreach (string seg in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    string clean = seg.Trim().Trim('"');
                    if (!NativeInterop.IsFullyQualifiedPath(clean)) continue;
                    string candidate = Path.Combine(clean, "pwsh.exe");
                    if (File.Exists(candidate)) return candidate;
                }
            }
            catch
            {
            }
            return null;
        }

        private void SetState(string state, string version, int progress, string error, string releaseUrl)
        {
            State = state;
            LatestVersion = version;
            Progress = progress;
            Error = error;
            ReleaseUrl = releaseUrl;
            var handler = StateChanged;
            if (handler != null) handler();
        }

        private static IDictionary<string, object> ParseJsonObject(string json)
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            try
            {
                var ser = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };
                return ser.DeserializeObject(json) as IDictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        private static string GetStr(IDictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? v.ToString() : null;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            _opLock.Dispose();
            _http.Dispose();
        }
    }
}

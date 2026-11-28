using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Net;
using System.Net.Http;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Baton.Desktop
{
    internal enum DaemonState
    {
        Stopped,
        Starting,
        RunningOwned,
        RunningAttached,
        Error
    }

    internal sealed class DaemonConfigInfo
    {
        public string Host { get; set; }
        public int Port { get; set; }
        public bool AllowSend { get; set; }
        public string PublicUrl { get; set; }
        public string ShutdownPolicy { get; set; }

        public DaemonConfigInfo()
        {
            Host = "127.0.0.1";
            Port = 3002;
            AllowSend = true;
            ShutdownPolicy = "kill";
        }
    }

    internal sealed class PairQrInfo
    {
        public string Code { get; set; }
        public string ForPrincipal { get; set; }
        public string Url { get; set; }
        public string Svg { get; set; }
        public int ExpiresInSec { get; set; }
        public string LanIp { get; set; }
        public string TailscaleIp { get; set; }
        public string PublicUrl { get; set; }

        public PairQrInfo()
        {
            ExpiresInSec = 600;
        }
    }

    internal sealed class ConnectedDeviceInfo
    {
        public string Id { get; set; }
        public string PrincipalId { get; set; }
        public string UserAgent { get; set; }
        public bool Current { get; set; }
        public long LastSeenMs { get; set; }
        public long CreatedAtMs { get; set; }
    }

    internal sealed class DoctorCheckItem
    {
        public string Id { get; set; }
        public string Status { get; set; }
        public string Detail { get; set; }
        public string Fix { get; set; }
    }

    internal sealed class DoctorReportInfo
    {
        public bool Ok { get; set; }
        public string Version { get; set; }
        public List<DoctorCheckItem> Checks { get; set; }

        public DoctorReportInfo()
        {
            Checks = new List<DoctorCheckItem>();
        }
    }

    internal sealed class DaemonSupervisor : IDisposable
    {
        private const int MaxLogLines = 1500;
        private const long MaxDaemonLogBytes = 5 * 1024 * 1024; // 5 MB bounded rotation
        private static readonly Regex AgentEnvFamily = new Regex(
            @"^(ANTHROPIC_|CLAUDE|_CLAUDE_CODE_|CODEX_|OPENAI_|ANTIGRAVITY_|AGY_)",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex QuickTunnelUrlRegex = new Regex(
            @"https://[a-z0-9-]+\.trycloudflare\.com\b",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);
        private static readonly Regex ExactQuickTunnelUrlRegex = new Regex(
            @"^https://[a-z0-9-]+\.trycloudflare\.com/?$",
            RegexOptions.IgnoreCase | RegexOptions.Compiled);

        private readonly RuntimePaths _paths;
        private readonly AppOptions _options;
        private readonly HttpClient _http;
        private readonly SemaphoreSlim _lifecycleLock = new SemaphoreSlim(1, 1);
        private readonly Win32JobObject _killOnCloseJob = new Win32JobObject();
        private readonly object _sync = new object();
        private readonly object _logFileSync = new object();
        private readonly Queue<string> _logs = new Queue<string>(MaxLogLines + 16);

        private Process _daemonProcess;
        private Process _tunnelProcess;
        private int? _ownedTunnelPid;
        private int? _externalTunnelPid;
        private CancellationTokenSource _supervisionCts;
        private bool _disposed;
        private bool _manualStopRequested;
        private int _fastCrashCount;
        private string _cachedDesktopBearer;
        private string _shutdownPolicy = "kill";
        private volatile bool _lastExitWasLockContention;
        private string _lastChildErrorLine;

        public DaemonState State { get; private set; }
        public string LastError { get; private set; }
        public int ActivePort { get; private set; }
        public string ActiveHost { get; private set; }
        public bool IsVerifiedLocalEndpoint { get; private set; }
        public int? DaemonPid { get { return GetSafePid(_daemonProcess) ?? EffectiveDaemonPid; } }
        public int? EffectiveDaemonPid { get; private set; }
        public string DaemonSource { get; private set; }
        public bool TaskSchedulerInstalled { get; private set; }
        public bool TunnelActive { get; private set; }
        public string TunnelUrl { get; private set; }
        public string TunnelError { get; private set; }
        public string QuickTunnelSource { get; private set; }
        public string ConfiguredPublicUrl { get; private set; }
        public string NamedTunnelName { get; private set; }
        public bool NamedTunnelActive { get; private set; }
        public string EffectivePublicUrl
        {
            get
            {
                if (TunnelActive && !string.IsNullOrEmpty(TunnelUrl)) return TunnelUrl;
                if (!string.IsNullOrEmpty(ConfiguredPublicUrl)) return ConfiguredPublicUrl;
                return null;
            }
        }
        public string LanIp { get; private set; }
        public string TailscaleIp { get; private set; }
        public bool AllowSend { get; private set; }
        public string ServerVersion { get; private set; }

        private string _connectHost = "127.0.0.1";

        public event Action StateChanged;

        public string BaseLoopbackUrl
        {
            get
            {
                string h = _connectHost;
                if (h.Contains(":") && !h.StartsWith("[", StringComparison.Ordinal))
                    h = "[" + h + "]";
                return "http://" + h + ":" + ActivePort;
            }
        }

        public DaemonSupervisor(RuntimePaths paths, AppOptions options)
        {
            State = DaemonState.Stopped;
            DaemonSource = "stopped";
            ActivePort = 3002;
            ActiveHost = "127.0.0.1";
            AllowSend = true;
            IsVerifiedLocalEndpoint = true;

            _paths = paths;
            _options = options ?? new AppOptions();
            var handler = new HttpClientHandler
            {
                UseCookies = false,
                UseProxy = false
            };
            _http = new HttpClient(handler)
            {
                Timeout = TimeSpan.FromSeconds(5)
            };
            ReloadEndpointFromConfig();
            DetectNetworkInterfaces();
            RefreshSharedTunnelState();
            if (!IsIsolatedTestMode())
            {
                Task.Run(() =>
                {
                    DetectCloudflareNamedTunnel();
                    DetectTaskSchedulerInstalled();
                });
            }
        }

        public void ReloadEndpointFromConfig()
        {
            var cfg = ReadConfig();
            ConfiguredPublicUrl = string.IsNullOrWhiteSpace(cfg.PublicUrl) ? null : cfg.PublicUrl.Trim().TrimEnd('/');
            string envShutdown = Environment.GetEnvironmentVariable("BATON_SHUTDOWN_POLICY");
            string rawShutdown = !string.IsNullOrWhiteSpace(envShutdown) ? envShutdown.Trim() : cfg.ShutdownPolicy;
            _shutdownPolicy = string.Equals(rawShutdown, "detach", StringComparison.OrdinalIgnoreCase) ? "detach" : "kill";

            // Precedence: CLI flags > BATON_* env vars > config.json > defaults (matching src/config.js)
            string envHost = Environment.GetEnvironmentVariable("BATON_HOST");
            string envPort = Environment.GetEnvironmentVariable("BATON_PORT");
            string envAllowSend = Environment.GetEnvironmentVariable("BATON_ALLOW_SEND");

            string rawHost = !string.IsNullOrWhiteSpace(_options.HostOverride)
                ? _options.HostOverride
                : (!string.IsNullOrWhiteSpace(envHost) ? envHost : cfg.Host);

            int resolvedPort = cfg.Port;
            int parsedEnvPort;
            if (!string.IsNullOrWhiteSpace(envPort) && int.TryParse(envPort.Trim(), out parsedEnvPort) && parsedEnvPort >= 1 && parsedEnvPort <= 65535)
            {
                resolvedPort = parsedEnvPort;
            }
            if (_options.PortOverride.HasValue)
            {
                resolvedPort = _options.PortOverride.Value;
            }

            bool resolvedAllowSend = cfg.AllowSend;
            if (!string.IsNullOrWhiteSpace(envAllowSend))
            {
                string norm = envAllowSend.Trim().ToLowerInvariant();
                if (norm == "0" || norm == "false" || norm == "no") resolvedAllowSend = false;
                else if (norm == "1" || norm == "true" || norm == "yes") resolvedAllowSend = true;
            }

            ActivePort = resolvedPort;
            AllowSend = resolvedAllowSend;
            ResolveLocalConnectHost(rawHost);
        }

        private void ResolveLocalConnectHost(string rawHost)
        {
            string trimmed = (rawHost ?? "127.0.0.1").Trim();
            if (!IsValidHostToken(trimmed))
            {
                ActiveHost = "127.0.0.1";
                _connectHost = "127.0.0.1";
                IsVerifiedLocalEndpoint = false;
                return;
            }

            ActiveHost = trimmed;
            string unbracketed = trimmed.Trim('[', ']');
            if (string.IsNullOrEmpty(unbracketed) ||
                unbracketed == "0.0.0.0" ||
                unbracketed == "127.0.0.1" ||
                string.Equals(unbracketed, "localhost", StringComparison.OrdinalIgnoreCase))
            {
                _connectHost = "127.0.0.1";
                IsVerifiedLocalEndpoint = true;
                return;
            }

            if (unbracketed == "::" || unbracketed == "::1")
            {
                _connectHost = unbracketed == "::" ? "127.0.0.1" : "[::1]";
                IsVerifiedLocalEndpoint = true;
                return;
            }

            IPAddress targetIp;
            if (IPAddress.TryParse(unbracketed, out targetIp))
            {
                if (IPAddress.IsLoopback(targetIp))
                {
                    _connectHost = targetIp.AddressFamily == AddressFamily.InterNetworkV6 ? "[" + targetIp + "]" : targetIp.ToString();
                    IsVerifiedLocalEndpoint = true;
                    return;
                }

                if (IsLocalInterfaceAddress(targetIp))
                {
                    _connectHost = targetIp.AddressFamily == AddressFamily.InterNetworkV6 ? "[" + targetIp + "]" : targetIp.ToString();
                    IsVerifiedLocalEndpoint = true;
                    return;
                }
            }

            // Unrecognized/non-local IP or external hostname: never transmit local master token over HTTP!
            _connectHost = "127.0.0.1";
            IsVerifiedLocalEndpoint = false;
        }

        private static bool IsValidHostToken(string host)
        {
            if (string.IsNullOrEmpty(host) || host.Length > 255) return false;
            if (host[0] == '-') return false;
            for (int i = 0; i < host.Length; i++)
            {
                char ch = host[i];
                if (char.IsWhiteSpace(ch) || char.IsControl(ch) ||
                    ch == '/' || ch == '\\' || ch == '?' || ch == '#' || ch == '@' || ch == '"')
                {
                    return false;
                }
            }
            return true;
        }

        private static bool IsLocalInterfaceAddress(IPAddress target)
        {
            try
            {
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    foreach (var ua in nic.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.Equals(target)) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        public void DetectNetworkInterfaces()
        {
            string lan = null;
            string tailscale = null;
            try
            {
                foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
                {
                    if (nic.OperationalStatus != OperationalStatus.Up) continue;
                    if (nic.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
                    foreach (var ua in nic.GetIPProperties().UnicastAddresses)
                    {
                        if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                        byte[] b = ua.Address.GetAddressBytes();
                        if (b[0] == 127) continue;
                        if (b[0] == 100 && b[1] >= 64 && b[1] <= 127)
                        {
                            if (tailscale == null) tailscale = ua.Address.ToString();
                        }
                        else if (b[0] == 10 || (b[0] == 172 && b[1] >= 16 && b[1] <= 31) || (b[0] == 192 && b[1] == 168))
                        {
                            if (lan == null) lan = ua.Address.ToString();
                        }
                    }
                }
            }
            catch { }
            LanIp = lan;
            TailscaleIp = tailscale;
        }

        private void AppendLog(string line)
        {
            if (line == null) return;
            string stamped = "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + line;
            lock (_sync)
            {
                while (_logs.Count >= MaxLogLines) _logs.Dequeue();
                _logs.Enqueue(stamped);
            }
        }

        public string GetLogsSnapshot()
        {
            var sb = new StringBuilder();
            lock (_sync)
            {
                foreach (string line in _logs) sb.AppendLine(line);
            }
            if (sb.Length == 0)
            {
                string logFile = Path.Combine(_paths.BatonDataDir, "daemon.out.log");
                if (File.Exists(logFile))
                {
                    try
                    {
                        using (var fs = new FileStream(logFile, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                        {
                            long start = Math.Max(0, fs.Length - 65536);
                            fs.Seek(start, SeekOrigin.Begin);
                            using (var sr = new StreamReader(fs, Encoding.UTF8))
                            {
                                if (start > 0) sr.ReadLine();
                                return sr.ReadToEnd();
                            }
                        }
                    }
                    catch { }
                }
            }
            return sb.ToString();
        }

        public async Task<bool> ProbeBatonHealthAsync()
        {
            if (!IsVerifiedLocalEndpoint) return false;
            try
            {
                string token = ReadLocalToken();
                bool ok = await SendHealthProbeOnceAsync(token).ConfigureAwait(false);
                if (ok && string.IsNullOrEmpty(ServerVersion) && string.IsNullOrEmpty(token))
                {
                    string freshToken = ReadLocalToken();
                    if (!string.IsNullOrEmpty(freshToken))
                    {
                        await SendHealthProbeOnceAsync(freshToken).ConfigureAwait(false);
                    }
                }
                return ok;
            }
            catch
            {
                return false;
            }
        }

        private async Task<bool> SendHealthProbeOnceAsync(string token)
        {
            using (var req = new HttpRequestMessage(HttpMethod.Get, BaseLoopbackUrl + "/api/v1/health"))
            {
                if (!string.IsNullOrEmpty(token))
                {
                    req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
                }
                using (var res = await _http.SendAsync(req).ConfigureAwait(false))
                {
                    IEnumerable<string> vals;
                    bool hasMark = res.Headers.TryGetValues("X-Baton", out vals) && string.Join(",", vals).Contains("1");
                    if (!hasMark) return false;

                    if (res.IsSuccessStatusCode)
                    {
                        string json = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                        var dict = ParseJsonObject(json);
                        if (dict != null)
                        {
                            object v;
                            if (dict.TryGetValue("version", out v) && v != null) ServerVersion = v.ToString();
                            object a;
                            if (dict.TryGetValue("allowSend", out a) && a is bool) AllowSend = (bool)a;
                        }
                    }
                    return true;
                }
            }
        }

        public async Task RefreshStatusAsync()
        {
            DetectNetworkInterfaces();
            ReloadEndpointFromConfig();
            RefreshSharedTunnelState();
            if (!IsIsolatedTestMode())
            {
                DetectCloudflareNamedTunnel();
                DetectTaskSchedulerInstalled();
            }
            bool healthy = await ProbeBatonHealthAsync().ConfigureAwait(false);
            if (healthy)
            {
                bool ownedAlive = IsProcessRunning(_daemonProcess);
                UpdateDaemonSource(ownedAlive ? DaemonState.RunningOwned : DaemonState.RunningAttached);
                SetState(ownedAlive ? DaemonState.RunningOwned : DaemonState.RunningAttached, null);
            }
            else if (State == DaemonState.RunningAttached || (State == DaemonState.RunningOwned && !IsProcessRunning(_daemonProcess)))
            {
                UpdateDaemonSource(DaemonState.Stopped);
                SetState(DaemonState.Stopped, LastError);
            }
        }

        public void RefreshLocalControllerSnapshot()
        {
            DetectNetworkInterfaces();
            ReloadEndpointFromConfig();
            RefreshSharedTunnelState();
            if (!IsIsolatedTestMode())
            {
                DetectCloudflareNamedTunnel();
                DetectTaskSchedulerInstalled();
            }
            UpdateDaemonSource(State);
        }

        public async Task<bool> StartDaemonAsync()
        {
            await _lifecycleLock.WaitAsync().ConfigureAwait(false);
            try
            {
                return await StartDaemonCoreAsync().ConfigureAwait(false);
            }
            finally
            {
                _lifecycleLock.Release();
            }
        }

        private async Task<bool> StartDaemonCoreAsync()
        {
            ReloadEndpointFromConfig();
            RefreshSharedTunnelState();
            if (!IsIsolatedTestMode())
            {
                DetectCloudflareNamedTunnel();
                DetectTaskSchedulerInstalled();
            }

            if (!IsVerifiedLocalEndpoint)
            {
                string msg = "配置的监听地址 (" + ActiveHost + ") 不属于当前主机网卡，已拒绝连接以保护本机令牌安全。请在控制台中改为 127.0.0.1 或 0.0.0.0。";
                UpdateDaemonSource(DaemonState.Error);
                SetState(DaemonState.Error, msg);
                AppendLog("安全拦截: " + msg);
                return false;
            }

            if (await ProbeBatonHealthAsync().ConfigureAwait(false))
            {
                var st = IsProcessRunning(_daemonProcess) ? DaemonState.RunningOwned : DaemonState.RunningAttached;
                UpdateDaemonSource(st);
                SetState(st, null);
                AppendLog("检测到端口 " + ActivePort + " 已有活跃的 Baton 守护进程，已直接连接。");
                return true;
            }

            // If an external Baton daemon or Task Scheduler wrapper is currently starting/running on this BATON_DIR,
            // wait briefly for it to answer /api/v1/health instead of spawning a competing instance that fights the lock.
            if (HasActiveExternalDaemonHint())
            {
                AppendLog("检测到本地已有 Baton 服务实例正在运行或启动中，等待就绪后自动接入...");
                var attachDeadline = DateTime.UtcNow.AddSeconds(5);
                while (DateTime.UtcNow < attachDeadline)
                {
                    await Task.Delay(250).ConfigureAwait(false);
                    if (await ProbeBatonHealthAsync().ConfigureAwait(false))
                    {
                        UpdateDaemonSource(DaemonState.RunningAttached);
                        SetState(DaemonState.RunningAttached, null);
                        AppendLog("已成功接入现有本地 Baton 守护进程 (" + BaseLoopbackUrl + ")");
                        return true;
                    }
                }
            }

            if (string.IsNullOrEmpty(_paths.NodeExePath) || !IsNode24OrNewer(_paths.NodeVersion))
            {
                string msg = string.IsNullOrEmpty(_paths.NodeExePath)
                    ? "未找到 Node.js（需要 >= 24.0.0）。请先安装 Node.js 24 LTS 后点击启动。"
                    : "当前 Node.js 版本过低（" + _paths.NodeVersion + "），Baton 需要 Node.js >= 24.0.0。";
                UpdateDaemonSource(DaemonState.Error);
                SetState(DaemonState.Error, msg);
                AppendLog("启动失败: " + msg);
                return false;
            }

            if (!File.Exists(_paths.CliScriptPath))
            {
                string msg = "找不到 Baton 入口脚本: " + _paths.CliScriptPath;
                UpdateDaemonSource(DaemonState.Error);
                SetState(DaemonState.Error, msg);
                AppendLog("启动失败: " + msg);
                return false;
            }

            if (IsProcessRunning(_daemonProcess))
            {
                await StopDaemonCoreAsync(false).ConfigureAwait(false);
            }

            _manualStopRequested = false;
            _fastCrashCount = 0;
            _lastExitWasLockContention = false;
            _lastChildErrorLine = null;
            if (_supervisionCts != null) _supervisionCts.Cancel();
            _supervisionCts = new CancellationTokenSource();

            SetState(DaemonState.Starting, null);
            RotateDaemonLogFile(force: false);
            Task bgLoop = SuperviseDaemonLoopAsync(_supervisionCts.Token);

            var deadline = DateTime.UtcNow.AddSeconds(25);
            while (DateTime.UtcNow < deadline)
            {
                if (State == DaemonState.RunningAttached)
                {
                    UpdateDaemonSource(DaemonState.RunningAttached);
                    return true;
                }
                if (await ProbeBatonHealthAsync().ConfigureAwait(false))
                {
                    var st = IsProcessRunning(_daemonProcess) ? DaemonState.RunningOwned : DaemonState.RunningAttached;
                    UpdateDaemonSource(st);
                    SetState(st, null);
                    AppendLog("Baton 守护进程已就绪 (" + BaseLoopbackUrl + ")");
                    return true;
                }
                if (State == DaemonState.Error) return false;
                await Task.Delay(150).ConfigureAwait(false);
            }

            if (await ProbeBatonHealthAsync().ConfigureAwait(false))
            {
                var st = IsProcessRunning(_daemonProcess) ? DaemonState.RunningOwned : DaemonState.RunningAttached;
                UpdateDaemonSource(st);
                SetState(st, null);
                return true;
            }

            string detail = !string.IsNullOrWhiteSpace(_lastChildErrorLine)
                ? ("守护进程未能就绪：" + _lastChildErrorLine)
                : "等待守护进程健康检查超时，请点击下方按钮重试或查看运行日志。";
            UpdateDaemonSource(DaemonState.Error);
            SetState(DaemonState.Error, detail);
            return false;
        }

        private async Task SuperviseDaemonLoopAsync(CancellationToken ct)
        {
            while (!ct.IsCancellationRequested && !_manualStopRequested)
            {
                DateTime startedAt = DateTime.UtcNow;
                int exitCode = -1;
                _lastExitWasLockContention = false;

                try
                {
                    var psi = BuildDaemonStartInfo();
                    var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
                    DataReceivedEventHandler onOut = (s, e) =>
                    {
                        if (e.Data != null)
                        {
                            AppendLog(e.Data);
                            AppendDaemonLogFile(e.Data);
                            InspectChildOutputLine(e.Data);
                        }
                    };
                    proc.OutputDataReceived += onOut;
                    proc.ErrorDataReceived += onOut;

                    lock (_sync) { _daemonProcess = proc; }
                    proc.Start();
                    if (!string.Equals(_shutdownPolicy, "detach", StringComparison.OrdinalIgnoreCase))
                    {
                        _killOnCloseJob.TryAssign(proc);
                    }
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    AppendLog("已拉起 Baton 守护进程 (PID " + proc.Id + ")");

                    await Task.Run(() => proc.WaitForExit(), ct).ConfigureAwait(false);
                    exitCode = proc.ExitCode;
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    AppendLog("拉起守护进程异常: " + ex.Message);
                    UpdateDaemonSource(DaemonState.Error);
                    SetState(DaemonState.Error, ex.Message);
                    break;
                }

                if (_manualStopRequested || ct.IsCancellationRequested) break;

                if (_lastExitWasLockContention)
                {
                    var probeUntil = DateTime.UtcNow.AddSeconds(4);
                    while (DateTime.UtcNow < probeUntil && !ct.IsCancellationRequested)
                    {
                        if (await ProbeBatonHealthAsync().ConfigureAwait(false))
                        {
                            AppendLog("检测到数据目录已由现有本地 Baton 守护进程接管，已自动连接。");
                            UpdateDaemonSource(DaemonState.RunningAttached);
                            SetState(DaemonState.RunningAttached, null);
                            return;
                        }
                        await Task.Delay(250, ct).ConfigureAwait(false);
                    }
                }

                if (await ProbeBatonHealthAsync().ConfigureAwait(false))
                {
                    AppendLog("守护进程退出，但端口已有另一实例接管，停止自动拉起。");
                    UpdateDaemonSource(DaemonState.RunningAttached);
                    SetState(DaemonState.RunningAttached, null);
                    break;
                }

                double ranSeconds = (DateTime.UtcNow - startedAt).TotalSeconds;
                if (ranSeconds < 30) _fastCrashCount++;
                else _fastCrashCount = 0;

                if (_fastCrashCount >= 5)
                {
                    string err = !string.IsNullOrWhiteSpace(_lastChildErrorLine)
                        ? ("守护进程连续退出（退出码 " + exitCode + "）：" + _lastChildErrorLine)
                        : ("守护进程连续 5 次在 30 秒内退出（退出码 " + exitCode + "），已停止自动重启。");
                    AppendLog(err);
                    UpdateDaemonSource(DaemonState.Error);
                    SetState(DaemonState.Error, err);
                    break;
                }

                int delaySec = (int)Math.Min(30, Math.Pow(2, _fastCrashCount));
                AppendLog("守护进程异常退出（退出码 " + exitCode + "），" + delaySec + " 秒后自动恢复...");
                SetState(DaemonState.Starting, null);
                try { await Task.Delay(TimeSpan.FromSeconds(delaySec), ct).ConfigureAwait(false); }
                catch (OperationCanceledException) { break; }
            }
        }

        private void InspectChildOutputLine(string line)
        {
            if (string.IsNullOrWhiteSpace(line)) return;
            if (line.IndexOf("另一个 Baton 实例", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("Another Baton instance", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("already using", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("EADDRINUSE", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                _lastExitWasLockContention = true;
            }
            if (line.IndexOf("Error:", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("错误", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("EADDRINUSE", StringComparison.OrdinalIgnoreCase) >= 0 ||
                line.IndexOf("另一个 Baton 实例", StringComparison.OrdinalIgnoreCase) >= 0)
            {
                string trimmed = line.Trim();
                if (trimmed.Length > 180) trimmed = trimmed.Substring(0, 180) + "…";
                _lastChildErrorLine = trimmed;
            }
        }

        private bool IsIsolatedTestMode()
        {
            return !string.IsNullOrEmpty(_options.SmokeTestReportPath) ||
                   string.Equals(Environment.GetEnvironmentVariable("BATON_NO_CLI_PROBES"), "1", StringComparison.Ordinal);
        }

        private static bool HasPowerShell7Installed()
        {
            try
            {
                string pf = Environment.GetEnvironmentVariable("ProgramW6432");
                if (string.IsNullOrWhiteSpace(pf)) pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
                if (string.IsNullOrWhiteSpace(pf)) return false;
                return File.Exists(Path.Combine(pf, "PowerShell", "7", "pwsh.exe"));
            }
            catch
            {
                return false;
            }
        }

        private ProcessStartInfo BuildDaemonStartInfo()
        {
            var args = new List<string>
            {
                NativeInterop.QuoteCommandLineArg(_paths.CliScriptPath),
                "start"
            };
            // Only pass CLI overrides when explicitly provided on BatonDesktop CLI; otherwise let cli.js honor BATON_* > config.json
            if (!string.IsNullOrWhiteSpace(_options.HostOverride))
            {
                args.Add("--host");
                args.Add(NativeInterop.QuoteCommandLineArg(ActiveHost));
            }
            if (_options.PortOverride.HasValue)
            {
                args.Add("--port");
                args.Add(ActivePort.ToString());
            }

            var psi = new ProcessStartInfo
            {
                FileName = _paths.NodeExePath,
                Arguments = string.Join(" ", args),
                WorkingDirectory = _paths.RuntimeRoot,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            if (!IsIsolatedTestMode())
            {
                ApplyCleanLoginEnvironment(psi);
                if (HasPowerShell7Installed())
                {
                    psi.EnvironmentVariables["BATON_CODEX_LOGIN_ENV"] = "1";
                }
            }
            psi.EnvironmentVariables["BATON_DIR"] = _paths.BatonDataDir;
            return psi;
        }

        private static void ApplyCleanLoginEnvironment(ProcessStartInfo psi)
        {
            try
            {
                var keysToCheck = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                foreach (DictionaryEntry de in psi.EnvironmentVariables)
                {
                    string k = de.Key != null ? de.Key.ToString() : null;
                    if (!string.IsNullOrEmpty(k) && AgentEnvFamily.IsMatch(k)) keysToCheck.Add(k);
                }
                var userVars = Environment.GetEnvironmentVariables(EnvironmentVariableTarget.User);
                var machineVars = Environment.GetEnvironmentVariables(EnvironmentVariableTarget.Machine);
                foreach (DictionaryEntry de in userVars)
                {
                    string k = de.Key != null ? de.Key.ToString() : null;
                    if (!string.IsNullOrEmpty(k) && AgentEnvFamily.IsMatch(k)) keysToCheck.Add(k);
                }
                foreach (DictionaryEntry de in machineVars)
                {
                    string k = de.Key != null ? de.Key.ToString() : null;
                    if (!string.IsNullOrEmpty(k) && AgentEnvFamily.IsMatch(k)) keysToCheck.Add(k);
                }

                foreach (string k in keysToCheck)
                {
                    string val = Environment.GetEnvironmentVariable(k, EnvironmentVariableTarget.User);
                    if (string.IsNullOrEmpty(val))
                        val = Environment.GetEnvironmentVariable(k, EnvironmentVariableTarget.Machine);
                    if (!string.IsNullOrEmpty(val)) psi.EnvironmentVariables[k] = val;
                    else psi.EnvironmentVariables.Remove(k);
                }

                string mPath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? string.Empty;
                string uPath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? string.Empty;
                string pPath = psi.EnvironmentVariables["PATH"] ?? string.Empty;
                psi.EnvironmentVariables["PATH"] = string.Join(";", new[] { uPath, mPath, pPath });
            }
            catch
            {
            }
        }

        public async Task StopDaemonAsync(bool killAttachedListener = false)
        {
            await _lifecycleLock.WaitAsync().ConfigureAwait(false);
            try
            {
                await StopDaemonCoreAsync(killAttachedListener).ConfigureAwait(false);
            }
            finally
            {
                _lifecycleLock.Release();
            }
        }

        private async Task StopDaemonCoreAsync(bool killAttachedListener)
        {
            _manualStopRequested = true;
            if (_supervisionCts != null) _supervisionCts.Cancel();

            Process proc;
            lock (_sync)
            {
                proc = _daemonProcess;
                _daemonProcess = null;
            }

            bool detachTurns = string.Equals(_shutdownPolicy, "detach", StringComparison.OrdinalIgnoreCase);

            if (proc != null)
            {
                int? pid = GetSafePid(proc);
                if (pid.HasValue)
                {
                    int targetPid = pid.Value;
                    AppendLog("正在停止 Baton 守护进程 (PID " + targetPid + ")...");
                    if (detachTurns)
                    {
                        try { proc.Kill(); proc.WaitForExit(3000); } catch { }
                    }
                    else
                    {
                        await Task.Run(() => KillProcessTree(targetPid)).ConfigureAwait(false);
                    }
                }
                try { proc.Dispose(); } catch { }
            }
            else if (killAttachedListener && State == DaemonState.RunningAttached && IsVerifiedLocalEndpoint)
            {
                // If Task Scheduler BatonDaemon / start-daemon.ps1 wrapper owns the daemon, stop the wrapper first
                // so it doesn't immediately respawn node.exe when we stop the listener.
                int? wrapperPid = FindVerifiedDaemonWrapperPid();
                if (wrapperPid.HasValue)
                {
                    if (!IsIsolatedTestMode() && TaskSchedulerInstalled)
                    {
                        TryEndScheduledTask("BatonDaemon");
                    }
                    AppendLog("正在停止 Baton 后台监督器 (PID " + wrapperPid.Value + ")...");
                    await Task.Run(() => KillSingleProcess(wrapperPid.Value)).ConfigureAwait(false);
                }

                int? attachedPid = FindVerifiedBatonListeningPid(ActivePort);
                if (attachedPid.HasValue && await ProbeBatonHealthAsync().ConfigureAwait(false))
                {
                    int targetPid = attachedPid.Value;
                    AppendLog("正在停止已验证的外部 Baton 守护进程 (PID " + targetPid + ")...");
                    if (detachTurns)
                    {
                        await Task.Run(() => KillSingleProcess(targetPid)).ConfigureAwait(false);
                    }
                    else
                    {
                        await Task.Run(() => KillProcessTree(targetPid)).ConfigureAwait(false);
                    }
                }
            }

            UpdateDaemonSource(DaemonState.Stopped);
            SetState(DaemonState.Stopped, null);
        }

        public async Task RestartDaemonAsync()
        {
            await _lifecycleLock.WaitAsync().ConfigureAwait(false);
            try
            {
                await StopDaemonCoreAsync(true).ConfigureAwait(false);
                await Task.Delay(250).ConfigureAwait(false);
                await StartDaemonCoreAsync().ConfigureAwait(false);
            }
            finally
            {
                _lifecycleLock.Release();
            }
        }

        public async Task<string> EnsureOwnerBrowserCredentialAsync()
        {
            if (!IsVerifiedLocalEndpoint) return null;

            string dirHash = NativeInterop.BuildSingleInstanceKey(_paths.BatonDataDir);
            string credFile = Path.Combine(_paths.LocalAppStorageDir, "desktop-auth-" + dirHash + ".dat");

            if (string.IsNullOrEmpty(_cachedDesktopBearer) && File.Exists(credFile))
            {
                try
                {
                    _cachedDesktopBearer = NativeInterop.UnprotectBytes(File.ReadAllBytes(credFile));
                }
                catch
                {
                    _cachedDesktopBearer = null;
                }
            }

            if (!string.IsNullOrEmpty(_cachedDesktopBearer))
            {
                if (await ValidateDeviceCredentialAsync(_cachedDesktopBearer).ConfigureAwait(false))
                {
                    return _cachedDesktopBearer;
                }
                _cachedDesktopBearer = null;
            }

            string token = ReadLocalToken();
            if (string.IsNullOrEmpty(token)) return null;

            using (var codeReq = new HttpRequestMessage(HttpMethod.Post, BaseLoopbackUrl + "/api/v1/pair/codes"))
            {
                codeReq.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
                codeReq.Content = new StringContent("{}", Encoding.UTF8, "application/json");
                using (var codeRes = await _http.SendAsync(codeReq).ConfigureAwait(false))
                {
                    if (!codeRes.IsSuccessStatusCode) return null;
                    var codeObj = ParseJsonObject(await codeRes.Content.ReadAsStringAsync().ConfigureAwait(false));
                    string code = GetStr(codeObj, "code");
                    if (string.IsNullOrEmpty(code)) return null;

                    using (var pairReq = new HttpRequestMessage(HttpMethod.Post, BaseLoopbackUrl + "/api/v1/pair"))
                    {
                        pairReq.Headers.TryAddWithoutValidation("User-Agent", "BatonDesktop/" + _paths.AppVersion + " (Windows NT; Native WebView2)");
                        pairReq.Content = new StringContent(
                            "{\"code\":\"" + EscapeJson(code) + "\",\"want\":\"bearer\"}",
                            Encoding.UTF8, "application/json");
                        using (var pairRes = await _http.SendAsync(pairReq).ConfigureAwait(false))
                        {
                            if (!pairRes.IsSuccessStatusCode) return null;
                            var pairObj = ParseJsonObject(await pairRes.Content.ReadAsStringAsync().ConfigureAwait(false));
                            string bearer = GetStr(pairObj, "bearer");
                            if (string.IsNullOrEmpty(bearer)) return null;

                            _cachedDesktopBearer = bearer;
                            try { File.WriteAllBytes(credFile, NativeInterop.ProtectBytes(bearer)); } catch { }
                            return bearer;
                        }
                    }
                }
            }
        }

        private async Task<bool> ValidateDeviceCredentialAsync(string bearer)
        {
            if (!IsVerifiedLocalEndpoint) return false;
            try
            {
                using (var req = new HttpRequestMessage(HttpMethod.Get, BaseLoopbackUrl + "/api/v1/health"))
                {
                    req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + bearer);
                    using (var res = await _http.SendAsync(req).ConfigureAwait(false))
                    {
                        if (!res.IsSuccessStatusCode) return false;
                        var dict = ParseJsonObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false));
                        if (dict != null)
                        {
                            object v;
                            if (dict.TryGetValue("version", out v) && v != null) ServerVersion = v.ToString();
                            object a;
                            if (dict.TryGetValue("allowSend", out a) && a is bool) AllowSend = (bool)a;
                        }
                        return true;
                    }
                }
            }
            catch
            {
                return false;
            }
        }

        public async Task<PairQrInfo> MintPairQrAsync(string principalId = "owner")
        {
            if (!IsVerifiedLocalEndpoint)
                throw new InvalidOperationException("当前监听地址非本机网卡，无法签发配对码。");

            string token = ReadLocalToken();
            if (string.IsNullOrEmpty(token))
                throw new InvalidOperationException("未找到本机令牌文件（token），请先启动 Baton 守护进程。");

            using (var req = new HttpRequestMessage(HttpMethod.Post, BaseLoopbackUrl + "/api/v1/pair/qr"))
            {
                req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
                string body = "{\"for\":\"" + EscapeJson(string.IsNullOrWhiteSpace(principalId) ? "owner" : principalId) + "\"}";
                req.Content = new StringContent(body, Encoding.UTF8, "application/json");
                using (var res = await _http.SendAsync(req).ConfigureAwait(false))
                {
                    string raw = await res.Content.ReadAsStringAsync().ConfigureAwait(false);
                    var obj = ParseJsonObject(raw);
                    if (!res.IsSuccessStatusCode)
                    {
                        throw new InvalidOperationException(ExtractApiError(obj) ?? ("生成配对码失败 (HTTP " + (int)res.StatusCode + ")"));
                    }

                    var info = new PairQrInfo
                    {
                        Code = GetStr(obj, "code"),
                        ForPrincipal = GetStr(obj, "for") ?? "owner",
                        Url = GetStr(obj, "url"),
                        Svg = GetStr(obj, "svg"),
                        ExpiresInSec = GetInt(obj, "expiresInSec", 600),
                        LanIp = LanIp,
                        TailscaleIp = TailscaleIp
                    };
                    object netObj;
                    if (obj != null && obj.TryGetValue("network", out netObj) && netObj is IDictionary<string, object>)
                    {
                        var net = (IDictionary<string, object>)netObj;
                        info.LanIp = GetStr(net, "lan") ?? LanIp;
                        info.TailscaleIp = GetStr(net, "tailscale") ?? TailscaleIp;
                        info.PublicUrl = GetStr(net, "publicUrl");
                    }
                    if (TunnelActive && !string.IsNullOrEmpty(TunnelUrl))
                    {
                        info.PublicUrl = TunnelUrl;
                    }
                    else if (!string.IsNullOrEmpty(ConfiguredPublicUrl))
                    {
                        info.PublicUrl = ConfiguredPublicUrl;
                    }
                    return info;
                }
            }
        }

        public async Task<List<ConnectedDeviceInfo>> ListDevicesAsync()
        {
            var list = new List<ConnectedDeviceInfo>();
            if (!IsVerifiedLocalEndpoint) return list;
            string token = ReadLocalToken();
            if (string.IsNullOrEmpty(token)) return list;

            string authBearer = _cachedDesktopBearer ?? token;
            var resTuple = await FetchDevicesWithTokenAsync(authBearer).ConfigureAwait(false);
            if (resTuple.Item1 == HttpStatusCode.Unauthorized && !string.IsNullOrEmpty(_cachedDesktopBearer))
            {
                _cachedDesktopBearer = null;
                resTuple = await FetchDevicesWithTokenAsync(token).ConfigureAwait(false);
            }

            if (resTuple.Item2 != null)
            {
                object arrObj;
                if (resTuple.Item2.TryGetValue("devices", out arrObj) && arrObj is IEnumerable)
                {
                    foreach (object item in (IEnumerable)arrObj)
                    {
                        var d = item as IDictionary<string, object>;
                        if (d != null)
                        {
                            object curObj;
                            bool isCurrent = d.TryGetValue("current", out curObj) && curObj is bool && (bool)curObj;
                            list.Add(new ConnectedDeviceInfo
                            {
                                Id = GetStr(d, "id"),
                                PrincipalId = GetStr(d, "principalId") ?? "owner",
                                UserAgent = GetStr(d, "userAgent") ?? "",
                                Current = isCurrent,
                                LastSeenMs = GetLong(d, "lastSeenAt", GetLong(d, "createdAt", 0)),
                                CreatedAtMs = GetLong(d, "createdAt", 0)
                            });
                        }
                    }
                }
            }
            return list;
        }

        private async Task<Tuple<HttpStatusCode, IDictionary<string, object>>> FetchDevicesWithTokenAsync(string bearer)
        {
            try
            {
                using (var req = new HttpRequestMessage(HttpMethod.Get, BaseLoopbackUrl + "/api/v1/devices"))
                {
                    req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + bearer);
                    using (var res = await _http.SendAsync(req).ConfigureAwait(false))
                    {
                        if (!res.IsSuccessStatusCode) return Tuple.Create(res.StatusCode, (IDictionary<string, object>)null);
                        var obj = ParseJsonObject(await res.Content.ReadAsStringAsync().ConfigureAwait(false));
                        return Tuple.Create(res.StatusCode, obj);
                    }
                }
            }
            catch
            {
                return Tuple.Create(HttpStatusCode.ServiceUnavailable, (IDictionary<string, object>)null);
            }
        }

        public async Task<bool> RevokeDeviceAsync(string deviceId)
        {
            if (!IsVerifiedLocalEndpoint) return false;
            string token = ReadLocalToken();
            if (string.IsNullOrEmpty(token) || string.IsNullOrWhiteSpace(deviceId)) return false;

            using (var req = new HttpRequestMessage(HttpMethod.Delete, BaseLoopbackUrl + "/api/v1/devices/" + Uri.EscapeDataString(deviceId)))
            {
                req.Headers.TryAddWithoutValidation("Authorization", "Bearer " + token);
                using (var res = await _http.SendAsync(req).ConfigureAwait(false))
                {
                    return res.IsSuccessStatusCode;
                }
            }
        }

        public async Task<DoctorReportInfo> RunDoctorAsync()
        {
            var report = new DoctorReportInfo();
            if (string.IsNullOrEmpty(_paths.NodeExePath))
            {
                report.Ok = false;
                report.Checks.Add(new DoctorCheckItem
                {
                    Id = "node",
                    Status = "fail",
                    Detail = "未检测到 Node.js >= 24.0.0",
                    Fix = "请前往 https://nodejs.org 安装 Node.js 24 LTS。"
                });
                return report;
            }

            string args = NativeInterop.QuoteCommandLineArg(_paths.CliScriptPath) + " doctor --json";
            string json = await RunCliSubcommandAsync(args).ConfigureAwait(false);
            var obj = ParseJsonObject(json);
            if (obj == null)
            {
                report.Ok = false;
                report.Checks.Add(new DoctorCheckItem
                {
                    Id = "doctor",
                    Status = "fail",
                    Detail = "执行 baton doctor 失败",
                    Fix = string.IsNullOrWhiteSpace(json) ? "检查运行日志中的错误输出。" : json
                });
                return report;
            }

            object okVal;
            report.Ok = obj.TryGetValue("ok", out okVal) && okVal is bool && (bool)okVal;
            report.Version = GetStr(obj, "version") ?? _paths.AppVersion;
            object checksObj;
            if (obj.TryGetValue("checks", out checksObj) && checksObj is IEnumerable)
            {
                foreach (object item in (IEnumerable)checksObj)
                {
                    var c = item as IDictionary<string, object>;
                    if (c != null)
                    {
                        report.Checks.Add(new DoctorCheckItem
                        {
                            Id = GetStr(c, "id") ?? "",
                            Status = GetStr(c, "status") ?? "warn",
                            Detail = GetStr(c, "detail") ?? "",
                            Fix = GetStr(c, "fix") ?? ""
                        });
                    }
                }
            }
            return report;
        }

        public Task<string> ExportDoctorBundleJsonAsync()
        {
            string args = NativeInterop.QuoteCommandLineArg(_paths.CliScriptPath) + " doctor --bundle";
            return RunCliSubcommandAsync(args);
        }

        private async Task<string> RunCliSubcommandAsync(string arguments)
        {
            var psi = new ProcessStartInfo
            {
                FileName = _paths.NodeExePath,
                Arguments = arguments,
                WorkingDirectory = _paths.RuntimeRoot,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            if (!IsIsolatedTestMode())
            {
                ApplyCleanLoginEnvironment(psi);
            }
            psi.EnvironmentVariables["BATON_DIR"] = _paths.BatonDataDir;

            using (var proc = Process.Start(psi))
            {
                if (proc == null) return string.Empty;
                var outTask = proc.StandardOutput.ReadToEndAsync();
                var errTask = proc.StandardError.ReadToEndAsync();
                var ioDone = Task.WhenAll(outTask, errTask);
                var finished = await Task.WhenAny(ioDone, Task.Delay(15000)).ConfigureAwait(false);
                if (finished != ioDone)
                {
                    try { proc.Kill(); } catch { }
                    return string.Empty;
                }
                await Task.Run(() => proc.WaitForExit(2000)).ConfigureAwait(false);
                string stdout = outTask.Result;
                string stderr = errTask.Result;
                return !string.IsNullOrWhiteSpace(stdout) ? stdout : stderr;
            }
        }

        public async Task<bool> StartQuickTunnelAsync()
        {
            RefreshSharedTunnelState();
            if (TunnelActive && !string.IsNullOrEmpty(TunnelUrl)) return true;
            StopQuickTunnel();
            TunnelError = null;

            string cloudflared = ResolveExecutableInPath("cloudflared.exe");
            if (string.IsNullOrEmpty(cloudflared))
            {
                TunnelError = "未找到 cloudflared。可在终端执行：winget install --id Cloudflare.cloudflared";
                RaiseStateChanged();
                return false;
            }

            var tcs = new TaskCompletionSource<string>();
            var psi = new ProcessStartInfo
            {
                FileName = cloudflared,
                Arguments = "tunnel --url " + NativeInterop.QuoteCommandLineArg(BaseLoopbackUrl) + " --no-autoupdate",
                WorkingDirectory = _paths.BatonDataDir,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };

            var proc = new Process { StartInfo = psi, EnableRaisingEvents = true };
            int startedPid = 0;
            DataReceivedEventHandler onData = (s, e) =>
            {
                if (string.IsNullOrEmpty(e.Data)) return;
                AppendLog("[tunnel] " + e.Data);
                var m = QuickTunnelUrlRegex.Match(e.Data);
                if (m.Success) tcs.TrySetResult(m.Value);
            };
            proc.OutputDataReceived += onData;
            proc.ErrorDataReceived += onData;
            proc.Exited += (s, e) =>
            {
                tcs.TrySetResult(null);
                if (startedPid > 0) ClearSharedTunnelState(startedPid);
                if (ReferenceEquals(_tunnelProcess, proc))
                {
                    _tunnelProcess = null;
                    _ownedTunnelPid = null;
                    TunnelActive = false;
                    TunnelUrl = null;
                    QuickTunnelSource = null;
                    RaiseStateChanged();
                }
            };

            try
            {
                proc.Start();
                startedPid = proc.Id;
                _ownedTunnelPid = startedPid;
                _killOnCloseJob.TryAssign(proc);
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _tunnelProcess = proc;
            }
            catch (Exception ex)
            {
                TunnelError = "启动 cloudflared 失败：" + ex.Message;
                RaiseStateChanged();
                return false;
            }

            var winner = await Task.WhenAny(tcs.Task, Task.Delay(TimeSpan.FromSeconds(25))).ConfigureAwait(false);
            if (winner == tcs.Task && !string.IsNullOrEmpty(tcs.Task.Result))
            {
                TunnelUrl = tcs.Task.Result;
                TunnelActive = true;
                TunnelError = null;
                QuickTunnelSource = "desktop";
                _externalTunnelPid = null;
                WriteSharedTunnelState(TunnelUrl, startedPid, BaseLoopbackUrl, "desktop");
                AppendLog("Quick Tunnel 已开通: " + TunnelUrl);
                RaiseStateChanged();
                return true;
            }

            StopQuickTunnel();
            TunnelError = "等待 Cloudflare Quick Tunnel 分配公网地址超时，请检查出站网络连接。";
            RaiseStateChanged();
            return false;
        }

        public void StopQuickTunnel()
        {
            var proc = _tunnelProcess;
            _tunnelProcess = null;
            int? ownedPid = _ownedTunnelPid;
            _ownedTunnelPid = null;
            int? extPid = _externalTunnelPid;
            _externalTunnelPid = null;

            TunnelActive = false;
            TunnelUrl = null;
            QuickTunnelSource = null;

            if (proc != null)
            {
                int? pid = GetSafePid(proc) ?? ownedPid;
                if (pid.HasValue)
                {
                    ClearSharedTunnelState(pid.Value);
                    if (GetSafePid(proc).HasValue) KillProcessTree(pid.Value);
                }
                try { proc.Dispose(); } catch { }
            }
            else if (extPid.HasValue)
            {
                if (IsVerifiedCloudflaredProcess(extPid.Value))
                {
                    KillProcessTree(extPid.Value);
                }
                ClearSharedTunnelState(extPid.Value);
            }
            RaiseStateChanged();
        }

        public void RefreshSharedTunnelState()
        {
            if (IsProcessRunning(_tunnelProcess) && TunnelActive && !string.IsNullOrEmpty(TunnelUrl))
            {
                QuickTunnelSource = "desktop";
                return;
            }

            string stateFile = Path.Combine(_paths.BatonDataDir, "tunnel-state.json");
            if (!File.Exists(stateFile))
            {
                if (_tunnelProcess == null)
                {
                    TunnelActive = false;
                    TunnelUrl = null;
                    QuickTunnelSource = null;
                    _externalTunnelPid = null;
                }
                return;
            }

            try
            {
                var obj = ParseJsonObject(File.ReadAllText(stateFile, Encoding.UTF8));
                string url = GetStr(obj, "url");
                int pid = GetInt(obj, "pid", 0);
                string source = GetStr(obj, "source") ?? "cli";
                if (!string.IsNullOrEmpty(url) && ExactQuickTunnelUrlRegex.IsMatch(url.Trim()) && (pid <= 0 || IsPidAlive(pid)))
                {
                    TunnelUrl = url.Trim().TrimEnd('/');
                    TunnelActive = true;
                    TunnelError = null;
                    QuickTunnelSource = source;
                    _externalTunnelPid = pid > 0 ? (int?)pid : null;
                    return;
                }
                // Stale tunnel-state.json from exited process
                try { File.Delete(stateFile); } catch { }
            }
            catch { }

            if (_tunnelProcess == null)
            {
                TunnelActive = false;
                TunnelUrl = null;
                QuickTunnelSource = null;
                _externalTunnelPid = null;
            }
        }

        private void WriteSharedTunnelState(string url, int pid, string targetUrl, string source)
        {
            try
            {
                string file = Path.Combine(_paths.BatonDataDir, "tunnel-state.json");
                var data = new Dictionary<string, object>();
                data["mode"] = "quick";
                data["url"] = url;
                data["pid"] = pid;
                data["targetUrl"] = targetUrl;
                data["source"] = source;
                data["startedAt"] = DateTime.UtcNow.ToString("O");
                var ser = new JavaScriptSerializer();
                AtomicWriteUtf8(file, ser.Serialize(data) + Environment.NewLine);
            }
            catch { }
        }

        private void ClearSharedTunnelState(int? onlyIfPid)
        {
            try
            {
                string file = Path.Combine(_paths.BatonDataDir, "tunnel-state.json");
                if (!File.Exists(file)) return;
                if (onlyIfPid.HasValue)
                {
                    var obj = ParseJsonObject(File.ReadAllText(file, Encoding.UTF8));
                    int curPid = GetInt(obj, "pid", 0);
                    if (curPid > 0 && curPid != onlyIfPid.Value) return;
                }
                File.Delete(file);
            }
            catch { }
        }

        public void DetectCloudflareNamedTunnel()
        {
            string detectedName = null;
            bool active = false;
            try
            {
                string targetHost = null;
                Uri pubUri;
                if (!string.IsNullOrEmpty(ConfiguredPublicUrl) && Uri.TryCreate(ConfiguredPublicUrl, UriKind.Absolute, out pubUri))
                {
                    targetHost = pubUri.DnsSafeHost;
                }

                // 1. Inspect ~/.cloudflared/config.yml for named tunnel routing to this Baton port or publicUrl hostname
                string cfTunnelId = null;
                bool configMatchesBaton = false;
                string cfConfig = Path.Combine(NativeInterop.ResolveUserProfilePath(), ".cloudflared", "config.yml");
                if (File.Exists(cfConfig))
                {
                    string raw = File.ReadAllText(cfConfig, Encoding.UTF8);
                    var mTun = Regex.Match(raw, @"(?m)^\s*tunnel:\s*([^\s#]+)");
                    if (mTun.Success) cfTunnelId = mTun.Groups[1].Value.Trim().Trim('"', '\'');

                    string portToken = ":" + ActivePort;
                    if (!string.IsNullOrEmpty(targetHost) && raw.IndexOf(targetHost, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        configMatchesBaton = true;
                    }
                    else if (raw.IndexOf("127.0.0.1" + portToken, StringComparison.OrdinalIgnoreCase) >= 0 ||
                             raw.IndexOf("localhost" + portToken, StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        configMatchesBaton = true;
                    }
                }

                // 2. Inspect active cloudflared.exe named tunnel processes via WMI
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'cloudflared.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = (mo["CommandLine"] ?? string.Empty).ToString();
                        var mRun = Regex.Match(cmd, @"\btunnel\b.*\brun\s+(?:--token\s+\S+|([^\s""]+|""[^""]+""))", RegexOptions.IgnoreCase);
                        if (!mRun.Success) continue;
                        string runArg = mRun.Groups[1].Success ? mRun.Groups[1].Value.Trim('"') : "named-tunnel";
                        if (configMatchesBaton || !string.IsNullOrEmpty(ConfiguredPublicUrl) ||
                            (!string.IsNullOrEmpty(cfTunnelId) && string.Equals(runArg, cfTunnelId, StringComparison.OrdinalIgnoreCase)))
                        {
                            detectedName = runArg;
                            active = true;
                            break;
                        }
                    }
                }

                if (string.IsNullOrEmpty(detectedName) && configMatchesBaton && !string.IsNullOrEmpty(cfTunnelId))
                {
                    detectedName = cfTunnelId;
                }
            }
            catch { }

            NamedTunnelName = detectedName;
            NamedTunnelActive = active;
        }

        private void DetectTaskSchedulerInstalled()
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "schtasks.exe"),
                    Arguments = "/Query /TN BatonDaemon",
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null)
                    {
                        bool exited = p.WaitForExit(2000);
                        TaskSchedulerInstalled = exited && p.ExitCode == 0;
                        if (!exited) { try { p.Kill(); } catch { } }
                        return;
                    }
                }
            }
            catch { }
            TaskSchedulerInstalled = false;
        }

        private static void TryEndScheduledTask(string taskName)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = Path.Combine(Environment.SystemDirectory, "schtasks.exe"),
                    Arguments = "/End /TN " + taskName,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null && !p.WaitForExit(3000))
                    {
                        try { p.Kill(); } catch { }
                    }
                }
            }
            catch { }
        }

        private void UpdateDaemonSource(DaemonState st)
        {
            if (st == DaemonState.RunningOwned && IsProcessRunning(_daemonProcess))
            {
                DaemonSource = "desktop";
                EffectiveDaemonPid = GetSafePid(_daemonProcess);
            }
            else if (st == DaemonState.RunningAttached)
            {
                bool hasWrapper = FindVerifiedDaemonWrapperPid().HasValue;
                DaemonSource = hasWrapper ? "service" : "external";
                EffectiveDaemonPid = FindVerifiedBatonListeningPid(ActivePort);
            }
            else
            {
                DaemonSource = "stopped";
                EffectiveDaemonPid = null;
            }
        }

        private bool HasActiveExternalDaemonHint()
        {
            if (FindVerifiedDaemonWrapperPid().HasValue) return true;
            if (FindVerifiedBatonListeningPid(ActivePort).HasValue) return true;
            string procFile = Path.Combine(_paths.BatonDataDir, "daemon-process.json");
            if (File.Exists(procFile))
            {
                try
                {
                    var obj = ParseJsonObject(File.ReadAllText(procFile, Encoding.UTF8));
                    int pid = GetInt(obj, "pid", 0);
                    if (pid > 4 && IsPidAlive(pid) && IsVerifiedBatonNodeProcess(pid)) return true;
                }
                catch { }
            }
            return false;
        }

        private int? FindVerifiedDaemonWrapperPid()
        {
            string wrapFile = Path.Combine(_paths.BatonDataDir, "daemon-wrapper.json");
            if (!File.Exists(wrapFile)) return null;
            try
            {
                var obj = ParseJsonObject(File.ReadAllText(wrapFile, Encoding.UTF8));
                int pid = GetInt(obj, "pid", 0);
                if (pid <= 4 || !IsPidAlive(pid)) return null;
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT CommandLine FROM Win32_Process WHERE ProcessId = " + pid))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = (mo["CommandLine"] ?? string.Empty).ToString();
                        if (cmd.IndexOf("start-daemon.ps1", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            return pid;
                        }
                    }
                }
            }
            catch { }
            return null;
        }

        private static bool IsPidAlive(int pid)
        {
            if (pid <= 4) return false;
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    return !p.HasExited;
                }
            }
            catch
            {
                return false;
            }
        }

        private static bool IsVerifiedCloudflaredProcess(int pid)
        {
            if (pid <= 4) return false;
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT Name FROM Win32_Process WHERE ProcessId = " + pid))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string name = (mo["Name"] ?? string.Empty).ToString();
                        if (string.Equals(name, "cloudflared.exe", StringComparison.OrdinalIgnoreCase)) return true;
                    }
                }
            }
            catch { }
            return false;
        }

        public DaemonConfigInfo ReadConfig()
        {
            var info = new DaemonConfigInfo();
            string cfgPath = Path.Combine(_paths.BatonDataDir, "config.json");
            if (!File.Exists(cfgPath)) return info;
            try
            {
                var obj = ParseJsonObject(File.ReadAllText(cfgPath, Encoding.UTF8));
                if (obj != null)
                {
                    string h = GetStr(obj, "host");
                    if (!string.IsNullOrWhiteSpace(h)) info.Host = h.Trim();
                    int p = GetInt(obj, "port", 3002);
                    if (p >= 1 && p <= 65535) info.Port = p;
                    object a;
                    if (obj.TryGetValue("allowSend", out a) && a is bool) info.AllowSend = (bool)a;
                    info.PublicUrl = GetStr(obj, "publicUrl");
                    string sp = GetStr(obj, "shutdownPolicy");
                    if (!string.IsNullOrWhiteSpace(sp)) info.ShutdownPolicy = sp.Trim();
                }
            }
            catch { }
            return info;
        }

        public void SaveConfig(string host, int port, bool allowSend)
        {
            string cleanHost = string.IsNullOrWhiteSpace(host) ? "127.0.0.1" : host.Trim();
            if (!IsValidHostToken(cleanHost))
            {
                throw new InvalidOperationException("监听地址格式不合法：" + cleanHost);
            }
            if (port < 1 || port > 65535)
            {
                throw new InvalidOperationException("端口号必须在 1 到 65535 之间。");
            }

            UpdateConfigJson(merged =>
            {
                merged["host"] = cleanHost;
                merged["port"] = port;
                merged["allowSend"] = allowSend;
            });
            ReloadEndpointFromConfig();
            RaiseStateChanged();
        }

        public void SaveAllowSend(bool allowSend)
        {
            UpdateConfigJson(merged =>
            {
                merged["allowSend"] = allowSend;
            });
            ReloadEndpointFromConfig();
            RaiseStateChanged();
        }

        public void SavePublicUrl(string rawPublicUrl)
        {
            string clean = (rawPublicUrl ?? string.Empty).Trim().TrimEnd('/');
            if (!string.IsNullOrEmpty(clean))
            {
                Uri parsed;
                if (!Uri.TryCreate(clean, UriKind.Absolute, out parsed) ||
                    (!string.Equals(parsed.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
                     !string.Equals(parsed.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase)) ||
                    string.IsNullOrWhiteSpace(parsed.DnsSafeHost))
                {
                    throw new InvalidOperationException("公网地址必须是完整的 http:// 或 https:// URL。");
                }
            }

            UpdateConfigJson(merged =>
            {
                if (string.IsNullOrEmpty(clean)) merged.Remove("publicUrl");
                else merged["publicUrl"] = clean;
            });
            ReloadEndpointFromConfig();
            if (!IsIsolatedTestMode()) DetectCloudflareNamedTunnel();
            RaiseStateChanged();
        }

        private void UpdateConfigJson(Action<Dictionary<string, object>> mutator)
        {
            string cfgPath = Path.Combine(_paths.BatonDataDir, "config.json");
            IDictionary<string, object> existing = null;
            if (File.Exists(cfgPath))
            {
                string raw = File.ReadAllText(cfgPath, Encoding.UTF8);
                if (!string.IsNullOrWhiteSpace(raw))
                {
                    existing = ParseJsonObject(raw);
                    if (existing == null)
                    {
                        throw new InvalidOperationException("现有的 config.json 存在语法错误，已拒绝覆盖以保护您的其他配置项。请先修复 ~/.baton/config.json。");
                    }
                }
            }

            var merged = existing != null
                ? new Dictionary<string, object>(existing, StringComparer.Ordinal)
                : new Dictionary<string, object>(StringComparer.Ordinal);
            mutator(merged);

            var ser = new JavaScriptSerializer();
            AtomicWriteUtf8(cfgPath, ser.Serialize(merged) + Environment.NewLine);
        }

        private static void AtomicWriteUtf8(string targetPath, string content)
        {
            string dir = Path.GetDirectoryName(targetPath);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            string tmpPath = targetPath + ".tmp-" + Process.GetCurrentProcess().Id + "-" + Guid.NewGuid().ToString("N").Substring(0, 8);
            try
            {
                File.WriteAllText(tmpPath, content, new UTF8Encoding(false));
                if (File.Exists(targetPath))
                {
                    try { File.Replace(tmpPath, targetPath, null, true); }
                    catch { File.Copy(tmpPath, targetPath, true); }
                }
                else
                {
                    File.Move(tmpPath, targetPath);
                }
            }
            finally
            {
                try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
            }
        }

        public List<string> ListPrincipals()
        {
            var ids = new List<string> { "owner" };
            string pFile = Path.Combine(_paths.BatonDataDir, "principals.json");
            if (!File.Exists(pFile)) return ids;
            try
            {
                var obj = ParseJsonObject(File.ReadAllText(pFile, Encoding.UTF8));
                object gObj;
                if (obj != null && obj.TryGetValue("guests", out gObj) && gObj is IEnumerable)
                {
                    foreach (object item in (IEnumerable)gObj)
                    {
                        var g = item as IDictionary<string, object>;
                        if (g != null)
                        {
                            string id = GetStr(g, "id");
                            if (!string.IsNullOrWhiteSpace(id) && !ids.Contains(id)) ids.Add(id);
                        }
                    }
                }
            }
            catch { }
            return ids;
        }

        private string ReadLocalToken()
        {
            string tokenFile = Path.Combine(_paths.BatonDataDir, "token");
            if (!File.Exists(tokenFile)) return null;
            try { return File.ReadAllText(tokenFile, Encoding.UTF8).Trim(); }
            catch { return null; }
        }

        private void RotateDaemonLogFile(bool force)
        {
            lock (_logFileSync)
            {
                try
                {
                    string logFile = Path.Combine(_paths.BatonDataDir, "daemon.out.log");
                    string prevFile = Path.Combine(_paths.BatonDataDir, "daemon.out.prev.log");
                    if (File.Exists(logFile))
                    {
                        long len = new FileInfo(logFile).Length;
                        if (force || len >= MaxDaemonLogBytes)
                        {
                            File.Copy(logFile, prevFile, true);
                            File.WriteAllText(logFile, "=== " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " Baton Desktop 启动 ===\r\n", new UTF8Encoding(false));
                        }
                    }
                }
                catch { }
            }
        }

        private void AppendDaemonLogFile(string line)
        {
            lock (_logFileSync)
            {
                try
                {
                    string logFile = Path.Combine(_paths.BatonDataDir, "daemon.out.log");
                    if (File.Exists(logFile) && new FileInfo(logFile).Length >= MaxDaemonLogBytes)
                    {
                        RotateDaemonLogFile(force: true);
                    }
                    File.AppendAllText(logFile, line + Environment.NewLine, new UTF8Encoding(false));
                }
                catch { }
            }
        }

        private void RaiseStateChanged()
        {
            var handler = StateChanged;
            if (handler != null) handler();
        }

        private void SetState(DaemonState next, string err)
        {
            State = next;
            LastError = err;
            RaiseStateChanged();
        }

        private static bool IsNode24OrNewer(string ver)
        {
            if (string.IsNullOrEmpty(ver)) return false;
            var m = Regex.Match(ver, @"^v?(\d+)\.");
            int major;
            return m.Success && int.TryParse(m.Groups[1].Value, out major) && major >= 24;
        }

        private static string ResolveExecutableInPath(string fileName)
        {
            string uPath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.User) ?? string.Empty;
            string mPath = Environment.GetEnvironmentVariable("PATH", EnvironmentVariableTarget.Machine) ?? string.Empty;
            string pPath = Environment.GetEnvironmentVariable("PATH") ?? string.Empty;
            foreach (string seg in (uPath + ";" + mPath + ";" + pPath).Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    string clean = seg.Trim().Trim('"');
                    if (!NativeInterop.IsFullyQualifiedPath(clean)) continue;
                    string full = Path.Combine(clean, fileName);
                    if (File.Exists(full)) return full;
                }
                catch { }
            }
            return null;
        }

        private static int? FindVerifiedBatonListeningPid(int port)
        {
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "netstat.exe",
                    Arguments = "-ano -p tcp",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    CreateNoWindow = true
                };
                var candidatePids = new List<int>();
                using (var proc = Process.Start(psi))
                {
                    if (proc == null) return null;
                    string output = proc.StandardOutput.ReadToEnd();
                    proc.WaitForExit(3000);
                    foreach (string line in output.Split('\n'))
                    {
                        if (line.IndexOf("LISTENING", StringComparison.OrdinalIgnoreCase) < 0) continue;
                        var m = Regex.Match(line.Trim(), @"^TCP\s+(\S+):" + port + @"\s+\S+\s+LISTENING\s+(\d+)");
                        int pid;
                        if (m.Success && int.TryParse(m.Groups[2].Value, out pid) && pid > 4)
                        {
                            if (!candidatePids.Contains(pid)) candidatePids.Add(pid);
                        }
                    }
                }

                foreach (int pid in candidatePids)
                {
                    if (IsVerifiedBatonNodeProcess(pid)) return pid;
                }
            }
            catch { }
            return null;
        }

        private static bool IsVerifiedBatonNodeProcess(int pid)
        {
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT Name, CommandLine FROM Win32_Process WHERE ProcessId = " + pid))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string name = (mo["Name"] ?? string.Empty).ToString();
                        string cmd = (mo["CommandLine"] ?? string.Empty).ToString();
                        if (string.Equals(name, "node.exe", StringComparison.OrdinalIgnoreCase) &&
                            cmd.IndexOf("cli.js", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            return true;
                        }
                    }
                }
            }
            catch { }
            return false;
        }

        private static void KillSingleProcess(int pid)
        {
            if (pid <= 4) return;
            try
            {
                using (var p = Process.GetProcessById(pid))
                {
                    p.Kill();
                    p.WaitForExit(3000);
                }
            }
            catch { }
        }

        private static void KillProcessTree(int pid)
        {
            if (pid <= 4) return;
            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = "taskkill.exe",
                    Arguments = "/PID " + pid + " /T /F",
                    UseShellExecute = false,
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    CreateNoWindow = true
                };
                using (var p = Process.Start(psi))
                {
                    if (p != null) p.WaitForExit(5000);
                }
            }
            catch { }
        }

        public static void TerminateWebViewProcessesForDataDir(string userDataDir)
        {
            if (string.IsNullOrWhiteSpace(userDataDir)) return;
            try
            {
                string fullDir = Path.GetFullPath(userDataDir).TrimEnd(Path.DirectorySeparatorChar);
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name = 'msedgewebview2.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject mo in results)
                    {
                        string cmd = (mo["CommandLine"] ?? string.Empty).ToString();
                        if (cmd.IndexOf(fullDir, StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            int pid = Convert.ToInt32(mo["ProcessId"]);
                            KillSingleProcess(pid);
                        }
                    }
                }
            }
            catch { }
        }

        private static bool IsProcessRunning(Process p)
        {
            if (p == null) return false;
            try { return !p.HasExited; }
            catch { return false; }
        }

        private static int? GetSafePid(Process p)
        {
            if (p == null) return null;
            try { return p.HasExited ? (int?)null : p.Id; }
            catch { return null; }
        }

        private static string EscapeJson(string s)
        {
            return (s ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static IDictionary<string, object> ParseJsonObject(string json)
        {
            if (string.IsNullOrWhiteSpace(json)) return null;
            try
            {
                var ser = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
                return ser.DeserializeObject(json) as IDictionary<string, object>;
            }
            catch
            {
                return null;
            }
        }

        private static string ExtractApiError(IDictionary<string, object> obj)
        {
            object eObj;
            if (obj != null && obj.TryGetValue("error", out eObj) && eObj is IDictionary<string, object>)
            {
                var err = (IDictionary<string, object>)eObj;
                string msg = GetStr(err, "message");
                string fix = GetStr(err, "fix");
                return string.IsNullOrEmpty(fix) ? msg : (msg + " (" + fix + ")");
            }
            return null;
        }

        private static string GetStr(IDictionary<string, object> d, string key)
        {
            object v;
            return d != null && d.TryGetValue(key, out v) && v != null ? v.ToString() : null;
        }

        private static int GetInt(IDictionary<string, object> d, string key, int fallback)
        {
            object v;
            int n;
            if (d != null && d.TryGetValue(key, out v) && v != null && int.TryParse(v.ToString(), out n)) return n;
            return fallback;
        }

        private static long GetLong(IDictionary<string, object> d, string key, long fallback)
        {
            object v;
            long n;
            if (d != null && d.TryGetValue(key, out v) && v != null && long.TryParse(v.ToString(), out n)) return n;
            return fallback;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            StopQuickTunnel();
            if (State == DaemonState.RunningOwned || State == DaemonState.Starting || IsProcessRunning(_daemonProcess))
            {
                StopDaemonCoreAsync(false).GetAwaiter().GetResult();
            }
            if (_supervisionCts != null) _supervisionCts.Dispose();
            _killOnCloseJob.Dispose();
            _lifecycleLock.Dispose();
            _http.Dispose();
        }
    }
}

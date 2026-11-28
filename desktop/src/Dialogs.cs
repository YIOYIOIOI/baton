using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Baton.Desktop
{
    internal sealed class PairingDialog : Form
    {
        private readonly DaemonSupervisor _supervisor;
        private readonly ThemePalette _p;
        private readonly ComboBox _principalCombo;
        private readonly ComboBox _endpointCombo;
        private readonly PictureBox _qrBox;
        private readonly Label _codeLabel;
        private readonly TextBox _urlBox;
        private readonly Label _timerLabel;
        private readonly Label _hintLabel;
        private readonly PillButton _refreshBtn;
        private readonly PillButton _copyCodeBtn;
        private readonly PillButton _copyUrlBtn;
        private readonly System.Windows.Forms.Timer _countdownTimer;

        private PairQrInfo _currentQr;
        private DateTime _expiresAtUtc;
        private readonly List<KeyValuePair<string, string>> _endpoints = new List<KeyValuePair<string, string>>();

        public PairingDialog(DaemonSupervisor supervisor, ThemePalette palette, Icon appIcon)
        {
            _supervisor = supervisor;
            _p = palette;

            Text = "连接手机或新设备 · Baton 配对";
            Icon = appIcon;
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ClientSize = new Size(500, 560);
            BackColor = _p.BgCanvas;
            ForeColor = _p.TextPrimary;
            Font = ThemePalette.CreateUiFont(9.5f);

            var header = new Label
            {
                Text = "扫码或输入 12 位一次性配对码",
                Font = ThemePalette.CreateUiFont(13f, FontStyle.Bold),
                ForeColor = _p.TextPrimary,
                AutoSize = true,
                Location = new Point(24, 20)
            };

            var sub = new Label
            {
                Text = "配对成功后设备拥有独立吊销凭据（10 分钟内单次有效）。",
                Font = ThemePalette.CreateUiFont(9f),
                ForeColor = _p.TextSecondary,
                AutoSize = true,
                Location = new Point(24, 48)
            };

            var idLabel = new Label
            {
                Text = "配对身份：",
                AutoSize = true,
                ForeColor = _p.TextSecondary,
                Location = new Point(24, 84)
            };

            _principalCombo = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary,
                FlatStyle = FlatStyle.Flat,
                Location = new Point(100, 80),
                Width = 140
            };
            foreach (string id in _supervisor.ListPrincipals()) _principalCombo.Items.Add(id);
            _principalCombo.SelectedIndex = 0;
            _principalCombo.SelectedIndexChanged += async (s, e) => await MintFreshAsync();

            var epLabel = new Label
            {
                Text = "入口地址：",
                AutoSize = true,
                ForeColor = _p.TextSecondary,
                Location = new Point(256, 84)
            };

            _endpointCombo = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary,
                FlatStyle = FlatStyle.Flat,
                Location = new Point(332, 80),
                Width = 144
            };
            _endpointCombo.SelectedIndexChanged += (s, e) => RenderSelectedEndpoint();

            var qrCard = new Panel
            {
                Location = new Point(110, 120),
                Size = new Size(280, 280),
                BackColor = Color.White
            };
            _qrBox = new PictureBox
            {
                Dock = DockStyle.Fill,
                SizeMode = PictureBoxSizeMode.CenterImage,
                BackColor = Color.White
            };
            qrCard.Controls.Add(_qrBox);

            _codeLabel = new Label
            {
                Text = "---- ---- ----",
                Font = ThemePalette.CreateMonoFont(16f, FontStyle.Bold),
                ForeColor = _p.Accent,
                TextAlign = ContentAlignment.MiddleCenter,
                AutoSize = false,
                Location = new Point(24, 412),
                Size = new Size(452, 32)
            };

            _urlBox = new TextBox
            {
                ReadOnly = true,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextSecondary,
                BorderStyle = BorderStyle.FixedSingle,
                Font = ThemePalette.CreateMonoFont(8.5f),
                Location = new Point(24, 450),
                Size = new Size(452, 24)
            };

            _timerLabel = new Label
            {
                Text = "",
                Font = ThemePalette.CreateUiFont(8.5f),
                ForeColor = _p.TextMuted,
                AutoSize = true,
                Location = new Point(24, 482)
            };

            _hintLabel = new Label
            {
                Text = "",
                Font = ThemePalette.CreateUiFont(8.5f),
                ForeColor = _p.StatusOk,
                AutoSize = true,
                Location = new Point(260, 482)
            };

            _copyCodeBtn = new PillButton
            {
                Text = "复制配对码",
                Palette = _p,
                Location = new Point(24, 510),
                Size = new Size(136, 34)
            };
            _copyCodeBtn.Click += (s, e) =>
            {
                if (_currentQr != null && !string.IsNullOrEmpty(_currentQr.Code))
                {
                    if (NativeInterop.SafeSetClipboard(_currentQr.Code))
                        _hintLabel.Text = "✓ 已复制 12 位配对码";
                }
            };

            _copyUrlBtn = new PillButton
            {
                Text = "复制配对链接",
                Palette = _p,
                Primary = true,
                Location = new Point(172, 510),
                Size = new Size(156, 34)
            };
            _copyUrlBtn.Click += (s, e) =>
            {
                if (!string.IsNullOrEmpty(_urlBox.Text))
                {
                    if (NativeInterop.SafeSetClipboard(_urlBox.Text))
                        _hintLabel.Text = "✓ 已复制完整配对链接";
                }
            };

            _refreshBtn = new PillButton
            {
                Text = "换一个码",
                Palette = _p,
                Location = new Point(340, 510),
                Size = new Size(136, 34)
            };
            _refreshBtn.Click += async (s, e) => await MintFreshAsync();

            Controls.AddRange(new Control[]
            {
                header, sub, idLabel, _principalCombo, epLabel, _endpointCombo,
                qrCard, _codeLabel, _urlBox, _timerLabel, _hintLabel,
                _copyCodeBtn, _copyUrlBtn, _refreshBtn
            });

            _countdownTimer = new System.Windows.Forms.Timer { Interval = 1000 };
            _countdownTimer.Tick += (s, e) => UpdateCountdown();
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            NativeInterop.ApplyWindowChrome(Handle, _p.IsDark);
            await MintFreshAsync();
            if (!IsDisposed && !Disposing) _countdownTimer.Start();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _countdownTimer.Stop();
            _countdownTimer.Dispose();
            if (_qrBox.Image != null) _qrBox.Image.Dispose();
            base.OnFormClosed(e);
        }

        private async Task MintFreshAsync()
        {
            if (IsDisposed || Disposing) return;
            _refreshBtn.Enabled = false;
            _hintLabel.Text = "";
            try
            {
                string want = _principalCombo.SelectedItem != null ? _principalCombo.SelectedItem.ToString() : "owner";
                var qr = await _supervisor.MintPairQrAsync(want);
                if (IsDisposed || Disposing) return;
                _currentQr = qr;
                _expiresAtUtc = DateTime.UtcNow.AddSeconds(_currentQr.ExpiresInSec);
                _codeLabel.Text = FormatGroupedCode(_currentQr.Code);
                RebuildEndpoints();
                UpdateCountdown();
            }
            catch (Exception ex)
            {
                if (IsDisposed || Disposing) return;
                _codeLabel.Text = "服务未启动";
                _urlBox.Text = ex.Message;
            }
            finally
            {
                if (!IsDisposed && !Disposing) _refreshBtn.Enabled = true;
            }
        }

        private void RebuildEndpoints()
        {
            _endpoints.Clear();
            _endpointCombo.Items.Clear();
            if (_currentQr == null) return;

            string code = _currentQr.Code;
            if (!string.IsNullOrEmpty(_supervisor.TunnelUrl))
            {
                string url = _supervisor.TunnelUrl.TrimEnd('/') + "/pair?c=" + code;
                _endpoints.Add(new KeyValuePair<string, string>("公网隧道 (HTTPS)", url));
            }
            else if (!string.IsNullOrEmpty(_currentQr.PublicUrl))
            {
                string url = _currentQr.PublicUrl.TrimEnd('/') + "/pair?c=" + code;
                _endpoints.Add(new KeyValuePair<string, string>("公网地址", url));
            }

            if (!string.IsNullOrEmpty(_currentQr.TailscaleIp))
            {
                _endpoints.Add(new KeyValuePair<string, string>("Tailscale 组网", "http://" + _currentQr.TailscaleIp + ":" + _supervisor.ActivePort + "/pair?c=" + code));
            }
            if (!string.IsNullOrEmpty(_currentQr.LanIp))
            {
                _endpoints.Add(new KeyValuePair<string, string>("局域网 Wi-Fi", "http://" + _currentQr.LanIp + ":" + _supervisor.ActivePort + "/pair?c=" + code));
            }
            _endpoints.Add(new KeyValuePair<string, string>("本机回环", _supervisor.BaseLoopbackUrl + "/pair?c=" + code));
            _endpoints.Add(new KeyValuePair<string, string>("仅 12 位配对码", code));

            foreach (var kv in _endpoints) _endpointCombo.Items.Add(kv.Key);
            _endpointCombo.SelectedIndex = 0;
        }

        private void RenderSelectedEndpoint()
        {
            if (IsDisposed || Disposing || _currentQr == null || _endpointCombo.SelectedIndex < 0 || _endpointCombo.SelectedIndex >= _endpoints.Count) return;
            string payload = _endpoints[_endpointCombo.SelectedIndex].Value;
            _urlBox.Text = payload;

            var old = _qrBox.Image;
            if (payload == _currentQr.Url && !string.IsNullOrEmpty(_currentQr.Svg))
            {
                _qrBox.Image = QrEncoder.RenderFromSvgOrPayload(_currentQr.Svg, payload, 256);
            }
            else
            {
                string qrText = Encoding.UTF8.GetByteCount(payload) <= 213 ? payload : _currentQr.Code;
                _qrBox.Image = QrEncoder.RenderBitmap(qrText, 256);
            }
            if (old != null) old.Dispose();

            if (_supervisor.ActiveHost == "127.0.0.1" &&
                (payload.StartsWith("http://192.", StringComparison.Ordinal) ||
                 payload.StartsWith("http://10.", StringComparison.Ordinal) ||
                 payload.StartsWith("http://172.", StringComparison.Ordinal)))
            {
                _hintLabel.ForeColor = _p.StatusWarn;
                _hintLabel.Text = "提示：局域网访问需在控制台中开启局域网监听 (0.0.0.0)";
            }
            else
            {
                _hintLabel.ForeColor = _p.StatusOk;
            }
        }

        private void UpdateCountdown()
        {
            if (IsDisposed || Disposing || _currentQr == null) return;
            var rem = _expiresAtUtc - DateTime.UtcNow;
            if (rem.TotalSeconds <= 0)
            {
                _timerLabel.Text = "配对码已过期，请点击「换一个码」";
            }
            else
            {
                _timerLabel.Text = string.Format("剩余有效期 {0:D2}:{1:D2}", (int)rem.TotalMinutes, rem.Seconds);
            }
        }

        private static string FormatGroupedCode(string code)
        {
            if (string.IsNullOrEmpty(code) || code.Length != 12) return code ?? "";
            return code.Substring(0, 4) + "  " + code.Substring(4, 4) + "  " + code.Substring(8, 4);
        }
    }

    internal sealed class ControlCenterDialog : Form
    {
        private readonly DaemonSupervisor _supervisor;
        private readonly RuntimePaths _paths;
        private readonly ThemePalette _p;
        private readonly Action _onConfigSaved;
        private readonly TabControl _tabs;

        private Label _statusSummary;
        private ComboBox _bindHostCombo;
        private string _customHostValue;
        private NumericUpDown _portInput;
        private CheckBox _allowSendCheck;
        private CheckBox _autostartCheck;
        private TextBox _endpointsText;
        private Label _tunnelStatusLabel;
        private PillButton _startStopBtn;
        private PillButton _restartBtn;
        private PillButton _tunnelBtn;

        private ListView _devicesList;
        private ListView _doctorList;
        private Label _doctorSummary;
        private TextBox _logsBox;

        public ControlCenterDialog(DaemonSupervisor supervisor, RuntimePaths paths, ThemePalette palette, Icon appIcon, int initialTab, Action onConfigSaved)
        {
            _supervisor = supervisor;
            _paths = paths;
            _p = palette;
            _onConfigSaved = onConfigSaved;

            Text = "Baton 主机控制台";
            Icon = appIcon;
            StartPosition = FormStartPosition.CenterParent;
            MinimumSize = new Size(720, 540);
            Size = new Size(760, 580);
            BackColor = _p.BgCanvas;
            ForeColor = _p.TextPrimary;
            Font = ThemePalette.CreateUiFont(9.2f);

            _tabs = new TabControl
            {
                Dock = DockStyle.Fill,
                Padding = new Point(14, 6)
            };

            var tabService = new TabPage("服务与自启") { BackColor = _p.BgCanvas, ForeColor = _p.TextPrimary, Padding = new Padding(18) };
            var tabDevices = new TabPage("已连接设备") { BackColor = _p.BgCanvas, ForeColor = _p.TextPrimary, Padding = new Padding(18) };
            var tabDoctor = new TabPage("环境诊断 (Doctor)") { BackColor = _p.BgCanvas, ForeColor = _p.TextPrimary, Padding = new Padding(18) };
            var tabLogs = new TabPage("运行日志") { BackColor = _p.BgCanvas, ForeColor = _p.TextPrimary, Padding = new Padding(18) };

            BuildServiceTab(tabService);
            BuildDevicesTab(tabDevices);
            BuildDoctorTab(tabDoctor);
            BuildLogsTab(tabLogs);

            _tabs.TabPages.AddRange(new[] { tabService, tabDevices, tabDoctor, tabLogs });
            if (initialTab >= 0 && initialTab < _tabs.TabCount) _tabs.SelectedIndex = initialTab;
            _tabs.SelectedIndexChanged += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                if (_tabs.SelectedIndex == 1) await ReloadDevicesAsync();
                else if (_tabs.SelectedIndex == 2 && _doctorList.Items.Count == 0) await RunDoctorUiAsync();
                else if (_tabs.SelectedIndex == 3) RefreshLogsUi();
            };

            Controls.Add(_tabs);
            _supervisor.StateChanged += OnSupervisorStateChanged;
        }

        protected override async void OnShown(EventArgs e)
        {
            base.OnShown(e);
            NativeInterop.ApplyWindowChrome(Handle, _p.IsDark);
            UpdateServiceUi();
            if (_tabs.SelectedIndex == 2) await RunDoctorUiAsync();
            else if (_tabs.SelectedIndex == 3) RefreshLogsUi();
            else await ReloadDevicesAsync();
        }

        protected override void OnFormClosed(FormClosedEventArgs e)
        {
            _supervisor.StateChanged -= OnSupervisorStateChanged;
            base.OnFormClosed(e);
        }

        private void OnSupervisorStateChanged()
        {
            if (IsDisposed || Disposing || !IsHandleCreated) return;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (!IsDisposed && !Disposing) UpdateServiceUi();
                }));
            }
            catch { }
        }

        private void BuildServiceTab(TabPage page)
        {
            _statusSummary = new Label
            {
                Font = ThemePalette.CreateUiFont(11f, FontStyle.Bold),
                ForeColor = _p.TextPrimary,
                AutoSize = true,
                Location = new Point(20, 18)
            };

            _startStopBtn = new PillButton { Palette = _p, Primary = true, Location = new Point(20, 52), Size = new Size(128, 34) };
            _startStopBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                _startStopBtn.Enabled = false;
                try
                {
                    if (_supervisor.State == DaemonState.RunningOwned || _supervisor.State == DaemonState.RunningAttached)
                        await _supervisor.StopDaemonAsync(true);
                    else
                        await _supervisor.StartDaemonAsync();
                }
                finally
                {
                    if (!IsDisposed && !Disposing) { _startStopBtn.Enabled = true; UpdateServiceUi(); }
                }
            };

            _restartBtn = new PillButton { Text = "重启守护进程", Palette = _p, Location = new Point(158, 52), Size = new Size(128, 34) };
            _restartBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                _restartBtn.Enabled = false;
                try
                {
                    await _supervisor.RestartDaemonAsync();
                    if (!IsDisposed && !Disposing && _onConfigSaved != null) _onConfigSaved();
                }
                finally
                {
                    if (!IsDisposed && !Disposing) { _restartBtn.Enabled = true; UpdateServiceUi(); }
                }
            };

            var openDataBtn = new PillButton { Text = "打开数据目录 (~/.baton)", Palette = _p, Location = new Point(296, 52), Size = new Size(184, 34) };
            openDataBtn.Click += (s, e) =>
            {
                string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                if (string.IsNullOrWhiteSpace(winDir)) winDir = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
                Process.Start(new ProcessStartInfo(Path.Combine(winDir, "explorer.exe"), NativeInterop.QuoteCommandLineArg(_paths.BatonDataDir)) { UseShellExecute = false });
            };

            var cfgGroup = new GroupBox
            {
                Text = "监听与安全策略（保存后重启守护进程生效）",
                ForeColor = _p.TextSecondary,
                Location = new Point(20, 102),
                Size = new Size(680, 146)
            };

            var hostLbl = new Label { Text = "监听范围：", AutoSize = true, ForeColor = _p.TextPrimary, Location = new Point(18, 32) };
            _bindHostCombo = new ComboBox
            {
                DropDownStyle = ComboBoxStyle.DropDownList,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary,
                Location = new Point(100, 28),
                Width = 270
            };
            _bindHostCombo.Items.Add("127.0.0.1（仅本机 + Cloudflare 隧道安全模式）");
            _bindHostCombo.Items.Add("0.0.0.0（允许局域网 Wi-Fi 与 Tailscale 直连）");

            var portLbl = new Label { Text = "端口：", AutoSize = true, ForeColor = _p.TextPrimary, Location = new Point(392, 32) };
            _portInput = new NumericUpDown
            {
                Minimum = 1,
                Maximum = 65535,
                Location = new Point(444, 28),
                Width = 86,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary
            };

            _allowSendCheck = new CheckBox
            {
                Text = "允许远程设备发送消息与继续轮次（取消勾选则为只读监控模式）",
                AutoSize = true,
                ForeColor = _p.TextPrimary,
                Location = new Point(18, 68)
            };

            _autostartCheck = new CheckBox
            {
                Text = "开机登录 Windows 时自动启动 Baton 并静默驻留系统托盘（超低内存模式）",
                AutoSize = true,
                ForeColor = _p.TextPrimary,
                Location = new Point(18, 100),
                Checked = NativeInterop.IsAutostartEnabled()
            };
            _autostartCheck.CheckedChanged += (s, e) =>
            {
                try
                {
                    string exe = Process.GetCurrentProcess().MainModule.FileName;
                    NativeInterop.SetAutostartEnabled(_autostartCheck.Checked, exe);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, ex.Message, "设置开机自启失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            };

            var saveCfgBtn = new PillButton { Text = "保存并应用", Palette = _p, Primary = true, Location = new Point(552, 26), Size = new Size(110, 32) };
            saveCfgBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                string host;
                if (_bindHostCombo.SelectedIndex == 1) host = "0.0.0.0";
                else if (_bindHostCombo.SelectedIndex == 2 && !string.IsNullOrEmpty(_customHostValue)) host = _customHostValue;
                else host = "127.0.0.1";

                int port = (int)_portInput.Value;
                try
                {
                    _supervisor.SaveConfig(host, port, _allowSendCheck.Checked);
                }
                catch (Exception ex)
                {
                    MessageBox.Show(this, ex.Message, "保存配置失败", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    return;
                }

                saveCfgBtn.Enabled = false;
                try
                {
                    await _supervisor.RestartDaemonAsync();
                    if (!IsDisposed && !Disposing && _onConfigSaved != null) _onConfigSaved();
                }
                finally
                {
                    if (!IsDisposed && !Disposing) { saveCfgBtn.Enabled = true; UpdateServiceUi(); }
                }
            };

            cfgGroup.Controls.AddRange(new Control[] { hostLbl, _bindHostCombo, portLbl, _portInput, saveCfgBtn, _allowSendCheck, _autostartCheck });

            var cfg = _supervisor.ReadConfig();
            if (cfg.Host == "0.0.0.0")
            {
                _bindHostCombo.SelectedIndex = 1;
            }
            else if (cfg.Host == "127.0.0.1" || string.IsNullOrWhiteSpace(cfg.Host))
            {
                _bindHostCombo.SelectedIndex = 0;
            }
            else
            {
                // Preserve user's custom bind IP/address (e.g. Tailscale 100.x.y.z or ::1) without clobbering
                _customHostValue = cfg.Host;
                _bindHostCombo.Items.Add(cfg.Host + "（保留自定义绑定地址）");
                _bindHostCombo.SelectedIndex = 2;
            }
            _portInput.Value = Math.Min(65535, Math.Max(1, cfg.Port));
            _allowSendCheck.Checked = cfg.AllowSend;

            var tunnelGroup = new GroupBox
            {
                Text = "Cloudflare Quick Tunnel（免公网 IP 加密外网访问）",
                ForeColor = _p.TextSecondary,
                Location = new Point(20, 262),
                Size = new Size(680, 82)
            };

            _tunnelStatusLabel = new Label
            {
                AutoSize = false,
                Location = new Point(18, 28),
                Size = new Size(420, 42),
                ForeColor = _p.TextPrimary
            };

            _tunnelBtn = new PillButton { Palette = _p, Location = new Point(450, 26), Size = new Size(112, 34) };
            _tunnelBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                _tunnelBtn.Enabled = false;
                try
                {
                    if (_supervisor.TunnelActive) _supervisor.StopQuickTunnel();
                    else await _supervisor.StartQuickTunnelAsync();
                }
                finally
                {
                    if (!IsDisposed && !Disposing) { _tunnelBtn.Enabled = true; UpdateServiceUi(); }
                }
            };

            var copyTunnelBtn = new PillButton { Text = "复制链接", Palette = _p, Location = new Point(570, 26), Size = new Size(92, 34) };
            copyTunnelBtn.Click += (s, e) =>
            {
                if (!string.IsNullOrEmpty(_supervisor.TunnelUrl))
                    NativeInterop.SafeSetClipboard(_supervisor.TunnelUrl);
            };
            tunnelGroup.Controls.AddRange(new Control[] { _tunnelStatusLabel, _tunnelBtn, copyTunnelBtn });

            var netLbl = new Label { Text = "当前可用访问地址：", AutoSize = true, ForeColor = _p.TextSecondary, Location = new Point(20, 358) };
            _endpointsText = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary,
                BorderStyle = BorderStyle.FixedSingle,
                Font = ThemePalette.CreateMonoFont(9f),
                Location = new Point(20, 382),
                Size = new Size(680, 96)
            };

            page.Controls.AddRange(new Control[] { _statusSummary, _startStopBtn, _restartBtn, openDataBtn, cfgGroup, tunnelGroup, netLbl, _endpointsText });
        }

        private void UpdateServiceUi()
        {
            if (IsDisposed || Disposing) return;
            string stateText;
            string pidText = _supervisor.DaemonPid.HasValue ? _supervisor.DaemonPid.Value.ToString() : "-";
            switch (_supervisor.State)
            {
                case DaemonState.RunningOwned:
                    stateText = "● 运行中（桌面端托管 · PID " + pidText + " · v" + (_supervisor.ServerVersion ?? _paths.AppVersion) + "）";
                    _statusSummary.ForeColor = _p.StatusOk;
                    _startStopBtn.Text = "停止守护进程";
                    _startStopBtn.Primary = false;
                    _startStopBtn.Danger = true;
                    break;
                case DaemonState.RunningAttached:
                    stateText = "● 运行中（已连接现有守护进程 · 端口 " + _supervisor.ActivePort + "）";
                    _statusSummary.ForeColor = _p.StatusOk;
                    _startStopBtn.Text = "停止守护进程";
                    _startStopBtn.Primary = false;
                    _startStopBtn.Danger = true;
                    break;
                case DaemonState.Starting:
                    stateText = "◐ 正在启动 Baton 守护进程...";
                    _statusSummary.ForeColor = _p.StatusWarn;
                    _startStopBtn.Text = "启动中...";
                    break;
                case DaemonState.Error:
                    stateText = "✗ 异常：" + (_supervisor.LastError ?? "未知错误");
                    _statusSummary.ForeColor = _p.StatusErr;
                    _startStopBtn.Text = "重新启动";
                    _startStopBtn.Primary = true;
                    _startStopBtn.Danger = false;
                    break;
                default:
                    stateText = "○ 守护进程已停止";
                    _statusSummary.ForeColor = _p.TextSecondary;
                    _startStopBtn.Text = "启动守护进程";
                    _startStopBtn.Primary = true;
                    _startStopBtn.Danger = false;
                    break;
            }
            _statusSummary.Text = stateText + "   |   桌面宿主内存: " + NativeInterop.GetWorkingSetMb() + " MB";

            if (_supervisor.TunnelActive && !string.IsNullOrEmpty(_supervisor.TunnelUrl))
            {
                _tunnelStatusLabel.ForeColor = _p.StatusOk;
                _tunnelStatusLabel.Text = "已连通：" + _supervisor.TunnelUrl;
                _tunnelBtn.Text = "关闭隧道";
                _tunnelBtn.Danger = true;
                _tunnelBtn.Primary = false;
            }
            else if (!string.IsNullOrEmpty(_supervisor.TunnelError))
            {
                _tunnelStatusLabel.ForeColor = _p.StatusWarn;
                _tunnelStatusLabel.Text = _supervisor.TunnelError;
                _tunnelBtn.Text = "开启隧道";
                _tunnelBtn.Danger = false;
                _tunnelBtn.Primary = true;
            }
            else
            {
                _tunnelStatusLabel.ForeColor = _p.TextSecondary;
                _tunnelStatusLabel.Text = "未开启（点击右侧按钮临时分配 HTTPS 域名，无需公网端口映射）";
                _tunnelBtn.Text = "开启隧道";
                _tunnelBtn.Danger = false;
                _tunnelBtn.Primary = true;
            }

            var sb = new StringBuilder();
            sb.AppendLine("本机地址      " + _supervisor.BaseLoopbackUrl);
            if (!string.IsNullOrEmpty(_supervisor.LanIp))
                sb.AppendLine("局域网地址    http://" + _supervisor.LanIp + ":" + _supervisor.ActivePort + (_supervisor.ActiveHost == "127.0.0.1" ? "  (需切换监听范围为 0.0.0.0)" : ""));
            if (!string.IsNullOrEmpty(_supervisor.TailscaleIp))
                sb.AppendLine("Tailscale     http://" + _supervisor.TailscaleIp + ":" + _supervisor.ActivePort + (_supervisor.ActiveHost == "127.0.0.1" ? "  (需切换监听范围为 0.0.0.0)" : ""));
            if (!string.IsNullOrEmpty(_supervisor.ConfiguredPublicUrl))
            {
                string tag = _supervisor.NamedTunnelActive && !string.IsNullOrEmpty(_supervisor.NamedTunnelName)
                    ? ("  (Cloudflare 隧道 " + _supervisor.NamedTunnelName + " 运行中)")
                    : "";
                sb.AppendLine("公网域名      " + _supervisor.ConfiguredPublicUrl + tag);
            }
            if (!string.IsNullOrEmpty(_supervisor.TunnelUrl))
                sb.AppendLine("临时隧道      " + _supervisor.TunnelUrl);
            sb.Append("Node 运行时   " + (_paths.NodeExePath ?? "未安装") + " (" + (_paths.NodeVersion ?? "-") + ")");
            _endpointsText.Text = sb.ToString();
        }

        private void BuildDevicesTab(TabPage page)
        {
            var topBar = new Panel { Dock = DockStyle.Top, Height = 44 };
            var refreshBtn = new PillButton { Text = "刷新列表", Palette = _p, Location = new Point(0, 4), Size = new Size(104, 32) };
            refreshBtn.Click += async (s, e) => await ReloadDevicesAsync();

            var pairBtn = new PillButton { Text = "+ 新设备扫码配对", Palette = _p, Primary = true, Location = new Point(114, 4), Size = new Size(148, 32) };
            pairBtn.Click += async (s, e) =>
            {
                using (var dlg = new PairingDialog(_supervisor, _p, Icon)) dlg.ShowDialog(this);
                if (!IsDisposed && !Disposing) await ReloadDevicesAsync();
            };

            var revokeBtn = new PillButton { Text = "吊销选中设备", Palette = _p, Danger = true, Location = new Point(272, 4), Size = new Size(126, 32) };
            revokeBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing || _devicesList.SelectedItems.Count == 0) return;
                string devId = _devicesList.SelectedItems[0].Tag as string;
                if (string.IsNullOrEmpty(devId)) return;
                if (MessageBox.Show(this, "确定立即吊销设备 " + devId + " 的访问凭据并切断其活跃连接吗？", "确认吊销", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) == DialogResult.Yes)
                {
                    await _supervisor.RevokeDeviceAsync(devId);
                    if (!IsDisposed && !Disposing) await ReloadDevicesAsync();
                }
            };

            topBar.Controls.AddRange(new Control[] { refreshBtn, pairBtn, revokeBtn });

            _devicesList = new ListView
            {
                Dock = DockStyle.Fill,
                View = View.Details,
                FullRowSelect = true,
                GridLines = true,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary
            };
            _devicesList.Columns.Add("设备 ID", 170);
            _devicesList.Columns.Add("身份", 90);
            _devicesList.Columns.Add("最近活跃", 150);
            _devicesList.Columns.Add("客户端标识 (User-Agent)", 270);

            page.Controls.Add(_devicesList);
            page.Controls.Add(topBar);
        }

        private async Task ReloadDevicesAsync()
        {
            if (IsDisposed || Disposing) return;
            var items = await _supervisor.ListDevicesAsync();
            if (IsDisposed || Disposing) return;
            _devicesList.BeginUpdate();
            _devicesList.Items.Clear();
            foreach (var d in items)
            {
                string idText = d.Id + (d.Current ? " (本桌面端)" : "");
                string seen = d.LastSeenMs > 0
                    ? DateTimeOffset.FromUnixTimeMilliseconds(d.LastSeenMs).ToLocalTime().ToString("yyyy-MM-dd HH:mm")
                    : "-";
                var row = new ListViewItem(new[] { idText, d.PrincipalId, seen, d.UserAgent }) { Tag = d.Id };
                _devicesList.Items.Add(row);
            }
            _devicesList.EndUpdate();
        }

        private void BuildDoctorTab(TabPage page)
        {
            var topBar = new Panel { Dock = DockStyle.Top, Height = 44 };
            var runBtn = new PillButton { Text = "重新运行诊断", Palette = _p, Primary = true, Location = new Point(0, 4), Size = new Size(128, 32) };
            runBtn.Click += async (s, e) => await RunDoctorUiAsync();

            var exportBtn = new PillButton { Text = "导出诊断包 (.json)", Palette = _p, Location = new Point(138, 4), Size = new Size(148, 32) };
            exportBtn.Click += async (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                using (var sfd = new SaveFileDialog
                {
                    Filter = "JSON 诊断包 (*.json)|*.json",
                    FileName = "baton-diagnostics-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".json"
                })
                {
                    if (sfd.ShowDialog(this) == DialogResult.OK)
                    {
                        string bundle = await _supervisor.ExportDoctorBundleJsonAsync();
                        File.WriteAllText(sfd.FileName, bundle ?? "{}", new UTF8Encoding(false));
                    }
                }
            };

            _doctorSummary = new Label { AutoSize = true, Location = new Point(304, 12), ForeColor = _p.TextSecondary, Text = "点击「重新运行诊断」检查环境" };
            topBar.Controls.AddRange(new Control[] { runBtn, exportBtn, _doctorSummary });

            _doctorList = new ListView
            {
                Dock = DockStyle.Fill,
                View = View.Details,
                FullRowSelect = true,
                GridLines = true,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary
            };
            _doctorList.Columns.Add("状态", 64);
            _doctorList.Columns.Add("检查项", 130);
            _doctorList.Columns.Add("诊断详情", 260);
            _doctorList.Columns.Add("修复建议", 220);

            page.Controls.Add(_doctorList);
            page.Controls.Add(topBar);
        }

        private async Task RunDoctorUiAsync()
        {
            if (IsDisposed || Disposing) return;
            _doctorSummary.Text = "正在检查 Node、SQLite、Agent CLI 与网络...";
            var rep = await _supervisor.RunDoctorAsync();
            if (IsDisposed || Disposing) return;
            _doctorList.BeginUpdate();
            _doctorList.Items.Clear();
            foreach (var c in rep.Checks)
            {
                string mark = c.Status == "ok" ? "✓ 正常" : (c.Status == "warn" ? "! 警告" : "✗ 异常");
                _doctorList.Items.Add(new ListViewItem(new[] { mark, c.Id, c.Detail, c.Fix }));
            }
            _doctorList.EndUpdate();
            _doctorSummary.ForeColor = rep.Ok ? _p.StatusOk : _p.StatusWarn;
            _doctorSummary.Text = rep.Ok ? "✓ 所有核心检查项通过 (v" + rep.Version + ")" : "! 部分检查项存在提示，请查看右侧建议";
        }

        private void BuildLogsTab(TabPage page)
        {
            var topBar = new Panel { Dock = DockStyle.Top, Height = 44 };
            var refreshBtn = new PillButton { Text = "刷新日志", Palette = _p, Primary = true, Location = new Point(0, 4), Size = new Size(104, 32) };
            refreshBtn.Click += (s, e) => RefreshLogsUi();

            var copyBtn = new PillButton { Text = "复制全部", Palette = _p, Location = new Point(114, 4), Size = new Size(104, 32) };
            copyBtn.Click += (s, e) =>
            {
                if (!string.IsNullOrEmpty(_logsBox.Text))
                    NativeInterop.SafeSetClipboard(_logsBox.Text);
            };

            topBar.Controls.AddRange(new Control[] { refreshBtn, copyBtn });

            _logsBox = new TextBox
            {
                Dock = DockStyle.Fill,
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Both,
                WordWrap = false,
                BackColor = _p.BgSurface,
                ForeColor = _p.TextPrimary,
                Font = ThemePalette.CreateMonoFont(8.8f)
            };

            page.Controls.Add(_logsBox);
            page.Controls.Add(topBar);
        }

        private void RefreshLogsUi()
        {
            if (IsDisposed || Disposing) return;
            _logsBox.Text = _supervisor.GetLogsSnapshot();
            _logsBox.SelectionStart = _logsBox.TextLength;
            _logsBox.ScrollToCaret();
        }
    }
}

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Baton.Desktop
{
    internal sealed class MainForm : Form
    {
        private const string BridgeInitScript = @"
(function () {
  if (!window.chrome || !window.chrome.webview) return;
  var pending = {};
  var seq = 0;
  var listeners = [];
  window.chrome.webview.addEventListener('message', function (ev) {
    var msg = ev.data;
    if (typeof msg === 'string') {
      try { msg = JSON.parse(msg); } catch (e) { return; }
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'response' && msg.id && pending[msg.id]) {
      var entry = pending[msg.id];
      delete pending[msg.id];
      if (msg.ok === false) entry.reject(new Error(msg.error || 'Desktop host error'));
      else entry.resolve(msg.data);
    } else if (msg.type === 'state' && msg.data) {
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](msg.data); } catch (e) {}
      }
    }
  });
  function invoke(action, payload) {
    return new Promise(function (resolve, reject) {
      var id = 'req_' + (++seq) + '_' + Date.now();
      pending[id] = { resolve: resolve, reject: reject };
      window.chrome.webview.postMessage(JSON.stringify({ id: id, action: action, payload: payload || {} }));
      setTimeout(function () {
        if (pending[id]) {
          delete pending[id];
          reject(new Error('Desktop host request timed out'));
        }
      }, 35000);
    });
  }
  window.__BATON_DESKTOP__ = {
    isDesktopApp: true,
    invoke: invoke,
    onState: function (fn) {
      listeners.push(fn);
      return function () {
        var idx = listeners.indexOf(fn);
        if (idx >= 0) listeners.splice(idx, 1);
      };
    }
  };
  function notifyTheme() {
    var t = document.documentElement.getAttribute('data-theme');
    if (t === 'dark' || t === 'light') {
      window.chrome.webview.postMessage(JSON.stringify({ action: 'syncTheme', payload: { dark: t === 'dark' } }));
    }
  }
  if (document.documentElement) {
    notifyTheme();
    new MutationObserver(notifyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  } else {
    document.addEventListener('DOMContentLoaded', function () {
      notifyTheme();
      new MutationObserver(notifyTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    });
  }
})();
";

        private readonly RuntimePaths _paths;
        private readonly AppOptions _options;
        private readonly DaemonSupervisor _supervisor;
        private readonly AppUpdater _updater;
        private readonly Icon _appIcon;

        private ThemePalette _palette;
        private Panel _contentHost;
        private Panel _placeholderPanel;
        private Panel _placeholderTitleBar;
        private Panel _placeholderCard;
        private Label _placeholderTitle;
        private Label _placeholderDetail;
        private Panel _placeholderBtnRow;
        private PillButton _placeholderRetryBtn;
        private PillButton _placeholderActionBtn;
        private CaptionGlyphButton _capMinBtn;
        private CaptionGlyphButton _capMaxBtn;
        private CaptionGlyphButton _capCloseBtn;

        private WebView2 _webView;
        private uint _lastWebViewBrowserPid;
        private bool _webViewInitializing;
        private string _lastVisitedPath = "/";
        private bool _exitingExplicitly;
        private bool _cleanedUp;
        private bool _lastMaximized;

        private NotifyIcon _trayIcon;
        private ContextMenuStrip _trayMenu;
        private ToolStripMenuItem _trayDaemonItem;
        private ToolStripMenuItem _trayTunnelItem;
        private ToolStripMenuItem _trayAutostartItem;
        private ToolStripMenuItem _trayUpdateItem;

        private static string ResolveExplorerExe()
        {
            string winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            if (string.IsNullOrWhiteSpace(winDir)) winDir = Environment.GetEnvironmentVariable("SystemRoot") ?? @"C:\Windows";
            return Path.Combine(winDir, "explorer.exe");
        }

        private static bool IsSafeDriveDirectoryPath(string p)
        {
            if (string.IsNullOrWhiteSpace(p) || p.Length < 3) return false;
            for (int i = 0; i < p.Length; i++)
            {
                if (char.IsControl(p[i])) return false;
            }
            if (p.StartsWith(@"\\", StringComparison.Ordinal)) return false;
            return char.IsLetter(p[0]) && p[1] == ':' && (p[2] == '\\' || p[2] == '/');
        }

        private static Color FrameColorFor(bool dark)
        {
            // Matches Baton packages/tokens/tokens.css `--bg-frame` (#edeef1 light / #0d0d0f dark)
            return dark ? Color.FromArgb(13, 13, 15) : Color.FromArgb(237, 238, 241);
        }

        public MainForm(RuntimePaths paths, AppOptions options, Icon appIcon)
        {
            _paths = paths;
            _options = options ?? new AppOptions();
            _appIcon = appIcon;

            bool dark = NativeInterop.LoadSavedDarkTheme(_paths.LocalAppStorageDir) ?? NativeInterop.IsWindowsDarkTheme();
            _palette = ThemePalette.ForTheme(dark);
            _supervisor = new DaemonSupervisor(paths, _options);
            _updater = new AppUpdater(paths, _options);

            Text = "Baton";
            Icon = _appIcon;
            FormBorderStyle = FormBorderStyle.Sizable;
            ControlBox = true;
            MinimizeBox = true;
            MaximizeBox = true;
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new Size(900, 600);
            Size = new Size(1280, 820);
            Padding = new Padding(3, 2, 3, 3);
            BackColor = FrameColorFor(dark);
            ForeColor = _palette.TextPrimary;
            Font = ThemePalette.CreateUiFont(9f);
            DoubleBuffered = true;

            BuildContentHost();
            BuildTrayIcon();

            _supervisor.StateChanged += OnDaemonStateChanged;
            _updater.StateChanged += OnUpdaterStateChanged;

            if (_options.StartInTray)
            {
                WindowState = FormWindowState.Minimized;
                ShowInTaskbar = false;
                Opacity = 0;
            }
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == NativeInterop.WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
            {
                if (NativeInterop.IsZoomed(Handle))
                {
                    var nc = (NativeInterop.NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NativeInterop.NCCALCSIZE_PARAMS));
                    int pad = NativeInterop.GetSystemMetrics(NativeInterop.SM_CXPADDEDBORDER);
                    int frameX = NativeInterop.GetSystemMetrics(NativeInterop.SM_CXFRAME) + pad;
                    int frameY = NativeInterop.GetSystemMetrics(NativeInterop.SM_CYFRAME) + pad;
                    nc.rgrc0.Left += frameX;
                    nc.rgrc0.Top += frameY;
                    nc.rgrc0.Right -= frameX;
                    nc.rgrc0.Bottom -= frameY;
                    Marshal.StructureToPtr(nc, m.LParam, false);
                }
                m.Result = IntPtr.Zero;
                return;
            }

            if (m.Msg == NativeInterop.WM_NCHITTEST)
            {
                base.WndProc(ref m);
                if (WindowState == FormWindowState.Normal && (int)m.Result == NativeInterop.HTCLIENT)
                {
                    long lp = m.LParam.ToInt64();
                    int sx = (short)(lp & 0xFFFF);
                    int sy = (short)((lp >> 16) & 0xFFFF);
                    Point pt = PointToClient(new Point(sx, sy));
                    const int edge = 6;
                    bool left = pt.X <= edge;
                    bool right = pt.X >= ClientSize.Width - edge;
                    bool top = pt.Y <= edge;
                    bool bottom = pt.Y >= ClientSize.Height - edge;

                    if (top && left) m.Result = (IntPtr)NativeInterop.HTTOPLEFT;
                    else if (top && right) m.Result = (IntPtr)NativeInterop.HTTOPRIGHT;
                    else if (bottom && left) m.Result = (IntPtr)NativeInterop.HTBOTTOMLEFT;
                    else if (bottom && right) m.Result = (IntPtr)NativeInterop.HTBOTTOMRIGHT;
                    else if (left) m.Result = (IntPtr)NativeInterop.HTLEFT;
                    else if (right) m.Result = (IntPtr)NativeInterop.HTRIGHT;
                    else if (top) m.Result = (IntPtr)NativeInterop.HTTOP;
                    else if (bottom) m.Result = (IntPtr)NativeInterop.HTBOTTOM;
                }
                return;
            }

            base.WndProc(ref m);
        }

        protected override void OnResize(EventArgs e)
        {
            base.OnResize(e);
            bool maximized = WindowState == FormWindowState.Maximized;
            Padding targetPad = maximized ? Padding.Empty : new Padding(3, 2, 3, 3);
            if (Padding != targetPad) Padding = targetPad;

            if (_lastMaximized != maximized)
            {
                _lastMaximized = maximized;
                if (_capMaxBtn != null)
                {
                    _capMaxBtn.Maximized = maximized;
                    _capMaxBtn.Invalidate();
                }
                BroadcastHostStateToWebView();
            }
            LayoutPlaceholderCard();
        }

        private void BuildContentHost()
        {
            Color frameBg = FrameColorFor(_palette.IsDark);
            _contentHost = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = frameBg
            };

            _placeholderPanel = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = frameBg
            };

            // Native frameless top bar shown during startup or error recovery so the window stays modern & draggable
            _placeholderTitleBar = new Panel
            {
                Dock = DockStyle.Top,
                Height = 38,
                BackColor = frameBg
            };
            _placeholderTitleBar.Paint += (s, e) =>
            {
                e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
                ThemePalette.DrawBatonMark(e.Graphics, new Rectangle(14, 10, 18, 18), _palette.IsDark);
                using (var brandFont = ThemePalette.CreateUiFont(10f, FontStyle.Bold))
                {
                    TextRenderer.DrawText(
                        e.Graphics,
                        "baton",
                        brandFont,
                        new Rectangle(38, 0, 120, _placeholderTitleBar.Height),
                        _palette.TextPrimary,
                        TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPrefix);
                }
                using (var pen = new Pen(_palette.Border, 1f))
                {
                    e.Graphics.DrawLine(pen, 0, _placeholderTitleBar.Height - 1, _placeholderTitleBar.Width, _placeholderTitleBar.Height - 1);
                }
            };
            _placeholderTitleBar.MouseDown += (s, e) =>
            {
                if (e.Button == MouseButtons.Left && e.Clicks == 1)
                {
                    NativeInterop.BeginNativeWindowDrag(Handle);
                }
                else if (e.Button == MouseButtons.Right)
                {
                    Point screenPt = _placeholderTitleBar.PointToScreen(e.Location);
                    NativeInterop.ShowNativeSystemMenu(Handle, screenPt.X, screenPt.Y);
                }
            };
            _placeholderTitleBar.DoubleClick += (s, e) => ToggleMaximizeWindow();

            _capCloseBtn = new CaptionGlyphButton(CaptionGlyphKind.Close, _palette) { Dock = DockStyle.Right, Width = 46 };
            _capCloseBtn.Click += (s, e) => Close();
            _capMaxBtn = new CaptionGlyphButton(CaptionGlyphKind.Maximize, _palette) { Dock = DockStyle.Right, Width = 46 };
            _capMaxBtn.Click += (s, e) => ToggleMaximizeWindow();
            _capMinBtn = new CaptionGlyphButton(CaptionGlyphKind.Minimize, _palette) { Dock = DockStyle.Right, Width = 46 };
            _capMinBtn.Click += (s, e) => WindowState = FormWindowState.Minimized;

            _placeholderTitleBar.Controls.Add(_capMinBtn);
            _placeholderTitleBar.Controls.Add(_capMaxBtn);
            _placeholderTitleBar.Controls.Add(_capCloseBtn);

            _placeholderCard = new Panel
            {
                Size = new Size(520, 272),
                BackColor = _palette.BgSurface
            };
            _placeholderCard.Paint += (s, e) =>
            {
                var g = e.Graphics;
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                g.Clear(FrameColorFor(_palette.IsDark));
                var cardRect = new Rectangle(1, 1, _placeholderCard.Width - 3, _placeholderCard.Height - 3);
                using (var path = ThemePalette.RoundedRect(cardRect, 14))
                using (var bg = new SolidBrush(_palette.BgSurface))
                using (var borderPen = new Pen(_palette.Border, 1f))
                {
                    g.FillPath(bg, path);
                    g.DrawPath(borderPen, path);
                }
                ThemePalette.DrawBatonMark(g, new Rectangle((_placeholderCard.Width - 44) / 2, 28, 44, 44), _palette.IsDark);
            };

            _placeholderTitle = new Label
            {
                AutoSize = false,
                TextAlign = ContentAlignment.MiddleCenter,
                Font = ThemePalette.CreateUiFont(14.5f, FontStyle.Bold),
                ForeColor = _palette.TextPrimary,
                BackColor = _palette.BgSurface,
                Location = new Point(28, 86),
                Size = new Size(464, 32),
                Text = "Baton"
            };

            _placeholderDetail = new Label
            {
                AutoSize = false,
                TextAlign = ContentAlignment.TopCenter,
                Font = ThemePalette.CreateUiFont(9.5f),
                ForeColor = _palette.TextSecondary,
                BackColor = _palette.BgSurface,
                Location = new Point(36, 126),
                Size = new Size(448, 66),
                Text = "正在连接本地服务…"
            };

            _placeholderBtnRow = new Panel
            {
                Location = new Point(28, 204),
                Size = new Size(464, 44),
                BackColor = _palette.BgSurface,
                Visible = false
            };

            _placeholderRetryBtn = new PillButton
            {
                Text = "重试连接",
                Primary = true,
                Palette = _palette,
                Size = new Size(124, 36),
                Location = new Point(74, 4)
            };
            _placeholderRetryBtn.Click += async (s, e) => await RetryStartDaemonAsync();

            _placeholderActionBtn = new PillButton
            {
                Text = "打开诊断与服务设置",
                Primary = false,
                Palette = _palette,
                Size = new Size(176, 36),
                Location = new Point(210, 4)
            };
            _placeholderActionBtn.Click += (s, e) => OpenControlCenter(0);

            _placeholderBtnRow.Controls.Add(_placeholderRetryBtn);
            _placeholderBtnRow.Controls.Add(_placeholderActionBtn);

            _placeholderCard.Controls.Add(_placeholderTitle);
            _placeholderCard.Controls.Add(_placeholderDetail);
            _placeholderCard.Controls.Add(_placeholderBtnRow);

            _placeholderPanel.Controls.Add(_placeholderCard);
            _placeholderPanel.Controls.Add(_placeholderTitleBar);
            _placeholderPanel.Resize += (s, e) => LayoutPlaceholderCard();

            _contentHost.Controls.Add(_placeholderPanel);
            Controls.Add(_contentHost);
            LayoutPlaceholderCard();
        }

        private void LayoutPlaceholderCard()
        {
            if (_placeholderPanel == null || _placeholderCard == null || _placeholderPanel.IsDisposed) return;
            int topBarH = _placeholderTitleBar != null ? _placeholderTitleBar.Height : 0;
            int availH = Math.Max(0, _placeholderPanel.ClientSize.Height - topBarH);
            int x = Math.Max(16, (_placeholderPanel.ClientSize.Width - _placeholderCard.Width) / 2);
            int y = topBarH + Math.Max(16, (availH - _placeholderCard.Height) / 2);
            _placeholderCard.Location = new Point(x, y);
        }

        private void ToggleMaximizeWindow()
        {
            WindowState = WindowState == FormWindowState.Maximized
                ? FormWindowState.Normal
                : FormWindowState.Maximized;
        }

        private async Task RetryStartDaemonAsync()
        {
            if (IsDisposed || Disposing) return;
            _placeholderTitle.Text = "Baton";
            _placeholderDetail.Text = "正在重新连接本地服务…";
            _placeholderBtnRow.Visible = false;
            bool ok = await _supervisor.StartDaemonAsync();
            if (IsDisposed || Disposing) return;
            UpdateStatusChrome();
            if (ok)
            {
                await EnsureWorkspaceLoadedAsync();
            }
            else
            {
                ShowPlaceholderError("无法启动本地服务", _supervisor.LastError ?? "请打开诊断控制台检查运行环境与日志。");
            }
        }

        private void ApplyDynamicTheme(bool dark)
        {
            if (IsDisposed || Disposing) return;
            NativeInterop.SaveDarkTheme(_paths.LocalAppStorageDir, dark);
            if (_palette.IsDark == dark) return;

            _palette = ThemePalette.ForTheme(dark);
            Color frameBg = FrameColorFor(dark);
            BackColor = frameBg;
            if (_contentHost != null) _contentHost.BackColor = frameBg;
            if (_placeholderPanel != null) _placeholderPanel.BackColor = frameBg;
            if (_placeholderTitleBar != null) { _placeholderTitleBar.BackColor = frameBg; _placeholderTitleBar.Invalidate(); }
            if (_placeholderCard != null) { _placeholderCard.BackColor = _palette.BgSurface; _placeholderCard.Invalidate(); }
            if (_placeholderTitle != null) { _placeholderTitle.ForeColor = _palette.TextPrimary; _placeholderTitle.BackColor = _palette.BgSurface; }
            if (_placeholderDetail != null) { _placeholderDetail.ForeColor = _palette.TextSecondary; _placeholderDetail.BackColor = _palette.BgSurface; }
            if (_placeholderBtnRow != null) _placeholderBtnRow.BackColor = _palette.BgSurface;
            if (_placeholderRetryBtn != null) { _placeholderRetryBtn.Palette = _palette; _placeholderRetryBtn.Invalidate(); }
            if (_placeholderActionBtn != null) { _placeholderActionBtn.Palette = _palette; _placeholderActionBtn.Invalidate(); }
            if (_capMinBtn != null) _capMinBtn.UpdatePalette(_palette);
            if (_capMaxBtn != null) _capMaxBtn.UpdatePalette(_palette);
            if (_capCloseBtn != null) _capCloseBtn.UpdatePalette(_palette);
            if (_webView != null) _webView.DefaultBackgroundColor = frameBg;
            if (_trayMenu != null) _trayMenu.Renderer = new ThemedMenuRenderer(_palette);
            if (IsHandleCreated) NativeInterop.ApplyWindowChrome(Handle, dark);
        }

        private void BuildTrayIcon()
        {
            _trayMenu = new ContextMenuStrip
            {
                Renderer = new ThemedMenuRenderer(_palette),
                Font = ThemePalette.CreateUiFont(9f)
            };

            var openItem = new ToolStripMenuItem("打开 Baton") { Font = ThemePalette.CreateUiFont(9f, FontStyle.Bold) };
            openItem.Click += (s, e) => RestoreFromTray();

            var pairItem = new ToolStripMenuItem("扫码连接手机…");
            pairItem.Click += (s, e) => OpenPairingFromTrayOrWindow();

            _trayTunnelItem = new ToolStripMenuItem("开启 Cloudflare 公网隧道");
            _trayTunnelItem.Click += async (s, e) => await ToggleQuickTunnelFromTrayAsync();

            _trayDaemonItem = new ToolStripMenuItem("后台服务: 初始化中…");
            var startSub = new ToolStripMenuItem("启动守护进程");
            startSub.Click += async (s, e) =>
            {
                await _supervisor.StartDaemonAsync();
                if (!IsDisposed && !Disposing && Visible) await EnsureWorkspaceLoadedAsync();
            };
            var restartSub = new ToolStripMenuItem("重启守护进程");
            restartSub.Click += async (s, e) =>
            {
                await _supervisor.RestartDaemonAsync();
                if (!IsDisposed && !Disposing && Visible) await ReloadWorkspaceAsync();
            };
            var stopSub = new ToolStripMenuItem("停止守护进程");
            stopSub.Click += async (s, e) => await _supervisor.StopDaemonAsync(true);
            _trayDaemonItem.DropDownItems.AddRange(new ToolStripItem[] { startSub, restartSub, stopSub });

            _trayAutostartItem = new ToolStripMenuItem("开机自动启动 (托盘静默驻留)")
            {
                Checked = NativeInterop.IsAutostartEnabled()
            };
            _trayAutostartItem.Click += (s, e) =>
            {
                bool next = !_trayAutostartItem.Checked;
                try
                {
                    NativeInterop.SetAutostartEnabled(next, Process.GetCurrentProcess().MainModule.FileName);
                    _trayAutostartItem.Checked = next;
                    BroadcastHostStateToWebView();
                }
                catch (Exception ex)
                {
                    MessageBox.Show(ex.Message, "Baton", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            };

            _trayUpdateItem = new ToolStripMenuItem("检查更新…");
            _trayUpdateItem.Click += async (s, e) =>
            {
                if (_updater.State == "available")
                {
                    TriggerInstallUpdate();
                    return;
                }
                bool found = await _updater.CheckForUpdateAsync(false);
                if (IsDisposed || Disposing) return;
                if (found)
                {
                    RestoreFromTray();
                    if (MessageBox.Show(
                        this,
                        "发现 Baton 新版本 v" + _updater.LatestVersion + "，是否立即下载并重启安装？",
                        "Baton 更新",
                        MessageBoxButtons.YesNo,
                        MessageBoxIcon.Information) == DialogResult.Yes)
                    {
                        TriggerInstallUpdate();
                    }
                }
                else if (_updater.State == "upToDate")
                {
                    MessageBox.Show("当前已是最新版本 (v" + _paths.AppVersion + ")。", "Baton 更新", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                else if (!string.IsNullOrEmpty(_updater.Error))
                {
                    MessageBox.Show(_updater.Error, "Baton 更新", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
            };

            var controlItem = new ToolStripMenuItem("诊断与日志控制台…");
            controlItem.Click += (s, e) => { RestoreFromTray(); OpenControlCenter(0); };

            var browserItem = new ToolStripMenuItem("在系统浏览器中打开");
            browserItem.Click += (s, e) => OpenInSystemBrowser();

            var dataDirItem = new ToolStripMenuItem("打开数据目录 (~/.baton)");
            dataDirItem.Click += (s, e) => Process.Start(new ProcessStartInfo(ResolveExplorerExe(), NativeInterop.QuoteCommandLineArg(_paths.BatonDataDir)) { UseShellExecute = false });

            var exitItem = new ToolStripMenuItem("退出 Baton");
            exitItem.Click += async (s, e) => await ExitApplicationAsync();

            _trayMenu.Items.AddRange(new ToolStripItem[]
            {
                openItem,
                new ToolStripSeparator(),
                pairItem,
                _trayTunnelItem,
                _trayDaemonItem,
                new ToolStripSeparator(),
                _trayAutostartItem,
                _trayUpdateItem,
                controlItem,
                browserItem,
                dataDirItem,
                new ToolStripSeparator(),
                exitItem
            });

            _trayIcon = new NotifyIcon
            {
                Icon = _appIcon,
                Text = "Baton",
                ContextMenuStrip = _trayMenu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => RestoreFromTray();
            _trayIcon.MouseClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) RestoreFromTray();
            };
        }

        protected override async void OnLoad(EventArgs e)
        {
            base.OnLoad(e);
            NativeInterop.ApplyWindowChrome(Handle, _palette.IsDark);
            NativeInterop.ApplyFramelessWindowFrame(Handle);

            if (!string.IsNullOrEmpty(_options.SmokeTestReportPath))
            {
                await RunAutomatedSmokeTestAsync(_options.SmokeTestReportPath);
                return;
            }

            bool ok = await _supervisor.StartDaemonAsync();
            if (IsDisposed || Disposing) return;
            UpdateStatusChrome();

            // Quiet background update check against YIOYIOIOI/baton public releases
            if (!string.Equals(Environment.GetEnvironmentVariable("BATON_NO_CLI_PROBES"), "1", StringComparison.Ordinal))
            {
                Task _ = Task.Run(async () =>
                {
                    await Task.Delay(4000).ConfigureAwait(false);
                    if (!IsDisposed && !Disposing)
                    {
                        await _updater.CheckForUpdateAsync(true).ConfigureAwait(false);
                    }
                });
            }

            if (_options.StartInTray)
            {
                HideToTray();
                return;
            }

            if (ok)
            {
                await EnsureWorkspaceLoadedAsync();
            }
            else
            {
                ShowPlaceholderError("无法启动本地服务", _supervisor.LastError ?? "请打开诊断控制台检查运行环境与日志。");
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!_exitingExplicitly && e.CloseReason == CloseReason.UserClosing && string.IsNullOrEmpty(_options.SmokeTestReportPath))
            {
                e.Cancel = true;
                HideToTray();
                return;
            }
            CleanupHostResources();
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                CleanupHostResources();
            }
            base.Dispose(disposing);
        }

        private void CleanupHostResources()
        {
            if (_cleanedUp) return;
            _cleanedUp = true;
            _supervisor.StateChanged -= OnDaemonStateChanged;
            _updater.StateChanged -= OnUpdaterStateChanged;
            try { if (_trayIcon != null) _trayIcon.Visible = false; } catch { }
            DisposeWebViewForMemorySaving();
            EnsureBrowserProcessExitedOnShutdown();
            try { _updater.Dispose(); } catch { }
            try { _supervisor.Dispose(); } catch { }
            try { if (_trayIcon != null) _trayIcon.Dispose(); } catch { }
            try { if (_trayMenu != null) _trayMenu.Dispose(); } catch { }
        }

        private void EnsureBrowserProcessExitedOnShutdown()
        {
            try
            {
                GC.Collect();
                GC.WaitForPendingFinalizers();
            }
            catch { }

            uint pid = _lastWebViewBrowserPid;
            _lastWebViewBrowserPid = 0;
            if (pid > 4)
            {
                try
                {
                    using (var proc = Process.GetProcessById((int)pid))
                    {
                        if (!proc.WaitForExit(1000))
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
                            using (var tk = Process.Start(psi))
                            {
                                if (tk != null) tk.WaitForExit(3000);
                            }
                        }
                    }
                }
                catch
                {
                    // Already exited cleanly.
                }
            }
            DaemonSupervisor.TerminateWebViewProcessesForDataDir(_paths.WebViewUserDataDir);
        }

        public void HideToTray()
        {
            if (IsDisposed || Disposing) return;
            CaptureCurrentRoute();
            DisposeWebViewForMemorySaving();
            Hide();
            ShowInTaskbar = false;
            NativeInterop.TrimProcessMemory();
        }

        public async void RestoreFromTray()
        {
            if (IsDisposed || Disposing) return;
            if (InvokeRequired)
            {
                try { BeginInvoke((Action)RestoreFromTray); } catch { }
                return;
            }

            Opacity = 1;
            ShowInTaskbar = true;
            if (!Visible) Show();
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            NativeInterop.ShowWindow(Handle, NativeInterop.SW_RESTORE);
            NativeInterop.SetForegroundWindow(Handle);
            Activate();

            await _supervisor.RefreshStatusAsync();
            if (IsDisposed || Disposing) return;
            if (_supervisor.State == DaemonState.Stopped)
            {
                await _supervisor.StartDaemonAsync();
                if (IsDisposed || Disposing) return;
            }
            if (_supervisor.State == DaemonState.RunningOwned || _supervisor.State == DaemonState.RunningAttached)
            {
                await EnsureWorkspaceLoadedAsync();
            }
            else
            {
                ShowPlaceholderError("无法启动本地服务", _supervisor.LastError ?? "请打开诊断控制台检查运行环境与日志。");
            }
        }

        private void CaptureCurrentRoute()
        {
            try
            {
                Uri uri;
                if (_webView != null && _webView.CoreWebView2 != null && Uri.TryCreate(_webView.CoreWebView2.Source, UriKind.Absolute, out uri))
                {
                    if (!uri.AbsolutePath.StartsWith("/pair", StringComparison.OrdinalIgnoreCase))
                    {
                        _lastVisitedPath = uri.PathAndQuery;
                    }
                }
            }
            catch { }
        }

        private void DisposeWebViewForMemorySaving()
        {
            if (_webView == null) return;
            var wv = _webView;
            _webView = null;
            try
            {
                if (wv.CoreWebView2 != null)
                {
                    _lastWebViewBrowserPid = wv.CoreWebView2.BrowserProcessId;
                    wv.CoreWebView2.Stop();
                }
            }
            catch { }
            try
            {
                if (_contentHost != null && !_contentHost.IsDisposed)
                    _contentHost.Controls.Remove(wv);
                wv.Dispose();
            }
            catch { }
            if (_placeholderPanel != null && !_placeholderPanel.IsDisposed)
                _placeholderPanel.Visible = true;
        }

        private bool ShouldAbortWebViewLoad()
        {
            if (IsDisposed || Disposing || _exitingExplicitly || _cleanedUp) return true;
            if (!Visible && string.IsNullOrEmpty(_options.SmokeTestReportPath)) return true;
            return false;
        }

        private async Task EnsureWorkspaceLoadedAsync()
        {
            if (ShouldAbortWebViewLoad()) return;
            if (_webView != null && _webView.CoreWebView2 != null)
            {
                _placeholderPanel.Visible = false;
                _webView.Visible = true;
                return;
            }
            if (_webViewInitializing) return;
            _webViewInitializing = true;

            WebView2 wv = null;
            try
            {
                _placeholderTitle.Text = "Baton";
                _placeholderDetail.Text = "正在进入工作区…";
                _placeholderBtnRow.Visible = false;
                _placeholderPanel.Visible = true;

                if (!string.IsNullOrEmpty(_paths.NativeLoaderDir) && Directory.Exists(_paths.NativeLoaderDir))
                {
                    try { CoreWebView2Environment.SetLoaderDllFolderPath(_paths.NativeLoaderDir); }
                    catch { }
                }

                Directory.CreateDirectory(_paths.WebViewUserDataDir);
                var envOptions = new CoreWebView2EnvironmentOptions("--disable-features=msSmartScreenProtection");
                var env = await CoreWebView2Environment.CreateAsync(null, _paths.WebViewUserDataDir, envOptions);

                if (ShouldAbortWebViewLoad()) return;

                wv = new WebView2
                {
                    Dock = DockStyle.Fill,
                    DefaultBackgroundColor = FrameColorFor(_palette.IsDark),
                    Visible = false
                };
                _contentHost.Controls.Add(wv);
                wv.BringToFront();

                await wv.EnsureCoreWebView2Async(env);
                if (ShouldAbortWebViewLoad())
                {
                    _contentHost.Controls.Remove(wv);
                    wv.Dispose();
                    wv = null;
                    return;
                }

                await wv.CoreWebView2.AddScriptToExecuteOnDocumentCreatedAsync(BridgeInitScript);
                ConfigureWebViewSettings(wv.CoreWebView2);

                string credential = await _supervisor.EnsureOwnerBrowserCredentialAsync();
                if (ShouldAbortWebViewLoad())
                {
                    _contentHost.Controls.Remove(wv);
                    wv.Dispose();
                    wv = null;
                    return;
                }

                if (!string.IsNullOrEmpty(credential))
                {
                    var baseUri = new Uri(_supervisor.BaseLoopbackUrl);
                    var cookie = wv.CoreWebView2.CookieManager.CreateCookie("baton_session", credential, baseUri.DnsSafeHost, "/");
                    cookie.IsHttpOnly = true;
                    cookie.SameSite = CoreWebView2CookieSameSiteKind.Lax;
                    cookie.Expires = DateTime.UtcNow.AddYears(1);
                    wv.CoreWebView2.CookieManager.AddOrUpdateCookie(cookie);
                }

                var navTcs = new TaskCompletionSource<bool>();
                EventHandler<CoreWebView2NavigationCompletedEventArgs> onFirstNav = null;
                onFirstNav = (s, args) =>
                {
                    if (wv != null && wv.CoreWebView2 != null)
                        wv.CoreWebView2.NavigationCompleted -= onFirstNav;
                    if (!IsDisposed && !Disposing && _webView == wv)
                    {
                        _placeholderPanel.Visible = false;
                        wv.Visible = true;
                        BroadcastHostStateToWebView();
                    }
                    navTcs.TrySetResult(args.IsSuccess);
                };
                wv.CoreWebView2.NavigationCompleted += onFirstNav;

                string targetUrl = _supervisor.BaseLoopbackUrl + (string.IsNullOrEmpty(_lastVisitedPath) ? "/" : _lastVisitedPath);
                _webView = wv;
                _lastWebViewBrowserPid = wv.CoreWebView2.BrowserProcessId;
                wv.CoreWebView2.Navigate(targetUrl);

                await Task.WhenAny(navTcs.Task, Task.Delay(8000));
            }
            catch (WebView2RuntimeNotFoundException)
            {
                if (wv != null) { try { _contentHost.Controls.Remove(wv); wv.Dispose(); } catch { } }
                if (!IsDisposed && !Disposing)
                {
                    ShowPlaceholderError(
                        "缺少 Microsoft Edge WebView2 Runtime",
                        "请安装系统 WebView2 运行时，或右键托盘图标选择「在系统浏览器中打开」。");
                }
            }
            catch (Exception ex)
            {
                if (wv != null && _webView != wv) { try { _contentHost.Controls.Remove(wv); wv.Dispose(); } catch { } }
                if (!IsDisposed && !Disposing)
                {
                    ShowPlaceholderError("无法加载工作区界面", ex.Message);
                }
            }
            finally
            {
                _webViewInitializing = false;
            }
        }

        private bool IsAllowedWorkspaceOrigin(Uri candidate)
        {
            if (candidate == null) return false;
            Uri loop;
            if (!Uri.TryCreate(_supervisor.BaseLoopbackUrl, UriKind.Absolute, out loop)) return false;
            return string.Equals(candidate.Scheme, loop.Scheme, StringComparison.OrdinalIgnoreCase) &&
                   string.Equals(candidate.DnsSafeHost, loop.DnsSafeHost, StringComparison.OrdinalIgnoreCase) &&
                   candidate.Port == loop.Port;
        }

        private static bool IsSafeExternalHttpUri(Uri candidate)
        {
            return candidate != null &&
                   (string.Equals(candidate.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) ||
                    string.Equals(candidate.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase));
        }

        private void ConfigureWebViewSettings(CoreWebView2 core)
        {
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.AreBrowserAcceleratorKeysEnabled = true;
            core.Settings.AreDevToolsEnabled = true;
            core.Settings.IsWebMessageEnabled = true;

            core.WebMessageReceived += async (s, e) =>
            {
                Uri srcUri;
                if (!Uri.TryCreate(e.Source, UriKind.Absolute, out srcUri) || !IsAllowedWorkspaceOrigin(srcUri))
                {
                    return;
                }
                string rawMsg;
                try
                {
                    rawMsg = e.TryGetWebMessageAsString();
                }
                catch
                {
                    return;
                }
                await HandleBridgeMessageAsync(core, rawMsg);
            };

            core.NewWindowRequested += (s, e) =>
            {
                e.Handled = true;
                Uri uri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri)) return;
                if (IsAllowedWorkspaceOrigin(uri))
                {
                    core.Navigate(uri.AbsoluteUri);
                }
                else if (IsSafeExternalHttpUri(uri) && e.IsUserInitiated)
                {
                    try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                    catch { }
                }
            };

            core.NavigationStarting += (s, e) =>
            {
                if (string.Equals(e.Uri, "about:blank", StringComparison.OrdinalIgnoreCase)) return;
                Uri uri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri))
                {
                    e.Cancel = true;
                    return;
                }
                if (!IsAllowedWorkspaceOrigin(uri))
                {
                    e.Cancel = true;
                    if (IsSafeExternalHttpUri(uri) && e.IsUserInitiated)
                    {
                        try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                        catch { }
                    }
                }
            };

            core.FrameNavigationStarting += (s, e) =>
            {
                if (string.Equals(e.Uri, "about:blank", StringComparison.OrdinalIgnoreCase)) return;
                Uri uri;
                if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out uri) || !IsAllowedWorkspaceOrigin(uri))
                {
                    e.Cancel = true;
                }
            };

            core.DocumentTitleChanged += (s, e) =>
            {
                if (IsDisposed || Disposing) return;
                string docTitle = core.DocumentTitle;
                Text = string.IsNullOrWhiteSpace(docTitle) || docTitle == "Baton" ? "Baton" : (docTitle + " — Baton");
            };
        }

        private Dictionary<string, object> BuildBridgeStateSnapshot()
        {
            var cfg = _supervisor.ReadConfig();
            var d = new Dictionary<string, object>();
            d["autostart"] = NativeInterop.IsAutostartEnabled();
            d["bindHost"] = cfg.Host;
            d["port"] = _supervisor.ActivePort;
            d["allowSend"] = _supervisor.AllowSend;
            d["daemonState"] = _supervisor.State.ToString();
            d["daemonSource"] = _supervisor.DaemonSource ?? "stopped";
            d["daemonPid"] = _supervisor.DaemonPid;
            d["taskSchedulerInstalled"] = _supervisor.TaskSchedulerInstalled;
            d["tunnelActive"] = _supervisor.TunnelActive;
            d["tunnelUrl"] = _supervisor.TunnelUrl;
            d["tunnelError"] = _supervisor.TunnelError;
            d["quickTunnelSource"] = _supervisor.QuickTunnelSource;
            d["publicUrl"] = _supervisor.ConfiguredPublicUrl;
            d["namedTunnelName"] = _supervisor.NamedTunnelName;
            d["namedTunnelActive"] = _supervisor.NamedTunnelActive;
            d["effectivePublicUrl"] = _supervisor.EffectivePublicUrl;
            d["lanIp"] = _supervisor.LanIp;
            d["tailscaleIp"] = _supervisor.TailscaleIp;
            d["batonDir"] = _paths.BatonDataDir;
            d["appVersion"] = _paths.AppVersion;
            d["isPortable"] = _paths.IsPortable;
            d["windowMaximized"] = WindowState == FormWindowState.Maximized;
            d["updateState"] = _updater.State;
            d["updateVersion"] = _updater.LatestVersion;
            d["updateProgress"] = _updater.Progress;
            d["updateError"] = _updater.Error;
            d["updateReleaseUrl"] = _updater.ReleaseUrl;
            return d;
        }

        private void BroadcastHostStateToWebView()
        {
            if (IsDisposed || Disposing || _webView == null || _webView.CoreWebView2 == null) return;
            try
            {
                var msg = new Dictionary<string, object>();
                msg["type"] = "state";
                msg["data"] = BuildBridgeStateSnapshot();
                var ser = new JavaScriptSerializer();
                _webView.CoreWebView2.PostWebMessageAsString(ser.Serialize(msg));
            }
            catch { }
        }

        private async Task HandleBridgeMessageAsync(CoreWebView2 core, string rawJson)
        {
            if (string.IsNullOrWhiteSpace(rawJson) || IsDisposed || Disposing) return;

            var ser = new JavaScriptSerializer();
            var msg = ser.DeserializeObject(rawJson) as IDictionary<string, object>;
            if (msg == null) return;

            object idObj;
            string reqId = msg.TryGetValue("id", out idObj) && idObj != null ? idObj.ToString() : null;
            object actObj;
            string action = msg.TryGetValue("action", out actObj) && actObj != null ? actObj.ToString() : string.Empty;
            object payObj;
            var payload = msg.TryGetValue("payload", out payObj) ? (payObj as IDictionary<string, object>) : null;

            if (action == "syncTheme")
            {
                object darkVal;
                if (payload != null && payload.TryGetValue("dark", out darkVal) && darkVal is bool)
                {
                    ApplyDynamicTheme((bool)darkVal);
                }
                if (!string.IsNullOrEmpty(reqId))
                {
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                return;
            }

            try
            {
                if (action == "windowDrag")
                {
                    NativeInterop.BeginNativeWindowDrag(Handle);
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "windowMinimize")
                {
                    WindowState = FormWindowState.Minimized;
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "windowToggleMaximize")
                {
                    ToggleMaximizeWindow();
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "windowClose")
                {
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    Close();
                }
                else if (action == "windowSystemMenu")
                {
                    Point screenPt = Cursor.Position;
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    NativeInterop.ShowNativeSystemMenu(Handle, screenPt.X, screenPt.Y);
                }
                else if (action == "openFolder")
                {
                    object pathObj;
                    string folderPath = payload != null && payload.TryGetValue("path", out pathObj) && pathObj != null
                        ? pathObj.ToString().Trim()
                        : string.Empty;
                    if (!IsSafeDriveDirectoryPath(folderPath))
                    {
                        throw new InvalidOperationException("目录路径必须是有效的本机绝对路径。");
                    }
                    string full = Path.GetFullPath(folderPath);
                    if (!Directory.Exists(full))
                    {
                        throw new InvalidOperationException("本地目录不存在：" + full);
                    }
                    Process.Start(new ProcessStartInfo(ResolveExplorerExe(), NativeInterop.QuoteCommandLineArg(full)) { UseShellExecute = false });
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "getState")
                {
                    await Task.Run(() => _supervisor.RefreshLocalControllerSnapshot());
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "setAutostart")
                {
                    object enObj;
                    bool enable = payload != null && payload.TryGetValue("enabled", out enObj) && enObj is bool && (bool)enObj;
                    NativeInterop.SetAutostartEnabled(enable, Process.GetCurrentProcess().MainModule.FileName);
                    UpdateStatusChrome();
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "setNetworkScope")
                {
                    object hostObj;
                    string requested = payload != null && payload.TryGetValue("bindHost", out hostObj) && hostObj != null
                        ? hostObj.ToString().Trim()
                        : "127.0.0.1";
                    var cfg = _supervisor.ReadConfig();
                    if (requested != "127.0.0.1" && requested != "0.0.0.0" && !string.Equals(requested, cfg.Host, StringComparison.OrdinalIgnoreCase))
                    {
                        throw new InvalidOperationException("仅支持切换本机 (127.0.0.1) 或局域网 (0.0.0.0) 监听模式。");
                    }

                    string prevOrigin = _supervisor.BaseLoopbackUrl;
                    _supervisor.SaveConfig(requested, cfg.Port, cfg.AllowSend);
                    await _supervisor.RestartDaemonAsync();
                    await RefreshWebViewSessionCookieAsync(prevOrigin);
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "setAllowSend")
                {
                    object enObj;
                    bool enable = payload != null && payload.TryGetValue("enabled", out enObj) && enObj is bool && (bool)enObj;
                    string prevOrigin = _supervisor.BaseLoopbackUrl;
                    _supervisor.SaveAllowSend(enable);
                    await _supervisor.RestartDaemonAsync();
                    await RefreshWebViewSessionCookieAsync(prevOrigin);
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "savePublicUrl")
                {
                    object urlObj;
                    string pubUrl = payload != null && payload.TryGetValue("publicUrl", out urlObj) && urlObj != null
                        ? urlObj.ToString()
                        : string.Empty;
                    _supervisor.SavePublicUrl(pubUrl);
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "startDaemon")
                {
                    await _supervisor.StartDaemonAsync();
                    UpdateStatusChrome();
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "stopDaemon")
                {
                    await _supervisor.StopDaemonAsync(true);
                    UpdateStatusChrome();
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "restartDaemon")
                {
                    string prevOrigin = _supervisor.BaseLoopbackUrl;
                    await _supervisor.RestartDaemonAsync();
                    await RefreshWebViewSessionCookieAsync(prevOrigin);
                    UpdateStatusChrome();
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "checkUpdate")
                {
                    await _updater.CheckForUpdateAsync(false);
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    }
                }
                else if (action == "installUpdate")
                {
                    TriggerInstallUpdate();
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "mintPairQr")
                {
                    var qr = await _supervisor.MintPairQrAsync("owner");
                    string pubBase = _supervisor.EffectivePublicUrl;
                    string effectiveUrl = !string.IsNullOrEmpty(pubBase)
                        ? (pubBase.TrimEnd('/') + "/pair?c=" + qr.Code)
                        : qr.Url;
                    string qrPayload = !string.IsNullOrEmpty(effectiveUrl) && Encoding.UTF8.GetByteCount(effectiveUrl) <= 213
                        ? effectiveUrl
                        : qr.Code;
                    string svg = !string.IsNullOrEmpty(pubBase)
                        ? QrEncoder.ToSvg(qrPayload, 4, 8)
                        : (qr.Svg ?? QrEncoder.ToSvg(qrPayload, 4, 8));

                    var data = new Dictionary<string, object>();
                    data["code"] = qr.Code;
                    data["for"] = qr.ForPrincipal;
                    data["url"] = effectiveUrl;
                    data["pairUrl"] = effectiveUrl;
                    data["svg"] = svg;
                    data["expiresInSec"] = qr.ExpiresInSec;
                    if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 == core)
                    {
                        SendBridgeResponse(core, reqId, true, data, null);
                    }
                }
                else if (action == "toggleTunnel")
                {
                    if (_supervisor.TunnelActive) _supervisor.StopQuickTunnel();
                    else await _supervisor.StartQuickTunnelAsync();
                    UpdateStatusChrome();
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else if (action == "openControlCenter")
                {
                    int tab = 0;
                    object tabObj;
                    if (payload != null && payload.TryGetValue("tab", out tabObj) && tabObj != null)
                        int.TryParse(tabObj.ToString(), out tab);
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    OpenControlCenter(tab);
                }
                else if (action == "openPairDialog")
                {
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                    OpenPairingModal();
                }
                else if (action == "openDataDir")
                {
                    Process.Start(new ProcessStartInfo(ResolveExplorerExe(), NativeInterop.QuoteCommandLineArg(_paths.BatonDataDir)) { UseShellExecute = false });
                    SendBridgeResponse(core, reqId, true, BuildBridgeStateSnapshot(), null);
                }
                else
                {
                    SendBridgeResponse(core, reqId, false, null, "Unknown desktop host action: " + action);
                }
            }
            catch (Exception ex)
            {
                SendBridgeResponse(core, reqId, false, null, ex.Message);
            }
        }

        private void TriggerInstallUpdate()
        {
            Task _ = _updater.StartDownloadAndInstallAsync(() =>
            {
                var tcs = new TaskCompletionSource<bool>();
                if (IsDisposed || Disposing)
                {
                    tcs.TrySetResult(true);
                    return tcs.Task;
                }
                try
                {
                    BeginInvoke((Action)(async () =>
                    {
                        try { await ExitApplicationAsync(); }
                        finally { tcs.TrySetResult(true); }
                    }));
                }
                catch
                {
                    tcs.TrySetResult(true);
                }
                return tcs.Task;
            });
        }

        private async Task RefreshWebViewSessionCookieAsync(string prevOrigin)
        {
            if (IsDisposed || Disposing) return;
            string cred = await _supervisor.EnsureOwnerBrowserCredentialAsync();
            if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 != null)
            {
                if (!string.IsNullOrEmpty(cred))
                {
                    var baseUri = new Uri(_supervisor.BaseLoopbackUrl);
                    var cookie = _webView.CoreWebView2.CookieManager.CreateCookie("baton_session", cred, baseUri.DnsSafeHost, "/");
                    cookie.IsHttpOnly = true;
                    cookie.SameSite = CoreWebView2CookieSameSiteKind.Lax;
                    cookie.Expires = DateTime.UtcNow.AddYears(1);
                    _webView.CoreWebView2.CookieManager.AddOrUpdateCookie(cookie);
                }
                if (!string.IsNullOrEmpty(prevOrigin) && !string.Equals(prevOrigin, _supervisor.BaseLoopbackUrl, StringComparison.OrdinalIgnoreCase))
                {
                    _webView.CoreWebView2.Navigate(_supervisor.BaseLoopbackUrl + "/");
                }
            }
        }

        private static void SendBridgeResponse(CoreWebView2 core, string reqId, bool ok, object data, string error)
        {
            if (string.IsNullOrEmpty(reqId) || core == null) return;
            try
            {
                var res = new Dictionary<string, object>();
                res["type"] = "response";
                res["id"] = reqId;
                res["ok"] = ok;
                if (ok) res["data"] = data;
                else res["error"] = error ?? "Failed";
                var ser = new JavaScriptSerializer();
                core.PostWebMessageAsString(ser.Serialize(res));
            }
            catch { }
        }

        private async Task ReloadWorkspaceAsync()
        {
            if (IsDisposed || Disposing) return;
            CaptureCurrentRoute();
            await _supervisor.RefreshStatusAsync();
            if (IsDisposed || Disposing) return;
            if (_supervisor.State == DaemonState.Stopped)
            {
                await _supervisor.StartDaemonAsync();
                if (IsDisposed || Disposing) return;
            }
            if (_webView != null && _webView.CoreWebView2 != null)
            {
                await RefreshWebViewSessionCookieAsync(null);
                if (!IsDisposed && !Disposing && _webView != null && _webView.CoreWebView2 != null)
                {
                    _webView.CoreWebView2.Navigate(_supervisor.BaseLoopbackUrl + (_lastVisitedPath ?? "/"));
                }
            }
            else
            {
                await EnsureWorkspaceLoadedAsync();
            }
        }

        private void ShowPlaceholderError(string title, string detail)
        {
            if (IsDisposed || Disposing) return;
            _placeholderTitle.Text = title;
            _placeholderDetail.Text = detail;
            _placeholderBtnRow.Visible = true;
            _placeholderPanel.Visible = true;
            _placeholderPanel.BringToFront();
            LayoutPlaceholderCard();
        }

        private void OnDaemonStateChanged()
        {
            if (IsDisposed || Disposing || !IsHandleCreated) return;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (!IsDisposed && !Disposing)
                    {
                        UpdateStatusChrome();
                        BroadcastHostStateToWebView();
                    }
                }));
            }
            catch { }
        }

        private void OnUpdaterStateChanged()
        {
            if (IsDisposed || Disposing || !IsHandleCreated) return;
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (!IsDisposed && !Disposing)
                    {
                        UpdateStatusChrome();
                        BroadcastHostStateToWebView();
                    }
                }));
            }
            catch { }
        }

        private void UpdateStatusChrome()
        {
            if (IsDisposed || Disposing) return;
            _trayDaemonItem.Text = "后台服务: " + (_supervisor.State == DaemonState.RunningOwned || _supervisor.State == DaemonState.RunningAttached
                ? ("运行中 (:" + _supervisor.ActivePort + ")")
                : "未运行");
            _trayTunnelItem.Text = _supervisor.TunnelActive ? "关闭 Cloudflare 公网隧道" : "开启 Cloudflare 公网隧道";
            _trayAutostartItem.Checked = NativeInterop.IsAutostartEnabled();
            if (_trayUpdateItem != null)
            {
                if (_updater.State == "available" && !string.IsNullOrEmpty(_updater.LatestVersion))
                {
                    _trayUpdateItem.Text = "更新到 v" + _updater.LatestVersion + " 并重启…";
                }
                else if (_updater.State == "downloading")
                {
                    _trayUpdateItem.Text = "正在下载更新 (" + _updater.Progress + "%)…";
                }
                else
                {
                    _trayUpdateItem.Text = "检查更新…";
                }
            }
        }

        private void OpenPairingModal()
        {
            if (IsDisposed || Disposing) return;
            using (var dlg = new PairingDialog(_supervisor, _palette, _appIcon))
            {
                dlg.ShowDialog(this);
            }
        }

        private void OpenPairingFromTrayOrWindow()
        {
            if (IsDisposed || Disposing) return;
            if (!Visible) RestoreFromTray();
            OpenPairingModal();
        }

        private void OpenControlCenter(int tabIndex)
        {
            if (IsDisposed || Disposing) return;
            using (var dlg = new ControlCenterDialog(_supervisor, _paths, _palette, _appIcon, tabIndex, () => { Task t = ReloadWorkspaceAsync(); }))
            {
                dlg.ShowDialog(this);
            }
            if (!IsDisposed && !Disposing)
            {
                UpdateStatusChrome();
                BroadcastHostStateToWebView();
            }
        }

        private async Task ToggleQuickTunnelFromTrayAsync()
        {
            if (IsDisposed || Disposing) return;
            if (_supervisor.TunnelActive)
            {
                _supervisor.StopQuickTunnel();
            }
            else
            {
                bool ok = await _supervisor.StartQuickTunnelAsync();
                if (IsDisposed || Disposing) return;
                if (ok && !string.IsNullOrEmpty(_supervisor.TunnelUrl))
                {
                    NativeInterop.SafeSetClipboard(_supervisor.TunnelUrl);
                    if (!Visible) RestoreFromTray();
                    OpenPairingModal();
                }
                else if (!string.IsNullOrEmpty(_supervisor.TunnelError))
                {
                    MessageBox.Show(this, _supervisor.TunnelError, "Cloudflare Quick Tunnel", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            }
            UpdateStatusChrome();
            BroadcastHostStateToWebView();
        }

        private void OpenInSystemBrowser()
        {
            Uri uri;
            if (Uri.TryCreate(_supervisor.BaseLoopbackUrl, UriKind.Absolute, out uri) && IsSafeExternalHttpUri(uri))
            {
                try { Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
                catch { }
            }
        }

        private async Task ExitApplicationAsync()
        {
            _exitingExplicitly = true;
            if (_trayIcon != null) _trayIcon.Visible = false;
            DisposeWebViewForMemorySaving();
            if (_supervisor.State == DaemonState.RunningOwned)
            {
                await _supervisor.StopDaemonAsync(false);
            }
            CleanupHostResources();
            Close();
            Application.Exit();
        }

        private async Task RunAutomatedSmokeTestAsync(string reportPath)
        {
            var report = new Dictionary<string, object>();
            try
            {
                bool started = await _supervisor.StartDaemonAsync();
                string cred = await _supervisor.EnsureOwnerBrowserCredentialAsync();

                report["daemonStarted"] = started;
                report["daemonState"] = _supervisor.State.ToString();
                report["daemonSource"] = _supervisor.DaemonSource;
                report["daemonPid"] = _supervisor.DaemonPid;
                report["activePort"] = _supervisor.ActivePort;
                report["serverVersion"] = _supervisor.ServerVersion;
                report["isPortable"] = _paths.IsPortable;
                report["framelessChrome"] = true;
                report["localStorageDir"] = _paths.LocalAppStorageDir;
                report["ownerCredentialMinted"] = !string.IsNullOrEmpty(cred) && cred.StartsWith("d2.", StringComparison.Ordinal);

                var qr = await _supervisor.MintPairQrAsync("owner");
                using (var qrBmp = QrEncoder.RenderFromSvgOrPayload(qr.Svg, qr.Url ?? qr.Code, 240))
                {
                    report["pairCodeLength"] = qr.Code != null ? qr.Code.Length : 0;
                    report["qrBitmapWidth"] = qrBmp.Width;
                }

                await EnsureWorkspaceLoadedAsync();

                string domCheck = "false";
                string chromeCheck = "false";
                var pollDeadline = DateTime.UtcNow.AddSeconds(8);
                while (DateTime.UtcNow < pollDeadline)
                {
                    if (_webView != null && _webView.CoreWebView2 != null)
                    {
                        domCheck = await _webView.CoreWebView2.ExecuteScriptAsync(
                            "Boolean(document.getElementById('root') && document.getElementById('root').innerHTML.length > 0 && window.__BATON_DESKTOP__ && window.__BATON_DESKTOP__.isDesktopApp)");
                        chromeCheck = await _webView.CoreWebView2.ExecuteScriptAsync(
                            "Boolean(document.querySelector('.dt-bar'))");
                        if (domCheck == "true" && chromeCheck == "true") break;
                    }
                    await Task.Delay(50);
                }

                string domTitle = (_webView != null && _webView.CoreWebView2 != null) ? _webView.CoreWebView2.DocumentTitle : "";
                double activeMemMb = NativeInterop.GetWorkingSetMb();

                report["webViewTitle"] = domTitle;
                report["webViewRootRendered"] = domCheck == "true";
                report["customTitleBarRendered"] = chromeCheck == "true";
                report["workingSetWithWebViewMb"] = activeMemMb;

                HideToTray();
                double trayMemMb = NativeInterop.GetWorkingSetMb();
                report["workingSetInTrayMb"] = trayMemMb;
                report["ok"] = started && (domCheck == "true") && !string.IsNullOrEmpty(cred);
            }
            catch (Exception ex)
            {
                report["ok"] = false;
                report["error"] = ex.ToString();
            }
            finally
            {
                try
                {
                    string dir = Path.GetDirectoryName(reportPath);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    var ser = new JavaScriptSerializer();
                    File.WriteAllText(reportPath, ser.Serialize(report), new UTF8Encoding(false));
                }
                catch { }
            }
            await ExitApplicationAsync();
        }

        private enum CaptionGlyphKind { Minimize, Maximize, Close }

        private sealed class CaptionGlyphButton : Control
        {
            private readonly CaptionGlyphKind _kind;
            private ThemePalette _palette;
            private bool _hover;
            public bool Maximized { get; set; }

            public CaptionGlyphButton(CaptionGlyphKind kind, ThemePalette palette)
            {
                _kind = kind;
                _palette = palette;
                SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
                Cursor = Cursors.Default;
            }

            public void UpdatePalette(ThemePalette palette)
            {
                _palette = palette;
                Invalidate();
            }

            protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
            protected override void OnMouseLeave(EventArgs e) { _hover = false; Invalidate(); base.OnMouseLeave(e); }

            protected override void OnPaint(PaintEventArgs e)
            {
                var g = e.Graphics;
                Color bg = FrameColorFor(_palette.IsDark);
                Color fg = _palette.TextSecondary;
                if (_hover)
                {
                    if (_kind == CaptionGlyphKind.Close)
                    {
                        bg = Color.FromArgb(232, 17, 35);
                        fg = Color.White;
                    }
                    else
                    {
                        bg = _palette.BgSubtle;
                        fg = _palette.TextPrimary;
                    }
                }
                g.Clear(bg);

                int cx = Width / 2;
                int cy = Height / 2;
                using (var pen = new Pen(fg, 1.2f))
                {
                    if (_kind == CaptionGlyphKind.Minimize)
                    {
                        g.DrawLine(pen, cx - 5, cy, cx + 5, cy);
                    }
                    else if (_kind == CaptionGlyphKind.Maximize)
                    {
                        if (Maximized)
                        {
                            g.DrawRectangle(pen, cx - 5, cy - 3, 7, 7);
                            g.DrawLine(pen, cx - 3, cy - 5, cx + 4, cy - 5);
                            g.DrawLine(pen, cx + 4, cy - 5, cx + 4, cy + 2);
                        }
                        else
                        {
                            g.DrawRectangle(pen, cx - 5, cy - 5, 9, 9);
                        }
                    }
                    else
                    {
                        g.SmoothingMode = SmoothingMode.AntiAlias;
                        g.DrawLine(pen, cx - 5, cy - 5, cx + 5, cy + 5);
                        g.DrawLine(pen, cx + 5, cy - 5, cx - 5, cy + 5);
                    }
                }
            }
        }
    }
}

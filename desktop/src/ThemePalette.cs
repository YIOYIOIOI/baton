using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;

namespace Baton.Desktop
{
    internal sealed class ThemePalette
    {
        public bool IsDark { get; private set; }
        public Color BgCanvas { get; private set; }
        public Color BgSurface { get; private set; }
        public Color BgElevated { get; private set; }
        public Color BgSubtle { get; private set; }
        public Color Border { get; private set; }
        public Color TextPrimary { get; private set; }
        public Color TextSecondary { get; private set; }
        public Color TextMuted { get; private set; }
        public Color Accent { get; private set; }
        public Color AccentHover { get; private set; }
        public Color AccentSoft { get; private set; }
        public Color StatusOk { get; private set; }
        public Color StatusWarn { get; private set; }
        public Color StatusErr { get; private set; }

        private ThemePalette(bool dark)
        {
            IsDark = dark;
            Accent = Color.FromArgb(36, 85, 255);
            AccentHover = Color.FromArgb(26, 70, 230);
            StatusOk = dark ? Color.FromArgb(52, 211, 153) : Color.FromArgb(24, 134, 75);
            StatusWarn = dark ? Color.FromArgb(251, 191, 36) : Color.FromArgb(185, 108, 12);
            StatusErr = dark ? Color.FromArgb(248, 113, 113) : Color.FromArgb(202, 48, 48);

            if (dark)
            {
                BgCanvas = Color.FromArgb(20, 20, 19);
                BgSurface = Color.FromArgb(29, 28, 26);
                BgElevated = Color.FromArgb(38, 37, 34);
                BgSubtle = Color.FromArgb(46, 45, 41);
                Border = Color.FromArgb(56, 54, 50);
                TextPrimary = Color.FromArgb(242, 239, 233);
                TextSecondary = Color.FromArgb(176, 172, 164);
                TextMuted = Color.FromArgb(124, 120, 112);
                AccentSoft = Color.FromArgb(28, 42, 88);
            }
            else
            {
                BgCanvas = Color.FromArgb(247, 245, 240);
                BgSurface = Color.FromArgb(255, 255, 255);
                BgElevated = Color.FromArgb(250, 249, 246);
                BgSubtle = Color.FromArgb(238, 235, 228);
                Border = Color.FromArgb(222, 218, 209);
                TextPrimary = Color.FromArgb(25, 24, 22);
                TextSecondary = Color.FromArgb(94, 91, 84);
                TextMuted = Color.FromArgb(142, 138, 129);
                AccentSoft = Color.FromArgb(232, 238, 255);
            }
        }

        public static ThemePalette ForTheme(bool dark)
        {
            return new ThemePalette(dark);
        }

        public static Font CreateUiFont(float pt, FontStyle style = FontStyle.Regular)
        {
            string[] candidates = { "Segoe UI Variable Text", "Microsoft YaHei UI", "Segoe UI" };
            foreach (string name in candidates)
            {
                try
                {
                    var f = new Font(name, pt, style, GraphicsUnit.Point);
                    if (string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase)) return f;
                    f.Dispose();
                }
                catch { }
            }
            return new Font(SystemFonts.MessageBoxFont.FontFamily, pt, style, GraphicsUnit.Point);
        }

        public static Font CreateMonoFont(float pt, FontStyle style = FontStyle.Regular)
        {
            string[] candidates = { "Cascadia Mono", "Consolas", "Courier New" };
            foreach (string name in candidates)
            {
                try
                {
                    var f = new Font(name, pt, style, GraphicsUnit.Point);
                    if (string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase)) return f;
                    f.Dispose();
                }
                catch { }
            }
            return new Font(FontFamily.GenericMonospace, pt, style, GraphicsUnit.Point);
        }

        public static GraphicsPath RoundedRect(Rectangle bounds, int radius)
        {
            var path = new GraphicsPath();
            if (radius <= 0 || bounds.Width <= 2 || bounds.Height <= 2)
            {
                path.AddRectangle(bounds);
                return path;
            }
            int d = Math.Min(radius * 2, Math.Min(bounds.Width, bounds.Height));
            path.AddArc(bounds.X, bounds.Y, d, d, 180, 90);
            path.AddArc(bounds.Right - d, bounds.Y, d, d, 270, 90);
            path.AddArc(bounds.Right - d, bounds.Bottom - d, d, d, 0, 90);
            path.AddArc(bounds.X, bounds.Bottom - d, d, d, 90, 90);
            path.CloseFigure();
            return path;
        }

        public static void DrawBatonMark(Graphics g, Rectangle rect, bool darkBg)
        {
            var oldSmooth = g.SmoothingMode;
            g.SmoothingMode = SmoothingMode.AntiAlias;

            float x = rect.X, y = rect.Y, w = rect.Width, h = rect.Height;
            Color archColor = darkBg ? Color.FromArgb(242, 239, 233) : Color.FromArgb(25, 24, 22);
            Color ballColor = Color.FromArgb(36, 85, 255);

            using (var pen = new Pen(archColor, Math.Max(2f, w * 0.17f)))
            {
                pen.StartCap = LineCap.Flat;
                pen.EndCap = LineCap.Flat;
                float inset = w * 0.22f;
                float archW = w - inset * 2f;
                g.DrawArc(pen, x + inset, y + h * 0.14f, archW, archW, 180, 180);
                g.DrawLine(pen, x + inset, y + h * 0.14f + archW * 0.5f, x + inset, y + h * 0.86f);
            }

            float ballD = w * 0.40f;
            float ballX = x + w * 0.44f;
            float ballY = y + h * 0.46f;
            using (var halo = new SolidBrush(darkBg ? Color.FromArgb(29, 28, 26) : Color.FromArgb(247, 245, 240)))
            {
                g.FillEllipse(halo, ballX - w * 0.04f, ballY - h * 0.04f, ballD + w * 0.08f, ballD + h * 0.08f);
            }
            using (var brush = new SolidBrush(ballColor))
            {
                g.FillEllipse(brush, ballX, ballY, ballD, ballD);
            }

            g.SmoothingMode = oldSmooth;
        }
    }

    internal sealed class PillButton : Button
    {
        public bool Primary { get; set; }
        public bool Danger { get; set; }
        public ThemePalette Palette { get; set; }
        private bool _hover;
        private bool _pressed;

        public PillButton()
        {
            Palette = ThemePalette.ForTheme(false);
            SetStyle(ControlStyles.UserPaint | ControlStyles.AllPaintingInWmPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
            FlatStyle = FlatStyle.Flat;
            FlatAppearance.BorderSize = 0;
            Cursor = Cursors.Hand;
            Font = ThemePalette.CreateUiFont(9f, FontStyle.Regular);
            Padding = new Padding(10, 4, 10, 4);
        }

        protected override void OnMouseEnter(EventArgs e) { _hover = true; Invalidate(); base.OnMouseEnter(e); }
        protected override void OnMouseLeave(EventArgs e) { _hover = false; _pressed = false; Invalidate(); base.OnMouseLeave(e); }
        protected override void OnMouseDown(MouseEventArgs mevent) { if (mevent.Button == MouseButtons.Left) { _pressed = true; Invalidate(); } base.OnMouseDown(mevent); }
        protected override void OnMouseUp(MouseEventArgs mevent) { _pressed = false; Invalidate(); base.OnMouseUp(mevent); }

        private Color ResolveOpaqueBackColor()
        {
            Control cur = Parent;
            while (cur != null)
            {
                if (cur.BackColor.A == 255 && cur.BackColor != Color.Transparent)
                {
                    return cur.BackColor;
                }
                cur = cur.Parent;
            }
            return Palette != null ? Palette.BgCanvas : SystemColors.Control;
        }

        protected override void OnPaint(PaintEventArgs pevent)
        {
            var g = pevent.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.PixelOffsetMode = PixelOffsetMode.HighQuality;
            g.Clear(ResolveOpaqueBackColor());

            var rect = new Rectangle(1, 1, Width - 3, Height - 3);
            Color fill, fg, border;

            if (!Enabled)
            {
                fill = Palette.BgSubtle;
                fg = Palette.TextMuted;
                border = Palette.Border;
            }
            else if (Primary)
            {
                fill = _pressed ? Color.FromArgb(20, 58, 200) : (_hover ? Palette.AccentHover : Palette.Accent);
                fg = Color.White;
                border = fill;
            }
            else if (Danger)
            {
                fill = _hover ? Color.FromArgb(Palette.IsDark ? 70 : 254, Palette.IsDark ? 28 : 226, Palette.IsDark ? 28 : 226) : Palette.BgSurface;
                fg = Palette.StatusErr;
                border = Color.FromArgb(140, Palette.StatusErr);
            }
            else
            {
                fill = _pressed ? Palette.BgSubtle : (_hover ? Palette.BgSubtle : Palette.BgSurface);
                fg = Palette.TextPrimary;
                border = Palette.Border;
            }

            using (var path = ThemePalette.RoundedRect(rect, 8))
            using (var brush = new SolidBrush(fill))
            using (var pen = new Pen(border, 1f))
            {
                g.FillPath(brush, path);
                g.DrawPath(pen, path);
            }

            TextRenderer.DrawText(g, Text, Font, new Rectangle(0, 0, Width, Height), fg,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPrefix);
        }
    }

    internal sealed class ThemedMenuRenderer : ToolStripProfessionalRenderer
    {
        private readonly ThemePalette _p;

        public ThemedMenuRenderer(ThemePalette palette) : base(new MenuColors(palette))
        {
            _p = palette;
            RoundedEdges = true;
        }

        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e)
        {
            e.TextColor = e.Item.Enabled ? _p.TextPrimary : _p.TextMuted;
            base.OnRenderItemText(e);
        }

        protected override void OnRenderArrow(ToolStripArrowRenderEventArgs e)
        {
            e.ArrowColor = _p.TextSecondary;
            base.OnRenderArrow(e);
        }

        private sealed class MenuColors : ProfessionalColorTable
        {
            private readonly ThemePalette _p;
            public MenuColors(ThemePalette p) { _p = p; UseSystemColors = false; }
            public override Color ToolStripDropDownBackground { get { return _p.BgElevated; } }
            public override Color ImageMarginGradientBegin { get { return _p.BgElevated; } }
            public override Color ImageMarginGradientMiddle { get { return _p.BgElevated; } }
            public override Color ImageMarginGradientEnd { get { return _p.BgElevated; } }
            public override Color MenuBorder { get { return _p.Border; } }
            public override Color MenuItemBorder { get { return Color.Transparent; } }
            public override Color MenuItemSelected { get { return _p.BgSubtle; } }
            public override Color MenuItemSelectedGradientBegin { get { return _p.BgSubtle; } }
            public override Color MenuItemSelectedGradientEnd { get { return _p.BgSubtle; } }
            public override Color SeparatorDark { get { return _p.Border; } }
            public override Color SeparatorLight { get { return Color.Transparent; } }
            public override Color CheckBackground { get { return _p.AccentSoft; } }
            public override Color CheckSelectedBackground { get { return _p.AccentSoft; } }
        }
    }
}

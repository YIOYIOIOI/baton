using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Text;
using System.Text.RegularExpressions;

namespace Baton.Desktop
{
    /// <summary>
    /// Zero-dependency QR Code encoder (Byte mode, ECC Level M, Versions 1-10)
    /// matching Baton's src/qr.js specification, plus crisp GDI+ bitmap rendering.
    /// </summary>
    internal static class QrEncoder
    {
        private static readonly byte[] Exp = new byte[512];
        private static readonly byte[] Log = new byte[256];

        // [totalDataCodewords, ecCodewordsPerBlock, group1Blocks, group1DataCw, group2Blocks, group2DataCw]
        private static readonly int[][] Versions = new int[][]
        {
            null,
            new[] { 16, 10, 1, 16, 0, 0 },
            new[] { 28, 16, 1, 28, 0, 0 },
            new[] { 44, 26, 1, 44, 0, 0 },
            new[] { 64, 18, 2, 32, 0, 0 },
            new[] { 86, 24, 2, 43, 0, 0 },
            new[] { 108, 16, 4, 27, 0, 0 },
            new[] { 124, 18, 4, 31, 0, 0 },
            new[] { 154, 22, 2, 38, 2, 39 },
            new[] { 182, 22, 3, 36, 2, 37 },
            new[] { 216, 26, 4, 43, 1, 44 },
        };

        private static readonly int[][] Align = new int[][]
        {
            null,
            new int[0],
            new[] { 6, 18 },
            new[] { 6, 22 },
            new[] { 6, 26 },
            new[] { 6, 30 },
            new[] { 6, 34 },
            new[] { 6, 22, 38 },
            new[] { 6, 24, 42 },
            new[] { 6, 26, 46 },
            new[] { 6, 28, 50 },
        };

        static QrEncoder()
        {
            int x = 1;
            for (int i = 0; i < 255; i++)
            {
                Exp[i] = (byte)x;
                Log[x] = (byte)i;
                x <<= 1;
                if ((x & 0x100) != 0) x ^= 0x11d;
            }
            for (int i = 255; i < 512; i++)
            {
                Exp[i] = Exp[i - 255];
            }
        }

        private static int Mul(int a, int b)
        {
            return (a == 0 || b == 0) ? 0 : Exp[Log[a] + Log[b]];
        }

        private static int[] Generator(int n)
        {
            int[] g = new[] { 1 };
            for (int i = 0; i < n; i++)
            {
                int[] next = new int[g.Length + 1];
                for (int j = 0; j < g.Length; j++)
                {
                    next[j] ^= g[j];
                    next[j + 1] ^= Mul(g[j], Exp[i]);
                }
                g = next;
            }
            return g;
        }

        private static int[] ComputeEcc(int[] data, int n)
        {
            int[] g = Generator(n);
            int[] rem = new int[n];
            foreach (int b in data)
            {
                int factor = b ^ rem[0];
                Array.Copy(rem, 1, rem, 0, n - 1);
                rem[n - 1] = 0;
                for (int i = 0; i < n; i++)
                {
                    rem[i] ^= Mul(g[i + 1], factor);
                }
            }
            return rem;
        }

        private static int PickVersion(int byteLen)
        {
            for (int v = 1; v <= 10; v++)
            {
                int bits = Versions[v][0] * 8;
                int need = 4 + (v <= 9 ? 8 : 16) + byteLen * 8;
                if (need <= bits) return v;
            }
            throw new ArgumentException("QR payload exceeds Version 10 capacity (213 bytes).");
        }

        private static int[] EncodeData(byte[] bytes, int version)
        {
            var bits = new List<int>(Versions[version][0] * 8);
            Action<int, int> push = (val, count) =>
            {
                for (int i = count - 1; i >= 0; i--) bits.Add((val >> i) & 1);
            };

            push(0x4, 4); // Byte mode
            push(bytes.Length, version <= 9 ? 8 : 16);
            foreach (byte b in bytes) push(b, 8);

            int capacity = Versions[version][0] * 8;
            push(0, Math.Min(4, capacity - bits.Count));
            while (bits.Count % 8 != 0) bits.Add(0);

            var words = new List<int>(Versions[version][0]);
            for (int i = 0; i < bits.Count; i += 8)
            {
                int w = 0;
                for (int j = 0; j < 8; j++) w = (w << 1) | bits[i + j];
                words.Add(w);
            }

            int[] pad = new[] { 0xec, 0x11 };
            int dataByteCount = bits.Count / 8;
            while (words.Count < Versions[version][0])
            {
                words.Add(pad[(words.Count - dataByteCount) % 2]);
            }
            return words.ToArray();
        }

        private static int[] Interleave(int[] words, int version)
        {
            int[] spec = Versions[version];
            int ecLen = spec[1], g1 = spec[2], d1 = spec[3], g2 = spec[4], d2 = spec[5];
            var blocks = new List<int[]>();
            var eccs = new List<int[]>();
            int offset = 0;

            for (int i = 0; i < g1; i++)
            {
                int[] blk = new int[d1];
                Array.Copy(words, offset, blk, 0, d1);
                offset += d1;
                blocks.Add(blk);
                eccs.Add(ComputeEcc(blk, ecLen));
            }
            for (int i = 0; i < g2; i++)
            {
                int[] blk = new int[d2];
                Array.Copy(words, offset, blk, 0, d2);
                offset += d2;
                blocks.Add(blk);
                eccs.Add(ComputeEcc(blk, ecLen));
            }

            var result = new List<int>(spec[0] + (g1 + g2) * ecLen);
            int maxD = Math.Max(d1, d2);
            for (int i = 0; i < maxD; i++)
            {
                foreach (var b in blocks)
                {
                    if (i < b.Length) result.Add(b[i]);
                }
            }
            for (int i = 0; i < ecLen; i++)
            {
                foreach (var e in eccs) result.Add(e[i]);
            }
            return result.ToArray();
        }

        public static bool[,] Encode(string text)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(text ?? string.Empty);
            int version = PickVersion(bytes.Length);
            int n = version * 4 + 17;
            int[] codewords = Interleave(EncodeData(bytes, version), version);

            int[,] baseGrid = new int[n, n];
            bool[,] reserved = new bool[n, n];

            Action<int, int, int> setFn = (r, c, v) =>
            {
                if (r < 0 || c < 0 || r >= n || c >= n) return;
                baseGrid[r, c] = v;
                reserved[r, c] = true;
            };

            Action<int, int> finder = (top, left) =>
            {
                for (int r = -1; r <= 7; r++)
                {
                    for (int c = -1; c <= 7; c++)
                    {
                        bool inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
                        bool onRing = r == 0 || r == 6 || c == 0 || c == 6;
                        bool inCore = r >= 2 && r <= 4 && c >= 2 && c <= 4;
                        setFn(top + r, left + c, (inOuter && (onRing || inCore)) ? 1 : 0);
                    }
                }
            };

            finder(0, 0);
            finder(0, n - 7);
            finder(n - 7, 0);

            for (int i = 8; i < n - 8; i++)
            {
                int bit = (i % 2 == 0) ? 1 : 0;
                if (!reserved[6, i]) setFn(6, i, bit);
                if (!reserved[i, 6]) setFn(i, 6, bit);
            }

            int[] centers = Align[version];
            foreach (int r in centers)
            {
                foreach (int c in centers)
                {
                    if ((r == 6 && c == 6) || (r == 6 && c == n - 7) || (r == n - 7 && c == 6)) continue;
                    for (int dr = -2; dr <= 2; dr++)
                    {
                        for (int dc = -2; dc <= 2; dc++)
                        {
                            int d = Math.Max(Math.Abs(dr), Math.Abs(dc));
                            setFn(r + dr, c + dc, (d == 2 || d == 0) ? 1 : 0);
                        }
                    }
                }
            }

            setFn(n - 8, 8, 1); // Dark module

            for (int i = 0; i < 9; i++)
            {
                if (!reserved[8, i]) reserved[8, i] = true;
                if (!reserved[i, 8]) reserved[i, 8] = true;
            }
            for (int i = 0; i < 8; i++)
            {
                reserved[8, n - 1 - i] = true;
                reserved[n - 1 - i, 8] = true;
            }
            if (version >= 7)
            {
                for (int i = 0; i < 6; i++)
                {
                    for (int j = 0; j < 3; j++)
                    {
                        reserved[i, n - 11 + j] = true;
                        reserved[n - 11 + j, i] = true;
                    }
                }
            }

            // Place data bits in upward/downward 2-column zig-zag
            int bitIdx = 0;
            int totalBits = codewords.Length * 8;
            bool upward = true;
            for (int right = n - 1; right >= 1; right -= 2)
            {
                if (right == 6) right = 5;
                for (int step = 0; step < n; step++)
                {
                    int r = upward ? (n - 1 - step) : step;
                    for (int dx = 0; dx < 2; dx++)
                    {
                        int c = right - dx;
                        if (reserved[r, c]) continue;
                        int bit = 0;
                        if (bitIdx < totalBits)
                        {
                            bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
                            bitIdx++;
                        }
                        baseGrid[r, c] = bit;
                    }
                }
                upward = !upward;
            }

            int bestScore = int.MaxValue;
            bool[,] bestGrid = null;

            for (int mask = 0; mask < 8; mask++)
            {
                int[,] g = (int[,])baseGrid.Clone();
                for (int r = 0; r < n; r++)
                {
                    for (int c = 0; c < n; c++)
                    {
                        if (!reserved[r, c] && EvalMask(mask, r, c))
                        {
                            g[r, c] ^= 1;
                        }
                    }
                }
                PlaceFormat(g, n, mask, version);
                int score = ScorePenalty(g, n);
                if (score < bestScore)
                {
                    bestScore = score;
                    bestGrid = new bool[n, n];
                    for (int r = 0; r < n; r++)
                        for (int c = 0; c < n; c++)
                            bestGrid[r, c] = g[r, c] != 0;
                }
            }

            return bestGrid;
        }

        private static bool EvalMask(int mask, int r, int c)
        {
            switch (mask)
            {
                case 0: return (r + c) % 2 == 0;
                case 1: return r % 2 == 0;
                case 2: return c % 3 == 0;
                case 3: return (r + c) % 3 == 0;
                case 4: return ((r / 2) + (c / 3)) % 2 == 0;
                case 5: return ((r * c) % 2) + ((r * c) % 3) == 0;
                case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 == 0;
                default: return (((r + c) % 2) + ((r * c) % 3)) % 2 == 0;
            }
        }

        private static int ComputeVersionBits(int v)
        {
            int d = v << 12;
            for (int i = 0; i < 6; i++)
            {
                if (((d >> (17 - i)) & 1) != 0) d ^= 0x1f25 << (5 - i);
            }
            return (v << 12) | d;
        }

        private static int ComputeFormatBits(int mask)
        {
            const int eccM = 0; // 0b00
            int data = (eccM << 3) | mask;
            int d = data << 10;
            for (int i = 0; i < 5; i++)
            {
                if (((d >> (14 - i)) & 1) != 0) d ^= 0x537 << (4 - i);
            }
            return ((data << 10) | d) ^ 0x5412;
        }

        private static void PlaceFormat(int[,] g, int n, int mask, int version)
        {
            int bits = ComputeFormatBits(mask);
            for (int i = 0; i < 15; i++)
            {
                int b = (bits >> i) & 1;
                if (i < 6) g[8, i] = b;
                else if (i == 6) g[8, 7] = b;
                else if (i == 7) g[8, 8] = b;
                else if (i == 8) g[7, 8] = b;
                else g[14 - i, 8] = b;

                if (i < 8) g[8, n - 1 - i] = b;
                else g[n - 15 + i, 8] = b;
            }

            if (version >= 7)
            {
                int verBits = ComputeVersionBits(version);
                for (int i = 0; i < 18; i++)
                {
                    int b = (verBits >> i) & 1;
                    g[i / 3, n - 11 + (i % 3)] = b;
                    g[n - 11 + (i % 3), i / 3] = b;
                }
            }
        }

        private static int ScorePenalty(int[,] g, int n)
        {
            int score = 0;
            // N1: runs of >= 5 identical modules
            for (int r = 0; r < n; r++)
            {
                int runH = 1, runV = 1;
                for (int c = 1; c < n; c++)
                {
                    if (g[r, c] == g[r, c - 1]) runH++;
                    else { if (runH >= 5) score += 3 + (runH - 5); runH = 1; }

                    if (g[c, r] == g[c - 1, r]) runV++;
                    else { if (runV >= 5) score += 3 + (runV - 5); runV = 1; }
                }
                if (runH >= 5) score += 3 + (runH - 5);
                if (runV >= 5) score += 3 + (runV - 5);
            }

            // N2: 2x2 blocks
            for (int r = 0; r < n - 1; r++)
            {
                for (int c = 0; c < n - 1; c++)
                {
                    int v = g[r, c];
                    if (g[r, c + 1] == v && g[r + 1, c] == v && g[r + 1, c + 1] == v) score += 3;
                }
            }

            // N3: finder-like 1:1:3:1:1 with 4 white quiet modules
            for (int i = 0; i < n; i++)
            {
                for (int j = 0; j <= n - 11; j++)
                {
                    if (MatchFinderRule(g, i, j, true) || MatchFinderRule(g, j, i, false)) score += 40;
                }
            }

            // N4: dark ratio balance
            int dark = 0;
            for (int r = 0; r < n; r++)
                for (int c = 0; c < n; c++)
                    dark += g[r, c];
            double pct = (dark * 100.0) / (n * n);
            score += ((int)Math.Floor(Math.Abs(pct - 50.0) / 5.0)) * 10;
            return score;
        }

        private static bool MatchFinderRule(int[,] g, int r, int c, bool horizontal)
        {
            int[] p1 = { 1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0 };
            int[] p2 = { 0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1 };
            bool m1 = true, m2 = true;
            for (int k = 0; k < 11; k++)
            {
                int v = horizontal ? g[r, c + k] : g[r + k, c];
                if (v != p1[k]) m1 = false;
                if (v != p2[k]) m2 = false;
                if (!m1 && !m2) return false;
            }
            return true;
        }

        public static string ToSvg(string payload, int quietModules = 4, int scale = 8)
        {
            bool[,] grid = Encode(payload);
            int n = grid.GetLength(0);
            int q = Math.Max(4, quietModules);
            int s = Math.Max(1, scale);
            int size = n + q * 2;
            var rects = new StringBuilder();
            for (int r = 0; r < n; r++)
            {
                for (int c = 0; c < n; c++)
                {
                    if (grid[r, c])
                    {
                        rects.Append("<rect x=\"").Append(c + q).Append("\" y=\"").Append(r + q).Append("\" width=\"1\" height=\"1\"/>");
                    }
                }
            }
            return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 " + size + " " + size +
                   "\" width=\"" + (size * s) + "\" height=\"" + (size * s) + "\" shape-rendering=\"crispEdges\">\n" +
                   "<rect width=\"100%\" height=\"100%\" fill=\"#fff\"/>\n" +
                   "<g fill=\"#000\">" + rects.ToString() + "</g>\n</svg>\n";
        }

        public static Bitmap RenderBitmap(string payload, int targetPixels = 280, int quietModules = 4)
        {
            bool[,] grid = Encode(payload);
            int n = grid.GetLength(0);
            int totalModules = n + quietModules * 2;
            int scale = Math.Max(4, targetPixels / totalModules);
            int imgSize = totalModules * scale;

            var bmp = new Bitmap(imgSize, imgSize, PixelFormat.Format24bppRgb);
            using (var gfx = Graphics.FromImage(bmp))
            {
                gfx.InterpolationMode = InterpolationMode.NearestNeighbor;
                gfx.PixelOffsetMode = PixelOffsetMode.Half;
                gfx.SmoothingMode = SmoothingMode.None;
                gfx.Clear(Color.White);
                using (var darkBrush = new SolidBrush(Color.FromArgb(20, 20, 19)))
                {
                    for (int r = 0; r < n; r++)
                    {
                        for (int c = 0; c < n; c++)
                        {
                            if (grid[r, c])
                            {
                                gfx.FillRectangle(darkBrush, (c + quietModules) * scale, (r + quietModules) * scale, scale, scale);
                            }
                        }
                    }
                }
            }
            return bmp;
        }

        /// <summary>
        /// Renders SVG emitted by Baton's /api/v1/pair/qr (`toSvg`), falling back to Encode(fallbackPayload).
        /// </summary>
        public static Bitmap RenderFromSvgOrPayload(string svg, string fallbackPayload, int targetPixels = 280)
        {
            if (!string.IsNullOrEmpty(svg))
            {
                var vb = Regex.Match(svg, @"viewBox=""0\s+0\s+(\d+)\s+(\d+)""");
                if (vb.Success)
                {
                    int totalModules = int.Parse(vb.Groups[1].Value);
                    if (totalModules >= 21 && totalModules <= 120)
                    {
                        int scale = Math.Max(4, targetPixels / totalModules);
                        int imgSize = totalModules * scale;
                        var bmp = new Bitmap(imgSize, imgSize, PixelFormat.Format24bppRgb);
                        using (var gfx = Graphics.FromImage(bmp))
                        {
                            gfx.InterpolationMode = InterpolationMode.NearestNeighbor;
                            gfx.PixelOffsetMode = PixelOffsetMode.Half;
                            gfx.SmoothingMode = SmoothingMode.None;
                            gfx.Clear(Color.White);
                            using (var darkBrush = new SolidBrush(Color.FromArgb(20, 20, 19)))
                            {
                                foreach (Match m in Regex.Matches(svg, @"<rect\s+x=""(\d+)""\s+y=""(\d+)"""))
                                {
                                    int x = int.Parse(m.Groups[1].Value);
                                    int y = int.Parse(m.Groups[2].Value);
                                    gfx.FillRectangle(darkBrush, x * scale, y * scale, scale, scale);
                                }
                            }
                        }
                        return bmp;
                    }
                }
            }
            return RenderBitmap(fallbackPayload ?? string.Empty, targetPixels);
        }
    }
}

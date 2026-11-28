import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { encode as encodeJsQr } from '../src/qr.js';

const require = createRequire(import.meta.url);
const jsQRModule = require('./fixtures/jsqr.cjs');
const jsQR = jsQRModule.default ?? jsQRModule;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findCsc() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const c = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  return fs.existsSync(c) ? c : null;
}

function rasterizeGrid(grid, { scale = 4, quiet = 4 } = {}) {
  const n = grid.length;
  const size = (n + quiet * 2) * scale;
  const data = new Uint8ClampedArray(size * size * 4).fill(255);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const r = Math.floor(y / scale) - quiet;
      const c = Math.floor(x / scale) - quiet;
      if (r >= 0 && c >= 0 && r < n && c < n && grid[r][c]) {
        const o = (y * size + x) * 4;
        data[o] = 0;
        data[o + 1] = 0;
        data[o + 2] = 0;
      }
    }
  }
  return { data, size };
}

test('Desktop C# QrEncoder (Versions 1-10), CommandLineToArgvW quoting, and env-isolated paths', {
  skip: process.platform !== 'win32' ? 'Windows-only C# desktop components' : false,
}, (t) => {
  const csc = findCsc();
  assert.ok(csc, 'csc.exe must exist on Windows');

  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-desktop-unit-')));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const harnessCs = path.join(tmpDir, 'Harness.cs');
  const harnessExe = path.join(tmpDir, 'Harness.exe');

  fs.writeFileSync(harnessCs, `
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;
using Baton.Desktop;

internal static class Harness
{
    [DllImport("shell32.dll", SetLastError = true)]
    private static extern IntPtr CommandLineToArgvW([MarshalAs(UnmanagedType.LPWStr)] string lpCmdLine, out int pNumArgs);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr hMem);

    private static string ParseSingleArg(string quoted)
    {
        int count;
        IntPtr ptr = CommandLineToArgvW("dummy.exe " + quoted, out count);
        try
        {
            if (count != 2) return "<COUNT:" + count + ">";
            IntPtr argPtr = Marshal.ReadIntPtr(ptr, IntPtr.Size);
            return Marshal.PtrToStringUni(argPtr);
        }
        finally
        {
            LocalFree(ptr);
        }
    }

    private static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string mode = args.Length > 0 ? args[0] : "";
        var ser = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

        if (mode == "qr")
        {
            bool[,] grid = QrEncoder.Encode(args[1]);
            int n = grid.GetLength(0);
            var rows = new List<int[]>(n);
            for (int r = 0; r < n; r++)
            {
                int[] row = new int[n];
                for (int c = 0; c < n; c++) row[c] = grid[r, c] ? 1 : 0;
                rows.Add(row);
            }
            Console.Write(ser.Serialize(rows));
            return 0;
        }

        if (mode == "quote")
        {
            var inputs = new string[]
            {
                "simple",
                "C:\\\\Program Files\\\\Baton\\\\src\\\\cli.js",
                "path\\twith\\ttabs",
                "trailing\\\\backslash\\\\",
                "has \\"quotes\\" and \\\\\\"slashes\\\\\\"",
                ""
            };
            var results = new List<Dictionary<string, object>>();
            foreach (string raw in inputs)
            {
                string q = NativeInterop.QuoteCommandLineArg(raw);
                string parsed = ParseSingleArg(q);
                var d = new Dictionary<string, object>();
                d["raw"] = raw;
                d["quoted"] = q;
                d["parsed"] = parsed;
                d["match"] = raw == parsed;
                results.Add(d);
            }
            Console.Write(ser.Serialize(results));
            return 0;
        }

        if (mode == "paths")
        {
            var d = new Dictionary<string, string>();
            d["localAppData"] = NativeInterop.ResolveLocalAppDataPath();
            d["userProfile"] = NativeInterop.ResolveUserProfilePath();
            Console.Write(ser.Serialize(d));
            return 0;
        }

        if (mode == "updater")
        {
            var d = new Dictionary<string, object>();
            d["cmpNewer"] = AppUpdater.CompareSemver("v0.3.1", "0.3.0") > 0;
            d["cmpEqual"] = AppUpdater.CompareSemver("v0.3.0", "0.3.0") == 0;
            d["cmpOlder"] = AppUpdater.CompareSemver("0.2.9", "0.3.0") < 0;
            d["cmpPre"] = AppUpdater.CompareSemver("0.3.0", "0.3.0-beta.1") > 0;
            d["trustGh"] = AppUpdater.IsTrustedGitHubHttpsUrl("https://github.com/YIOYIOIOI/baton/releases/download/v0.3.1/Baton-Setup.exe");
            d["trustCdn"] = AppUpdater.IsTrustedGitHubHttpsUrl("https://objects.githubusercontent.com/github-production-release-asset/foo");
            d["rejectHttp"] = !AppUpdater.IsTrustedGitHubHttpsUrl("http://github.com/YIOYIOIOI/baton/releases/download/v0.3.1/Baton-Setup.exe");
            d["rejectEvil"] = !AppUpdater.IsTrustedGitHubHttpsUrl("https://evil-github.com/Baton-Setup.exe");
            Console.Write(ser.Serialize(d));
            return 0;
        }

        if (mode == "theme")
        {
            string storageDir = args[1];
            bool? before = NativeInterop.LoadSavedDarkTheme(storageDir);
            NativeInterop.SaveDarkTheme(storageDir, true);
            bool? afterDark = NativeInterop.LoadSavedDarkTheme(storageDir);
            NativeInterop.SaveDarkTheme(storageDir, false);
            bool? afterLight = NativeInterop.LoadSavedDarkTheme(storageDir);
            var d = new Dictionary<string, object>();
            d["before"] = before;
            d["afterDark"] = afterDark;
            d["afterLight"] = afterLight;
            Console.Write(ser.Serialize(d));
            return 0;
        }

        return 1;
    }
}
`, 'utf8');

  execFileSync(csc, [
    '/nologo',
    '/optimize+',
    `/out:${harnessExe}`,
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Net.Http.dll',
    '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll',
    '/reference:System.Security.dll',
    '/reference:System.Web.Extensions.dll',
    path.join(ROOT, 'desktop', 'src', 'QrEncoder.cs'),
    path.join(ROOT, 'desktop', 'src', 'NativeInterop.cs'),
    path.join(ROOT, 'desktop', 'src', 'RuntimeBootstrap.cs'),
    path.join(ROOT, 'desktop', 'src', 'AppUpdater.cs'),
    harnessCs,
  ], { stdio: 'inherit', windowsHide: true });

  // 1. Verify QrEncoder across Versions 1-10 (including Version 7-10 edge alignment patterns >= 107 bytes)
  const payloads = [
    'Q2W3E4R5T6Y7', // v1 (12 bytes)
    'http://192.168.1.25:3002/pair?c=Q2W3E4R5T6Y7', // v3 (44 bytes)
    'https://vivid-mountain-river-cloud-bridge.trycloudflare.com/pair?c=Q2W3E4R5T6Y7', // v5 (79 bytes)
    'https://super-long-subdomain-for-version-seven-alignment-pattern-check-0123456789abcdef.trycloudflare.com/pair?c=Q2W3E4R5T6Y7', // v7 (125 bytes)
    `https://max-capacity-version-ten-check.example.com/pair?c=Q2W3E4R5T6Y7&pad=${'X'.repeat(138)}`, // v10 (213 bytes)
  ];

  for (const payload of payloads) {
    const out = execFileSync(harnessExe, ['qr', payload], { encoding: 'utf8', windowsHide: true });
    const csGrid = JSON.parse(out);
    const jsGrid = encodeJsQr(payload);
    assert.deepEqual(csGrid, jsGrid, `C# QrEncoder matrix must match src/qr.js bit-for-bit for len=${payload.length}`);

    const { data, size } = rasterizeGrid(csGrid);
    const decoded = jsQR(data, size, size)?.data ?? null;
    assert.equal(decoded, payload, `jsQR must decode C# QrEncoder output for len=${payload.length}`);
  }

  // 2. Verify Win32 CommandLineToArgvW quoting
  const quoteOut = JSON.parse(execFileSync(harnessExe, ['quote'], { encoding: 'utf8', windowsHide: true }));
  for (const item of quoteOut) {
    assert.equal(item.match, true, `QuoteCommandLineArg round-trip failed for ${JSON.stringify(item)}`);
  }

  // 3. Verify LOCALAPPDATA / USERPROFILE isolation overrides
  const fakeLad = path.join(tmpDir, 'isolated-lad');
  const fakeProf = path.join(tmpDir, 'isolated-prof');
  const pathsOut = JSON.parse(execFileSync(harnessExe, ['paths'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, LOCALAPPDATA: fakeLad, USERPROFILE: fakeProf },
  }));
  assert.equal(pathsOut.localAppData, fakeLad);
  assert.equal(pathsOut.userProfile, fakeProf);

  // 4. Verify AppUpdater semver comparison and HTTPS GitHub release host allowlist
  const updaterOut = JSON.parse(execFileSync(harnessExe, ['updater'], { encoding: 'utf8', windowsHide: true }));
  assert.equal(updaterOut.cmpNewer, true);
  assert.equal(updaterOut.cmpEqual, true);
  assert.equal(updaterOut.cmpOlder, true);
  assert.equal(updaterOut.cmpPre, true);
  assert.equal(updaterOut.trustGh, true);
  assert.equal(updaterOut.trustCdn, true);
  assert.equal(updaterOut.rejectHttp, true);
  assert.equal(updaterOut.rejectEvil, true);

  // 5. Verify persisted theme preference round-trip inside isolated storageDir
  const themeDir = path.join(tmpDir, 'theme-storage');
  const themeOut = JSON.parse(execFileSync(harnessExe, ['theme', themeDir], { encoding: 'utf8', windowsHide: true }));
  assert.equal(themeOut.before, null);
  assert.equal(themeOut.afterDark, true);
  assert.equal(themeOut.afterLight, false);
});

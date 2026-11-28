#!/usr/bin/env node
/**
 * Build Baton Windows Desktop deliverables:
 *  - dist/desktop/Baton-Portable.exe  (Single-file green portable GUI + Tray + WebView2 + embedded Baton runtime)
 *  - dist/desktop/Baton-Setup.exe     (Standard Windows GUI Setup Wizard + silent CLI + Uninstaller)
 *  - dist/desktop/SHA256SUMS.txt
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DESKTOP_DIR = path.join(ROOT, 'desktop');
const CACHE_DIR = path.join(DESKTOP_DIR, '.cache');
const BUILD_TMP = path.join(CACHE_DIR, 'build-tmp');
const OUT_DIR = path.join(ROOT, 'dist', 'desktop');

const WEBVIEW2_VERSION = '1.0.4370.26';
const WEBVIEW2_NUGET_URL = `https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/${WEBVIEW2_VERSION}/microsoft.web.webview2.${WEBVIEW2_VERSION}.nupkg`;
const WEBVIEW2_SHA256 = '1c0dacac84b70109b3fd42f90c53a0ba942abc3a87590d7a4e0ccd86e4a06cf4';

function logStep(msg) {
  console.log(`  [desktop] ${msg}`);
}

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function downloadHttpsVerified(urlStr, dest, expectedSha256, redirectsLeft = 5) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') {
      reject(new Error(`Refusing non-HTTPS download URL: ${urlStr}`));
      return;
    }
    const req = https.get(parsed, (res) => {
      if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (redirectsLeft <= 0) {
          reject(new Error(`Too many redirects fetching ${urlStr}`));
          return;
        }
        const nextUrl = new URL(res.headers.location, parsed).toString();
        downloadHttpsVerified(nextUrl, dest, expectedSha256, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`HTTP ${res.statusCode} fetching ${urlStr}`));
        return;
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const tmp = `${dest}.tmp-${process.pid}`;
      const out = fs.createWriteStream(tmp);
      res.pipe(out);
      out.on('finish', () => {
        out.close(() => {
          try {
            const actualSha = sha256File(tmp);
            if (expectedSha256 && actualSha !== expectedSha256) {
              fs.rmSync(tmp, { force: true });
              reject(new Error(`SHA-256 mismatch for ${urlStr}: expected ${expectedSha256}, got ${actualSha}`));
              return;
            }
            fs.renameSync(tmp, dest);
            resolve();
          } catch (err) {
            reject(err);
          }
        });
      });
      out.on('error', reject);
    });
    req.on('error', reject);
  });
}

function findCscCompiler() {
  const windir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(windir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error('Windows C# compiler (csc.exe) not found under Microsoft.NET\\Framework64\\v4.0.30319.');
}

async function ensureWebView2Sdk() {
  const sdkDir = path.join(CACHE_DIR, 'webview2');
  const nupkg = path.join(sdkDir, `microsoft.web.webview2.${WEBVIEW2_VERSION}.nupkg`);
  const extracted = path.join(sdkDir, 'extracted');
  const coreDll = path.join(extracted, 'lib', 'net462', 'Microsoft.Web.WebView2.Core.dll');

  if (fs.existsSync(nupkg) && sha256File(nupkg) !== WEBVIEW2_SHA256) {
    fs.rmSync(nupkg, { force: true });
    fs.rmSync(extracted, { recursive: true, force: true });
  }

  if (!fs.existsSync(coreDll)) {
    if (!fs.existsSync(nupkg)) {
      logStep(`Downloading Microsoft.Web.WebView2 ${WEBVIEW2_VERSION} from NuGet (SHA-256 pinned)...`);
      await downloadHttpsVerified(WEBVIEW2_NUGET_URL, nupkg, WEBVIEW2_SHA256);
    }
    logStep('Extracting WebView2 SDK assemblies...');
    fs.rmSync(extracted, { recursive: true, force: true });
    fs.mkdirSync(extracted, { recursive: true });
    execFileSync('pwsh', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${nupkg.replace(/'/g, "''")}', '${extracted.replace(/'/g, "''")}')`,
    ], { stdio: 'inherit', windowsHide: true });
  }

  return {
    coreDll,
    winFormsDll: path.join(extracted, 'lib', 'net462', 'Microsoft.Web.WebView2.WinForms.dll'),
    loaderX64: path.join(extracted, 'runtimes', 'win-x64', 'native', 'WebView2Loader.dll'),
    loaderArm64: path.join(extracted, 'runtimes', 'win-arm64', 'native', 'WebView2Loader.dll'),
  };
}

function latestMtimeInTree(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const st = fs.statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.cache') continue;
    max = Math.max(max, latestMtimeInTree(path.join(targetPath, entry.name)));
  }
  return max;
}

function ensureFrontendBundles({ forceRebuild = false } = {}) {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const webIndex = path.join(ROOT, 'web', 'dist', 'index.html');
  const appIndex = path.join(ROOT, 'app', 'dist', 'index.html');
  const webDistMtime = fs.existsSync(webIndex) ? fs.statSync(webIndex).mtimeMs : 0;
  const appDistMtime = fs.existsSync(appIndex) ? fs.statSync(appIndex).mtimeMs : 0;
  const webSrcMtime = Math.max(latestMtimeInTree(path.join(ROOT, 'web')), latestMtimeInTree(path.join(ROOT, 'packages')));
  const appSrcMtime = Math.max(latestMtimeInTree(path.join(ROOT, 'app')), latestMtimeInTree(path.join(ROOT, 'packages')));

  if (forceRebuild || !webDistMtime || webSrcMtime > webDistMtime) {
    logStep('Building Baton Desktop Web UI (web/dist)...');
    execFileSync(npmCmd, ['run', 'web:build'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  }
  if (forceRebuild || !appDistMtime || appSrcMtime > appDistMtime) {
    logStep('Building Baton Mobile PWA UI (app/dist)...');
    execFileSync(npmCmd, ['run', 'build:web'], { cwd: ROOT, stdio: 'inherit', shell: process.platform === 'win32' });
  }
}

function generateMultiSizeIcon(pngSource, icoDest) {
  logStep('Generating multi-resolution Baton.ico (16px - 256px)...');
  fs.mkdirSync(path.dirname(icoDest), { recursive: true });

  const psScript = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
$src = [System.Drawing.Bitmap]::FromFile('${pngSource.replace(/'/g, "''")}')
try {
  $sizes = @(16, 24, 32, 48, 64, 128, 256)
  $frames = New-Object System.Collections.Generic.List[byte[]]
  foreach ($sz in $sizes) {
    $bmp = New-Object System.Drawing.Bitmap($sz, $sz, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
    $gfx.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::HighQuality
    $gfx.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
    $gfx.DrawImage($src, 0, 0, $sz, $sz)
    $gfx.Dispose()
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
    $frames.Add($ms.ToArray())
    $ms.Dispose()
  }

  $out = New-Object System.IO.MemoryStream
  $bw = New-Object System.IO.BinaryWriter($out)
  $bw.Write([uint16]0)
  $bw.Write([uint16]1)
  $bw.Write([uint16]$sizes.Count)

  $offset = 6 + (16 * $sizes.Count)
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $sz = $sizes[$i]
    $data = $frames[$i]
    $dimByte = if ($sz -ge 256) { [byte]0 } else { [byte]$sz }
    $bw.Write($dimByte)
    $bw.Write($dimByte)
    $bw.Write([byte]0)
    $bw.Write([byte]0)
    $bw.Write([uint16]1)
    $bw.Write([uint16]32)
    $bw.Write([uint32]$data.Length)
    $bw.Write([uint32]$offset)
    $offset += $data.Length
  }
  for ($i = 0; $i -lt $sizes.Count; $i++) {
    $bw.Write($frames[$i])
  }
  $bw.Flush()
  [System.IO.File]::WriteAllBytes('${icoDest.replace(/'/g, "''")}', $out.ToArray())
  $bw.Dispose()
  $out.Dispose()
} finally {
  $src.Dispose()
}
`;
  execFileSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    stdio: 'inherit',
    windowsHide: true,
  });
}

function copyTreeFiltered(srcDir, destDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store' || entry.name === 'Thumbs.db' || entry.name.endsWith('.local.md')) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) copyTreeFiltered(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

function buildPayloadZip(zipDest) {
  logStep('Packing Baton runtime payload (src + web/dist + app/dist + sidecars + scripts)...');
  const stageDir = path.join(BUILD_TMP, 'payload-stage');
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  for (const relDir of ['src', 'sidecars', 'web/dist', 'app/dist']) {
    copyTreeFiltered(path.join(ROOT, relDir), path.join(stageDir, relDir));
  }

  const scriptsDest = path.join(stageDir, 'scripts');
  fs.mkdirSync(scriptsDest, { recursive: true });
  let trackedScripts = null;
  try {
    const out = execFileSync('git', ['ls-files', 'scripts'], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    trackedScripts = new Set(out.split(/\r?\n/).map((s) => path.posix.basename(s.trim())).filter(Boolean));
  } catch {
    trackedScripts = null;
  }
  for (const entry of fs.readdirSync(path.join(ROOT, 'scripts'), { withFileTypes: true })) {
    if (!entry.isFile() || entry.name === 'build-desktop.mjs' || entry.name.endsWith('.local.md')) continue;
    if (trackedScripts && !trackedScripts.has(entry.name)) continue;
    fs.copyFileSync(path.join(ROOT, 'scripts', entry.name), path.join(scriptsDest, entry.name));
  }

  for (const file of ['package.json', 'LICENSE', 'README.md']) {
    const srcFile = path.join(ROOT, file);
    if (fs.existsSync(srcFile)) fs.copyFileSync(srcFile, path.join(stageDir, file));
  }

  fs.rmSync(zipDest, { force: true });
  execFileSync('pwsh', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${stageDir.replace(/'/g, "''")}', '${zipDest.replace(/'/g, "''")}', [System.IO.Compression.CompressionLevel]::Optimal, $false)`,
  ], { stdio: 'inherit', windowsHide: true });
  fs.rmSync(stageDir, { recursive: true, force: true });
}

function stopRunningTargetExe(exePath) {
  if (!fs.existsSync(exePath)) return;
  const escaped = path.resolve(exePath).replace(/'/g, "''");
  try {
    execFileSync('pwsh', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -and ([IO.Path]::GetFullPath($_.Path) -ieq '${escaped}') } | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue; Wait-Process -Id $_.Id -Timeout 5 -ErrorAction SilentlyContinue }`,
    ], { stdio: 'ignore', windowsHide: true });
  } catch {
    // Non-fatal best-effort unlock before overwriting output binary
  }
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('Desktop .exe build requires Windows (csc.exe + WebView2).');
    process.exit(1);
  }

  if (!fs.existsSync(path.join(DESKTOP_DIR, 'src', 'Program.cs'))) {
    console.error('desktop/ source tree not found. Run `npm run desktop:build` from a full Baton git checkout.');
    process.exit(1);
  }

  const forceRebuildUi = process.argv.includes('--rebuild-ui');
  ensureFrontendBundles({ forceRebuild: forceRebuildUi });

  const csc = findCscCompiler();
  const sdk = await ensureWebView2Sdk();

  fs.rmSync(BUILD_TMP, { recursive: true, force: true });
  fs.mkdirSync(BUILD_TMP, { recursive: true });
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const icoPath = path.join(BUILD_TMP, 'Baton.ico');
  generateMultiSizeIcon(path.join(ROOT, 'web', 'public', 'favicon.png'), icoPath);

  const payloadZip = path.join(BUILD_TMP, 'BatonPayload.zip');
  buildPayloadZip(payloadZip);

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const rawVer = String(pkg.version || '0.3.0').split('-')[0];
  const verParts = rawVer.split('.').map((n) => Math.max(0, Number.parseInt(n, 10) || 0));
  while (verParts.length < 3) verParts.push(0);
  const asmVersion = `${verParts[0]}.${verParts[1]}.${verParts[2]}.0`;
  const versionInfoCs = path.join(BUILD_TMP, 'AssemblyVersionInfo.cs');
  fs.writeFileSync(
    versionInfoCs,
    `using System.Reflection;\n[assembly: AssemblyVersion("${asmVersion}")]\n[assembly: AssemblyFileVersion("${asmVersion}")]\n`,
    'utf8',
  );

  const manifestPath = path.join(DESKTOP_DIR, 'app.manifest');
  const csSources = [
    'Program.cs',
    'RuntimeBootstrap.cs',
    'NativeInterop.cs',
    'ThemePalette.cs',
    'QrEncoder.cs',
    'DaemonSupervisor.cs',
    'AppUpdater.cs',
    'Dialogs.cs',
    'MainForm.cs',
  ].map((f) => path.join(DESKTOP_DIR, 'src', f));
  csSources.push(versionInfoCs);

  const commonRefs = [
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.Net.Http.dll',
    '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll',
    '/reference:System.Management.dll',
    '/reference:System.Security.dll',
    '/reference:System.Web.Extensions.dll',
    '/reference:Microsoft.CSharp.dll',
    `/reference:${sdk.coreDll}`,
    `/reference:${sdk.winFormsDll}`,
  ];

  // 1. Build Baton-Portable.exe (single self-contained executable with embedded payload + loaders)
  const portableExe = path.join(OUT_DIR, 'Baton-Portable.exe');
  stopRunningTargetExe(portableExe);
  logStep('Compiling single-file portable executable -> dist/desktop/Baton-Portable.exe ...');
  execFileSync(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    `/out:${portableExe}`,
    `/win32icon:${icoPath}`,
    `/win32manifest:${manifestPath}`,
    ...commonRefs,
    `/resource:${icoPath},Baton.ico`,
    `/resource:${sdk.coreDll},Microsoft.Web.WebView2.Core.dll`,
    `/resource:${sdk.winFormsDll},Microsoft.Web.WebView2.WinForms.dll`,
    `/resource:${sdk.loaderX64},WebView2Loader.x64.dll`,
    `/resource:${sdk.loaderArm64},WebView2Loader.arm64.dll`,
    `/resource:${payloadZip},BatonPayload.zip`,
    ...csSources,
  ], { stdio: 'inherit', windowsHide: true });

  // 2. Build slim BatonApp.exe (for Setup installer where runtime/ is unpacked onto disk)
  const installedAppExe = path.join(BUILD_TMP, 'BatonApp.exe');
  logStep('Compiling installed host executable -> BatonApp.exe ...');
  execFileSync(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    `/out:${installedAppExe}`,
    `/win32icon:${icoPath}`,
    `/win32manifest:${manifestPath}`,
    ...commonRefs,
    `/resource:${icoPath},Baton.ico`,
    `/resource:${sdk.coreDll},Microsoft.Web.WebView2.Core.dll`,
    `/resource:${sdk.winFormsDll},Microsoft.Web.WebView2.WinForms.dll`,
    ...csSources,
  ], { stdio: 'inherit', windowsHide: true });

  // 3. Build Baton-Setup.exe (standard Windows Setup Wizard + Uninstaller)
  const setupExe = path.join(OUT_DIR, 'Baton-Setup.exe');
  stopRunningTargetExe(setupExe);
  logStep('Compiling Windows Setup installer -> dist/desktop/Baton-Setup.exe ...');
  execFileSync(csc, [
    '/nologo',
    '/target:winexe',
    '/optimize+',
    '/platform:anycpu',
    `/out:${setupExe}`,
    `/win32icon:${icoPath}`,
    `/win32manifest:${manifestPath}`,
    '/reference:System.dll',
    '/reference:System.Core.dll',
    '/reference:System.Drawing.dll',
    '/reference:System.Windows.Forms.dll',
    '/reference:System.IO.Compression.dll',
    '/reference:System.IO.Compression.FileSystem.dll',
    '/reference:System.Management.dll',
    '/reference:Microsoft.CSharp.dll',
    `/resource:${icoPath},Baton.ico`,
    `/resource:${installedAppExe},BatonApp.exe`,
    `/resource:${sdk.loaderX64},WebView2Loader.x64.dll`,
    `/resource:${sdk.loaderArm64},WebView2Loader.arm64.dll`,
    `/resource:${payloadZip},BatonPayload.zip`,
    path.join(DESKTOP_DIR, 'installer', 'SetupProgram.cs'),
    versionInfoCs,
  ], { stdio: 'inherit', windowsHide: true });

  fs.rmSync(BUILD_TMP, { recursive: true, force: true });

  const portableSizeMb = (fs.statSync(portableExe).size / (1024 * 1024)).toFixed(2);
  const setupSizeMb = (fs.statSync(setupExe).size / (1024 * 1024)).toFixed(2);
  const sums = [
    `${sha256File(portableExe)}  Baton-Portable.exe`,
    `${sha256File(setupExe)}  Baton-Setup.exe`,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(OUT_DIR, 'SHA256SUMS.txt'), sums, 'utf8');

  console.log('');
  console.log('  ✓ Baton Windows Desktop build succeeded:');
  console.log(`    Portable : ${portableExe} (${portableSizeMb} MB)`);
  console.log(`    Setup    : ${setupExe} (${setupSizeMb} MB)`);
  console.log(`    SHA-256  : ${path.join(OUT_DIR, 'SHA256SUMS.txt')}`);
  console.log('');
}

main().catch((err) => {
  console.error(`\n  [desktop] Build failed: ${err?.stack || err}\n`);
  process.exit(1);
});

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { eventually } from './host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXPECTED_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PORTABLE_EXE = path.join(ROOT, 'dist', 'desktop', 'Baton-Portable.exe');
const SETUP_EXE = path.join(ROOT, 'dist', 'desktop', 'Baton-Setup.exe');

function latestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const st = fs.statSync(targetPath);
  if (!st.isDirectory()) return st.mtimeMs;
  let max = st.mtimeMs;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    if (entry.name === '.cache' || entry.name === 'node_modules') continue;
    max = Math.max(max, latestMtimeMs(path.join(targetPath, entry.name)));
  }
  return max;
}

function ensureFreshDesktopBuild() {
  const exeExists = fs.existsSync(PORTABLE_EXE) && fs.existsSync(SETUP_EXE);
  const exeMtime = exeExists
    ? Math.min(fs.statSync(PORTABLE_EXE).mtimeMs, fs.statSync(SETUP_EXE).mtimeMs)
    : 0;
  const srcMtime = Math.max(
    latestMtimeMs(path.join(ROOT, 'desktop')),
    latestMtimeMs(path.join(ROOT, 'web', 'src')),
    latestMtimeMs(path.join(ROOT, 'src')),
    latestMtimeMs(path.join(ROOT, 'scripts', 'build-desktop.mjs')),
  );
  if (!exeExists || srcMtime > exeMtime) {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build-desktop.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

function runExeAsync(exePath, args, env, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    execFile(exePath, args, { env, timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`Executable failed (${exePath} ${args.join(' ')}): ${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('Windows Desktop Portable & Setup executables pass isolated E2E smoke & host-isolation checks', {
  skip: process.platform !== 'win32' ? 'Windows-only native GUI deliverables' : false,
  timeout: 180_000,
}, async (t) => {
  ensureFreshDesktopBuild();

  assert.ok(fs.existsSync(PORTABLE_EXE), 'Baton-Portable.exe must exist');
  assert.ok(fs.existsSync(SETUP_EXE), 'Baton-Setup.exe must exist');

  const realLadBase = process.env.BATON_TEST_REAL_LOCALAPPDATA
    || process.env.LOCALAPPDATA
    || path.join(os.homedir(), 'AppData', 'Local');
  const realHostBatonLad = path.join(realLadBase, 'Baton');
  const hostLadBefore = fs.existsSync(realHostBatonLad) ? fs.readdirSync(realHostBatonLad).sort() : null;

  const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'baton-desktop-e2e-')));
  t.after(async () => {
    await eventually(async () => {
      await fs.promises.rm(tmpRoot, { recursive: true, force: true });
      return !fs.existsSync(tmpRoot);
    }, 25000, 'desktop E2E temp cleanup');
  });

  const isolatedLocalAppData = path.join(tmpRoot, 'LocalAppData');
  const isolatedRoamingAppData = path.join(tmpRoot, 'RoamingAppData');
  const isolatedUserProfile = path.join(tmpRoot, 'UserProfile');
  const isolatedClaudeDir = path.join(tmpRoot, 'claude-cfg');
  const isolatedCodexDir = path.join(tmpRoot, 'codex-cfg');
  for (const d of [isolatedLocalAppData, isolatedRoamingAppData, isolatedUserProfile, isolatedClaudeDir, isolatedCodexDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const isolatedEnv = {
    ...process.env,
    LOCALAPPDATA: isolatedLocalAppData,
    APPDATA: isolatedRoamingAppData,
    USERPROFILE: isolatedUserProfile,
    HOME: isolatedUserProfile,
    CLAUDE_CONFIG_DIR: isolatedClaudeDir,
    CODEX_HOME: isolatedCodexDir,
    BATON_NO_CLI_PROBES: '1',
  };

  await t.test('single-file Baton-Portable.exe runs standalone from arbitrary directory with zero host leakage', async () => {
    const standaloneDir = path.join(tmpRoot, 'standalone-green');
    fs.mkdirSync(standaloneDir, { recursive: true });
    const copiedPortable = path.join(standaloneDir, 'Baton-Portable.exe');
    fs.copyFileSync(PORTABLE_EXE, copiedPortable);

    const batonDir = path.join(tmpRoot, 'baton-data-portable');
    const reportPath = path.join(tmpRoot, 'portable-smoke.json');
    const port = await getFreePort();

    await runExeAsync(copiedPortable, [
      '--baton-dir', batonDir,
      '--host', '127.0.0.1',
      '--port', String(port),
      '--smoke-test', reportPath,
    ], { ...isolatedEnv, BATON_DIR: batonDir });

    assert.ok(fs.existsSync(reportPath), 'Smoke test report must be written');
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));

    assert.equal(report.ok, true, `Portable smoke test failed: ${JSON.stringify(report)}`);
    assert.equal(report.daemonStarted, true);
    assert.equal(report.activePort, port);
    assert.equal(report.serverVersion, EXPECTED_VERSION);
    assert.equal(report.isPortable, true);
    assert.equal(report.framelessChrome, true);
    assert.equal(report.daemonSource, 'desktop');
    assert.equal(report.localStorageDir, path.join(isolatedLocalAppData, 'Baton'));
    assert.equal(report.ownerCredentialMinted, true);
    assert.equal(report.pairCodeLength, 12);
    assert.ok(report.qrBitmapWidth >= 200, 'QR bitmap must render cleanly');
    assert.equal(report.webViewRootRendered, true, 'Embedded WebView2 must render Baton React root');
    assert.equal(report.customTitleBarRendered, true, 'Custom desktop titlebar (.dt-bar) must render inside WebView2');
    assert.ok(
      report.workingSetInTrayMb < report.workingSetWithWebViewMb || report.workingSetInTrayMb < 45,
      `Tray memory saver should keep footprint low (got ${report.workingSetInTrayMb} MB)`,
    );

    if (report.daemonPid) {
      assert.equal(isProcessAlive(report.daemonPid), false, 'Owned daemon child process must be reaped on exit');
    }
  });

  await t.test('Baton-Setup.exe installs, runs installed Baton.exe, and uninstalls safely without deleting user files', async () => {
    const installDir = path.join(tmpRoot, 'installed-app');
    fs.mkdirSync(installDir, { recursive: true });
    const unrelatedUserFile = path.join(installDir, 'user-notes-keep-me.txt');
    fs.writeFileSync(unrelatedUserFile, 'must survive uninstall', 'utf8');

    await runExeAsync(SETUP_EXE, [
      '--silent',
      '--isolated-test',
      '--install-dir', installDir,
    ], isolatedEnv);

    const installedExe = path.join(installDir, 'Baton.exe');
    const uninstallerExe = path.join(installDir, 'Uninstall Baton.exe');
    const unpackedCli = path.join(installDir, 'runtime', 'src', 'cli.js');
    assert.ok(fs.existsSync(installedExe), 'Installed Baton.exe must exist');
    assert.ok(fs.existsSync(uninstallerExe), 'Installed Uninstall Baton.exe must exist');
    assert.ok(fs.existsSync(unpackedCli), 'Installed runtime/src/cli.js must exist');

    const batonDir = path.join(tmpRoot, 'baton-data-installed');
    const reportPath = path.join(tmpRoot, 'installed-smoke.json');
    const port = await getFreePort();

    await runExeAsync(installedExe, [
      '--baton-dir', batonDir,
      '--host', '127.0.0.1',
      '--port', String(port),
      '--smoke-test', reportPath,
    ], { ...isolatedEnv, BATON_DIR: batonDir });

    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true, `Installed app smoke test failed: ${JSON.stringify(report)}`);
    assert.equal(report.isPortable, false);
    assert.equal(report.framelessChrome, true);
    assert.equal(report.webViewRootRendered, true);
    assert.equal(report.customTitleBarRendered, true);

    await runExeAsync(SETUP_EXE, [
      '--uninstall',
      '--silent',
      '--isolated-test',
      '--install-dir', installDir,
    ], isolatedEnv);

    assert.equal(fs.existsSync(installedExe), false, 'Uninstaller must remove Baton.exe');
    assert.equal(fs.existsSync(path.join(installDir, 'runtime')), false, 'Uninstaller must remove runtime directory');
    assert.equal(fs.existsSync(unrelatedUserFile), true, 'Uninstaller must NEVER delete unrelated files in targetDir');
  });

  // Verify zero leakage into real host %LOCALAPPDATA%\Baton
  const hostLadAfter = fs.existsSync(realHostBatonLad) ? fs.readdirSync(realHostBatonLad).sort() : null;
  assert.deepEqual(hostLadAfter, hostLadBefore, 'Desktop E2E tests must not write into real host %LOCALAPPDATA%\\Baton');
});

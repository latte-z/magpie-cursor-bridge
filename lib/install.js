import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

export const label = 'local.magpie.cursor-bridge';

export function runCommand(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, ...options });
  if (result.status !== 0 && !options.optional) {
    const detail = result.stderr || result.stdout || result.error?.message || '';
    throw new Error(`${path.basename(command)} failed: ${detail.slice(0, 1000)}`);
  }
  return result;
}

/** Locate Magpie's CLI binary for `plugin rm` and other lifecycle commands. */
export function findMagpieBinary() {
  if (process.env.MAGPIE_PATH && fs.existsSync(process.env.MAGPIE_PATH)) {
    return process.env.MAGPIE_PATH;
  }
  if (process.platform === 'win32') {
    const candidates = [
      path.join(os.homedir(), 'Desktop', 'magpie-windows-amd64.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'magpie', 'magpie.exe'),
      path.join(os.homedir(), 'Desktop', 'magpie.exe'),
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) return candidate;
    }
    const probe = runCommand('where', ['magpie.exe'], { optional: true });
    if (probe.status === 0 && probe.stdout.trim()) {
      for (const line of probe.stdout.trim().split(/\r?\n/)) {
        const candidate = line.trim();
        if (candidate && fs.existsSync(candidate)) return candidate;
      }
    }
    return null;
  }
  const macBinary = '/Applications/magpie.app/Contents/MacOS/magpie';
  return fs.existsSync(macBinary) ? macBinary : null;
}

function isRealProfile(homeDir) {
  return path.resolve(homeDir) === path.resolve(os.homedir());
}

export function paths(homeDir) {
  const isWin = process.platform === 'win32';
  const appData = isRealProfile(homeDir)
    ? process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming')
    : path.join(homeDir, 'AppData', 'Roaming');
  return {
    home: homeDir,
    root: path.join(homeDir, '.config', 'magpie-cursor-bridge'),
    target: path.join(homeDir, '.local', 'share', 'magpie-cursor-bridge'),
    plist: path.join(homeDir, 'Library', 'LaunchAgents', `${label}.plist`),
    startupScript: isWin
      ? path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${label}.vbs`)
      : null,
  };
}

export function sha256File(filePath) {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/** Verify package structure, manifest version, source file SHA-256 digests, and engine version. */
export function verifyPackage(sourceDir, exec = runCommand, runtime = process.execPath) {
  const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) {
    throw new Error('无效的发布版本');
  }
  const checksums = JSON.parse(fs.readFileSync(path.join(sourceDir, 'integrity.json'), 'utf8'));
  if (checksums.version && checksums.version !== manifest.version) {
    throw new Error(`版本清单不匹配：期望 ${manifest.version}，实际 ${checksums.version}`);
  }
  if (checksums.files && typeof checksums.files === 'object') {
    for (const [relPath, expectedDigest] of Object.entries(checksums.files)) {
      const fullPath = path.join(sourceDir, relPath);
      if (!fs.existsSync(fullPath)) {
        throw new Error(`缺少校验文件: ${relPath}`);
      }
      const actualDigest = sha256File(fullPath);
      if (actualDigest !== expectedDigest) {
        throw new Error(`文件校验失败 (${relPath})，请检查安装包完整性`);
      }
    }
  }
  const engineScript = path.join(sourceDir, 'engine.js');
  const reported = exec(runtime, [engineScript, '--version']).stdout.trim();
  if (reported !== manifest.version) {
    throw new Error(`后台程序版本与安装包不符：期望 ${manifest.version}，实际 ${reported}`);
  }
  return manifest;
}

/** Initialize local CA via `engine.js --init-ca` and ensure OS trust when requested. */
export function initializeCertificate(
  engineScript,
  pathsObj,
  exec = runCommand,
  { trust = true, runtime = process.execPath } = {}
) {
  const inspect = () => {
    const output = exec(runtime, [engineScript, '--init-ca'], {
      env: { ...process.env, CURSOR_BYOK_DATA_DIR: path.join(pathsObj.root, 'data') },
    });
    return JSON.parse(output.stdout);
  };

  const state = inspect();
  const certPath = path.join(pathsObj.root, 'data', 'ca', 'ca.crt');

  if (process.platform === 'win32') {
    if (state.ca === 'ready') return state;
    if (!trust) throw new Error('本机证书尚未受信任，请运行初始化并完成证书授权');
    console.log('正在将本地桥接根证书导入受信任根证书库（需要确认管理员提示）...');
    exec(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Start-Process certutil -ArgumentList '-addstore -f Root "${certPath}"' -Verb RunAs -Wait`,
      ],
      { optional: true }
    );
    const updated = inspect();
    if (updated.ca !== 'ready') {
      throw new Error('证书导入未完成或被取消；请重新运行初始化并在弹窗中选择“是”');
    }
    return updated;
  }

  const isTrusted = () =>
    exec('/usr/bin/security', ['verify-cert', '-c', certPath, '-p', 'ssl'], { optional: true }).status === 0;

  if (!isTrusted()) {
    if (!trust) throw new Error('本机证书尚未受信任，请在终端运行初始化并完成 macOS 授权');
    console.log('正在信任本机生成的桥接证书；macOS 可能要求确认或密码。私钥只保存在本机。');
    exec(
      '/usr/bin/security',
      [
        'add-trusted-cert',
        '-r',
        'trustRoot',
        '-p',
        'ssl',
        '-k',
        path.join(pathsObj.home, 'Library', 'Keychains', 'login.keychain-db'),
        certPath,
      ],
      { stdio: 'inherit' }
    );
    if (!isTrusted()) {
      throw new Error('证书信任未完成；后台服务尚未安装，可完成授权后重试');
    }
  }
  return { ...state, ca: 'ready' };
}

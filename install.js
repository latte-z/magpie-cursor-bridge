#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { claimLock, releaseLock } from './lib/lock.js';
import { initializeCertificate, label, paths, verifyPackage } from './lib/install.js';

const sourceDir = path.dirname(fileURLToPath(import.meta.url));
const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
const command = process.argv[2] || 'prepare';
const rooted = process.env.CURSOR_BRIDGE_ROOT;

function resolvePaths(base) {
  if (!rooted) return base;
  return {
    ...base,
    root: rooted,
    target: rooted,
    startupScript: process.platform === 'win32' ? path.join(rooted, 'Startup', `${label}.vbs`) : base.startupScript,
  };
}

async function main() {
  if (command === '--help' || command === '-h') {
    console.log(
      'Usage: node install.js [prepare|cleanup|status|--version]\n' +
        'prepare: generate and trust the local CA for a Magpie plugin install.\n' +
        'cleanup: stop the bridge, remove local config and the trusted CA, then optionally remove the plugin.\n' +
        'status: print the bridge status.json.'
    );
    return;
  }
  if (command === '--version') {
    console.log(manifest.version);
    return;
  }

  const targetPaths = resolvePaths(paths(os.homedir()));
  if (command === 'status') {
    const statusFile = path.join(targetPaths.root, 'status.json');
    console.log(fs.existsSync(statusFile) ? fs.readFileSync(statusFile, 'utf8') : '未安装或尚未运行');
    return;
  }
  if (command === 'cleanup') {
    const { cleanupBridge } = await import('./lib/service.js');
    const result = await cleanupBridge({
      rootDir: targetPaths.root,
      homeDir: os.homedir(),
      sourceDir,
      removePlugin: process.argv.includes('--remove-plugin'),
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  const supported =
    (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) ||
    (process.platform === 'win32' && (process.arch === 'x64' || process.arch === 'arm64'));
  if (!supported) {
    throw new Error('此版本支持 macOS 与 Windows');
  }

  if (command === 'prepare') {
    fs.mkdirSync(targetPaths.root, { recursive: true, mode: 0o700 });
    const lockDir = path.join(targetPaths.root, 'installer.lock');
    const installerOwner = claimLock(lockDir, {
      busyMessage: '另一个安装程序正在运行；请等待其结束后重试',
    });
    try {
      verifyPackage(sourceDir);
      initializeCertificate(path.join(sourceDir, 'engine.js'), targetPaths);
      console.log('本地桥接 CA 已就绪');
    } finally {
      releaseLock(lockDir, installerOwner);
    }
    return;
  }

  throw new Error('未知命令；使用 --help 查看用法');
}

main().catch(error => {
  console.error(error?.message || String(error));
  process.exitCode = 1;
});

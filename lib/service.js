import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  hasFastTier,
  loadMergedRoles,
  normalizeRoleConfig,
  normalizeServiceTiers,
  readMagpiePluginOptions,
} from './config.js';
import { isLockHeld, isProcessAlive, processStartTime } from './lock.js';
import { findMagpieBinary, label, paths as installPaths } from './install.js';
import { atomicWrite } from './settings.js';
import { certSha1Fingerprint, isCaTrustedByOs } from './x509.js';

const DEFAULT_SERVICE_PORT = 19381;
const MAX_BODY_BYTES = 65536;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const RECLAIM_INTERVAL_MS = 1000;
const CATALOG_ASSET = 'catalog.runtime.js';
const CATALOG_INTERVAL_MS = 3000;
const SSE_POLL_INTERVAL_MS = 400;
const SSE_PING_INTERVAL_MS = 20000;

const STATIC_ROUTES = {
  '/': { file: 'service.html', type: 'text/html; charset=utf-8' },
  '/service.html': { file: 'service.html', type: 'text/html; charset=utf-8' },
  '/style.css': { file: 'style.css', type: 'text/css; charset=utf-8' },
  '/shared.js': { file: 'shared.js', type: 'application/javascript; charset=utf-8' },
  '/magpie-bridge.js': { file: 'magpie-bridge.js', type: 'application/javascript; charset=utf-8' },
  '/service.js': { file: 'service.js', type: 'application/javascript; charset=utf-8' },
  '/icon.svg': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8' },
  '/favicon.ico': { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8' },
};

/** Resolve the package root directory containing `plugin.js` and `ui/`. */
export function resolveSourceDir() {
  return path.dirname(path.dirname(fileURLToPath(import.meta.url)));
}

/** Resolve the bridge runtime state root directory (`~/.config/magpie-cursor-bridge` by default). */
export function resolveDefaultRoot(homeDir = os.homedir()) {
  return process.env.CURSOR_BRIDGE_ROOT || path.join(homeDir, '.config', 'magpie-cursor-bridge');
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonWithMtime(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { data: JSON.parse(fs.readFileSync(filePath, 'utf8')), mtimeMs: stat.mtimeMs };
  } catch {
    return { data: null, mtimeMs: 0 };
  }
}

function readManifestVersion(sourceDir) {
  const manifest = readJsonSafe(path.join(sourceDir, 'package.json'));
  return typeof manifest?.version === 'string' ? manifest.version : null;
}

function recordFailure(rootDir, error) {
  try {
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(rootDir, 'autostart.log'),
      `${new Date().toISOString()} ${error?.message || error}\n`,
      { flag: 'a' }
    );
  } catch {
    // Never fail plugin initialization if autostart logging cannot write.
  }
}

function isSupervisorRunning(rootDir) {
  const lockDir = path.join(rootDir, 'supervisor.lock');
  if (isLockHeld(path.join(lockDir, 'owner.json'))) return true;
  try {
    const legacyPid = Number(fs.readFileSync(path.join(lockDir, 'pid'), 'utf8').trim());
    return isProcessAlive(legacyPid);
  } catch {
    return false;
  }
}

function needsVersionUpgrade(sourceDir, rootDir) {
  const current = readManifestVersion(sourceDir);
  if (!current) return false;
  const status = readJsonSafe(path.join(rootDir, 'status.json'));
  return typeof status?.version === 'string' && status.version !== current;
}

function pickRuntime(releaseDir) {
  const runtimeName = process.platform === 'win32' ? 'runtime.exe' : 'runtime';
  const bundled = path.join(releaseDir, 'bin', runtimeName);
  return fs.existsSync(bundled) ? bundled : process.execPath;
}

function findMagpieBun(homeDir = os.homedir()) {
  const bases = [
    path.join(homeDir, 'Desktop', 'data', 'cache', 'bun'),
    path.join(homeDir, '.cache', 'magpie', 'bun'),
    path.join(process.env.LOCALAPPDATA || '', 'magpie', 'bun'),
  ];
  for (const base of bases) {
    let versions = [];
    try {
      versions = fs.readdirSync(base).sort().reverse();
    } catch {
      continue;
    }
    for (const version of versions) {
      for (const name of ['magpie-bun.exe', 'magpie-bun']) {
        const candidate = path.join(base, version, name);
        if (fs.existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

/** Spawn the plugin's CA preparation as its own process so its prompts never touch the host's stdio. */
function runCaSetup(sourceDir, rootDir, homeDir) {
  const installer = path.join(sourceDir, 'install.js');
  if (!fs.existsSync(installer)) return Promise.resolve(true);
  const runtime = findMagpieBun(homeDir) || process.execPath;
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const env = { ...process.env };
    const defaultRoot = path.join(homeDir, '.config', 'magpie-cursor-bridge');
    if (process.env.CURSOR_BRIDGE_ROOT || path.resolve(rootDir) !== path.resolve(defaultRoot)) {
      env.CURSOR_BRIDGE_ROOT = rootDir;
    } else {
      delete env.CURSOR_BRIDGE_ROOT;
    }
    const child = spawn(runtime, [installer, 'prepare'], {
      cwd: sourceDir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    child.on('error', error => {
      recordFailure(rootDir, error);
      finish(false);
    });
    child.on('exit', code => finish(code === 0));
    const timer = setTimeout(() => finish(true), 60000);
    timer.unref?.();
  });
}

function killLockOwner(rootDir, lockName, signal = 'SIGTERM') {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(rootDir, lockName, 'owner.json'), 'utf8'));
    const pid = Number(owner?.pid);
    if (!(pid > 0)) return;
    if (owner.start && processStartTime(pid) !== owner.start) return;
    if (!isProcessAlive(pid)) return;
    process.kill(pid, signal);
  } catch {
    // Lock absent, unreadable, or the process already exited.
  }
}

function runBridgeRestore(sourceDir, rootDir) {
  const script = path.join(sourceDir, 'bridge.js');
  if (!fs.existsSync(script)) return Promise.resolve();
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const child = spawn(process.execPath, [script, 'restore'], {
      cwd: sourceDir,
      env: { ...process.env, CURSOR_BRIDGE_ROOT: rootDir },
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', finish);
    child.on('exit', finish);
    const timer = setTimeout(finish, 5000);
    timer.unref?.();
  });
}

async function stopBridgeRuntime(sourceDir, rootDir) {
  const stopRequest = path.join(rootDir, 'stop-request');
  try {
    fs.writeFileSync(stopRequest, String(Date.now()), { mode: 0o600 });
  } catch {
    // Fall back to signals if the runtime directory is not writable.
  }
  killLockOwner(rootDir, 'watchdog.lock');
  const supervisorOwner = path.join(rootDir, 'supervisor.lock', 'owner.json');
  const watchdogOwner = path.join(rootDir, 'watchdog.lock', 'owner.json');
  for (let i = 0; i < 20 && (isLockHeld(supervisorOwner) || isLockHeld(watchdogOwner)); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  killLockOwner(rootDir, 'supervisor.lock', 'SIGKILL');
  killLockOwner(rootDir, 'watchdog.lock', 'SIGKILL');
  try {
    fs.rmSync(stopRequest, { force: true });
  } catch {
    // Ignore cleanup races.
  }
  await runBridgeRestore(sourceDir, rootDir);
}

/** Remove the standalone installer's LaunchAgent/startup entry once the plugin owns the runtime. */
function removeLegacyAutostart(rootDir, homeDir) {
  try {
    const targetPaths = installPaths(homeDir);
    const domain = process.platform === 'darwin' && process.getuid ? `gui/${process.getuid()}` : '';
    if (process.platform === 'darwin' && fs.existsSync(targetPaths.plist)) {
      const child = spawn('/bin/launchctl', ['bootout', `${domain}/${label}`], {
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
      fs.rmSync(targetPaths.plist, { force: true });
    }
    if (
      process.platform === 'win32' &&
      targetPaths.startupScript &&
      fs.existsSync(targetPaths.startupScript)
    ) {
      fs.rmSync(targetPaths.startupScript, { force: true });
    }
    fs.rmSync(path.join(rootDir, 'installation.json'), { force: true });
  } catch {
    // Best-effort migration off the standalone installer.
  }
}

function spawnPluginSupervisor(sourceDir, rootDir) {
  try {
    fs.rmSync(path.join(rootDir, 'stop-request'), { force: true });
  } catch {
    // Best-effort cleanup of a stale stop request.
  }
  const child = spawn(pickRuntime(sourceDir), [path.join(sourceDir, 'bridge.js'), 'supervise'], {
    cwd: sourceDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, CURSOR_BRIDGE_ROOT: rootDir },
  });
  child.on('error', error => recordFailure(rootDir, error));
  child.unref();
}

/**
 * Start the bridge from the plugin folder itself: no staged release, no LaunchAgent.
 * The Magpie plugin host owns install/update; this only prepares the CA and supervises.
 */
export async function ensureBridgeRuntime({
  rootDir = resolveDefaultRoot(),
  sourceDir = resolveSourceDir(),
  homeDir = os.homedir(),
  noAutostart = Boolean(process.env.MAGPIE_CURSOR_BRIDGE_NO_AUTOSTART),
  onLog = null,
} = {}) {
  if (noAutostart) return { action: 'disabled' };
  if (!fs.existsSync(path.join(sourceDir, 'bridge.js'))) {
    return { action: 'unavailable' };
  }
  try {
    const running = isSupervisorRunning(rootDir);
    const upgradeNeeded = needsVersionUpgrade(sourceDir, rootDir);
    const legacyInstalled = fs.existsSync(path.join(rootDir, 'installation.json'));
    if (running && !upgradeNeeded && !legacyInstalled) {
      return { action: 'running' };
    }
    removeLegacyAutostart(rootDir, homeDir);
    if (running || legacyInstalled) {
      await stopBridgeRuntime(sourceDir, rootDir);
      onLog?.('info', 'cursor-bridge: stopped the previous supervisor');
    }
    const caReady = await runCaSetup(sourceDir, rootDir, homeDir);
    if (!caReady) {
      onLog?.('warn', 'cursor-bridge: local CA is not trusted yet');
      return { action: 'ca-failed' };
    }
    spawnPluginSupervisor(sourceDir, rootDir);
    onLog?.('info', 'cursor-bridge: started plugin supervisor');
    return { action: upgradeNeeded || legacyInstalled ? 'upgraded' : 'launched' };
  } catch (error) {
    recordFailure(rootDir, error);
    onLog?.('warn', `cursor-bridge: runtime failed (${error?.message || error})`);
    return { action: 'error', error: error?.message || String(error) };
  }
}

function runCommandDetached(command, args, { timeoutMs = 60000 } = {}) {
  return new Promise(resolve => {
    let settled = false;
    const finish = result => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(command, args, { stdio: 'ignore', windowsHide: true });
    } catch (error) {
      finish({ ok: false, error: error?.message || String(error) });
      return;
    }
    child.on('error', error => finish({ ok: false, error: error?.message || String(error) }));
    child.on('exit', code => finish({ ok: code === 0, code }));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited.
      }
      finish({ ok: false, error: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
  });
}

/** Remove this machine's bridge CA from the OS trust store, then report whether it is really gone. */
async function removeCaTrust(rootDir, homeDir) {
  const certPath = path.join(rootDir, 'data', 'ca', 'ca.crt');
  let certPem;
  try {
    certPem = fs.readFileSync(certPath, 'utf8');
  } catch {
    return { skipped: true, removed: true };
  }
  if (!isCaTrustedByOs(certPath, certPem)) {
    return { skipped: true, removed: true };
  }
  let fingerprint;
  try {
    fingerprint = certSha1Fingerprint(certPem);
  } catch {
    return { removed: false, error: 'invalid_ca' };
  }

  if (process.platform === 'darwin') {
    const keychain = path.join(homeDir, 'Library', 'Keychains', 'login.keychain-db');
    const commonName = 'Magpie Cursor Bridge Local CA';
    const attempts = [
      ['delete-certificate', '-c', commonName, '-t', keychain],
      ['delete-certificate', '-Z', fingerprint, '-t', keychain],
      ['delete-certificate', '-c', commonName, keychain],
    ];
    for (const args of attempts) {
      await runCommandDetached('/usr/bin/security', args, { timeoutMs: 60000 });
      if (!isCaTrustedByOs(certPath, certPem)) break;
    }
    if (isCaTrustedByOs(certPath, certPem)) {
      await runCommandDetached('/usr/bin/security', ['remove-trusted-cert', certPath], {
        timeoutMs: 60000,
      });
    }
  } else if (process.platform === 'win32') {
    const script = `Start-Process certutil -ArgumentList '-delstore Root ${fingerprint}' -Verb RunAs -Wait`;
    await runCommandDetached('powershell', ['-NoProfile', '-Command', script], { timeoutMs: 60000 });
    if (isCaTrustedByOs(certPath, certPem)) {
      await runCommandDetached('certutil', ['-user', '-delstore', 'Root', fingerprint], {
        timeoutMs: 30000,
      });
    }
  } else {
    for (const candidate of [
      '/usr/local/share/ca-certificates/magpie-cursor-bridge-ca.crt',
      '/etc/pki/ca-trust/source/anchors/magpie-cursor-bridge-ca.crt',
    ]) {
      try {
        fs.rmSync(candidate, { force: true });
      } catch {
        // Needs root; the user removes it manually.
      }
    }
  }

  const stillTrusted = isCaTrustedByOs(certPath, certPem);
  return { removed: !stillTrusted, fingerprint, stillTrusted };
}

/** Return true when `parent` is `child` or one of its ancestors. */
function containsPath(parent, child) {
  const resolvedParent = path.resolve(parent);
  const resolvedChild = path.resolve(child);
  return (
    resolvedParent === resolvedChild ||
    resolvedChild.startsWith(resolvedParent + path.sep)
  );
}

function removeLegacyRelease(rootDir, homeDir) {
  try {
    const record = readJsonSafe(path.join(rootDir, 'installation.json'));
    const release = typeof record?.release === 'string' ? record.release : '';
    const base = path.resolve(path.join(homeDir, '.local', 'share', 'magpie-cursor-bridge'));
    if (release) {
      const resolved = path.resolve(release);
      if (
        (resolved === base || resolved.startsWith(base + path.sep)) &&
        !containsPath(resolved, rootDir)
      ) {
        fs.rmSync(resolved, { recursive: true, force: true });
      }
    }
    if (!containsPath(base, rootDir)) {
      fs.rmSync(base, { recursive: true, force: true });
    }
  } catch {
    // Best-effort cleanup of a legacy staged release.
  }
}

function schedulePluginRemoval({ homeDir, pluginsJsonPath }) {
  const entry = readMagpiePluginOptions(homeDir, pluginsJsonPath);
  const spec = entry?.spec || 'magpie-cursor-bridge';
  const magpie = findMagpieBinary();
  if (!magpie) {
    return { scheduled: false, reason: 'magpie_binary_not_found', spec };
  }
  const timer = setTimeout(() => {
    try {
      const child = spawn(magpie, ['plugin', 'rm', spec], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      child.on('error', () => {});
      child.unref();
    } catch {
      // The user can still remove it from the Plugins page.
    }
  }, 3000);
  timer.unref?.();
  return { scheduled: true, spec };
}

/**
 * Stop the bridge, restore Cursor's proxy, remove the local CA from the OS trust store,
 * delete this plugin's config/data, and optionally schedule its removal from Magpie.
 */
export async function cleanupBridge({
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  sourceDir = resolveSourceDir(),
  removePlugin = false,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
} = {}) {
  const result = {
    stopped: false,
    trust: null,
    dataRemoved: false,
    pluginRemoval: { scheduled: false, reason: 'not_requested' },
  };
  try {
    await stopBridgeRuntime(sourceDir, rootDir);
    result.stopped = true;
  } catch (error) {
    result.stopError = error?.message || String(error);
  }
  try {
    result.trust = await removeCaTrust(rootDir, homeDir);
  } catch (error) {
    result.trust = { removed: false, error: error?.message || String(error) };
  }
  const trustSettled = result.trust?.removed !== false;
  try {
    removeLegacyAutostart(rootDir, homeDir);
    if (!trustSettled) {
      result.dataError = 'kept_for_ca_retry';
    } else {
      removeLegacyRelease(rootDir, homeDir);
      const defaultRoot = path.join(homeDir, '.config', 'magpie-cursor-bridge');
      for (const dir of new Set([rootDir, defaultRoot])) {
        const resolved = path.resolve(dir);
        if (containsPath(resolved, sourceDir) || containsPath(resolved, homeDir)) continue;
        fs.rmSync(resolved, { recursive: true, force: true });
      }
      result.dataRemoved = true;
    }
  } catch (error) {
    result.dataError = error?.message || String(error);
  }
  if (removePlugin) {
    result.pluginRemoval = trustSettled
      ? schedulePluginRemoval({ homeDir, pluginsJsonPath })
      : { scheduled: false, reason: 'trust_removal_failed' };
  }
  return result;
}

/** Read public diagnostic status, catalog models (never secrets), and merged role assignments. */
export function readSafeState({
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  includeMagpiePlugins = !process.env.CURSOR_BRIDGE_ROOT,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
} = {}) {
  const { data: connection, mtimeMs: connectionMtimeMs } = readJsonWithMtime(path.join(rootDir, 'connection.json'));
  const { data: effective, mtimeMs: effectiveMtimeMs } = readJsonWithMtime(path.join(rootDir, 'effective.json'));
  const status = readJsonSafe(path.join(rootDir, 'status.json'));
  const rolesFile = readJsonSafe(path.join(rootDir, 'roles.json'));
  const pluginEntry =
    includeMagpiePlugins || pluginsJsonPath ? readMagpiePluginOptions(homeDir, pluginsJsonPath) : null;

  const useEffectiveModels =
    connection?.enabled === true &&
    Array.isArray(effective?.models) &&
    effective.models.length > 0 &&
    (effectiveMtimeMs >= connectionMtimeMs || effective.model === connection.model);
  const rawModels = useEffectiveModels ? effective.models : connection?.models;

  const models = Array.isArray(rawModels)
    ? rawModels
        .filter(entry => entry && typeof entry.id === 'string' && entry.id.trim())
        .map(entry => {
          const serviceTiers = normalizeServiceTiers(
            entry.serviceTiers ?? entry.service_tiers,
            Boolean(entry.fast)
          );
          return {
            id: entry.id,
            name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
            context: entry.context ?? null,
            efforts: Array.isArray(entry.efforts)
              ? entry.efforts.filter(value => typeof value === 'string' && value.trim())
              : [],
            fast: Boolean(entry.fast) || hasFastTier(serviceTiers),
            serviceTiers,
          };
        })
    : [];

  const roles = loadMergedRoles({
    rootDir,
    homeDir,
    configRoles: connection?.roles || null,
    includeMagpiePlugins,
    pluginsJsonPath,
  });

  const proxyPort = extractProxyPort(status?.proxy);
  return {
    enabled: Boolean(connection?.enabled),
    defaultModel: typeof connection?.model === 'string' ? connection.model : '',
    models,
    roles,
    sources: {
      hasRolesFile: Boolean(rolesFile && typeof rolesFile === 'object'),
      rolesUpdatedAt: typeof rolesFile?.updatedAt === 'string' ? rolesFile.updatedAt : null,
      hasPluginOptions: Boolean(pluginEntry),
    },
    status: status
      ? {
          version: status.version || null,
          state: status.state || 'unknown',
          detail: status.detail || status.reason || '',
          port: status.port || proxyPort || null,
          model: status.model || null,
          modelsCount: typeof status.models === 'number' ? status.models : models.length,
          cursorAuth: status.cursorAuth || 'unknown',
          heartbeat: status.heartbeat || null,
          roles: status.roles || null,
        }
      : null,
  };
}

function extractProxyPort(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const parsed = Number(new URL(rawUrl).port);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
  } catch {
    return null;
  }
}

/** Persist explicit role assignments atomically into `<rootDir>/roles.json`. */
export function writeRolesFile(rootDir, rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    throw new Error('Role configuration must be a JSON object');
  }
  const normalized = normalizeRoleConfig(rawPayload);
  const record = {
    autoRouter: normalized.autoRouter,
    subagent: normalized.subagent,
    subagentTypes: normalized.subagentTypes,
    bugbot: normalized.bugbot,
    securitybot: normalized.securitybot,
    autoReview: normalized.autoReview,
    title: normalized.title,
    summarize: normalized.summarize,
    memory: normalized.memory,
    commit: normalized.commit,
    updatedAt: new Date().toISOString(),
  };
  atomicWrite(path.join(rootDir, 'roles.json'), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  return record;
}

/**
 * Write the model catalogue and effective role map for the sandboxed Agents-page
 * panel. Magpie's plugin pages cannot reach loopback HTTP (`connect-src 'none'`),
 * so the host publishes this small JS asset beside the panel instead.
 */
export function publishCatalogAsset({
  uiDir = path.join(resolveSourceDir(), 'ui'),
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  includeMagpiePlugins = !process.env.CURSOR_BRIDGE_ROOT,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
} = {}) {
  if (!uiDir) return { ok: false, error: 'missing_ui_dir' };
  const state = readSafeState({ rootDir, homeDir, includeMagpiePlugins, pluginsJsonPath });
  const status = state.status ? { ...state.status } : null;
  if (status) delete status.heartbeat;
  const payload = {
    enabled: state.enabled,
    defaultModel: state.defaultModel,
    models: state.models,
    roles: state.roles,
    sources: state.sources,
    status,
  };
  const content = `globalThis.CursorBridgeCatalog = ${JSON.stringify(payload)};\n`;
  const filePath = path.join(uiDir, CATALOG_ASSET);
  try {
    let previous = '';
    try {
      previous = fs.readFileSync(filePath, 'utf8');
    } catch {
      // First publish: no previous asset.
    }
    if (previous !== content) {
      fs.mkdirSync(uiDir, { recursive: true, mode: 0o700 });
      atomicWrite(filePath, content, { mode: 0o600 });
    }
    return { ok: true, file: filePath, changed: previous !== content };
  } catch (error) {
    return { ok: false, file: filePath, error: error?.message || String(error) };
  }
}

/** Keep the Agents-page panel's catalogue asset in step with connection.json. */
export function startCatalogPublisher({
  uiDir = path.join(resolveSourceDir(), 'ui'),
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  includeMagpiePlugins = !process.env.CURSOR_BRIDGE_ROOT,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
  intervalMs = CATALOG_INTERVAL_MS,
  onLog = null,
} = {}) {
  let stopped = false;
  let warned = false;
  const publish = () => {
    if (stopped) return;
    const result = publishCatalogAsset({ uiDir, rootDir, homeDir, includeMagpiePlugins, pluginsJsonPath });
    if (!result.ok && !warned) {
      warned = true;
      onLog?.('warn', `cursor-bridge: cannot publish model catalogue (${result.error})`);
    }
    return result;
  };
  publish();
  const timer = setInterval(publish, intervalMs);
  timer.unref?.();
  return {
    refresh: publish,
    stop: () => {
      stopped = true;
      clearInterval(timer);
    },
  };
}

function extractHostName(hostHeader) {
  if (typeof hostHeader !== 'string') return '';
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const closingIndex = trimmed.indexOf(']');
    return closingIndex > 0 ? trimmed.slice(0, closingIndex + 1) : '';
  }
  const colonIndex = trimmed.indexOf(':');
  return colonIndex >= 0 ? trimmed.slice(0, colonIndex) : trimmed;
}

function isAllowedLoopbackRequest(req) {
  const hostName = extractHostName(req.headers.host);
  if (hostName && !LOOPBACK_HOSTS.has(hostName)) return false;
  const originHeader = req.headers.origin;
  if (originHeader === undefined || originHeader === 'null') return true;
  try {
    const originUrl = new URL(originHeader);
    return LOOPBACK_HOSTS.has(originUrl.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function buildCorsHeaders(req) {
  const headers = { Vary: 'Origin' };
  const originHeader = req.headers.origin;
  if (originHeader === undefined) return headers;
  if (originHeader === 'null') {
    headers['Access-Control-Allow-Origin'] = 'null';
  } else {
    try {
      const parsed = new URL(originHeader);
      if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
        headers['Access-Control-Allow-Origin'] = parsed.origin;
      }
    } catch {
      return headers;
    }
  }
  headers['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
  headers['Access-Control-Allow-Headers'] = 'Content-Type, X-Cursor-Bridge-Cleanup';
  headers['Access-Control-Max-Age'] = '600';
  return headers;
}

function resolveLocalRequestOrigin(req, fallbackHost, boundPort) {
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  if (rawHost && LOOPBACK_HOSTS.has(extractHostName(rawHost))) {
    const validated = parseValidatedUiOrigin(`http://${rawHost}`);
    if (validated) return validated;
  }
  const cleanHost = fallbackHost.includes(':') && !fallbackHost.startsWith('[') ? `[${fallbackHost}]` : fallbackHost;
  return parseValidatedUiOrigin(`http://${cleanHost}:${boundPort}`) || `http://127.0.0.1:${boundPort}`;
}

function parseValidatedUiOrigin(rawOrigin) {
  if (!rawOrigin || typeof rawOrigin !== 'string') return '';
  try {
    const parsed = new URL(rawOrigin);
    if (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      !parsed.hostname.includes('*') &&
      parsed.origin === rawOrigin
    ) {
      return parsed.origin;
    }
  } catch {
    // Ignore invalid uiOrigin query parameter.
  }
  return '';
}

function buildHtmlCsp(uiOrigin) {
  const list = Array.isArray(uiOrigin) ? uiOrigin.filter(Boolean) : [uiOrigin].filter(Boolean);
  const unique = [...new Set(list)];
  const extra = unique.length ? ` ${unique.join(' ')}` : '';
  return [
    `default-src 'none'`,
    `script-src 'self'${extra}`,
    `style-src 'self'${extra} 'unsafe-inline'`,
    `connect-src 'self'${extra}`,
    `img-src 'self'${extra} data:`,
    `object-src 'none'`,
    `base-uri 'none'`,
    `form-action 'none'`,
  ].join('; ');
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const text = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(text);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const fail = error => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', chunk => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        const tooLarge = new Error('Request body exceeds 64KB limit');
        tooLarge.statusCode = 413;
        req.destroy();
        fail(tooLarge);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        const badJson = new Error('Invalid JSON payload');
        badJson.statusCode = 400;
        fail(badJson);
      }
    });
    req.on('error', fail);
  });
}

function serveStaticAsset(uiDir, assetSpec, res, { cspOrigins = [], headOnly = false, corsHeaders = {} } = {}) {
  const filePath = path.join(uiDir, assetSpec.file);
  try {
    const content = fs.readFileSync(filePath);
    const headers = {
      'Content-Type': assetSpec.type,
      'Content-Length': content.length,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
    };
    if (assetSpec.type.startsWith('text/html')) {
      headers['Content-Security-Policy'] = buildHtmlCsp(cspOrigins);
    } else {
      headers['Access-Control-Allow-Origin'] = '*';
    }
    res.writeHead(200, headers);
    res.end(headOnly ? undefined : content);
  } catch {
    sendJson(res, 404, { error: 'asset_missing' }, corsHeaders);
  }
}

function listenOnPort(server, host, port) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

async function probeExistingBridgeService(host, port) {
  try {
    const response = await fetch(`http://${host}:${port}/api/health`, {
      signal: AbortSignal.timeout(500),
      redirect: 'error',
    });
    if (!response.ok) return null;
    const body = await response.json();
    if (body?.ok === true && body?.app === 'magpie-cursor-bridge') {
      return body;
    }
  } catch {
    // Not listening or not our bridge service.
  }
  return null;
}

function buildEventSignature(state) {
  const status = state?.status ? { ...state.status } : null;
  if (status) delete status.heartbeat;
  return JSON.stringify({
    enabled: state?.enabled,
    defaultModel: state?.defaultModel,
    models: state?.models,
    roles: state?.roles,
    sources: state?.sources,
    status,
  });
}

/** Start the loopback-only HTTP service serving `/`, `/api/health`, `/api/state`, `/api/events`, `/api/roles`, and `/api/cleanup`. */
export async function createConfigService({
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  uiDir = path.join(resolveSourceDir(), 'ui'),
  port = DEFAULT_SERVICE_PORT,
  host = '127.0.0.1',
  includeMagpiePlugins = !process.env.CURSOR_BRIDGE_ROOT,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
  allowPortFallback = true,
  onLog = null,
} = {}) {
  const version = readManifestVersion(resolveSourceDir());
  let boundPort = port;
  const sseClients = new Set();
  let sseTimer = null;
  let lastEventSignature = '';
  let lastPingAt = 0;

  const currentSafeState = () =>
    readSafeState({ rootDir, homeDir, includeMagpiePlugins, pluginsJsonPath });

  const writeSseChunk = (res, chunk) => {
    if (res.writableEnded || res.destroyed) {
      sseClients.delete(res);
      return;
    }
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  };

  const broadcastState = ({ force = false } = {}) => {
    if (sseClients.size === 0) return;
    const state = currentSafeState();
    const signature = buildEventSignature(state);
    if (!force && signature === lastEventSignature) return;
    lastEventSignature = signature;
    const chunk = `event: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const client of [...sseClients]) {
      writeSseChunk(client, chunk);
    }
  };

  const stopSseLoop = () => {
    if (sseTimer) {
      clearInterval(sseTimer);
      sseTimer = null;
    }
  };

  const ensureSseLoop = () => {
    if (sseTimer || sseClients.size === 0) return;
    lastPingAt = Date.now();
    sseTimer = setInterval(() => {
      if (sseClients.size === 0) {
        stopSseLoop();
        return;
      }
      broadcastState();
      const now = Date.now();
      if (now - lastPingAt >= SSE_PING_INTERVAL_MS) {
        lastPingAt = now;
        for (const client of [...sseClients]) {
          writeSseChunk(client, ': ping\n\n');
        }
      }
    }, SSE_POLL_INTERVAL_MS);
    sseTimer.unref?.();
  };

  const dropSseClient = client => {
    sseClients.delete(client);
    if (sseClients.size === 0) stopSseLoop();
  };

  const server = http.createServer(async (req, res) => {
    const corsHeaders = buildCorsHeaders(req);
    if (!isAllowedLoopbackRequest(req)) {
      sendJson(res, 403, { error: 'forbidden_host_or_origin' }, { Vary: 'Origin' });
      return;
    }
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        ...corsHeaders,
      });
      res.end();
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && STATIC_ROUTES[pathname]) {
      const uiOrigin = parseValidatedUiOrigin(urlObj.searchParams.get('uiOrigin') || '');
      const localOrigin = resolveLocalRequestOrigin(req, host, boundPort);
      serveStaticAsset(uiDir, STATIC_ROUTES[pathname], res, {
        cspOrigins: [localOrigin, uiOrigin],
        headOnly: req.method === 'HEAD',
        corsHeaders,
      });
      return;
    }
    if (req.method === 'GET' && pathname === '/api/health') {
      sendJson(
        res,
        200,
        {
          ok: true,
          app: 'magpie-cursor-bridge',
          version,
        },
        corsHeaders
      );
      return;
    }
    if (req.method === 'GET' && pathname === '/api/state') {
      sendJson(
        res,
        200,
        currentSafeState(),
        corsHeaders
      );
      return;
    }
    if (req.method === 'GET' && pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        ...corsHeaders,
      });
      if (sseClients.size >= 16) {
        const oldest = sseClients.values().next().value;
        if (oldest) {
          dropSseClient(oldest);
          try {
            oldest.end();
          } catch {
            // Ignore closed stream.
          }
        }
      }
      const initialState = currentSafeState();
      lastEventSignature = buildEventSignature(initialState);
      sseClients.add(res);
      writeSseChunk(res, `event: state\ndata: ${JSON.stringify(initialState)}\n\n`);
      ensureSseLoop();
      req.on('close', () => dropSseClient(res));
      res.on('close', () => dropSseClient(res));
      return;
    }
    if (req.method === 'POST' && pathname === '/api/roles') {
      try {
        const payload = await readJsonBody(req);
        const saved = writeRolesFile(rootDir, payload);
        broadcastState({ force: true });
        sendJson(res, 200, { ok: true, roles: saved }, corsHeaders);
      } catch (error) {
        sendJson(res, error?.statusCode || 400, { error: error?.message || 'invalid_roles' }, corsHeaders);
      }
      return;
    }
    if (req.method === 'POST' && pathname === '/api/cleanup') {
      if (String(req.headers['x-cursor-bridge-cleanup'] || '') !== '1') {
        sendJson(res, 403, { error: 'cleanup_header_required' }, corsHeaders);
        return;
      }
      try {
        const payload = await readJsonBody(req);
        if (payload?.confirm !== 'DELETE') {
          sendJson(res, 400, { error: 'confirm_must_be_DELETE' }, corsHeaders);
          return;
        }
        const result = await cleanupBridge({
          rootDir,
          homeDir,
          sourceDir: resolveSourceDir(),
          removePlugin: Boolean(payload.removePlugin),
          pluginsJsonPath,
        });
        sendJson(res, 200, { ok: true, ...result }, corsHeaders);
      } catch (error) {
        sendJson(res, error?.statusCode || 500, { error: error?.message || 'cleanup_failed' }, corsHeaders);
      }
      return;
    }
    sendJson(res, 404, { error: 'not_found' }, corsHeaders);
  });

  try {
    boundPort = await listenOnPort(server, host, port);
  } catch (error) {
    if (error?.code === 'EADDRINUSE' && allowPortFallback && port !== 0) {
      onLog?.('warn', `cursor-bridge: port ${port} already in use, falling back to ephemeral port`);
      boundPort = await listenOnPort(server, host, 0);
    } else {
      throw error;
    }
  }

  return {
    server,
    port: boundPort,
    close: () =>
      new Promise(resolve => {
        stopSseLoop();
        for (const client of [...sseClients]) {
          try {
            client.end();
          } catch {
            // Ignore already-closed stream.
          }
        }
        sseClients.clear();
        server.close(() => resolve());
      }),
  };
}

/** Parse `servicePort` option with fallback to default port 19381. */
export function parseRequestedPort(options) {
  const candidate = Number(options?.servicePort);
  if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) {
    return candidate;
  }
  return DEFAULT_SERVICE_PORT;
}

/**
 * Start or hand off the config service on `port`.
 * When an outgoing plugin-host still holds `port` during a Magpie recycle, stay attached
 * and reclaim `port` as soon as it closes instead of abandoning it for a random port.
 */
export async function startManagedConfigService({
  rootDir = resolveDefaultRoot(),
  homeDir = os.homedir(),
  uiDir = path.join(resolveSourceDir(), 'ui'),
  port = DEFAULT_SERVICE_PORT,
  host = '127.0.0.1',
  includeMagpiePlugins = !process.env.CURSOR_BRIDGE_ROOT,
  pluginsJsonPath = process.env.CURSOR_BRIDGE_PLUGINS_JSON || '',
  reclaimIntervalMs = RECLAIM_INTERVAL_MS,
  onLog = null,
} = {}) {
  let activeService = null;
  let closed = false;
  let timer = null;
  let reclaiming = false;

  const clearReclaimTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const tryBindExact = async () => {
    const service = await createConfigService({
      rootDir,
      homeDir,
      uiDir,
      port,
      host,
      includeMagpiePlugins,
      pluginsJsonPath,
      allowPortFallback: false,
      onLog,
    });
    if (closed) {
      await service.close();
      return null;
    }
    service.server.unref?.();
    activeService = service;
    clearReclaimTimer();
    onLog?.('info', `cursor-bridge: config service listening on http://${host}:${service.port}`);
    return service;
  };

  try {
    await tryBindExact();
    return {
      get port() {
        return activeService?.port ?? port;
      },
      get role() {
        return activeService ? 'owner' : 'attached';
      },
      close: async () => {
        closed = true;
        clearReclaimTimer();
        await activeService?.close();
        activeService = null;
      },
    };
  } catch (error) {
    if (error?.code !== 'EADDRINUSE' || port === 0) {
      throw error;
    }
  }

  const peerHealth = await probeExistingBridgeService(host, port);
  if (!peerHealth) {
    const fallback = await createConfigService({
      rootDir,
      homeDir,
      uiDir,
      port,
      host,
      includeMagpiePlugins,
      pluginsJsonPath,
      allowPortFallback: true,
      onLog,
    });
    fallback.server.unref?.();
    onLog?.('info', `cursor-bridge: config service listening on http://${host}:${fallback.port}`);
    return {
      get port() {
        return fallback.port;
      },
      get role() {
        return 'fallback';
      },
      close: async () => {
        await fallback.close();
      },
    };
  }

  onLog?.('info', `cursor-bridge: port ${port} held by previous host, waiting to reclaim`);
  timer = setInterval(async () => {
    if (closed || activeService || reclaiming) return;
    reclaiming = true;
    try {
      await tryBindExact();
    } catch {
      // Previous host is still draining; retry on next tick.
    } finally {
      reclaiming = false;
    }
  }, reclaimIntervalMs);
  timer.unref?.();

  return {
    get port() {
      return activeService?.port ?? port;
    },
    get role() {
      return activeService ? 'owner' : 'attached';
    },
    close: async () => {
      closed = true;
      clearReclaimTimer();
      await activeService?.close();
      activeService = null;
    },
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agent, connect } from '../agent.js';
import { verifyPackage } from '../lib/install.js';
import {
  cleanupBridge,
  createConfigService,
  ensureBridgeRuntime,
  publishCatalogAsset,
  readSafeState,
  startManagedConfigService,
  writeRolesFile,
} from '../lib/service.js';
import { generateLocalCa } from '../lib/x509.js';

const sourceDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));

function makeTemp(testCtx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cursor-install-'));
  testCtx.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('agent.js is pure moejs-safe and returns Magpie connection metadata with effort support', () => {
  const source = fs.readFileSync(path.join(sourceDir, 'agent.js'), 'utf8');
  const topImports = source.split('\n').filter(line => /^\s*import\s/.test(line));
  assert.deepEqual(topImports, []);
  assert.equal(/node:|import\s*\(|\bprocess\b/.test(source), false);
  assert.equal(agent.id, 'cursor-bridge');
  assert.equal(agent.effort, true);
  assert.equal(agent.config, '~/.config/magpie-cursor-bridge/connection.json');
  assert.equal(agent.format, 'json');

  process.env.MAGPIE_CURSOR_BRIDGE_NO_AUTOSTART = '1';
  try {
    const result = connect({
      gateway: { v1: 'http://127.0.0.1:3425/v1', key: 'test-key' },
      model: 'group/auto',
      models: [{ id: 'group/auto', name: 'Auto', context: 200000 }],
    });
    assert.equal(result.enabled, true);
    assert.equal(result.gateway, 'http://127.0.0.1:3425/v1');
    assert.equal(result.key, 'test-key');
    assert.equal(result.models[0].id, 'group/auto');
  } finally {
    delete process.env.MAGPIE_CURSOR_BRIDGE_NO_AUTOSTART;
  }
});

test('verifyPackage validates source file SHA-256 digests and detects tampering', testCtx => {
  assert.equal(verifyPackage(sourceDir).version, manifest.version);

  const tempCopy = path.join(makeTemp(testCtx), 'tampered');
  fs.cpSync(sourceDir, tempCopy, { recursive: true });
  fs.appendFileSync(path.join(tempCopy, 'lib', 'config.js'), '\n// tampered\n');
  assert.throws(() => verifyPackage(tempCopy), /文件校验失败/);
});

test('bridge.js supervise starts engine, updates Cursor settings, and restores cleanly on shutdown', async testCtx => {
  const tempRoot = makeTemp(testCtx);
  const settingsFile = path.join(tempRoot, 'settings.json');
  const originalSettings = '{\n  // user comment\n  "editor.fontSize": 17\n}\n';
  fs.writeFileSync(settingsFile, originalSettings);

  const mockGateway = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'group/auto', name: 'Auto', context_window: 200000 }] }));
  });
  await new Promise(resolve => mockGateway.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => mockGateway.close());

  const gatewayUrl = `http://127.0.0.1:${mockGateway.address().port}/v1`;
  fs.writeFileSync(
    path.join(tempRoot, 'connection.json'),
    JSON.stringify({
      enabled: true,
      gateway: gatewayUrl,
      key: 'test-key',
      model: 'group/auto',
      models: [{ id: 'group/auto', name: 'Auto', context: 200000 }],
    })
  );

  const bridgeProcess = spawn(process.execPath, [path.join(sourceDir, 'bridge.js'), 'supervise'], {
    env: {
      ...process.env,
      CURSOR_BRIDGE_ROOT: tempRoot,
      CURSOR_BRIDGE_SETTINGS: settingsFile,
      CURSOR_BRIDGE_RELAY_PORT: '0',
      CURSOR_BRIDGE_NO_WATCHDOG: '1',
      CURSOR_BRIDGE_ALLOW_UNTRUSTED_CA: '1',
      CURSOR_BRIDGE_STRICT_OFFLINE: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderrText = '';
  bridgeProcess.stderr.on('data', d => {
    stderrText += d.toString('utf8');
  });
  testCtx.after(() => {
    if (bridgeProcess.exitCode === null) bridgeProcess.kill('SIGKILL');
  });

  let connectedStatus = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(tempRoot, 'status.json'), 'utf8'));
      if (parsed.state === 'connected') {
        connectedStatus = parsed;
        break;
      }
    } catch {
      // Wait for status.json creation.
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(connectedStatus, `supervisor did not connect; stderr=${stderrText}`);
  assert.match(connectedStatus.proxy, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.notEqual(fs.readFileSync(settingsFile, 'utf8'), originalSettings);

  fs.writeFileSync(
    path.join(tempRoot, 'roles.json'),
    JSON.stringify({ bugbot: 'group/bugbot-live', subagent: 'group/sub-live' })
  );
  let updatedRoles = null;
  for (let attempt = 0; attempt < 25; attempt += 1) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(tempRoot, 'status.json'), 'utf8'));
      if (parsed.roles?.bugbot === 'group/bugbot-live') {
        updatedRoles = parsed.roles;
        break;
      }
    } catch {
      // Wait for status.json role reload.
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  assert.equal(updatedRoles?.bugbot, 'group/bugbot-live');
  assert.equal(updatedRoles?.subagent, 'group/sub-live');

  if (process.platform === 'win32') {
    // Windows cannot deliver POSIX signals to a child; use the same stop-request path as the service.
    fs.writeFileSync(path.join(tempRoot, 'stop-request'), String(Date.now()));
  } else {
    bridgeProcess.kill('SIGTERM');
  }
  await new Promise(resolve => bridgeProcess.once('exit', resolve));
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), originalSettings);
  const stoppedStatus = JSON.parse(fs.readFileSync(path.join(tempRoot, 'status.json'), 'utf8'));
  assert.equal(stoppedStatus.state, 'stopped');
});

test('service.js config service hides gateway secrets, validates loopback headers, and persists roles.json', async testCtx => {
  const rootDir = makeTemp(testCtx);
  fs.writeFileSync(
    path.join(rootDir, 'connection.json'),
    JSON.stringify({
      enabled: true,
      gateway: 'http://127.0.0.1:3425/v1',
      key: 'top-secret-gateway-key',
      model: 'magpie/main',
      models: [
        { id: 'magpie/main', name: 'Main Model', context: 200000, efforts: ['low', 'high', 'ultra'], fast: true },
        { id: 'magpie/fast', name: 'Fast Model', context: 128000, efforts: ['low', 'high'], fast: false },
      ],
    })
  );
  fs.writeFileSync(
    path.join(rootDir, 'status.json'),
    JSON.stringify({
      version: manifest.version,
      state: 'connected',
      reason: 'Bridge active',
      proxy: 'http://127.0.0.1:52407',
      models: 2,
    })
  );

  const safeBefore = readSafeState({ rootDir, includeMagpiePlugins: false });
  assert.equal(JSON.stringify(safeBefore).includes('top-secret-gateway-key'), false);
  assert.equal(safeBefore.models.length, 2);
  assert.deepEqual(safeBefore.models[0].efforts, ['low', 'high', 'ultra']);
  assert.equal(safeBefore.models[0].fast, true);
  assert.deepEqual(safeBefore.models[0].serviceTiers, [{ id: 'priority', name: 'Fast' }]);
  assert.equal(safeBefore.status?.port, 52407);
  assert.equal(safeBefore.status?.detail, 'Bridge active');
  assert.equal(safeBefore.status?.modelsCount, 2);

  const service = await createConfigService({
    rootDir,
    uiDir: path.join(sourceDir, 'ui'),
    port: 0,
    includeMagpiePlugins: false,
  });
  testCtx.after(() => service.close());

  const htmlResp = await fetch(
    `http://127.0.0.1:${service.port}/?uiOrigin=${encodeURIComponent(`http://127.0.0.1:${service.port}`)}`
  );
  assert.equal(htmlResp.status, 200);
  assert.match(await htmlResp.text(), /Cursor (角色模型|Bridge)/);
  assert.match(
    htmlResp.headers.get('content-security-policy') || '',
    new RegExp(`script-src 'self' http://127\\.0\\.0\\.1:${service.port}`)
  );

  const directHtmlResp = await fetch(`http://127.0.0.1:${service.port}/`);
  assert.equal(directHtmlResp.status, 200);
  assert.match(
    directHtmlResp.headers.get('content-security-policy') || '',
    new RegExp(`connect-src 'self' http://127\\.0\\.0\\.1:${service.port}`)
  );

  const stateResp = await fetch(`http://127.0.0.1:${service.port}/api/state`, {
    headers: { Origin: 'null' },
  });
  assert.equal(stateResp.status, 200);
  assert.equal(stateResp.headers.get('access-control-allow-origin'), 'null');
  const stateText = await stateResp.text();
  assert.equal(stateText.includes('top-secret-gateway-key'), false);

  const preflightResp = await fetch(`http://127.0.0.1:${service.port}/api/roles`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'null',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
    },
  });
  assert.equal(preflightResp.status, 204);
  assert.equal(preflightResp.headers.get('access-control-allow-origin'), 'null');
  assert.match(preflightResp.headers.get('access-control-allow-headers') || '', /Content-Type/i);

  const cleanupPreflight = await fetch(`http://127.0.0.1:${service.port}/api/cleanup`, {
    method: 'OPTIONS',
    headers: {
      Origin: 'null',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type,x-cursor-bridge-cleanup',
    },
  });
  assert.equal(cleanupPreflight.status, 204);
  assert.match(
    cleanupPreflight.headers.get('access-control-allow-headers') || '',
    /X-Cursor-Bridge-Cleanup/i
  );

  const evilResp = await fetch(`http://127.0.0.1:${service.port}/api/state`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilResp.status, 403);

  const cleanupNoHeader = await fetch(`http://127.0.0.1:${service.port}/api/cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ confirm: 'DELETE' }),
  });
  assert.equal(cleanupNoHeader.status, 403);

  const cleanupWrongConfirm = await fetch(`http://127.0.0.1:${service.port}/api/cleanup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cursor-Bridge-Cleanup': '1' },
    body: JSON.stringify({ confirm: 'yes' }),
  });
  assert.equal(cleanupWrongConfirm.status, 400);

  const saveResp = await fetch(`http://127.0.0.1:${service.port}/api/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'null' },
    body: JSON.stringify({
      autoRouterModel: 'cursor/auto',
      subagentModel: 'magpie/fast[reasoning=low]',
      bugbotModel: 'magpie/main',
      securitybotModel: 'magpie/main[reasoning=high]',
      autoReviewModel: 'magpie/fast[reasoning=low]',
      titleModel: 'magpie/fast',
      summarizeModel: 'magpie/fast',
      memoryModel: 'magpie/fast',
      subagentTypeModels: { explore: 'magpie/fast' },
    }),
  });
  assert.equal(saveResp.status, 200);
  assert.equal(saveResp.headers.get('access-control-allow-origin'), 'null');
  const savedJson = await saveResp.json();
  assert.equal(savedJson.roles.autoRouter, 'cursor/auto');
  assert.equal(savedJson.roles.subagent, 'magpie/fast[reasoning=low]');
  assert.equal(savedJson.roles.securitybot, 'magpie/main[reasoning=high]');
  assert.equal(savedJson.roles.autoReview, 'magpie/fast[reasoning=low]');

  const diskRoles = JSON.parse(fs.readFileSync(path.join(rootDir, 'roles.json'), 'utf8'));
  assert.equal(diskRoles.autoRouter, 'cursor/auto');
  assert.equal(diskRoles.autoReview, 'magpie/fast[reasoning=low]');
  assert.equal(diskRoles.title, 'magpie/fast');
  assert.deepEqual(diskRoles.subagentTypes, { explore: 'magpie/fast' });

  const directWrite = writeRolesFile(rootDir, { commitModel: 'magpie/fast' });
  assert.equal(directWrite.commit, 'magpie/fast');

  const iconResp = await fetch(`http://127.0.0.1:${service.port}/favicon.ico`);
  assert.equal(iconResp.status, 200);

  const sseController = new AbortController();
  const sseResp = await fetch(`http://127.0.0.1:${service.port}/api/events`, {
    signal: sseController.signal,
  });
  assert.equal(sseResp.status, 200);
  assert.match(sseResp.headers.get('content-type') || '', /text\/event-stream/);
  const reader = sseResp.body.getReader();
  const decoder = new TextDecoder();
  let sseText = '';
  while (!sseText.includes('\n\n')) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += decoder.decode(value, { stream: true });
  }
  assert.match(sseText, /event: state/);
  assert.equal(sseText.includes('top-secret-gateway-key'), false);
  assert.match(sseText, /"commit":"magpie\/fast"/);

  sseText = '';
  const pushPromise = fetch(`http://127.0.0.1:${service.port}/api/roles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commitModel: 'magpie/main[reasoning=ultra]' }),
  });
  while (!sseText.includes('magpie/main[reasoning=ultra]')) {
    const { value, done } = await reader.read();
    if (done) break;
    sseText += decoder.decode(value, { stream: true });
  }
  assert.equal((await pushPromise).status, 200);
  sseController.abort();
});

test('publishCatalogAsset writes the Agents-page catalogue without gateway secrets', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const uiDir = path.join(makeTemp(testCtx), 'ui');
  fs.writeFileSync(
    path.join(rootDir, 'connection.json'),
    JSON.stringify({
      enabled: true,
      gateway: 'http://127.0.0.1:3425/v1',
      key: 'catalog-secret-key',
      model: 'cursor/auto-smart',
      models: [
        { id: 'cursor/auto-smart', name: 'Cursor Auto', context: 200000 },
        { id: 'magpie/fast', name: 'Fast Model', context: 128000 },
      ],
    })
  );
  fs.writeFileSync(
    path.join(rootDir, 'status.json'),
    JSON.stringify({ state: 'connected', proxy: 'http://127.0.0.1:52407', models: 2 })
  );
  fs.writeFileSync(path.join(rootDir, 'roles.json'), JSON.stringify({ autoRouter: 'cursor/auto-smart' }));

  const result = publishCatalogAsset({ uiDir, rootDir, includeMagpiePlugins: false });
  assert.equal(result.ok, true);
  const source = fs.readFileSync(result.file, 'utf8');
  assert.equal(source.includes('catalog-secret-key'), false);
  const sandbox = { globalThis: {} };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox, { filename: 'catalog.runtime.js' });
  assert.equal(sandbox.CursorBridgeCatalog.models.length, 2);
  assert.equal(sandbox.CursorBridgeCatalog.defaultModel, 'cursor/auto-smart');
  assert.equal(sandbox.CursorBridgeCatalog.roles.autoRouter, 'cursor/auto-smart');
  assert.equal(sandbox.CursorBridgeCatalog.status.port, 52407);

  const unchanged = publishCatalogAsset({ uiDir, rootDir, includeMagpiePlugins: false });
  assert.equal(unchanged.changed, false);
});

test('plugin.js exports only default entry and startManagedConfigService reclaims port across host recycle', async testCtx => {
  const pluginMod = await import('../plugin.js');
  assert.deepEqual(Object.keys(pluginMod), ['default']);
  assert.equal(typeof pluginMod.default, 'function');

  const rootDir = makeTemp(testCtx);
  const oldService = await createConfigService({
    rootDir,
    uiDir: path.join(sourceDir, 'ui'),
    port: 0,
    includeMagpiePlugins: false,
  });
  let oldClosed = false;
  testCtx.after(async () => {
    if (!oldClosed) await oldService.close();
  });

  const managed = await startManagedConfigService({
    rootDir,
    uiDir: path.join(sourceDir, 'ui'),
    port: oldService.port,
    reclaimIntervalMs: 50,
  });
  testCtx.after(() => managed.close());
  assert.equal(managed.role, 'attached');
  assert.equal(managed.port, oldService.port);

  await oldService.close();
  oldClosed = true;
  for (let i = 0; i < 30 && managed.role !== 'owner'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.equal(managed.role, 'owner');
});

async function waitForContent(filePath, pattern, timeoutMs = 3000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (pattern.test(fs.readFileSync(filePath, 'utf8'))) return true;
    } catch {
      // The file is not written yet.
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

function makeFakeRuntimeSource(testCtx, { version = '1.0.0', installerExit = 0 } = {}) {
  const dir = makeTemp(testCtx);
  const marker = path.join(dir, 'spawned.txt');
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'fake-cursor-bridge', version, type: 'module' })
  );
  fs.writeFileSync(
    path.join(dir, 'bridge.js'),
    `import fs from 'node:fs';\nfs.appendFileSync(${JSON.stringify(marker)}, (process.argv[2] || '') + '\\n');\n`
  );
  fs.writeFileSync(path.join(dir, 'install.js'), `process.exit(${installerExit});\n`);
  return { dir, marker };
}

test('ensureBridgeRuntime reports unavailable when the plugin has no bridge.js', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const fakeSource = makeTemp(testCtx);
  const res = await ensureBridgeRuntime({
    rootDir,
    sourceDir: fakeSource,
    homeDir: makeTemp(testCtx),
    noAutostart: false,
  });
  assert.equal(res.action, 'unavailable');
});

test('ensureBridgeRuntime prepares the CA then supervises from the plugin folder', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const homeDir = makeTemp(testCtx);
  const { dir, marker } = makeFakeRuntimeSource(testCtx);
  const res = await ensureBridgeRuntime({ rootDir, sourceDir: dir, homeDir, noAutostart: false });
  assert.equal(res.action, 'launched');
  assert.equal(await waitForContent(marker, /supervise/), true);
});

test('ensureBridgeRuntime does not spawn a supervisor when CA preparation fails', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const homeDir = makeTemp(testCtx);
  const { dir, marker } = makeFakeRuntimeSource(testCtx, { installerExit: 1 });
  const res = await ensureBridgeRuntime({ rootDir, sourceDir: dir, homeDir, noAutostart: false });
  assert.equal(res.action, 'ca-failed');
  assert.equal(fs.existsSync(marker), false);
});

test('ensureBridgeRuntime drops the legacy install record and restarts from source', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const homeDir = makeTemp(testCtx);
  const { dir, marker } = makeFakeRuntimeSource(testCtx);
  fs.writeFileSync(
    path.join(rootDir, 'status.json'),
    JSON.stringify({ version: '0.0.1', state: 'connected' })
  );
  fs.writeFileSync(
    path.join(rootDir, 'installation.json'),
    JSON.stringify({ version: '0.0.1', release: dir })
  );
  const res = await ensureBridgeRuntime({ rootDir, sourceDir: dir, homeDir, noAutostart: false });
  assert.equal(res.action, 'upgraded');
  assert.equal(fs.existsSync(path.join(rootDir, 'installation.json')), false);
  assert.equal(await waitForContent(marker, /supervise/), true);
});

test('ensureBridgeRuntime leaves a live matching supervisor alone', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const homeDir = makeTemp(testCtx);
  const { dir, marker } = makeFakeRuntimeSource(testCtx);
  fs.writeFileSync(
    path.join(rootDir, 'status.json'),
    JSON.stringify({ version: '1.0.0', state: 'connected' })
  );
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  testCtx.after(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already exited.
    }
    fs.rmSync(path.join(rootDir, 'supervisor.lock'), { recursive: true, force: true });
  });
  const lockDir = path.join(rootDir, 'supervisor.lock');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: child.pid }));
  const res = await ensureBridgeRuntime({ rootDir, sourceDir: dir, homeDir, noAutostart: false });
  assert.equal(res.action, 'running');
  assert.equal(fs.existsSync(marker), false);
});

test('cleanupBridge restores the proxy, skips an untrusted CA, and removes local state', async testCtx => {
  const rootDir = makeTemp(testCtx);
  const homeDir = makeTemp(testCtx);
  const { dir, marker } = makeFakeRuntimeSource(testCtx);
  const caDir = path.join(rootDir, 'data', 'ca');
  fs.mkdirSync(caDir, { recursive: true });
  fs.writeFileSync(path.join(caDir, 'ca.crt'), generateLocalCa().certPem);
  fs.writeFileSync(path.join(caDir, 'ca.key'), 'test');
  fs.writeFileSync(path.join(rootDir, 'connection.json'), JSON.stringify({ enabled: true }));
  fs.writeFileSync(path.join(rootDir, 'settings-journal.json'), JSON.stringify({ entries: {} }));
  const defaultRoot = path.join(homeDir, '.config', 'magpie-cursor-bridge');
  fs.mkdirSync(defaultRoot, { recursive: true });
  fs.writeFileSync(path.join(defaultRoot, 'roles.json'), '{}');

  const res = await cleanupBridge({ rootDir, homeDir, sourceDir: dir, removePlugin: false });
  assert.equal(res.stopped, true);
  assert.equal(res.trust.skipped, true);
  assert.equal(res.dataRemoved, true);
  assert.equal(res.pluginRemoval.reason, 'not_requested');
  assert.equal(fs.existsSync(rootDir), false);
  assert.equal(fs.existsSync(defaultRoot), false);
  assert.match(fs.readFileSync(marker, 'utf8'), /restore/);
});

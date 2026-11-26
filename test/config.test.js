import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  fetchGatewayModels,
  hasExplicitRoleFields,
  loadMergedRoles,
  normalizeRoleConfig,
  parseModelRef,
  readKnownModels,
  resolveAutoRouterConfig,
  resolveEffectiveServiceTier,
  resolveRoleModel,
  syncKnownModels,
  validateConfig,
} from '../lib/config.js';

const baseConfig = {
  enabled: true,
  gateway: 'http://127.0.0.1:3425/v1',
  key: 'test-key',
  model: 'provider/model-a',
  models: [{ id: 'provider/model-a', name: 'Model A', context: 128000 }],
};

test('validateConfig accepts loopback HTTP and rejects remote/credential/duplicate configs', () => {
  assert.equal(validateConfig({}), null);
  assert.equal(validateConfig({ ...baseConfig, enabled: false }), null);
  assert.equal(validateConfig(baseConfig).model, 'provider/model-a');

  for (const badUrl of [
    'https://evil.example/v1',
    'http://127.0.0.1.evil.example/v1',
    'http://secret@127.0.0.1:3425/v1',
    'http://127.0.0.1:3425/v1?x=1',
    'file:///tmp/gateway',
  ]) {
    assert.throws(() => validateConfig({ ...baseConfig, gateway: badUrl }));
  }

  assert.throws(() => validateConfig({ ...baseConfig, model: 'missing' }));
  assert.throws(() =>
    validateConfig({ ...baseConfig, models: [...baseConfig.models, ...baseConfig.models] })
  );
  assert.equal(validateConfig({ ...baseConfig, bugbotModel: 'provider/reviewer' }).roles.bugbot, 'provider/reviewer');
});

test('fetchGatewayModels refreshes live catalogue from local gateway', async testCtx => {
  const server = http.createServer((req, res) => {
    assert.equal(req.url, '/v1/models');
    assert.equal(req.headers.authorization, 'Bearer test-key');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'provider/model-a',
            context_window: 200000,
            reasoning_levels: ['low', 'high'],
            service_tiers: [{ id: 'priority', name: 'Fast' }],
          },
          {
            id: 'group/auto',
            display_name: 'Auto Group',
            context_window: 256000,
            supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'max' }],
            service_tiers: [],
          },
        ],
      })
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => server.close());

  const refreshed = await fetchGatewayModels({
    ...baseConfig,
    gateway: `http://127.0.0.1:${server.address().port}/v1`,
  });
  assert.equal(refreshed.models.length, 2);
  assert.equal(refreshed.models[0].name, 'Model A');
  assert.equal(refreshed.models[1].name, 'Auto Group');
  assert.equal(refreshed.models[0].context, 200000);
  assert.deepEqual(refreshed.models[0].efforts, ['low', 'high']);
  assert.equal(refreshed.models[0].fast, true);
  assert.deepEqual(refreshed.models[1].efforts, ['medium', 'max']);
  assert.equal(refreshed.models[1].fast, false);
});

test('fetchGatewayModels falls back active model and syncKnownModels retains hidden models', async testCtx => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-known-models-'));
  testCtx.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }));

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ data: [{ id: 'provider/model-b', display_name: 'Model B', context_window: 128000 }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => server.close());

  const initialSeed = [
    { id: 'provider/model-a', name: 'Model A', context: 200000, efforts: ['high'], fast: false },
    { id: 'provider/model-b', name: 'Model B', context: 128000, efforts: [], fast: false },
  ];
  const refreshed = await fetchGatewayModels({
    ...baseConfig,
    gateway: `http://127.0.0.1:${server.address().port}/v1`,
    models: initialSeed,
  });
  assert.equal(refreshed.model, 'provider/model-b');

  const { knownModels, hiddenModels } = syncKnownModels(tempRoot, refreshed.models, initialSeed);
  assert.deepEqual(knownModels.map(m => m.id), ['provider/model-b', 'provider/model-a']);
  assert.deepEqual(hiddenModels.map(m => m.id), ['provider/model-a']);
  assert.equal(readKnownModels(tempRoot).length, 2);
});

test('normalizeRoleConfig, parseModelRef, and resolveRoleModel handle aliases, subtypes, and reasoning', () => {
  const parsed = parseModelRef('magpie/claude-sonnet[reasoning=high]');
  assert.deepEqual(parsed, { modelId: 'magpie/claude-sonnet', effort: 'high' });

  const normalized = normalizeRoleConfig({
    autoRouterModel: 'magpie/router-fast[reasoning=low]',
    subagentModel: 'magpie/haiku',
    subagentTypeModels: { Explore: 'magpie/flash[reasoning=low]', empty: 'inherit' },
    bugbotModel: 'magpie/sonnet[reasoning=xhigh]',
    securitybotModel: 'magpie/opus',
    titleModel: 'magpie/mini',
    summarizeModel: 'magpie/compact',
    memoryModel: 'magpie/mem',
    commitModel: 'none',
  });
  assert.equal(normalized.autoRouter, 'magpie/router-fast[reasoning=low]');
  assert.equal(normalized.subagent, 'magpie/haiku');
  assert.deepEqual(normalized.subagentTypes, { Explore: 'magpie/flash[reasoning=low]' });
  assert.equal(normalized.bugbot, 'magpie/sonnet[reasoning=xhigh]');
  assert.equal(normalized.securitybot, 'magpie/opus');
  assert.equal(normalized.title, 'magpie/mini');
  assert.equal(normalized.summarize, 'magpie/compact');
  assert.equal(normalized.memory, 'magpie/mem');
  assert.equal(normalized.commit, '');

  const config = { model: 'provider/model-a', roles: normalized };
  assert.deepEqual(resolveRoleModel(config, 'subagent', { subagentType: 'explore' }), {
    modelId: 'magpie/flash',
    effort: 'low',
    role: 'subagent',
  });
  assert.deepEqual(resolveRoleModel(config, 'subagent', { subagentType: 'shell' }), {
    modelId: 'magpie/haiku',
    effort: null,
    role: 'subagent',
  });
  assert.deepEqual(resolveRoleModel(config, 'bugbot'), {
    modelId: 'magpie/sonnet',
    effort: 'xhigh',
    role: 'bugbot',
  });
  assert.deepEqual(resolveRoleModel(config, 'commit'), {
    modelId: 'provider/model-a',
    effort: null,
    role: 'default',
  });
});

test('resolveAutoRouterConfig honors explicit cursor/auto and defaults to it with a catalogue retry', () => {
  const modelsWithCursorAuto = [
    { id: 'anthropic/claude-sonnet', name: 'Sonnet', context: 200000 },
    { id: 'cursor/auto', name: 'Cursor Auto', context: 200000 },
  ];
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: modelsWithCursorAuto,
      roles: { autoRouter: 'openai/gpt-5-mini[reasoning=low]' },
    }),
    { modelId: 'openai/gpt-5-mini', effort: 'low', source: 'configured' }
  );
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: modelsWithCursorAuto,
      roles: { autoRouter: '' },
    }),
    { modelId: 'cursor/auto', effort: null, source: 'default-cursor-auto' }
  );
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: [
        { id: 'anthropic/claude-sonnet', name: 'Sonnet', context: 200000 },
        { id: 'cursor/auto-smart', name: 'Auto · Cursor', context: 200000 },
      ],
      roles: { autoRouter: '' },
    }),
    {
      modelId: 'cursor/auto',
      effort: null,
      source: 'default-cursor-auto',
      fallbackModelId: 'cursor/auto-smart',
    }
  );
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: [{ id: 'cursor/auto-smart', name: 'Auto · Cursor', context: 200000 }],
      roles: { autoRouter: 'cursor/auto[reasoning=low]' },
    }),
    { modelId: 'cursor/auto', effort: 'low', source: 'configured' }
  );
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: [
        { id: 'anthropic/claude-sonnet', name: 'Sonnet', context: 200000 },
        { id: 'cursor/grok-4.7', name: 'Grok 4.7 · Cursor', context: 200000 },
      ],
      roles: {},
    }),
    { modelId: 'cursor/auto', effort: null, source: 'default-cursor-auto' }
  );
  assert.deepEqual(
    resolveAutoRouterConfig({
      model: 'anthropic/claude-sonnet',
      models: [{ id: 'anthropic/claude-sonnet', name: 'Sonnet', context: 200000 }],
      roles: {},
    }),
    { modelId: '', effort: null, source: 'fallback-main' }
  );
});

test('loadMergedRoles picks the newer source between plugins.json and roles.json including clears', testCtx => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cursor-roles-'));
  testCtx.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const rootDir = path.join(tempDir, 'bridge-root');
  fs.mkdirSync(rootDir, { recursive: true });
  const pluginsFile = path.join(tempDir, 'plugins.json');
  const rolesFile = path.join(rootDir, 'roles.json');

  fs.writeFileSync(
    pluginsFile,
    JSON.stringify({
      plugins: [
        {
          spec: 'https://github.com/latte-z/magpie-cursor-bridge',
          off: false,
          options: { bugbotModel: 'plugin-bugbot', titleModel: 'plugin-title' },
        },
      ],
    })
  );
  fs.writeFileSync(
    rolesFile,
    JSON.stringify({ bugbot: 'roles-bugbot', securitybot: 'roles-sec', title: '' })
  );

  const olderTime = new Date(Date.now() - 10000);
  const newerTime = new Date(Date.now());
  fs.utimesSync(pluginsFile, olderTime, olderTime);
  fs.utimesSync(rolesFile, newerTime, newerTime);

  const fromRoles = loadMergedRoles({ rootDir, pluginsJsonPath: pluginsFile });
  assert.equal(fromRoles.bugbot, 'roles-bugbot');
  assert.equal(fromRoles.securitybot, 'roles-sec');
  assert.equal(fromRoles.title, '');

  const evenNewer = new Date(Date.now() + 10000);
  fs.writeFileSync(
    pluginsFile,
    JSON.stringify({
      plugins: [{ spec: 'cursor-bridge', options: { subagentModel: '', bugbotModel: '' } }],
    })
  );
  fs.utimesSync(pluginsFile, evenNewer, evenNewer);
  assert.equal(hasExplicitRoleFields({ subagentModel: '' }), true);
  const cleared = loadMergedRoles({ rootDir, pluginsJsonPath: pluginsFile });
  assert.equal(cleared.bugbot, '');
  assert.equal(cleared.securitybot, '');
});

test('loadMergedRoles resolves equal mtimeMs deterministically and fetchGatewayModels deduplicates ids', async testCtx => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'magpie-cursor-tie-'));
  testCtx.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));

  const rootDir = path.join(tempDir, 'bridge-root');
  fs.mkdirSync(rootDir, { recursive: true });
  const pluginsFile = path.join(tempDir, 'plugins.json');
  const rolesFile = path.join(rootDir, 'roles.json');

  fs.writeFileSync(
    pluginsFile,
    JSON.stringify({ plugins: [{ spec: 'cursor-bridge', options: { bugbotModel: 'from-plugins' } }] })
  );
  fs.writeFileSync(
    rolesFile,
    JSON.stringify({ bugbot: 'from-roles', updatedAt: new Date(Date.now() + 1000).toISOString() })
  );
  const sameTime = new Date(Date.now());
  fs.utimesSync(pluginsFile, sameTime, sameTime);
  fs.utimesSync(rolesFile, sameTime, sameTime);

  const merged = loadMergedRoles({ rootDir, pluginsJsonPath: pluginsFile });
  assert.equal(merged.bugbot, 'from-roles');

  const dupServer = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          { id: 'provider/model-a', context_window: 200000 },
          { id: 'provider/model-a', context_window: 128000 },
        ],
      })
    );
  });
  await new Promise(resolve => dupServer.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => dupServer.close());

  const refreshed = await fetchGatewayModels({
    ...baseConfig,
    gateway: `http://127.0.0.1:${dupServer.address().port}/v1`,
  });
  assert.equal(refreshed.models.length, 1);
  assert.equal(refreshed.models[0].context, 200000);
});

test('fetchGatewayModels, parseModelRef, and resolveEffectiveServiceTier handle multi-tier fast options', async testCtx => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: [
          {
            id: 'yuren/gpt-6.2-sol',
            display_name: 'GPT-6.2 Sol · yuren',
            context_window: 922000,
            reasoning_levels: ['low', 'high', 'ultra'],
            service_tiers: [
              { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
              { id: 'ultrafast', name: 'Ultrafast', description: '' },
            ],
          },
          {
            id: 'anthropic/claude-fast',
            context_window: 200000,
            service_tiers: [{ id: 'fast', name: 'Fast' }],
          },
        ],
      })
    );
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => server.close());

  const refreshed = await fetchGatewayModels({
    ...baseConfig,
    gateway: `http://127.0.0.1:${server.address().port}/v1`,
  });
  assert.equal(refreshed.models[0].fast, true);
  assert.deepEqual(refreshed.models[0].serviceTiers, [
    { id: 'priority', name: 'Fast', description: '1.5x speed, increased usage' },
    { id: 'ultrafast', name: 'Ultrafast' },
  ]);
  assert.equal(refreshed.models[1].fast, true);
  assert.deepEqual(refreshed.models[1].serviceTiers, [{ id: 'fast', name: 'Fast' }]);

  assert.deepEqual(parseModelRef('yuren/gpt-6.2-sol[reasoning=xhigh,service_tier=ultrafast]'), {
    modelId: 'yuren/gpt-6.2-sol',
    effort: 'xhigh',
    serviceTier: 'ultrafast',
  });
  assert.deepEqual(parseModelRef('cursor/grok-4.7@500k[fast=false]'), {
    modelId: 'cursor/grok-4.7@500k',
    effort: null,
    serviceTier: 'off',
  });
  assert.deepEqual(
    resolveRoleModel(
      {
        model: 'yuren/gpt-6.2-sol',
        roles: { subagent: 'yuren/gpt-6.2-sol[reasoning=high,service_tier=ultrafast]' },
      },
      'subagent'
    ),
    {
      modelId: 'yuren/gpt-6.2-sol',
      effort: 'high',
      role: 'subagent',
      serviceTier: 'ultrafast',
    }
  );
  assert.equal(resolveEffectiveServiceTier('yuren/gpt-6.2-sol', refreshed, 'ultrafast'), 'ultrafast');
  assert.equal(
    resolveEffectiveServiceTier('yuren/gpt-6.2-sol', refreshed, 'off', { inheritTier: 'priority' }),
    null
  );
  assert.equal(resolveEffectiveServiceTier('anthropic/claude-fast', refreshed, 'priority'), 'fast');
  assert.equal(
    resolveEffectiveServiceTier('custom/unlisted', refreshed, 'ultrafast', { allowUnknownExplicit: true }),
    'ultrafast'
  );
});

test('normalizeRoleConfig and resolveRoleModel support autoReview aliases and fallbacks', () => {
  const fromAlias = normalizeRoleConfig({
    permissionReviewModel: 'magpie/reviewer[reasoning=medium,service_tier=priority]',
  });
  assert.equal(fromAlias.autoReview, 'magpie/reviewer[reasoning=medium,service_tier=priority]');

  const fromSmartAlias = normalizeRoleConfig({
    smartModeClassifierModel: 'magpie/classifier-fast',
  });
  assert.equal(fromSmartAlias.autoReview, 'magpie/classifier-fast');

  assert.deepEqual(
    resolveRoleModel(
      { model: 'magpie/main', roles: { autoReview: 'magpie/reviewer[reasoning=low]' } },
      'autoReview'
    ),
    { modelId: 'magpie/reviewer', effort: 'low', role: 'autoReview' }
  );
  assert.deepEqual(resolveRoleModel({ model: 'magpie/main', roles: {} }, 'autoReview'), {
    modelId: 'magpie/main',
    effort: null,
    role: 'default',
  });
});

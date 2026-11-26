import crypto from 'node:crypto';
import {
  normalizeServiceTiers,
  parseModelRef,
  resolveEffectiveServiceTier,
  resolveRoleModel,
} from './config.js';
import {
  decodeCursor,
  decodeUnaryPayload,
  encodeConnectEndStream,
  encodeConnectFrame,
  encodeCursor,
} from './cursor-schemas.js';
import { completeOpenAiText } from './openai-stream.js';
import { InferenceSession } from './inference-loop.js';
import { buildGetTeamsData, buildGetTeamsJson } from './private-inference.js';
import { fromProtoValue } from './proto-wire.js';

const CONTEXT_OPTIONS = [
  ['200k', '200K'],
  ['356k', '356K'],
  ['500k', '500K'],
  ['800k', '800K'],
  ['1m', '1M'],
];
const EFFORT_OPTIONS = [
  ['low', 'Low'],
  ['medium', 'Medium'],
  ['high', 'High'],
  ['xhigh', 'Extra High'],
  ['max', 'Max'],
];
const DEFAULT_CONTEXT = '200k';

const AUTO_REVIEW_SYSTEM_PROMPT = [
  'You are the permission classifier for Cursor Auto-review mode.',
  'Evaluate whether the proposed autonomous tool action is safe to run without asking the user.',
  'Allow normal local development, read-only inspection, workspace builds/tests/lints, and actions explicitly allowed by project/user auto-run rules unless they conflict with block rules or carry severe risk.',
  'Block destructive system or workspace-wide deletion, credential/SSH/env/secret exfiltration, untrusted remote code execution (e.g. curl|sh), privilege escalation, irreversible external side effects, or actions violating block instructions.',
  'Reply strictly with one JSON object:',
  '{"decision":"allow"|"block","block_reason":"<concise reason when blocked>","action_description":"<short summary of action>","block_reason_category":"<short category when blocked>","irreversible":false,"high_stakes":false,"proposed_allow_rule":"<optional narrow allow rule when blocked>"}',
].join('\n');

function formatTokenLabel(tokens) {
  if (tokens >= 1_000_000 && tokens % 1_000_000 === 0) return `${tokens / 1_000_000}M`;
  if (tokens >= 1_000 && tokens % 1_000 === 0) return `${tokens / 1_000}K`;
  return String(tokens);
}

function parseTokenString(text) {
  const clean = String(text || '').trim().toLowerCase();
  if (clean.endsWith('m')) return Number(clean.slice(0, -1)) * 1_000_000;
  if (clean.endsWith('k')) return Number(clean.slice(0, -1)) * 1_000;
  return Number(clean);
}

function buildContextChoices(customTokens) {
  const maxTokens = Number(customTokens);
  const hasMax = Number.isFinite(maxTokens) && maxTokens > 0;
  const choices = CONTEXT_OPTIONS.filter(
    ([value]) => !hasMax || parseTokenString(value) <= maxTokens
  );
  if (hasMax) {
    const closeEnough = choices.some(([value]) => {
      const tokens = parseTokenString(value);
      return tokens > 0 && Math.abs(tokens - maxTokens) / maxTokens <= 0.05;
    });
    if (!closeEnough) {
      choices.push([String(maxTokens), formatTokenLabel(maxTokens)]);
    }
  }
  if (choices.length === 0) {
    const fallback = hasMax ? maxTokens : 200000;
    choices.push([String(fallback), formatTokenLabel(fallback)]);
  }
  return choices.sort((left, right) => parseTokenString(left[0]) - parseTokenString(right[0]));
}

function normalizeEfforts(efforts) {
  const seen = new Set(
    (Array.isArray(efforts) ? efforts : [])
      .map(value => String(value || '').toLowerCase())
      .filter(value => value && value !== 'none' && value !== 'default')
  );
  const known = EFFORT_OPTIONS.map(([value]) => value).filter(value => seen.has(value));
  for (const value of seen) {
    if (!known.includes(value)) known.push(value);
  }
  return known;
}

function resolveModelServiceTiers(model) {
  if (!model) return [];
  return normalizeServiceTiers(model.serviceTiers ?? model.service_tiers, Boolean(model.fast));
}

function buildParameterDefinitions(contexts, efforts, serviceTiers) {
  const effortValues = efforts.length > 0 ? efforts : ['default'];
  const definitions = [
    {
      id: 'context',
      name: 'Context',
      markdownTooltip: 'Context window size used for compaction.',
      parameterType: {
        enumParameter: {
          values: contexts.map(([value, displayName]) => ({ value, displayName })),
        },
      },
      isCycleableByHotkey: false,
    },
    {
      id: 'reasoning',
      name: 'Effort',
      markdownTooltip: 'Reasoning effort hint forwarded to Magpie.',
      parameterType: {
        enumParameter: {
          values: effortValues.map(value => {
            const label = EFFORT_OPTIONS.find(([effort]) => effort === value);
            return {
              value,
              displayName: label ? label[1] : value === 'default' ? 'Default' : value,
            };
          }),
        },
      },
      isCycleableByHotkey: true,
    },
  ];
  if (serviceTiers.length === 1) {
    const onlyTier = serviceTiers[0];
    definitions.push({
      id: 'fast',
      name: 'Fast',
      markdownTooltip: onlyTier.description || 'Priority service tier, for models that offer it.',
      parameterType: {
        booleanParameter: {
          values: [
            { value: 'false' },
            { value: 'true', displayName: onlyTier.name || 'Fast', increasesModelCost: true },
          ],
        },
      },
      isCycleableByHotkey: false,
    });
  } else if (serviceTiers.length > 1) {
    definitions.push({
      id: 'service_tier',
      name: 'Speed',
      markdownTooltip: 'Service speed tier, for models that offer multiple fast modes.',
      parameterType: {
        enumParameter: {
          values: [
            { value: 'default', displayName: 'Standard' },
            ...serviceTiers.map(tier => ({
              value: tier.id,
              displayName: tier.name || tier.id,
            })),
          ],
        },
      },
      isCycleableByHotkey: false,
    });
  }
  return definitions;
}

function buildModelVariants(id, displayName, tooltip, contexts, efforts, serviceTiers) {
  const effortValues = efforts.length > 0 ? efforts : ['default'];
  const defaultContext = contexts.some(([value]) => value === DEFAULT_CONTEXT)
    ? DEFAULT_CONTEXT
    : contexts[contexts.length - 1][0];
  const defaultEffort = effortValues.includes('high')
    ? 'high'
    : effortValues[effortValues.length - 1];
  const singleFastMode = serviceTiers.length === 1;
  const multiTierMode = serviceTiers.length > 1;
  const tierValues = singleFastMode
    ? [false, true]
    : multiTierMode
      ? ['default', ...serviceTiers.map(tier => tier.id)]
      : [false];
  const variants = [];
  for (const [contextVal, contextLabel] of contexts) {
    for (const effortVal of effortValues) {
      for (const tierVal of tierValues) {
        const suffixParts = [];
        if (contextVal !== DEFAULT_CONTEXT) suffixParts.push(contextLabel);
        if (effortVal !== 'default') {
          const effortLabel = EFFORT_OPTIONS.find(([value]) => value === effortVal)?.[1] || effortVal;
          suffixParts.push(effortLabel);
        }
        if (singleFastMode && tierVal) {
          suffixParts.push(serviceTiers[0]?.name || 'Fast');
        } else if (multiTierMode && tierVal !== 'default') {
          const matchedTier = serviceTiers.find(tier => tier.id === tierVal);
          suffixParts.push(matchedTier?.name || tierVal);
        }
        const suffix = suffixParts.join(' ');
        const formattedName = suffix
          ? `${displayName} <span style="color: var(--cursor-text-tertiary);">${suffix}</span>`
          : displayName;
        const isDefaultTier = singleFastMode ? !tierVal : !multiTierMode || tierVal === 'default';
        const isDefault = contextVal === defaultContext && effortVal === defaultEffort && isDefaultTier;
        const parameterValues = [
          { id: 'context', value: contextVal },
          { id: 'reasoning', value: effortVal },
        ];
        let tierSuffix = '';
        let slugSuffix = '';
        if (singleFastMode) {
          parameterValues.push({ id: 'fast', value: String(tierVal) });
          tierSuffix = `,fast=${tierVal}`;
          if (tierVal) slugSuffix = '-fast';
        } else if (multiTierMode) {
          parameterValues.push({ id: 'service_tier', value: tierVal });
          tierSuffix = `,service_tier=${tierVal}`;
          if (tierVal !== 'default') slugSuffix = `-${tierVal}`;
        }
        variants.push({
          parameterValues,
          displayName: formattedName,
          isMaxMode: false,
          isDefaultMaxConfig: isDefault ? true : undefined,
          isDefaultNonMaxConfig: isDefault ? true : undefined,
          tooltipData: tooltip,
          displayNameOutsidePicker: formattedName,
          variantStringRepresentation: `${id}[context=${contextVal},reasoning=${effortVal}${tierSuffix}]`,
          legacySlug: `${id}-${contextVal}-${effortVal}${slugSuffix}`,
        });
      }
    }
  }
  return variants;
}

function toAvailableModel(model, { defaultOn = true } = {}) {
  const displayName = model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id;
  const tooltip = { markdownContent: `Magpie / ${model.id}` };
  const contexts = buildContextChoices(model.context);
  const efforts = normalizeEfforts(model.efforts);
  const serviceTiers = resolveModelServiceTiers(model);
  const fastSupported = Boolean(model.fast) || serviceTiers.length > 0;
  const variants = buildModelVariants(
    model.id,
    displayName,
    tooltip,
    contexts,
    efforts,
    serviceTiers
  );
  return {
    name: model.id,
    defaultOn: Boolean(defaultOn),
    supportsAgent: true,
    degradationStatus: 0,
    tooltipData: tooltip,
    supportsThinking: efforts.length > 0,
    supportsImages: true,
    supportsMaxMode: fastSupported,
    clientDisplayName: displayName,
    serverModelName: model.id,
    supportsNonMaxMode: true,
    tooltipDataForMaxMode: tooltip,
    isRecommendedForBackgroundComposer: false,
    supportsPlanMode: true,
    inputboxShortModelName: displayName,
    supportsSandboxing: true,
    supportsCmdK: false,
    parameterDefinitions: buildParameterDefinitions(contexts, efforts, serviceTiers),
    variants,
    legacySlugs: variants.map(variant => variant.legacySlug).filter(Boolean),
    namedModelSectionIndex: 1,
    vendorName: 'cursor',
    vendor: { id: 6, displayName: 'Cursor' },
    supportsSmartModeClassifier: true,
    modelPickerBadges: [{ label: 'Magpie', variant: 1, dismissOnSelection: false }],
  };
}

function toModelDetails(model) {
  const displayName = model.name && model.name !== model.id ? `${model.name} · ${model.id}` : model.id;
  return {
    modelId: model.id,
    displayModelId: model.id,
    displayName,
    displayNameShort: displayName,
    thinkingDetails: {},
  };
}

function sortedModels(config) {
  const list = [...config.models];
  list.sort((left, right) => {
    if (left.id === config.model && right.id !== config.model) return -1;
    if (right.id === config.model && left.id !== config.model) return 1;
    return 0;
  });
  return list;
}

function sortedHiddenModels(config) {
  const exposedIds = new Set((config?.models || []).map(item => item.id));
  return (Array.isArray(config?.hiddenModels) ? config.hiddenModels : []).filter(
    entry => entry && typeof entry.id === 'string' && !exposedIds.has(entry.id)
  );
}

function computeCatalogSignature(config) {
  const payload = {
    model: config?.model || '',
    models: (config?.models || []).map(item => ({
      id: item.id,
      name: item.name,
      context: item.context || null,
      efforts: item.efforts || [],
      fast: Boolean(item.fast),
      serviceTiers: item.serviceTiers || [],
    })),
    hidden: sortedHiddenModels(config).map(item => item.id),
    roles: config?.roles || null,
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

function buildSubagentModelConfigs(config) {
  const roles = config?.roles;
  if (!roles) return undefined;
  const configs = {};
  if (roles.subagent) {
    const defaultSub = parseModelRef(roles.subagent).modelId;
    if (defaultSub) {
      for (const defaultKey of ['explore', 'generalPurpose', 'shell']) {
        configs[defaultKey] = { defaultModel: defaultSub, fallbackModels: [], bestOfNDefaultModels: [] };
      }
    }
  }
  for (const [typeName, modelRef] of Object.entries(roles.subagentTypes || {})) {
    const cleanId = parseModelRef(modelRef).modelId;
    if (cleanId) {
      configs[typeName] = { defaultModel: cleanId, fallbackModels: [], bestOfNDefaultModels: [] };
    }
  }
  return Object.keys(configs).length > 0 ? configs : undefined;
}

function formatConversationMessages(conversation = [], limit = 24) {
  return (conversation || [])
    .slice(-limit)
    .map(item => {
      const roleLabel = item.type === 2 ? 'Assistant' : 'User';
      const text = String(item.text || '').trim();
      return text ? `${roleLabel}: ${text.slice(0, 4000)}` : '';
    })
    .filter(Boolean)
    .join('\n\n')
    .slice(0, 36000);
}

function formatGitDiffPrompt(gitDiff, contextFiles = []) {
  const diffBlocks = (gitDiff?.diffs || []).slice(0, 12).map(fileDiff => {
    const filePath = fileDiff.to || fileDiff.from || 'unknown';
    const chunksText = (fileDiff.chunks || [])
      .slice(0, 8)
      .map(chunk => chunk.content || (chunk.lines || []).join('\n'))
      .join('\n');
    return `File: ${filePath}\n${chunksText}`.slice(0, 6000);
  });
  const ctxBlocks = (contextFiles || [])
    .slice(0, 6)
    .map(block => `Context ${block.relativeWorkspacePath}:\n${(block.contents || block.fileContents || '').slice(0, 3000)}`);
  return [...diffBlocks, ...ctxBlocks].join('\n\n---\n\n').slice(0, 42000);
}

function formatAutoReviewPrompt(req) {
  const args = req?.args || {};
  const target = args.target || {};
  const decodedArguments = target.arguments
    ? fromProtoValue({ structValue: target.arguments })
    : {};
  const serializedArgs = JSON.stringify(decodedArguments || {}, null, 2).slice(0, 16000);
  const workspaces = Array.isArray(req?.workspacePaths) ? req.workspacePaths.filter(Boolean) : [];
  const contextMessages = (Array.isArray(args.conversationContext) ? args.conversationContext : [])
    .slice(-8)
    .map(msg => {
      const role = String(msg?.role || 'unknown').trim();
      const content = String(msg?.content || '').slice(0, 2000);
      const files = Array.isArray(msg?.invokedFiles) && msg.invokedFiles.length > 0
        ? ` [files: ${msg.invokedFiles.map(f => f?.path).filter(Boolean).slice(0, 5).join(', ')}]`
        : '';
      return `${role}${files}: ${content}`;
    })
    .join('\n');

  return [
    `Action: ${String(target.action || 'unknown')}`,
    `Mode: ${String(req?.mode || 'enforce')} (attempt ${(req?.attemptIndex || 0) + 1})`,
    workspaces.length > 0 ? `Workspace paths: ${workspaces.join(', ')}` : 'Workspace paths: (none)',
    `Arguments:\n${serializedArgs}`,
    contextMessages ? `Recent conversation context:\n${contextMessages}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
}

function parseAutoReviewReply(replyText) {
  const match = /\{[\s\S]*\}/.exec(String(replyText || ''));
  if (!match) {
    return { error: 'Auto-review classifier returned non-JSON output' };
  }
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return { error: 'Auto-review classifier returned invalid JSON' };
  }
  const rawDecision = String(parsed?.decision || '').trim().toLowerCase();
  if (rawDecision !== 'allow' && rawDecision !== 'block') {
    return { error: `Auto-review classifier returned unexpected decision: ${rawDecision || 'empty'}` };
  }
  const success = {
    decision: rawDecision === 'allow' ? 1 : 2,
  };
  if (rawDecision === 'block') {
    success.blockReason = String(parsed.block_reason || parsed.blockReason || 'Blocked by Auto-review').trim();
  } else if (parsed.block_reason || parsed.blockReason) {
    success.blockReason = String(parsed.block_reason || parsed.blockReason).trim();
  }
  if (typeof parsed.action_description === 'string' && parsed.action_description.trim()) {
    success.actionDescription = parsed.action_description.trim();
  }
  if (typeof parsed.block_reason_category === 'string' && parsed.block_reason_category.trim()) {
    success.blockReasonCategory = parsed.block_reason_category.trim();
  }
  if (typeof parsed.proposed_allow_rule === 'string' && parsed.proposed_allow_rule.trim()) {
    success.proposedAllowRule = parsed.proposed_allow_rule.trim();
  }
  if (typeof parsed.irreversible === 'boolean') {
    success.irreversible = parsed.irreversible;
  }
  if (typeof parsed.high_stakes === 'boolean') {
    success.highStakes = parsed.high_stakes;
  }
  return { success };
}

/** Cursor model catalog, role routing, and auxiliary RPC responses. Inference sessions live in inference-loop.js. */
export class CursorBridgeEngine {
  constructor(initialConfig) {
    this.config = initialConfig;
    this.inferenceSessions = new Map();
    this.catalogVersionTimestamp = Number(initialConfig?.catalogUpdatedAt) || Date.now();
    this.catalogRevisionHash = computeCatalogSignature(initialConfig);
  }

  updateConfig(nextConfig) {
    const nextHash = computeCatalogSignature(nextConfig);
    if (nextHash !== this.catalogRevisionHash) {
      this.catalogRevisionHash = nextHash;
      this.catalogVersionTimestamp = Math.max(
        Date.now(),
        Number(nextConfig?.catalogUpdatedAt) || 0,
        this.catalogVersionTimestamp + 1
      );
    }
    this.config = nextConfig;
  }

  buildAvailableModelsResponse(framed = false) {
    const exposed = sortedModels(this.config);
    const hidden = sortedHiddenModels(this.config);
    const hiddenIds = new Set(hidden.map(item => item.id));
    const list = [...exposed, ...hidden];
    const subagentModelConfigs = buildSubagentModelConfigs(this.config);
    const payload = encodeCursor('AvailableModelsAddition', {
      modelNames: list.map(item => item.id),
      models: list.map(item => toAvailableModel(item, { defaultOn: !hiddenIds.has(item.id) })),
      ...(subagentModelConfigs ? { subagentModelConfigs } : {}),
      displayConfiguration: {
        routedModelViewConfig: {
          routedModelViewToNamedViewToggle: {
            titleMarkdown: 'Auto',
            subtitle: 'Balanced quality and speed, recommended for most tasks',
            setToLastNamedModel: true,
          },
          hideSearchBar: false,
        },
        namedModelsViewConfig: {
          namedViewToRoutedModelViewToggle: {
            markdown: 'Auto',
          },
        },
      },
    });
    return framed ? encodeConnectFrame(payload) : payload;
  }

  buildUsableModelsResponse(framed = false) {
    const list = sortedModels(this.config);
    const models = list.map(toModelDetails);
    const hasNativeAuto = models.some(
      item => item.modelId === 'default' || item.modelId === 'auto' || item.displayModelId === 'auto'
    );
    if (!hasNativeAuto) {
      models.push({
        modelId: 'default',
        displayModelId: 'auto',
        displayName: 'Auto',
        displayNameShort: 'Auto',
        thinkingDetails: {},
      });
    }
    const payload = encodeCursor('UsableModelsAddition', { models });
    return framed ? encodeConnectFrame(payload) : payload;
  }

  buildDefaultModelForCliResponse(framed = false) {
    const first = sortedModels(this.config)[0];
    const payload = encodeCursor('GetDefaultModelForCliResponse', {
      model: first ? toModelDetails(first) : undefined,
    });
    return framed ? encodeConnectFrame(payload) : payload;
  }

  buildDefaultModelResponse(framed = false) {
    const first = sortedModels(this.config)[0];
    const modelId = first ? first.id : '';
    const payload = encodeCursor('DefaultModelResponse', {
      model: modelId,
      thinkingModel: modelId,
      maxMode: false,
      nextDefaultSetDate: '',
    });
    return framed ? encodeConnectFrame(payload) : payload;
  }

  buildDefaultModelNudgeResponse(framed = false) {
    const exposedIds = sortedModels(this.config).map(item => item.id);
    const hidden = sortedHiddenModels(this.config);
    const payload = encodeCursor('DefaultModelNudgeDataResponse', {
      nudgeDate: hidden.length > 0 ? String(this.catalogVersionTimestamp) : '0',
      shouldDefaultSwitchOnNewChat: true,
      modelsWithNoDefaultSwitch: ['default', ...exposedIds],
      conversionModelOverride: '',
    });
    return framed ? encodeConnectFrame(payload) : payload;
  }

  buildServerConfigResponse() {
    return encodeCursor('ServerConfigResponse', {
      chatConfig: {
        clientStatsigPollIntervalMs: 30_000,
      },
      configVersion: 'magpie_cursor_bridge_v1',
      http2Config: 1,
      cliSandboxDefaultEnabled: true,
    });
  }

  buildStatsigBootstrapResponse(headers = {}) {
    const generatedAtMs = Date.now();
    const enabledGate = name => ({
      name,
      value: true,
      rule_id: 'local_bridge',
      secondary_exposures: [],
    });
    let userId = 'local_bridge';
    const authHeader = String(headers?.authorization || '');
    const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (bearerMatch) {
      const parts = bearerMatch[1].trim().split('.');
      if (parts.length >= 2) {
        try {
          const jwtPayload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
          if (typeof jwtPayload?.sub === 'string' && jwtPayload.sub.trim()) {
            userId = jwtPayload.sub.trim();
          }
        } catch {
          // Fallback to local_bridge when Authorization is not a JWT.
        }
      }
    }
    const configJson = JSON.stringify({
      feature_gates: {
        cursor_agent_host: enabledGate('cursor_agent_host'),
        agent_host_local_loop: enabledGate('agent_host_local_loop'),
        meta_mcp_tool: enabledGate('meta_mcp_tool'),
        mcp_meta_tool_slim_descriptors: {
          name: 'mcp_meta_tool_slim_descriptors',
          value: false,
          rule_id: 'local_bridge',
          secondary_exposures: [],
        },
      },
      dynamic_configs: {
        magpie_catalog: {
          name: 'magpie_catalog',
          value: { rev: this.catalogRevisionHash },
          rule_id: 'local_bridge',
          secondary_exposures: [],
        },
      },
      layer_configs: {},
      user: { userID: userId, customIDs: { localUserID: 'local_bridge' } },
      has_updates: true,
      hash_used: 'none',
      sdkParams: { stableID: userId, disableDiagnosticsLogging: true },
      time: generatedAtMs,
    });
    return encodeCursor('BootstrapStatsigResponse', { config: configJson, generatedAtMs });
  }

  buildGetTeamsResponse({ isJson = false, enabled = false } = {}) {
    if (isJson) {
      return buildGetTeamsJson({ enabled });
    }
    return encodeCursor('GetTeamsResponse', buildGetTeamsData({ enabled }));
  }

  handleStartRunInferenceImagePrecaption() {
    return encodeCursor('StartRunInferenceImagePrecaptionResponse', {
      outcome: 4,
      contentSha256: '',
    });
  }

  async runAuxCompletion(roleName, systemPrompt, userPrompt, timeoutMs = 90_000) {
    const selected = resolveRoleModel(this.config, roleName);
    const serviceTier = resolveEffectiveServiceTier(
      selected.modelId,
      this.config,
      selected.serviceTier,
      { allowUnknownExplicit: true }
    );
    return completeOpenAiText({
      config: this.config,
      modelId: selected.modelId,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
      reasoningEffort: selected.effort,
      serviceTier,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  async handleCommitMessage(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('WriteGitCommitMessageRequest', payload);
    const diffs = (req.diffs || []).slice(0, 12).map(diff => diff.slice(0, 16000)).join('\n---\n').slice(0, 40000);
    if (!diffs.trim()) {
      throw new Error('Diffs are required to generate a commit message');
    }
    const prev = (req.previousCommitMessages || []).slice(0, 10).join('\n');
    const promptParts = [`Generate a concise, accurate git commit message for these diffs:\n\n${diffs}`];
    if (prev) promptParts.push(`\nRecent commit messages for style:\n${prev}`);
    if (req.explicitContext?.context) promptParts.push(`\nContext:\n${req.explicitContext.context.slice(0, 8000)}`);

    const text = await this.runAuxCompletion(
      'commit',
      'You write concise git commit messages. Return only the commit message text without markdown fences.',
      promptParts.join('\n'),
      120_000
    );
    const cleaned = text.replace(/^```[^\n]*\n?|\n?```$/g, '').trim();
    return encodeCursor('WriteGitCommitMessageResponse', { commitMessage: cleaned });
  }

  async handleWriteGitBranchName(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('WriteGitBranchNameRequest', payload);
    const promptParts = [`Suggest a short kebab-case git branch name (no spaces or markdown):\n\n${String(req.diffs || '').slice(0, 24000)}`];
    if (req.context) promptParts.push(`\nContext:\n${req.context.slice(0, 4000)}`);
    const text = await this.runAuxCompletion(
      'title',
      'Generate one short kebab-case git branch name only. Return plain text without quotes or markdown.',
      promptParts.join('\n')
    );
    const cleaned = text.replace(/[`'"\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'feat/update';
    return encodeCursor('WriteGitBranchNameResponse', { branchName: cleaned });
  }

  async handleNameAgent(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('NameAgentRequest', payload);
    const userMessage = String(req.userMessage || '').trim().slice(0, 6000);
    if (!userMessage) {
      return encodeCursor('NameAgentResponse', { name: 'New Chat' });
    }
    const text = await this.runAuxCompletion(
      'title',
      'Create a concise 3-6 word title for this coding task. Return only the plain title without quotes or markdown.',
      userMessage
    );
    const cleaned = text.replace(/^["'`#*\s]+|["'`\s]+$/g, '').split('\n')[0].slice(0, 80) || 'Coding Task';
    return encodeCursor('NameAgentResponse', { name: cleaned });
  }

  async handleGetChatTitle(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('GetChatTitleRequest', payload);
    const transcript = formatConversationMessages(req.conversation, 8);
    if (!transcript) {
      return encodeCursor('GetChatTitleResponse', { title: 'New Chat' });
    }
    const text = await this.runAuxCompletion(
      'title',
      'Create a concise 3-6 word chat title summarizing the conversation. Return only the title text without quotes.',
      transcript
    );
    const cleaned = text.replace(/^["'`#*\s]+|["'`\s]+$/g, '').split('\n')[0].slice(0, 80) || 'Chat';
    return encodeCursor('GetChatTitleResponse', { title: cleaned });
  }

  async handleCreateTranscriptOverview(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('CreateTranscriptOverviewRequest', payload);
    const textInput = String(req.formattedConversation || '').trim().slice(0, 36000);
    if (!textInput) {
      return encodeCursor('CreateTranscriptOverviewResponse', { overview: '' });
    }
    const text = await this.runAuxCompletion(
      'summarize',
      'Summarize this coding transcript concisely in plain Markdown.',
      textInput
    );
    return encodeCursor('CreateTranscriptOverviewResponse', { overview: text.trim() });
  }

  async handleGetConversationSummary(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('StreamUnifiedChatRequestLite', payload);
    const transcript = formatConversationMessages(req.conversation, 24);
    if (!transcript) {
      return encodeCursor('ConversationSummary', { summary: '' });
    }
    const text = await this.runAuxCompletion(
      'summarize',
      'Summarize the conversation accurately, preserving key files, decisions, and open tasks.',
      transcript
    );
    return encodeCursor('ConversationSummary', { summary: text.trim() });
  }

  async handlePotentiallyGenerateMemory(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('PotentiallyGenerateMemoryRequest', payload);
    const transcript = formatConversationMessages(req.conversation, 16);
    if (!transcript) {
      return encodeCursor('PotentiallyGenerateMemoryResponse', {});
    }
    const reply = await this.runAuxCompletion(
      'memory',
      'Extract one durable, reusable project or user preference memory from this conversation if clearly warranted. Respond strictly as JSON {"save":boolean,"title":string,"memory":string}.',
      transcript
    );
    try {
      const jsonMatch = /\{[\s\S]*\}/.exec(reply);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
      if (parsed?.save && parsed.memory) {
        return encodeCursor('PotentiallyGenerateMemoryResponse', {
          savedMemory: String(parsed.memory),
          title: parsed.title ? String(parsed.title) : 'Workspace Memory',
          knowledgeId: crypto.randomUUID(),
        });
      }
    } catch {
      // Ignore non-JSON reply and save no speculative memory.
    }
    return encodeCursor('PotentiallyGenerateMemoryResponse', {});
  }

  async inspectDiffBugs(gitDiff, contextFiles = [], instructions = '', guidelines = '') {
    const diffContent = formatGitDiffPrompt(gitDiff, contextFiles);
    if (!diffContent.trim()) {
      return { bugs: [], summary: 'No diff content provided.' };
    }
    const prompt = [
      instructions ? `Instructions:\n${instructions.slice(0, 4000)}` : '',
      guidelines ? `Guidelines:\n${guidelines.slice(0, 4000)}` : '',
      `Diff and context:\n${diffContent}`,
    ]
      .filter(Boolean)
      .join('\n\n');
    const reply = await this.runAuxCompletion(
      'bugbot',
      'Review the diff for concrete bugs, regressions, or security flaws. Reply strictly as JSON {"summary":string,"bugs":[{"file":string,"startLine":number,"endLine":number,"title":string,"description":string,"severity":"low"|"medium"|"high","category":string,"confidence":number,"rationale":string}]}.',
      prompt,
      120_000
    );
    try {
      const jsonMatch = /\{[\s\S]*\}/.exec(reply);
      const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : reply);
      const bugs = Array.isArray(parsed?.bugs)
        ? parsed.bugs.map(bug => ({
            id: crypto.randomUUID(),
            title: String(bug.title || 'Potential issue'),
            description: String(bug.description || bug.title || ''),
            severity: String(bug.severity || 'medium'),
            category: String(bug.category || 'bug'),
            rationale: bug.rationale ? String(bug.rationale) : undefined,
            confidence: Number.isFinite(Number(bug.confidence)) ? Number(bug.confidence) : 0.8,
            modelConfidence: Number.isFinite(Number(bug.confidence)) ? Number(bug.confidence) : 0.8,
            locations: bug.file
              ? [
                  {
                    file: String(bug.file),
                    startLine: Number(bug.startLine) || 1,
                    endLine: Number(bug.endLine) || Number(bug.startLine) || 1,
                    codeLines: [],
                  },
                ]
              : [],
          }))
        : [];
      return { bugs, summary: String(parsed?.summary || '') };
    } catch {
      return { bugs: [], summary: reply.trim().slice(0, 2000) };
    }
  }

  async handleStreamBugBot(rawBody, res) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('StreamBugBotRequest', payload);
    res.write(
      encodeConnectFrame(
        encodeCursor('StreamBugBotResponse', {
          status: { status: 1, message: 'Analyzing diff locally…', iterationsCompleted: 0, totalIterations: 1 },
        })
      )
    );
    try {
      const { bugs, summary } = await this.inspectDiffBugs(
        req.gitDiff,
        req.contextFiles,
        req.userInstructions || '',
        req.bugDetectionGuidelines || ''
      );
      res.write(
        encodeConnectFrame(
          encodeCursor('StreamBugBotResponse', {
            bugReports: { bugReports: bugs },
            status: { status: 3, message: 'Done', iterationsCompleted: 1, totalIterations: 1 },
            summary,
            numTurns: 1,
          })
        )
      );
      res.write(encodeConnectEndStream(null));
      res.end();
    } catch (error) {
      res.write(encodeConnectEndStream({ code: 'internal', message: error?.message || String(error) }));
      res.end();
    }
  }

  async handleStreamBugBotLinter(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('StreamBugBotLinterRequest', payload);
    const { bugs } = await this.inspectDiffBugs(
      req.gitDiff,
      [],
      `Focus on ${req.activeFile || 'current file'} around line ${req.cursorLineNumberOneIndexed || 1}`
    );
    return encodeCursor('StreamBugBotLinterResponse', { bugs });
  }

  async handleStreamDiffReview(rawBody, res) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('GetDiffReviewRequest', payload);
    const formatted = (req.diffs || [])
      .slice(0, 12)
      .map(item => {
        const chunksText = (item.chunks || [])
          .map(chunk => [...(chunk.oldLines || []).map(line => `- ${line}`), ...(chunk.newLines || []).map(line => `+ ${line}`)].join('\n'))
          .join('\n');
        return `File: ${item.relativeWorkspacePath}\n${chunksText}`;
      })
      .join('\n\n')
      .slice(0, 36000);
    try {
      const review = formatted.trim()
        ? await this.runAuxCompletion(
            'bugbot',
            'Provide a concise code review highlighting potential bugs and risks in this diff.',
            formatted
          )
        : '';
      if (review) {
        res.write(encodeConnectFrame(encodeCursor('StreamDiffReviewResponse', { text: review })));
      }
      res.write(encodeConnectEndStream(null));
      res.end();
    } catch (error) {
      res.write(encodeConnectEndStream({ code: 'internal', message: error?.message || String(error) }));
      res.end();
    }
  }

  /** Evaluate a Cursor Auto-review permission check using the configured `autoReview` role model. */
  async handleClassifyAgentAutoReview(rawBody) {
    const startedAt = Date.now();
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('ClassifyAgentAutoReviewRequest', payload);
    try {
      const reply = await this.runAuxCompletion(
        'autoReview',
        AUTO_REVIEW_SYSTEM_PROMPT,
        formatAutoReviewPrompt(req),
        45_000
      );
      const outcome = parseAutoReviewReply(reply);
      return encodeCursor('ClassifyAgentAutoReviewResponse', {
        result: outcome.success ? { success: outcome.success } : { error: { error: outcome.error } },
        serverDurationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (error) {
      return encodeCursor('ClassifyAgentAutoReviewResponse', {
        result: { error: { error: error?.message || String(error) } },
        serverDurationMs: Math.max(0, Date.now() - startedAt),
      });
    }
  }

  getOrCreateInferenceSession(requestId) {
    let session = this.inferenceSessions.get(requestId);
    if (!session) {
      session = new InferenceSession(
        requestId,
        () => this.config,
        () => this.inferenceSessions.delete(requestId)
      );
      this.inferenceSessions.set(requestId, session);
    }
    return session;
  }

  handleRunInferenceStream(req, res, headers = {}) {
    const requestId =
      String(headers['x-request-id'] || headers['x-original-request-id'] || '').trim() ||
      crypto.randomUUID();
    const session = this.getOrCreateInferenceSession(requestId);
    session.attachBidiStreams(req, res);
  }

  handleRunInferenceSse(rawBody, streamResponse) {
    const { payload } = decodeUnaryPayload(rawBody);
    const req = decodeCursor('BidiRequestId', payload);
    if (!req.requestId) {
      throw new Error('RunInferenceSSE missing request_id');
    }
    const session = this.getOrCreateInferenceSession(req.requestId);
    session.attachStream(streamResponse);
  }

  async handleBidiAppend(rawBody) {
    const { payload } = decodeUnaryPayload(rawBody);
    const appendReq = decodeCursor('BidiAppendRequest', payload);
    const requestId = appendReq.requestId?.requestId;
    if (!requestId) {
      throw new Error('BidiAppend missing request_id');
    }
    const clientBytes =
      appendReq.dataBinary && appendReq.dataBinary.length > 0
        ? appendReq.dataBinary
        : Buffer.from(appendReq.data || '', 'hex');
    const session = this.getOrCreateInferenceSession(requestId);
    session.acceptAppend(Number(appendReq.appendSeqno || 0), decodeCursor('RunInferenceClientMessage', clientBytes));
    return Buffer.alloc(0);
  }
}

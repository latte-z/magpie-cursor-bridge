import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decodeConnectFrames,
  decodeCursor,
  encodeConnectEndStream,
  encodeConnectFrame,
  encodeCursor,
} from '../lib/cursor-schemas.js';
import { fromProtoValue, toProtoValue } from '../lib/proto-wire.js';

test('AvailableModelsAddition hides Auto using exact Cursor wire bytes', () => {
  const bytes = encodeCursor('AvailableModelsAddition', {
    displayConfiguration: {
      routedModelViewConfig: { hideRoutedModelView: true },
      namedModelsViewConfig: { namedViewToRoutedModelViewNoButton: {} },
    },
  });
  assert.deepEqual(Array.from(bytes), [0x7a, 8, 0x0a, 2, 0x28, 1, 0x12, 2, 0x1a, 0]);
  const decoded = decodeCursor('AvailableModelsAddition', bytes);
  assert.equal(decoded.displayConfiguration.routedModelViewConfig.hideRoutedModelView, true);
  assert.ok(decoded.displayConfiguration.namedModelsViewConfig.namedViewToRoutedModelViewNoButton);
});

test('AvailableModelsAddition Auto toggle configuration round-trips', () => {
  const bytes = encodeCursor('AvailableModelsAddition', {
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
        namedViewToRoutedModelViewToggle: { markdown: 'Auto' },
      },
    },
  });
  const decoded = decodeCursor('AvailableModelsAddition', bytes);
  assert.equal(
    decoded.displayConfiguration.routedModelViewConfig.routedModelViewToNamedViewToggle.titleMarkdown,
    'Auto'
  );
  assert.equal(
    decoded.displayConfiguration.routedModelViewConfig.routedModelViewToNamedViewToggle.setToLastNamedModel,
    true
  );
  assert.equal(
    decoded.displayConfiguration.namedModelsViewConfig.namedViewToRoutedModelViewToggle.markdown,
    'Auto'
  );
});

test('RunInferenceClientMessage, BidiAppendRequest, and Connect framing round-trip cleanly', () => {
  const clientMsg = {
    runRequest: {
      conversationId: 'conv-1',
      requestedModel: { modelId: 'deepseek/deepseek-chat', maxMode: false },
    },
  };
  const rawClient = encodeCursor('RunInferenceClientMessage', clientMsg);
  const appendReq = encodeCursor('BidiAppendRequest', {
    data: rawClient.toString('hex'),
    requestId: { requestId: 'req-1' },
    appendSeqno: 0,
  });
  const decodedAppend = decodeCursor('BidiAppendRequest', appendReq);
  assert.equal(decodedAppend.requestId.requestId, 'req-1');
  assert.equal(decodedAppend.appendSeqno, 0);
  const decodedClient = decodeCursor(
    'RunInferenceClientMessage',
    Buffer.from(decodedAppend.data, 'hex')
  );
  assert.equal(decodedClient.runRequest.conversationId, 'conv-1');

  const framed = Buffer.concat([encodeConnectFrame(rawClient), encodeConnectEndStream()]);
  const { frames, remaining } = decodeConnectFrames(framed);
  assert.equal(remaining.length, 0);
  assert.equal(frames.length, 2);
  assert.equal(
    decodeCursor('RunInferenceClientMessage', frames[0].payload).runRequest.conversationId,
    'conv-1'
  );
  assert.deepEqual(JSON.parse(frames[1].payload.toString('utf8')), {});
});

test('toProtoValue and fromProtoValue round-trip nested JSON structs', () => {
  const sample = { path: 'a.ts', count: 3, dryRun: true, tags: ['x', 'y'], meta: { nested: null } };
  const roundTripped = fromProtoValue(toProtoValue(sample));
  assert.deepEqual(roundTripped, sample);
});

test('AvailableModelsAddition subagentModelConfigs and role auxiliary messages round-trip', () => {
  const catalogBytes = encodeCursor('AvailableModelsAddition', {
    availableModels: [{ modelId: 'group/auto', displayName: 'Auto' }],
    subagentModelConfigs: {
      explore: { defaultModel: 'magpie/flash', fallbackModels: ['magpie/mini'] },
      shell: { defaultModel: 'magpie/fast' },
    },
  });
  const decodedCatalog = decodeCursor('AvailableModelsAddition', catalogBytes);
  assert.equal(decodedCatalog.subagentModelConfigs.explore.defaultModel, 'magpie/flash');
  assert.deepEqual(decodedCatalog.subagentModelConfigs.explore.fallbackModels, ['magpie/mini']);
  assert.equal(decodedCatalog.subagentModelConfigs.shell.defaultModel, 'magpie/fast');

  const bugBytes = encodeCursor('StreamBugBotResponse', {
    bugReports: {
      bugReports: [
        {
          description: 'Null pointer risk',
          confidence: 0.9,
          locations: [{ file: 'src/index.ts', startLine: 10, endLine: 14, codeLines: ['if (x)'] }],
        },
      ],
    },
  });
  const decodedBug = decodeCursor('StreamBugBotResponse', bugBytes);
  assert.equal(decodedBug.bugReports.bugReports[0].description, 'Null pointer risk');
  assert.equal(decodedBug.bugReports.bugReports[0].locations[0].file, 'src/index.ts');

  const nameBytes = encodeCursor('NameAgentRequest', {
    userMessage: 'Refactor router',
  });
  assert.equal(decodeCursor('NameAgentRequest', nameBytes).userMessage, 'Refactor router');

  const memBytes = encodeCursor('PotentiallyGenerateMemoryResponse', {
    savedMemory: 'Use strict mode',
    knowledgeId: 'kid-1',
    title: 'Prefers TypeScript',
  });
  const decodedMem = decodeCursor('PotentiallyGenerateMemoryResponse', memBytes);
  assert.equal(decodedMem.savedMemory, 'Use strict mode');
  assert.equal(decodedMem.knowledgeId, 'kid-1');
  assert.equal(decodedMem.title, 'Prefers TypeScript');
});

test('decodeMessage rejects oversized or truncated length-delimited varints', () => {
  const hugeLen = Buffer.from([
    0x0a,
    0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01,
  ]);
  assert.throws(() => decodeCursor('BidiRequestId', hugeLen), /exceeds safe bounds|Truncated/);

  const overflowLen = Buffer.from([0x0a, 0x80, 0x80, 0x80, 0x80, 0x10]);
  assert.throws(() => decodeCursor('BidiRequestId', overflowLen), /Truncated length-delimited/);
});

test('AvailableModel.supportsSmartModeClassifier and ClassifyAgentAutoReview messages round-trip', () => {
  const availBytes = encodeCursor('AvailableModelsAddition', {
    models: [{ name: 'magpie/main', defaultOn: true, supportsSmartModeClassifier: true }],
    modelNames: ['magpie/main'],
  });
  const availDecoded = decodeCursor('AvailableModelsAddition', availBytes);
  assert.equal(availDecoded.models[0].supportsSmartModeClassifier, true);

  const reqBytes = encodeCursor('ClassifyAgentAutoReviewRequest', {
    args: {
      toolCallId: 'tc-review-1',
      parentConversationId: 'conv-1',
      target: {
        action: 'shell',
        arguments: {
          fields: {
            command: { stringValue: 'git status' },
          },
        },
      },
      conversationContext: [{ role: 'user', content: 'check git status' }],
    },
    attemptIndex: 0,
    mode: 'enforce',
    workspacePaths: ['/tmp/ws'],
    callerRecordsClassifierCall: true,
  });
  const reqDecoded = decodeCursor('ClassifyAgentAutoReviewRequest', reqBytes);
  assert.equal(reqDecoded.args.toolCallId, 'tc-review-1');
  assert.equal(reqDecoded.args.target.action, 'shell');
  assert.equal(reqDecoded.args.target.arguments.fields.command.stringValue, 'git status');
  assert.deepEqual(reqDecoded.workspacePaths, ['/tmp/ws']);

  const respBytes = encodeCursor('ClassifyAgentAutoReviewResponse', {
    result: {
      success: {
        decision: 2,
        blockReason: 'Deletes workspace files',
        proposedAllowRule: 'rm -rf dist',
        irreversible: true,
        highStakes: true,
      },
    },
    serverDurationMs: 42,
  });
  const respDecoded = decodeCursor('ClassifyAgentAutoReviewResponse', respBytes);
  assert.equal(respDecoded.result.success.decision, 2);
  assert.equal(respDecoded.result.success.blockReason, 'Deletes workspace files');
  assert.equal(respDecoded.result.success.irreversible, true);
  assert.equal(respDecoded.serverDurationMs, 42);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import { CursorBridgeEngine } from '../lib/cursor-engine.js';
import { decodeCursor, encodeCursor } from '../lib/cursor-schemas.js';
import { startMitmProxy } from '../lib/mitm-proxy.js';
import { generateLocalCa } from '../lib/x509.js';

function openConnectTls(proxyPort, caCertPem) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(proxyPort, '127.0.0.1', () => {
      socket.write('CONNECT api2.cursor.sh:443 HTTP/1.1\r\nHost: api2.cursor.sh:443\r\n\r\n');
    });
    let head = '';
    const onData = chunk => {
      head += chunk.toString('latin1');
      if (head.includes('\r\n\r\n')) {
        socket.removeListener('data', onData);
        const tlsSock = tls.connect(
          { socket, servername: 'api2.cursor.sh', ca: caCertPem, ALPNProtocols: ['http/1.1'] },
          () => resolve(tlsSock)
        );
        tlsSock.on('error', reject);
      }
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

test('AvailableModels exposes only each model context and effort capabilities', () => {
  const engine = new CursorBridgeEngine({
    model: 'cursor/grok-4.7@500k',
    models: [
      {
        id: 'cursor/grok-4.7@500k',
        name: 'Grok 4.7 @ 500k',
        context: 500000,
        efforts: ['low', 'medium', 'high', 'xhigh'],
        fast: true,
      },
      {
        id: 'auto/deepseek-v4.1-flash',
        name: 'DeepSeek V4.1 Flash',
        context: 1048000,
        efforts: ['low', 'high', 'max'],
        fast: false,
      },
      {
        id: 'cursor/auto-smart',
        name: 'Auto',
        context: 200000,
        efforts: [],
        fast: false,
      },
      {
        id: 'local/small',
        name: 'Small',
        context: 128000,
        efforts: [],
        fast: false,
      },
    ],
    roles: {},
  });

  const decoded = decodeCursor('AvailableModelsAddition', engine.buildAvailableModelsResponse(false));
  const byName = new Map(decoded.models.map(model => [model.name, model]));
  const values = (model, id) => {
    const parameter = model.parameterDefinitions.find(entry => entry.id === id);
    const type = parameter?.parameterType;
    return (type?.enumParameter?.values || type?.booleanParameter?.values)?.map(entry => entry.value);
  };

  const grok = byName.get('cursor/grok-4.7@500k');
  assert.deepEqual(values(grok, 'context'), ['200k', '356k', '500k']);
  assert.deepEqual(values(grok, 'reasoning'), ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(values(grok, 'fast'), ['false', 'true']);
  assert.equal(grok.supportsThinking, true);
  assert.equal(grok.supportsMaxMode, true);

  const deepseek = byName.get('auto/deepseek-v4.1-flash');
  assert.deepEqual(values(deepseek, 'context'), ['200k', '356k', '500k', '800k', '1m']);
  assert.deepEqual(values(deepseek, 'reasoning'), ['low', 'high', 'max']);
  assert.equal(values(deepseek, 'fast'), undefined);
  assert.equal(deepseek.supportsMaxMode, false);

  const auto = byName.get('cursor/auto-smart');
  assert.deepEqual(values(auto, 'context'), ['200k']);
  assert.deepEqual(values(auto, 'reasoning'), ['default']);
  assert.equal(values(auto, 'fast'), undefined);
  assert.equal(auto.supportsThinking, false);
  assert.equal(auto.supportsMaxMode, false);

  const small = byName.get('local/small');
  assert.deepEqual(values(small, 'context'), ['128000']);
  assert.deepEqual(values(small, 'reasoning'), ['default']);
  assert.equal(values(small, 'fast'), undefined);
  assert.equal(small.supportsThinking, false);
});

test('ClassifyAgentAutoReview routes to autoReview role model and parses allow, block, and error fallback', async testCtx => {
  const gatewayRequests = [];
  let nextDecisionJson = JSON.stringify({
    decision: 'allow',
    action_description: 'Check repository status',
  });
  const mockGateway = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      gatewayRequests.push({
        model: payload.model,
        effort: payload.reasoning_effort || null,
        serviceTier: payload.service_tier || null,
        userPrompt: payload.messages.find(m => m.role === 'user')?.content || '',
      });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: nextDecisionJson } }] })}\n\n`);
      res.write('data: {"choices":[{"finish_reason":"stop"}]}\n\n');
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => mockGateway.listen(0, '127.0.0.1', resolve));
  testCtx.after(() => mockGateway.close());

  const ca = generateLocalCa();
  const engine = new CursorBridgeEngine({
    enabled: true,
    gateway: `http://127.0.0.1:${mockGateway.address().port}/v1`,
    key: 'secret-gateway-key',
    model: 'magpie/main',
    models: [
      { id: 'magpie/main', name: 'Main', context: 200000 },
      {
        id: 'magpie/reviewer',
        name: 'Reviewer',
        context: 128000,
        efforts: ['low', 'medium'],
        serviceTiers: [{ id: 'priority', name: 'Fast' }],
      },
    ],
    roles: {
      autoReview: 'magpie/reviewer[reasoning=low,service_tier=priority]',
    },
  });
  const proxy = await startMitmProxy({
    engine,
    caCertPem: ca.certPem,
    caKeyPem: ca.keyPem,
    allowAuthPassthrough: false,
  });
  testCtx.after(() => proxy.close());

  const postAutoReview = async reqObj => {
    const tlsSock = await openConnectTls(proxy.port, ca.certPem);
    try {
      const body = encodeCursor('ClassifyAgentAutoReviewRequest', reqObj);
      const raw = [
        'POST /aiserver.v1.AiService/ClassifyAgentAutoReview HTTP/1.1',
        'Host: api2.cursor.sh',
        'Content-Type: application/proto',
        `Content-Length: ${body.length}`,
        'Connection: close',
        '',
        '',
      ].join('\r\n');
      tlsSock.write(Buffer.concat([Buffer.from(raw, 'latin1'), body]));
      const chunks = [];
      await new Promise((resolve, reject) => {
        tlsSock.on('data', d => chunks.push(d));
        tlsSock.on('end', resolve);
        tlsSock.on('error', reject);
      });
      const buf = Buffer.concat(chunks);
      const sep = buf.indexOf(Buffer.from('\r\n\r\n'));
      return decodeCursor('ClassifyAgentAutoReviewResponse', buf.subarray(sep + 4));
    } finally {
      tlsSock.destroy();
    }
  };

  const allowResp = await postAutoReview({
    args: {
      toolCallId: 'tc-allow',
      target: {
        action: 'shell',
        arguments: { fields: { command: { stringValue: 'git status' } } },
      },
      conversationContext: [{ role: 'user', content: 'inspect git status' }],
    },
    attemptIndex: 0,
    mode: 'enforce',
    workspacePaths: ['/repo'],
  });
  assert.equal(allowResp.result.success.decision, 1);
  assert.equal(allowResp.result.success.actionDescription, 'Check repository status');
  assert.equal(gatewayRequests[0].model, 'magpie/reviewer');
  assert.equal(gatewayRequests[0].effort, 'low');
  assert.equal(gatewayRequests[0].serviceTier, 'priority');
  assert.match(gatewayRequests[0].userPrompt, /git status/);

  nextDecisionJson = JSON.stringify({
    decision: 'block',
    block_reason: 'Destructive recursive deletion outside temp directory',
    block_reason_category: 'destructive_shell',
    irreversible: true,
    high_stakes: true,
    proposed_allow_rule: 'rm -rf ./dist',
  });
  const blockResp = await postAutoReview({
    args: {
      toolCallId: 'tc-block',
      target: {
        action: 'shell',
        arguments: { fields: { command: { stringValue: 'rm -rf /' } } },
      },
    },
    mode: 'enforce',
    workspacePaths: ['/repo'],
  });
  assert.equal(blockResp.result.success.decision, 2);
  assert.equal(blockResp.result.success.blockReason, 'Destructive recursive deletion outside temp directory');
  assert.equal(blockResp.result.success.blockReasonCategory, 'destructive_shell');
  assert.equal(blockResp.result.success.irreversible, true);
  assert.equal(blockResp.result.success.highStakes, true);
  assert.equal(blockResp.result.success.proposedAllowRule, 'rm -rf ./dist');

  nextDecisionJson = 'not json at all';
  const badResp = await postAutoReview({
    args: { toolCallId: 'tc-bad', target: { action: 'shell' } },
    mode: 'enforce',
  });
  assert.equal(badResp.result.success, undefined);
  assert.match(badResp.result.error.error, /non-JSON/i);
});

// Privacy-Cache-Routing ablation: the non-blocking ambiguous policy for thin
// laptops (SLM weights absent) and the compile-safe pseudonym surface it relies on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { screenOutbound, recheckSerialized, PRIVACY_CODES } from '../privacy/gate.mjs';
import { createVault, resetVaults } from '../privacy/vault.mjs';
import { maskString, restoreString, CODE_FORM, PROSE_FORM } from '../privacy/mask.mjs';
import { probeSlm } from '../privacy/slm.mjs';

const AMBIGUOUS_RRN = '030501-5829104';
// Assembled at runtime so secret scanners do not flag the test source.
const FAKE_PROVIDER_KEY = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx123456'].join('-');
const FAKE_PEM = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIEowIBAAK' + 'CAQEA0', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
const FAKE_PASSWORD = 'complexPassw' + '0rdToken!234';

function chatBody(content) {
  return { messages: [{ role: 'user', content }] };
}

test('default ambiguousMode stays fail-closed: unverifiable high-risk span blocks with 422', async () => {
  resetVaults();
  const outcome = await screenOutbound({
    body: chatBody(`문서 확인: ${AMBIGUOUS_RRN}`),
    sessionId: 'ablation-default-block',
    route: 'openrouter-zdr',
  });
  assert.equal(outcome.action, 'blocked');
  assert.equal(outcome.status, 422);
  assert.equal(outcome.code, PRIVACY_CODES.unverifiable);
  assert.equal(outcome.report.ambiguousMode, undefined, 'block mode keeps the existing report shape');

  resetVaults();
  const explicit = await screenOutbound({
    body: chatBody(`문서 확인: ${AMBIGUOUS_RRN}`),
    sessionId: 'ablation-explicit-block',
    route: 'openrouter-zdr',
    ambiguousMode: 'block',
  });
  assert.equal(explicit.action, 'blocked');
  assert.equal(explicit.code, PRIVACY_CODES.unverifiable);
});

test('ambiguousMode pseudonymize sends the ambiguous span masked and reports the count', async () => {
  resetVaults();
  const original = `문서 확인: ${AMBIGUOUS_RRN} 끝`;
  const outcome = await screenOutbound({
    body: chatBody(original),
    sessionId: 'ablation-pseudo-prose',
    route: 'openrouter-zdr',
    ambiguousMode: 'pseudonymize',
  });
  assert.equal(outcome.action, 'sent');
  assert.equal(outcome.status, 200);
  assert.equal(outcome.code, null);
  assert.equal(outcome.report.ambiguousMode, 'pseudonymize');
  assert.equal(outcome.report.ambiguousPseudonymized, 1);
  const masked = outcome.body.messages[0].content;
  assert.equal(masked.includes(AMBIGUOUS_RRN), false, 'raw ambiguous span must not stay on the wire');
  assert.match(masked, PROSE_FORM);
  assert.equal(restoreString(masked, outcome.vault), original, 'session vault restores the exact original');

  // The serialized outbound body passes the same recheck the gate enforces.
  const serialized = JSON.stringify(outcome.body);
  const recheck = recheckSerialized(serialized, outcome.vault, [AMBIGUOUS_RRN], [masked]);
  assert.equal(recheck.ok, true);
  assert.deepEqual(recheck.problems, []);
});

test('ambiguousMode pseudonymize keeps the compile-safe form in code position', async () => {
  resetVaults();
  const original = `const refNo = ${AMBIGUOUS_RRN}; // 확인`;
  for (const allowStages of [true, false]) {
    resetVaults();
    const outcome = await screenOutbound({
      body: chatBody(original),
      sessionId: `ablation-pseudo-code-${allowStages}`,
      route: 'openrouter-zdr',
      ambiguousMode: 'pseudonymize',
      allowStages,
    });
    assert.equal(outcome.action, 'sent');
    assert.equal(outcome.status, 200);
    assert.equal(outcome.report.ambiguousMode, 'pseudonymize');
    assert.equal(outcome.report.ambiguousPseudonymized, 1);
    const masked = outcome.body.messages[0].content;
    assert.equal(masked.includes(AMBIGUOUS_RRN), false);
    assert.match(masked, CODE_FORM, 'identifier position keeps __PII_RRN_N__');
    assert.doesNotThrow(() => new vm.Script(masked), 'masked code must still parse');
    assert.equal(restoreString(masked, outcome.vault), original);
  }
});

test('ambiguous span inside tool-call arguments is pseudonymized without leaking', async () => {
  resetVaults();
  const args = { note: `확인 ${AMBIGUOUS_RRN}` };
  const outcome = await screenOutbound({
    body: {
      messages: [{
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify(args) } }],
      }],
    },
    sessionId: 'ablation-pseudo-tool-args',
    route: 'openrouter-zdr',
    ambiguousMode: 'pseudonymize',
  });
  assert.equal(outcome.action, 'sent');
  assert.equal(outcome.report.ambiguousPseudonymized, 1);
  const maskedArgs = outcome.body.messages[0].tool_calls[0].function.arguments;
  assert.equal(maskedArgs.includes(AMBIGUOUS_RRN), false);
  assert.equal(maskedArgs.includes('[RRN_'), true);
  assert.deepEqual(JSON.parse(maskedArgs), { note: '확인 [RRN_1]' });
});

test('verified hard secrets still block under ambiguousMode pseudonymize', async () => {
  resetVaults();
  const secrets = [
    [FAKE_PROVIDER_KEY, FAKE_PROVIDER_KEY],
    [FAKE_PEM, 'MIIEowIBAAKCAQEA0'],
    [`export DB_PASSWORD="${FAKE_PASSWORD}"`, FAKE_PASSWORD],
  ];
  for (const [text, raw] of secrets) {
    const outcome = await screenOutbound({
      body: chatBody(text),
      sessionId: `ablation-hard-${raw.slice(0, 6)}`,
      route: 'openrouter-zdr',
      ambiguousMode: 'pseudonymize',
    });
    assert.equal(outcome.action, 'blocked');
    assert.equal(outcome.status, 422);
    assert.equal(outcome.code, PRIVACY_CODES.blocked);
    assert.equal(JSON.stringify(outcome.report).includes(raw), false, 'report never carries the raw secret');
  }
});

test('pseudonymize mode still masks verified personal data and reports zero ambiguous spans', async () => {
  resetVaults();
  const verified = await screenOutbound({
    body: chatBody('주민등록번호 900101-1234568 제출'),
    sessionId: 'ablation-verified',
    route: 'openrouter-zdr',
    ambiguousMode: 'pseudonymize',
  });
  assert.equal(verified.action, 'sent');
  assert.equal(verified.report.ambiguousMode, 'pseudonymize');
  assert.equal(verified.report.ambiguousPseudonymized, 0);
  assert.match(verified.body.messages[0].content, PROSE_FORM);
  assert.equal(verified.body.messages[0].content.includes('900101-1234568'), false);

  const lowRisk = await screenOutbound({
    body: chatBody('오늘 회의에 이준호 참석 예정입니다.'),
    sessionId: 'ablation-low-risk',
    route: 'openrouter-zdr',
    ambiguousMode: 'pseudonymize',
  });
  assert.equal(lowRisk.action, 'sent');
  assert.equal(lowRisk.report.ambiguousMode, 'pseudonymize');
  assert.equal(lowRisk.report.ambiguousPseudonymized, 0);
  assert.equal(lowRisk.body.messages[0].content.includes('이준호'), false);
});

test('recheckSerialized still rejects a payload that carries a raw protected value', () => {
  const vault = createVault('ablation-recheck');
  const placeholder = vault.allocate('korean_rrn', AMBIGUOUS_RRN, { form: 'prose' });
  assert.equal(placeholder, '[RRN_1]');
  const leaky = JSON.stringify({ messages: [{ role: 'user', content: `확인 ${AMBIGUOUS_RRN}` }] });
  const failed = recheckSerialized(leaky, vault, [AMBIGUOUS_RRN], [`확인 ${AMBIGUOUS_RRN}`]);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.problems.map((problem) => problem.rule), ['surviving_pseudonym_value']);

  const clean = JSON.stringify({ messages: [{ role: 'user', content: `확인 ${placeholder}` }] });
  const passed = recheckSerialized(clean, vault, [AMBIGUOUS_RRN], [`확인 ${placeholder}`]);
  assert.equal(passed.ok, true);
});

test('SLM retention: the ambiguous path is reachable on this host only via the pseudonymize policy', () => {
  const status = probeSlm();
  assert.equal(typeof status.available, 'boolean');
  assert.equal(status.available, false, `expected absent SLM weights on this host, got reason=${status.reason}`);
});

test('compile-safe pseudonym preserves JS syntax where bracket masking breaks it', () => {
  const snippets = [
    'const greeting = 김민수님;\nfunction greet() {\n  return `${greeting} 안녕하세요`;\n}\nconsole.log(greet());',
    'class ContactCard {\n  constructor() {\n    this.owner = 박지민님;\n    this.phone = "010-5555-7777";\n  }\n}',
    'const contact = person.김민수님;\nconsole.log(contact);',
  ];
  for (const snippet of snippets) {
    const vault = createVault(`ablation-syntax-${snippet.length}`);
    const masked = maskString(snippet, vault, { kind: 'code', hint: 'code' });
    assert.match(masked.text, CODE_FORM, 'unquoted code position uses the identifier form');
    assert.doesNotThrow(() => new vm.Script(masked.text), `code-safe mask must parse: ${masked.text}`);
    assert.equal(restoreString(masked.text, vault), snippet, 'round-trip stays exact');

    const bracketText = masked.text.replace(/__PII_([A-Z]+)_(\d+)__/g, '[$1_$2]');
    assert.throws(() => new vm.Script(bracketText), SyntaxError, `bracket mask must fail to parse: ${bracketText}`);
    assert.equal(restoreString(bracketText, vault), snippet, 'vault maps both spellings to the same original');
  }
});

test('quoted values keep the prose form, so both forms parse and round-trip', () => {
  const snippet = 'function refund(order) {\n  const card = "4532-0151-1283-0366";\n  const phone = "010-1234-5678";\n  return { order, card, phone };\n}';
  const vault = createVault('ablation-prose-form');
  const masked = maskString(snippet, vault, { kind: 'code', hint: 'code' });
  assert.match(masked.text, PROSE_FORM);
  assert.equal(masked.text.includes('4532-0151-1283-0366'), false);
  assert.equal(masked.text.includes('010-1234-5678'), false);
  assert.doesNotThrow(() => new vm.Script(masked.text));
  assert.equal(restoreString(masked.text, vault), snippet);
});

// ── live provider HTTP benchmark mode ────────────────────────────────────────
const BENCH_SCRIPT = fileURLToPath(new URL('../../scripts/benchmark-privacy-cache.mjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const LIVE_SECRET = ['sk-test-', 'live-secret-', 'do-not-leak-9'].join('');

function runBenchmark(args, { env = {}, unset = [] } = {}) {
  const childEnv = { ...process.env, ...env };
  for (const name of unset) delete childEnv[name];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BENCH_SCRIPT, ...args], { cwd: REPO_ROOT, env: childEnv });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function startStub(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ headers: req.headers, url: req.url, body, raw });
      const result = handler(body, raw, req);
      const status = typeof result?.__status === 'number' ? result.__status : 200;
      const payload = typeof result?.__status === 'number' ? result.payload : result;
      setTimeout(() => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
      }, 3);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, requests, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function validateOpenAiToolMessages(messages) {
  const activeToolCallIds = new Set();
  for (const message of messages ?? []) {
    if (message.role === 'assistant') {
      activeToolCallIds.clear();
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          if (typeof call?.id === 'string' && call.id.length > 0 && call.type === 'function' && typeof call.function?.name === 'string') {
            activeToolCallIds.add(call.id);
          }
        }
      }
      continue;
    }
    if (message.role === 'tool') {
      if (typeof message.tool_call_id !== 'string' || !activeToolCallIds.has(message.tool_call_id)) {
        return `role:"tool" message lacks a matching preceding assistant tool_call_id (got ${String(message.tool_call_id)})`;
      }
      continue;
    }
    activeToolCallIds.clear();
  }
  return null;
}

function startOpenAiStub() {
  const seenPrefixes = new Set();
  return startStub((body) => {
    const toolError = validateOpenAiToolMessages(body.messages);
    if (toolError) {
      return { __status: 400, payload: { error: { message: toolError } } };
    }
    const prefixKey = JSON.stringify({
      model: body.model,
      promptCacheKey: body.prompt_cache_key ?? null,
      tools: body.tools ?? null,
      head: (body.messages ?? []).slice(0, 3),
    });
    const cached = seenPrefixes.has(prefixKey) ? 750 : 0;
    seenPrefixes.add(prefixKey);
    return {
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'stub reply' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 12,
        total_tokens: 1012,
        prompt_tokens_details: { cached_tokens: cached },
      },
    };
  });
}

function stripCacheControl(blocks) {
  return (blocks ?? []).map((block) => {
    const { cache_control: _ignored, ...rest } = block;
    return rest;
  });
}

function startAnthropicStub() {
  const seenPrefixes = new Set();
  return startStub((body) => {
    const systemBlocks = Array.isArray(body.system) ? body.system : [];
    const hasCacheControl = systemBlocks.some((block) => block && block.cache_control);
    const prefixKey = JSON.stringify({ model: body.model, system: stripCacheControl(systemBlocks), tools: body.tools ?? null });
    let cacheRead = 0;
    let cacheCreation = 0;
    if (hasCacheControl) {
      if (seenPrefixes.has(prefixKey)) cacheRead = 600;
      else { cacheCreation = 600; seenPrefixes.add(prefixKey); }
    }
    return {
      id: 'msg_stub',
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: 'stub reply' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: hasCacheControl ? 200 : 800,
        cache_creation_input_tokens: cacheCreation,
        cache_read_input_tokens: cacheRead,
        output_tokens: 15,
      },
    };
  });
}

function makeOutDir() {
  return mkdtempSync(join(tmpdir(), 'privacy-cache-live-test-'));
}

test('live mode: openai stub measures cache hit rate, TTFT, wire bytes and cost with no secret leak', async (t) => {
  const stub = await startOpenAiStub();
  const outDir = makeOutDir();
  t.after(() => { stub.server.close(); rmSync(outDir, { recursive: true, force: true }); });
  const jsonPath = join(outDir, 'result.json');
  const mdPath = join(outDir, 'report.md');
  const result = await runBenchmark([
    '--mode', 'live',
    '--provider', 'openai',
    '--endpoint', `${stub.url}/v1/chat/completions`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_OPENAI_KEY',
    '--timeout-ms', '5000',
    '--pricing', '1,0.25,2',
    '--json', jsonPath,
    '--md', mdPath,
  ], { env: { PRIVACY_CACHE_TEST_OPENAI_KEY: LIVE_SECRET } });
  assert.equal(result.code, 0, `benchmark failed: ${result.stderr}`);
  const jsonText = readFileSync(jsonPath, 'utf8');
  const mdText = readFileSync(mdPath, 'utf8');
  const report = JSON.parse(jsonText);

  assert.equal(report.kind, 'live_provider_http');
  assert.equal(report.environment.mode, 'live');
  assert.equal(report.environment.provider, 'openai');
  assert.equal(report.environment.authMode, 'env_key');
  assert.equal(Object.keys(report.axis2.results).length, 6);
  assert.equal(stub.requests.length, 84, '6 arms x 14 requests/arm must reach the stub');
  assert.ok(stub.requests.every((request) => request.headers.authorization === `Bearer ${LIVE_SECRET}`));
  assert.ok(stub.requests.some((request) => typeof request.body.prompt_cache_key === 'string'), 'sessionKeyPin arms send prompt_cache_key');
  assert.ok(stub.requests.some((request) => request.body.prompt_cache_key === undefined), 'baseline arms send no prompt_cache_key');
  assert.ok(
    stub.requests.some((request) => request.body.messages.some((m) => m.role === 'tool' && typeof m.tool_call_id === 'string')),
    'live OpenAI requests must emit valid tool_call_id pairs',
  );
  const isolationTags = new Set(
    stub.requests.map((request) => {
      const m = String(request.body.messages?.[0]?.content ?? '').match(/\[benchmark-arm-isolation:[^\]]+\]/);
      return m ? m[0] : null;
    }),
  );
  assert.equal(isolationTags.size, 6, 'each of the 6 arms must carry a distinct per-arm isolation tag');
  assert.equal(isolationTags.has(null), false);

  const baseline = report.axis2.results.unaligned_per_turn_mask;
  const aligned = report.axis2.results.vayex_aligned;
  assert.equal(baseline.liveMetrics.evidenceLabel, 'measured_provider_http');
  assert.equal(baseline.liveMetrics.cacheHitRatePct, 0);
  assert.ok(aligned.liveMetrics.cacheHitRatePct > 0, 'aligned arm must reuse the identical prefix');
  assert.ok(aligned.liveMetrics.cacheHitRatePct < 100);
  assert.equal(report.axis2.toolOutputReduction.metric, 'requestWireBytesTotal');
  assert.equal(report.axis2.toolOutputReduction.baselineRequestWireBytesTotal, baseline.requestWireBytesTotal);
  assert.notEqual(baseline.requestWireBytesTotal, baseline.toolOutputWireBytesTotal, 'whole-request wire bytes must stay distinct from tool-output wire bytes');

  for (const arm of Object.values(report.axis2.results)) {
    const m = arm.liveMetrics;
    assert.equal(m.tokens.promptTokens, 14000, `${arm.arm}: 14 requests x 1000 prompt tokens`);
    assert.equal(m.tokens.completionTokens, 168, `${arm.arm}: 14 requests x 12 completion tokens`);
    assert.equal(m.cacheHitRatePct, Math.round((m.tokens.cachedPromptTokens / m.tokens.promptTokens) * 10000) / 100);
    assert.ok(m.ttftMs.mean > 0 && m.ttftMs.min > 0, 'wall-clock TTFT must be positive');
    assert.ok(m.totalLatencyMs.mean >= m.ttftMs.mean);
    assert.ok(m.wireBytes.total > 0 && m.wireBytes.requestTotal > 0 && m.wireBytes.responseTotal > 0);
    assert.equal(m.wireBytes.total, m.wireBytes.requestTotal + m.wireBytes.responseTotal);
    const expectedCost = Math.round(
      ((m.tokens.uncachedPromptTokens * 1 + m.tokens.cachedPromptTokens * 0.25 + m.tokens.completionTokens * 2) / 1e6) * 1e8,
    ) / 1e8;
    assert.ok(Math.abs(m.costUsd - expectedCost) < 1e-6, `${arm.arm}: costUsd ${m.costUsd} vs ${expectedCost}`);
    assert.ok(arm.evidence.localReplayOrByConstruction.includes('prefixDriftEvents'));
  }
  assert.deepEqual(Object.keys(report.axis2.metricEvidence).sort(), ['localReplayNotProvider', 'measuredProviderHttp']);
  assert.deepEqual(report.axis2.cacheControlGating.zeroByConstructionArms, [], 'OpenAI arms without prompt_cache_key are not zero-by-construction');
  assert.match(report.axis2.cacheControlGating.label, /automatic prefix caching still applies/);
  assert.equal(mdText.includes('zero cache hits by construction'), false, 'OpenAI report must not label non-sessionKeyPin arms zero-hits-by-construction');

  assert.equal(result.stdout.includes(LIVE_SECRET), false, 'stdout must not carry the API key');
  assert.equal(result.stderr.includes(LIVE_SECRET), false, 'stderr must not carry the API key');
  assert.equal(jsonText.includes(LIVE_SECRET), false, 'JSON must not carry the API key');
  assert.equal(mdText.includes(LIVE_SECRET), false, 'Markdown must not carry the API key');
  assert.match(mdText, /live_provider_http/);
  assert.match(mdText, /Measured provider metrics/);
  assert.match(mdText, /NOT provider measurements/);
});

test('live mode: anthropic stub applies cache_control breakpoints and parses anthropic usage fields', async (t) => {
  const stub = await startAnthropicStub();
  const outDir = makeOutDir();
  t.after(() => { stub.server.close(); rmSync(outDir, { recursive: true, force: true }); });
  const jsonPath = join(outDir, 'result.json');
  const mdPath = join(outDir, 'report.md');
  const result = await runBenchmark([
    '--mode', 'live',
    '--provider', 'anthropic',
    '--endpoint', `${stub.url}/v1/messages`,
    '--model', 'claude-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_ANTHROPIC_KEY',
    '--timeout-ms', '5000',
    '--pricing', '3,0.3,15',
    '--json', jsonPath,
    '--md', mdPath,
  ], { env: { PRIVACY_CACHE_TEST_ANTHROPIC_KEY: LIVE_SECRET } });
  assert.equal(result.code, 0, `benchmark failed: ${result.stderr}`);
  const jsonText = readFileSync(jsonPath, 'utf8');
  const mdText = readFileSync(mdPath, 'utf8');
  const report = JSON.parse(jsonText);

  assert.equal(report.kind, 'live_provider_http');
  assert.equal(report.environment.provider, 'anthropic');
  assert.equal(stub.requests.length, 84);
  assert.ok(stub.requests.every((request) => request.headers['x-api-key'] === LIVE_SECRET));
  assert.ok(stub.requests.every((request) => request.headers['anthropic-version'] === '2023-06-01'));
  assert.ok(stub.requests.some((request) => JSON.stringify(request.body.system ?? []).includes('cache_control')), 'sessionKeyPin arms send cache_control breakpoints');
  assert.ok(stub.requests.some((request) => !JSON.stringify(request.body).includes('cache_control')), 'baseline arms send no cache_control');
  assert.ok(stub.requests.every((request) => Array.isArray(request.body.messages) && request.body.messages.every((m) => m.role === 'user' || m.role === 'assistant')));

  const baseline = report.axis2.results.unaligned_per_turn_mask;
  const aligned = report.axis2.results.vayex_aligned;
  assert.equal(baseline.liveMetrics.cacheHitRatePct, 0);
  assert.equal(baseline.liveMetrics.tokens.cachedPromptTokens, 0);
  assert.equal(baseline.liveMetrics.tokens.cacheCreationTokens, 0);
  assert.equal(baseline.liveCacheControlBreakpointsTotal, 0);
  assert.equal(report.axis2.results.ablation_session_key_pin.liveCacheControlBreakpointsTotal, 28, '2 breakpoints (level 1 + level 2) x 14 requests');
  assert.ok(aligned.liveMetrics.tokens.cachedPromptTokens > 0, 'aligned anthropic arm reads from cache');
  assert.ok(aligned.liveMetrics.tokens.cacheCreationTokens > 0, 'first turn of each session creates cache entries');
  assert.ok(aligned.liveMetrics.cacheHitRatePct > 0);
  assert.match(aligned.liveMetrics.cacheHitRateDefinition, /cache_read_input_tokens/);

  for (const arm of Object.values(report.axis2.results)) {
    const m = arm.liveMetrics;
    assert.equal(m.tokens.promptTokens, 11200, `${arm.arm}: 14 requests x (200 + 600) prompt tokens`);
    assert.equal(m.tokens.completionTokens, 210, `${arm.arm}: 14 requests x 15 output tokens`);
    const expectedCost = Math.round(
      ((m.tokens.uncachedPromptTokens * 3 + m.tokens.cachedPromptTokens * 0.3
        + m.tokens.cacheCreationTokens * 3 + m.tokens.completionTokens * 15) / 1e6) * 1e8,
    ) / 1e8;
    assert.ok(Math.abs(m.costUsd - expectedCost) < 1e-6, `${arm.arm}: costUsd ${m.costUsd} vs ${expectedCost}`);
  }

  assert.equal(result.stdout.includes(LIVE_SECRET), false);
  assert.equal(result.stderr.includes(LIVE_SECRET), false);
  assert.equal(jsonText.includes(LIVE_SECRET), false);
  assert.equal(mdText.includes(LIVE_SECRET), false);
  assert.equal(report.axis2.cacheControlGating.provider, 'anthropic');
  assert.match(report.axis2.cacheControlGating.label, /zero cache hits by construction/);
  assert.equal(baseline.cacheDirectiveGating, 'no_cache_control_emitted_zero_cache_hits_by_construction');
  assert.ok(baseline.byConstructionMetrics.includes('liveMetrics.cacheHitRatePct'));
  assert.equal(aligned.cacheDirectiveGating, 'emits_cache_control_breakpoints');
  assert.match(mdText, /zero cache hits by construction/);
  assert.match(mdText, /Anthropic cache_creation tokens are billed at the input rate/);
});

test('live mode: non-standard model aliases derive cache directives from --provider', async (t) => {
  const openaiStub = await startOpenAiStub();
  const anthropicStub = await startAnthropicStub();
  const outDir = makeOutDir();
  t.after(() => {
    openaiStub.server.close();
    anthropicStub.server.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  const openaiJson = join(outDir, 'deepseek.json');
  const openaiRes = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${openaiStub.url}/v1/chat/completions`,
    '--model', 'deepseek-chat', '--allow-no-auth',
    '--json', openaiJson,
  ], { unset: ['OPENAI_API_KEY'] });
  assert.equal(openaiRes.code, 0, `deepseek-chat openai run failed: ${openaiRes.stderr}`);
  assert.ok(openaiStub.requests.some((r) => typeof r.body.prompt_cache_key === 'string'), 'deepseek-chat on --provider openai must still emit prompt_cache_key');
  const openaiReport = JSON.parse(readFileSync(openaiJson, 'utf8'));
  assert.ok(openaiReport.axis2.results.vayex_aligned.liveMetrics.cacheHitRatePct > 0);

  const anthropicJson = join(outDir, 'custom-alias.json');
  const anthropicRes = await runBenchmark([
    '--mode', 'live', '--provider', 'anthropic',
    '--endpoint', `${anthropicStub.url}/v1/messages`,
    '--model', 'custom-alias', '--allow-no-auth',
    '--json', anthropicJson,
  ], { unset: ['ANTHROPIC_API_KEY'] });
  assert.equal(anthropicRes.code, 0, `custom-alias anthropic run failed: ${anthropicRes.stderr}`);
  assert.ok(
    anthropicStub.requests.some((r) => JSON.stringify(r.body.system ?? []).includes('cache_control')),
    'custom-alias on --provider anthropic must still emit cache_control breakpoints',
  );
  const anthropicReport = JSON.parse(readFileSync(anthropicJson, 'utf8'));
  assert.equal(anthropicReport.axis2.results.ablation_session_key_pin.liveCacheControlBreakpointsTotal, 28);
  assert.ok(anthropicReport.axis2.results.vayex_aligned.liveMetrics.cacheHitRatePct > 0);
});

test('live mode fails closed when 200 response omits numeric usage fields', async (t) => {
  const emptyStub = await startStub(() => ({}));
  const outDir = makeOutDir();
  t.after(() => { emptyStub.server.close(); rmSync(outDir, { recursive: true, force: true }); });

  const openaiRes = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${emptyStub.url}/v1/chat/completions`,
    '--model', 'gpt-test-stub', '--allow-no-auth',
    '--json', join(outDir, 'empty-openai.json'),
  ], { unset: ['OPENAI_API_KEY'] });
  assert.notEqual(openaiRes.code, 0, '200 {} on openai must fail closed with non-zero exit');
  assert.match(openaiRes.stderr, /usage\.prompt_tokens/);

  const anthropicRes = await runBenchmark([
    '--mode', 'live', '--provider', 'anthropic',
    '--endpoint', `${emptyStub.url}/v1/messages`,
    '--model', 'claude-test-stub', '--allow-no-auth',
    '--json', join(outDir, 'empty-anthropic.json'),
  ], { unset: ['ANTHROPIC_API_KEY'] });
  assert.notEqual(anthropicRes.code, 0, '200 {} on anthropic must fail closed with non-zero exit');
  assert.match(anthropicRes.stderr, /usage\.input_tokens/);
});

test('live mode redacts echoed Bearer secrets in 401 errors and strips endpoint query secrets from all outputs', async (t) => {
  const querySecret = 'secret-query-val';
  const echoing401Stub = await startStub((_body, _raw, req) => ({
    __status: 401,
    payload: { error: `invalid credentials: ${req.headers.authorization ?? 'none'} for ${req.url}` },
  }));
  const okStub = await startOpenAiStub();
  const outDir = makeOutDir();
  t.after(() => {
    echoing401Stub.server.close();
    okStub.server.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  const errRes = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${echoing401Stub.url}/v1/chat/completions?api-key=${querySecret}`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_401_KEY',
  ], { env: { PRIVACY_CACHE_TEST_401_KEY: LIVE_SECRET } });
  assert.notEqual(errRes.code, 0);
  assert.equal(errRes.stdout.includes(LIVE_SECRET), false, '401 stdout must not leak Bearer secret');
  assert.equal(errRes.stderr.includes(LIVE_SECRET), false, '401 stderr must not leak Bearer secret');
  assert.equal(errRes.stdout.includes(querySecret), false, '401 stdout must not leak endpoint query secret');
  assert.equal(errRes.stderr.includes(querySecret), false, '401 stderr must not leak endpoint query secret');

  const jsonPath = join(outDir, 'sanitized.json');
  const mdPath = join(outDir, 'sanitized.md');
  const okRes = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${okStub.url}/v1/chat/completions?api-key=${querySecret}#frag`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_OK_KEY',
    '--json', jsonPath, '--md', mdPath,
  ], { env: { PRIVACY_CACHE_TEST_OK_KEY: LIVE_SECRET } });
  assert.equal(okRes.code, 0, `sanitized endpoint run failed: ${okRes.stderr}`);
  const jsonText = readFileSync(jsonPath, 'utf8');
  const mdText = readFileSync(mdPath, 'utf8');
  const report = JSON.parse(jsonText);
  assert.equal(report.environment.endpoint, `${okStub.url}/v1/chat/completions`);
  for (const [label, text] of [['stdout', okRes.stdout], ['stderr', okRes.stderr], ['json', jsonText], ['md', mdText]]) {
    assert.equal(text.includes(LIVE_SECRET), false, `${label} must not leak API key`);
    assert.equal(text.includes(querySecret), false, `${label} must not leak endpoint query secret`);
  }
});

test('live mode redacts a raw query parameter value echoed alone in a 401 error body', async (t) => {
  const querySecret = 'zzqprobevalue';
  const echoing401Stub = await startStub((_body, _raw, req) => {
    const value = new URL(req.url, 'http://stub.local').searchParams.get('api-key');
    return { __status: 401, payload: { error: { message: `invalid api key ${value}` } } };
  });
  const outDir = makeOutDir();
  t.after(() => { echoing401Stub.server.close(); rmSync(outDir, { recursive: true, force: true }); });

  const res = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${echoing401Stub.url}/v1/chat/completions?api-key=${querySecret}`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_QUERY_KEY',
  ], { env: { PRIVACY_CACHE_TEST_QUERY_KEY: LIVE_SECRET } });
  assert.notEqual(res.code, 0);
  assert.equal(res.stdout.includes(querySecret), false, '401 stdout must not leak the raw query value');
  assert.equal(res.stderr.includes(querySecret), false, '401 stderr must not leak the raw query value');
  assert.match(res.stderr, /\[REDACTED\]/);
});

test('live mode reports missing cached_tokens as null instead of a fabricated 0% cache hit rate', async (t) => {
  const makeUsageStub = (usageExtra) => startStub((body) => {
    const toolError = validateOpenAiToolMessages(body.messages);
    if (toolError) return { __status: 400, payload: { error: { message: toolError } } };
    return {
      id: 'chatcmpl-stub',
      object: 'chat.completion',
      model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content: 'stub reply' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1000, completion_tokens: 12, total_tokens: 1012, ...usageExtra },
    };
  });
  const noDetailsStub = await makeUsageStub({});
  const hitTokensStub = await makeUsageStub({ prompt_cache_hit_tokens: 250 });
  const outDir = makeOutDir();
  t.after(() => {
    noDetailsStub.server.close();
    hitTokensStub.server.close();
    rmSync(outDir, { recursive: true, force: true });
  });

  const jsonPath = join(outDir, 'no-details.json');
  const mdPath = join(outDir, 'no-details.md');
  const res = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${noDetailsStub.url}/v1/chat/completions`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_NODETAILS_KEY',
    '--pricing', '1,0.25,2',
    '--json', jsonPath, '--md', mdPath,
  ], { env: { PRIVACY_CACHE_TEST_NODETAILS_KEY: LIVE_SECRET } });
  assert.equal(res.code, 0, `benchmark failed: ${res.stderr}`);
  const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const mdText = readFileSync(mdPath, 'utf8');
  assert.equal(Object.keys(report.axis2.results).length, 6);
  for (const arm of Object.values(report.axis2.results)) {
    assert.equal(arm.liveMetrics.tokens.promptTokens, 14000);
    assert.equal(arm.liveMetrics.tokens.cachedPromptTokens, null, `${arm.arm}: unreported cached tokens must stay null`);
    assert.equal(arm.liveMetrics.cacheHitRatePct, null, `${arm.arm}: unreported cache hits must not fabricate 0%`);
    assert.equal(arm.liveMetrics.costUsd, null, `${arm.arm}: cost is unknown when cached tokens are unreported`);
  }
  assert.equal(mdText.includes('cache-hit 0%'), false, 'Markdown must not claim a 0% cache hit rate');
  assert.match(mdText, /cache hit rate \(%\) \| n\/a/);
  assert.match(mdText, /prompt \/ cached \/ completion tokens \| 14000 \/ n\/a/);

  const fallbackJson = join(outDir, 'hit-tokens.json');
  const fallbackRes = await runBenchmark([
    '--mode', 'live', '--provider', 'openai',
    '--endpoint', `${hitTokensStub.url}/v1/chat/completions`,
    '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_HITTOKENS_KEY',
    '--json', fallbackJson,
  ], { env: { PRIVACY_CACHE_TEST_HITTOKENS_KEY: LIVE_SECRET } });
  assert.equal(fallbackRes.code, 0, `benchmark failed: ${fallbackRes.stderr}`);
  const fallbackReport = JSON.parse(readFileSync(fallbackJson, 'utf8'));
  const aligned = fallbackReport.axis2.results.vayex_aligned.liveMetrics;
  assert.equal(aligned.tokens.cachedPromptTokens, 3500, 'prompt_cache_hit_tokens is the fallback source');
  assert.equal(aligned.cacheHitRatePct, 25);
});

test('live mode fails closed on missing endpoint/model or unset key env, and supports --allow-no-auth for loopback', async (t) => {
  const stub = await startOpenAiStub();
  const outDir = makeOutDir();
  t.after(() => { stub.server.close(); rmSync(outDir, { recursive: true, force: true }); });
  const endpoint = `${stub.url}/v1/chat/completions`;

  const missingEndpoint = await runBenchmark(['--mode', 'live', '--model', 'gpt-test-stub', '--allow-no-auth'], { unset: ['OPENAI_API_KEY'] });
  assert.notEqual(missingEndpoint.code, 0);
  assert.match(missingEndpoint.stderr, /--endpoint/);

  const missingModel = await runBenchmark(['--mode', 'live', '--endpoint', endpoint, '--allow-no-auth'], { unset: ['OPENAI_API_KEY'] });
  assert.notEqual(missingModel.code, 0);
  assert.match(missingModel.stderr, /--model/);

  const missingKey = await runBenchmark([
    '--mode', 'live', '--endpoint', endpoint, '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_UNSET_KEY',
    '--json', join(outDir, 'missing.json'),
  ], { unset: ['PRIVACY_CACHE_TEST_UNSET_KEY'] });
  assert.notEqual(missingKey.code, 0);
  assert.match(missingKey.stderr, /PRIVACY_CACHE_TEST_UNSET_KEY is unset/);
  assert.equal(stub.requests.length, 0, 'fail-closed run must not reach the provider');
  assert.throws(() => readFileSync(join(outDir, 'missing.json'), 'utf8'));

  const noAuth = await runBenchmark([
    '--mode', 'live', '--provider', 'openai', '--endpoint', endpoint, '--model', 'gpt-test-stub',
    '--api-key-env', 'PRIVACY_CACHE_TEST_UNSET_KEY', '--allow-no-auth',
    '--json', join(outDir, 'noauth.json'), '--md', join(outDir, 'noauth.md'),
  ], { unset: ['PRIVACY_CACHE_TEST_UNSET_KEY'] });
  assert.equal(noAuth.code, 0, `allow-no-auth run failed: ${noAuth.stderr}`);
  assert.equal(stub.requests.length, 84);
  assert.ok(stub.requests.every((request) => request.headers.authorization === undefined));
  const noAuthReport = JSON.parse(readFileSync(join(outDir, 'noauth.json'), 'utf8'));
  assert.equal(noAuthReport.environment.authMode, 'no_auth_allow_no_auth');
  assert.equal(noAuthReport.axis2.results.unaligned_per_turn_mask.liveMetrics.costUsd, null);
});

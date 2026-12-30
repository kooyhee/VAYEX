// Privacy-Cache-Routing ablation benchmark.
//
// Default `--mode local` is a local module replay, not a remote LLM run: every
// figure is measured by executing the repository's own modules on this host
// (screenOutbound, maskString/restoreString, the session vault, prompt-cache,
// session-pin, the tool spill store). No provider call is made, no token or cost
// number is estimated, and the SLM state is whatever `probeSlm()` reports here.
//
// `--mode live` sends the Axis 2 arm requests over HTTP to a real provider
// endpoint and measures provider cache usage, TTFT, latency, wire bytes and
// cost from the HTTP responses. It fails closed without --endpoint/--model or
// the referenced API key env var (unless --allow-no-auth is passed).
//
// Usage: node scripts/benchmark-privacy-cache.mjs [--mode local|live] [--json out.json] [--md out.md]
//        live flags: [--endpoint url] [--model id] [--provider openai|anthropic]
//                    [--api-key-env ENV_VAR] [--timeout-ms ms]
//                    [--pricing input,cached,output] [--allow-no-auth]

import vm from 'node:vm';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { screenOutbound, redactForLog, PRIVACY_CODES } from '../app/privacy/gate.mjs';
import { maskString, restoreString } from '../app/privacy/mask.mjs';
import { createVault, releaseVault, resetVaults } from '../app/privacy/vault.mjs';
import { probeSlm } from '../app/privacy/slm.mjs';
import {
  classifyPrefix, prefixDigest, prefixDrift, cacheDirectives, promptCacheKeyAccepted, canonicalizeTools,
} from '../gateway/lib/prompt-cache.mjs';
import { createPinStore, segmentKey } from '../gateway/lib/session-pin.mjs';
import { createSpillStore, SPILL_THRESHOLD_BYTES } from '../app/omp/tool-spill.mjs';

const ROUTE = 'openrouter-zdr';
const AXIS3_REPEATS = 12;
const AXIS3_WARMUP_PASSES = 2;

// Fake credentials are assembled at runtime so secret scanners do not flag this
// source; the assembled strings still exercise the detectors.
const FAKE_PROVIDER_KEY = ['sk', 'proj', 'abcdefghijklmnopqrstuvwx123456'].join('-');
const FAKE_PEM = ['-----BEGIN ' + 'RSA PRIVATE KEY-----', 'MIIEowIBAAK' + 'CAQEA0', '-----END ' + 'RSA PRIVATE KEY-----'].join('\n');
const FAKE_PASSWORD = 'complexPassw' + '0rdToken!234';

// ── statistics helpers ───────────────────────────────────────────────────────
function percentile(sorted, fraction) {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[index];
}
function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}
function round(value, digits = 3) {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
function pct(part, total) {
  if (!total) return 0;
  return round((part / total) * 100, 2);
}
function failClosed(message) {
  const error = new Error(message);
  error.failClosed = true;
  return error;
}

// ── Axis 1: compile-safe pseudonymization ────────────────────────────────────
// Every snippet is valid JavaScript before masking (`new vm.Script` in sloppy
// mode). `bracket_mask` is the same detection + vault allocation as `maskString`
// with every code-form placeholder rendered as the prose form `[CAT_N]`; the
// compile-safe arm keeps maskString's per-span form choice (`__PII_CAT_N__` in
// unquoted code positions, e.g. a Hangul identifier followed by its honorific).
const JS_SNIPPETS = [
  {
    id: 'js-identifier-name',
    code: 'const greeting = 김민수님;\nfunction greet() {\n  return `${greeting} 안녕하세요`;\n}\nconsole.log(greet());\n',
  },
  {
    id: 'js-member-name',
    code: 'const contact = person.김민수님;\nconsole.log(contact);\n',
  },
  {
    id: 'js-class-field',
    code: 'class ContactCard {\n  constructor() {\n    this.owner = 박지민님;\n    this.phone = "010-5555-7777";\n  }\n}\nconsole.log(new ContactCard().owner);\n',
  },
  {
    id: 'js-refund-flow',
    code: 'function refund(order) {\n  const card = "4532-0151-1283-0366";\n  const phone = "010-1234-5678";\n  const email = "dev@example.co.kr";\n  return { order, card, phone, email };\n}\nconsole.log(refund(1).card);\n',
  },
  {
    id: 'js-secret-config',
    code: `const config = {\n  apiKey: "${FAKE_PROVIDER_KEY}",\n  dbPassword: "${FAKE_PASSWORD}",\n};\nconsole.log(Object.keys(config));\n`,
  },
  {
    id: 'js-rrn-record',
    code: 'function record() {\n  const rrn = "900101-1234568";\n  const account = "123-456789-0123";\n  return { rrn, account };\n}\nconsole.log(record().rrn);\n',
  },
  {
    id: 'js-numeric-call',
    code: 'const total = 010-1234-5678;\nconsole.log(total);\n',
  },
];

function parseJs(text) {
  try {
    new vm.Script(text);
    return { ok: true, error: null };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function runAxis1() {
  const variants = ['unmasked', 'bracket_mask', 'compile_safe_pseudonym'];
  const rows = [];
  for (const snippet of JS_SNIPPETS) {
    const vault = createVault(`axis1:${snippet.id}`);
    const masked = maskString(snippet.code, vault, { kind: 'code', hint: 'code' });
    const rawValues = [...new Set(vault.entries().map((entry) => entry.value))];
    const bracketText = masked.text.replace(/__PII_([A-Z]+)_(\d+)__/g, '[$1_$2]');
    const rendered = {
      unmasked: snippet.code,
      bracket_mask: bracketText,
      compile_safe_pseudonym: masked.text,
    };
    for (const variant of variants) {
      const text = rendered[variant];
      const syntax = parseJs(text);
      const rawLeak = rawValues.some((value) => text.includes(value));
      const roundTripExact = variant === 'unmasked' ? null : restoreString(text, vault) === snippet.code;
      rows.push({
        snippet: snippet.id,
        variant,
        rawValues: rawValues.length,
        rawLeak,
        syntaxOk: syntax.ok,
        syntaxError: syntax.error,
        roundTripExact,
        codeFormPlaceholders: (masked.text.match(/__PII_[A-Z]+_\d+__/g) ?? []).length,
        proseFormPlaceholders: (masked.text.match(/\[[A-Z]{3,8}_\d+\]/g) ?? []).length,
      });
    }
  }
  const summary = {};
  for (const variant of variants) {
    const subset = rows.filter((row) => row.variant === variant);
    const total = subset.length;
    const leaks = subset.filter((row) => row.rawLeak).length;
    const syntaxOk = subset.filter((row) => row.syntaxOk).length;
    const roundTripped = subset.filter((row) => row.roundTripExact === true);
    const roundTripChecked = subset.filter((row) => row.roundTripExact !== null);
    summary[variant] = {
      snippets: total,
      rawLeakEvents: leaks,
      rawLeakRatePct: pct(leaks, total),
      jsSyntaxValid: syntaxOk,
      jsSyntaxValidRatePct: pct(syntaxOk, total),
      syntaxFailures: subset.filter((row) => !row.syntaxOk).map((row) => `${row.snippet}: ${row.syntaxError}`),
      roundTripChecked: roundTripChecked.length,
      roundTripExact: roundTripped.length,
      roundTripExactRatePct: roundTripChecked.length ? pct(roundTripped.length, roundTripChecked.length) : null,
      codeFormPlaceholders: subset.reduce((sum, row) => sum + row.codeFormPlaceholders, 0),
    };
  }
  return { definition: 'maskString + restoreString on JS code snippets; bracket_mask = same vault allocation with every placeholder rendered as [CAT_N]; compile_safe_pseudonym = maskString form choice (__PII_CAT_N__ in code position); syntax = new vm.Script(code)', rows, summary };
}

// ── Axis 2: cache & spill preservation ───────────────────────────────────────
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file from the workspace',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_tests',
      description: 'Run the project test suite',
      parameters: {
        type: 'object',
        properties: { pattern: { type: 'string' }, timeout_ms: { type: 'integer' } },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Apply a unified diff to a file',
      parameters: {
        type: 'object',
        properties: { file: { type: 'string' }, diff: { type: 'string' } },
        required: ['file', 'diff'],
      },
    },
  },
];
const ALIGNED_TOOLS = canonicalizeTools(TOOLS);

function rotateTools(turnIndex) {
  const shift = turnIndex % TOOLS.length;
  return [...TOOLS.slice(shift), ...TOOLS.slice(0, shift)];
}

function bigToolOutput(kind, seed) {
  const lines = [`$ ${kind} --suite=${seed}`, `running ${kind} (workspace: payment-refund-service)`];
  for (let index = 0; index < 420; index += 1) {
    lines.push(`PASS test/${kind}/case_${String(index).padStart(3, '0')}.test.js  (${((index * 37 + seed * 11) % 97) + 3} ms) ok=1 retries=0 seed=${seed}`);
  }
  lines.push(`fixture contact on failure: 010-9876-5432`);
  lines.push(`${kind}: 420 passed, 0 failed, 0 skipped`);
  return lines.join('\n');
}

const SESSIONS = [
  {
    id: 'js-refund-module',
    model: { id: 'gpt-5-codex', supportsPromptCacheKey: true },
    staticSystem: 'You are a coding assistant inside the VAYEX workspace. Answer with diffs and short explanations.',
    projectContext: 'Project: payment-refund-service (Node 22, ESM)\nOwner contact: ops-team@example.co.kr\nSupport line: 010-1234-5678\nPolicy: never print raw customer identifiers.',
    turns: [
      {
        user: 'Review this JavaScript snippet for the refund flow:\nfunction refund(order) {\n  const card = "4532-0151-1283-0366";\n  const phone = "010-1234-5678";\n  return { order, card, phone };\n}\nExplain the risk.',
        assistant: 'The snippet embeds card and phone literals; move them to the vault.',
        tool: null,
      },
      {
        user: 'Add the record mapper:\nconst rec = { email: "customer@example.co.kr", owner: "박지민님" };\nconsole.log(rec.email);',
        assistant: 'Mapper looks fine; keep the pseudonyms intact.',
        tool: null,
      },
      {
        user: 'Run the JS unit test suite and summarize failures.',
        assistant: 'Running tests now.',
        tool: { tool: 'run_tests', text: bigToolOutput('js-unit', 1) },
      },
      {
        user: '오늘 회의에 이준호 참석 예정입니다. 변경 요약을 한국어로 정리해 주세요.',
        assistant: null,
        tool: null,
      },
    ],
  },
  {
    id: 'python-etl-pipeline',
    model: { id: 'gpt-5-codex', supportsPromptCacheKey: true },
    staticSystem: 'You are a coding assistant inside the VAYEX workspace. Answer with diffs and short explanations.',
    projectContext: 'Project: etl-pipeline (Python 3.12)\nData steward: analyst@example.co.kr\nEscalation phone: 010-9876-5432\nPolicy: never print raw customer identifiers.',
    turns: [
      {
        user: 'Check this Python loader:\ndef load(rows):\n    phone = "010-5555-7777"\n    email = "user@example.co.kr"\n    return {"phone": phone, "email": email}',
        assistant: 'The loader embeds a phone and an email literal.',
        tool: null,
      },
      {
        user: 'Run pytest on the ETL suite and report the tail.',
        assistant: 'Running pytest now.',
        tool: { tool: 'run_tests', text: bigToolOutput('pytest', 2) },
      },
      {
        user: 'Reconcile the resident-number column:\nrrn = "900101-1234568"\naccount = "123-456789-0123"',
        assistant: 'Both columns are personal identifiers.',
        tool: null,
      },
      {
        user: '신청자 성명: 박지민 등록 완료. 요약 부탁합니다.',
        assistant: null,
        tool: null,
      },
    ],
  },
  {
    id: 'js-web-console',
    model: { id: 'gpt-5-codex', supportsPromptCacheKey: true },
    staticSystem: 'You are a coding assistant inside the VAYEX workspace. Answer with diffs and short explanations.',
    projectContext: 'Project: web-console (React 19)\nOn-call: oncall@example.co.kr\nHotline: 010-2222-3333\nPolicy: never print raw customer identifiers.',
    turns: [
      {
        user: 'const greeting = 김민수님;\nconsole.log(`${greeting} 로그인 완료`);',
        assistant: 'A Hangul identifier is used as a person label.',
        tool: null,
      },
      {
        user: 'const badge = { card: "4532-0151-1283-0366", email: "dev@example.co.kr" };',
        assistant: 'Badge holds raw card and email values.',
        tool: null,
      },
      {
        user: 'Run the web build test suite.',
        assistant: 'Running the web suite now.',
        tool: { tool: 'run_tests', text: bigToolOutput('web-unit', 3) },
      },
    ],
  },
  {
    id: 'python-api-client',
    model: { id: 'gpt-5-codex', supportsPromptCacheKey: true },
    staticSystem: 'You are a coding assistant inside the VAYEX workspace. Answer with diffs and short explanations.',
    projectContext: 'Project: api-client (Python 3.12)\nMaintainer: maintainer@example.co.kr\nEmergency contact: 010-4444-5555\nSample customer RRN: 900101-1234568',
    turns: [
      {
        user: 'Inspect the Python client:\ndef send(phone):\n    return {"to": "+82-10-5555-7777", "from": "maintainer@example.co.kr"}',
        assistant: 'The payload carries a phone and an email.',
        tool: null,
      },
      {
        user: 'Run the client integration suite and show the summary.',
        assistant: 'Running the suite now.',
        tool: { tool: 'run_tests', text: bigToolOutput('py-int', 4) },
      },
      {
        user: '연락처 010-1234-5678 로 결과를 보내줘.',
        assistant: null,
        tool: null,
      },
    ],
  },
];

const AXIS2_ARMS = [
  { id: 'unaligned_per_turn_mask', sessionKeyPin: false, canonicalTools: false, stableContext: false, spill: false, role: 'baseline (all four factors off)' },
  { id: 'ablation_session_key_pin', sessionKeyPin: true, canonicalTools: false, stableContext: false, spill: false, role: 'baseline + session-scoped vault/sessionId, session-pin and prompt_cache_key' },
  { id: 'ablation_tool_ordering', sessionKeyPin: false, canonicalTools: true, stableContext: false, spill: false, role: 'baseline + canonicalizeTools (no per-turn rotation)' },
  { id: 'ablation_no_volatile_line', sessionKeyPin: false, canonicalTools: false, stableContext: true, spill: false, role: 'baseline without the injected per-turn [caller-activity] line in level-2 context' },
  { id: 'ablation_spill', sessionKeyPin: false, canonicalTools: false, stableContext: false, spill: true, role: 'baseline + product bounded-tool-result spill replacement' },
  { id: 'vayex_aligned', sessionKeyPin: true, canonicalTools: true, stableContext: true, spill: true, role: 'all four factors on (combined, not one-at-a-time)' },
];

function toolCallId(session, turnIndex, tool) {
  return `call_${session.id}_t${turnIndex + 1}_${tool.tool}`;
}

function liveArmIsolationTag(arm) {
  return `[benchmark-arm-isolation:${arm.id}]`;
}

function buildTurnBody(session, arm, turnIndex, spillNotices, options = {}) {
  const turn = session.turns[turnIndex];
  const armIsolationTag = options.armIsolationTag ?? null;
  const toolContent = (owner, turnNo, tool) => {
    if (!tool) return null;
    if (!arm.spill) return tool.text;
    return spillNotices.get(`${owner}:${turnNo}:${tool.tool}`) ?? tool.text;
  };
  const context = arm.stableContext
    ? session.projectContext
    : `[caller-activity] turn ${turnIndex + 1}: re-masked with a fresh vault\n${session.projectContext}`;
  const staticSystem = armIsolationTag
    ? `${session.staticSystem}\n${armIsolationTag}`
    : session.staticSystem;
  const messages = [
    { role: 'system', content: staticSystem },
    { role: 'system', content: context },
  ];
  // OpenAI requires every role:"tool" message to answer a tool_call_id declared by
  // the preceding assistant tool_calls entry; emit the call/result pair for both
  // completed turns and the current turn's tool result.
  for (let index = 0; index < turnIndex; index += 1) {
    const previous = session.turns[index];
    messages.push({ role: 'user', content: previous.user });
    if (previous.tool) {
      const id = toolCallId(session, index, previous.tool);
      messages.push({
        role: 'assistant',
        content: previous.assistant ?? 'Done.',
        tool_calls: [{ id, type: 'function', function: { name: previous.tool.tool, arguments: '{}' } }],
      });
      messages.push({
        role: 'tool',
        tool_call_id: id,
        name: previous.tool.tool,
        content: toolContent(session.id, index + 1, previous.tool),
      });
    } else {
      messages.push({ role: 'assistant', content: previous.assistant ?? 'Done.' });
    }
  }
  messages.push({ role: 'user', content: turn.user });
  if (turn.tool) {
    const id = toolCallId(session, turnIndex, turn.tool);
    messages.push({
      role: 'assistant',
      content: turn.assistant ?? 'Running the tool now.',
      tool_calls: [{ id, type: 'function', function: { name: turn.tool.tool, arguments: '{}' } }],
    });
    messages.push({
      role: 'tool',
      tool_call_id: id,
      name: turn.tool.tool,
      content: toolContent(session.id, turnIndex + 1, turn.tool),
    });
  }
  return {
    model: session.model.id,
    messages,
    tools: arm.canonicalTools ? ALIGNED_TOOLS : rotateTools(turnIndex),
  };
}

function prefixText(body) {
  const classification = classifyPrefix(body);
  const leading = classification.stats.staticMessages + classification.stats.semiStaticMessages;
  const prefixMessages = (body.messages ?? []).slice(0, leading);
  return JSON.stringify({ messages: prefixMessages, tools: body.tools ?? null });
}

function commonPrefixBytes(a, b) {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a.charCodeAt(index) === b.charCodeAt(index)) index += 1;
  return Buffer.byteLength(a.slice(0, index), 'utf8');
}

async function loadRealSpillPath(spillRoot) {
  process.env.AI_TOOL_SPILL_DIR = spillRoot;
  try {
    const module = await import('../app/omp/bounded-tool-result.js');
    const handlers = {};
    let recoveryToolRegistered = false;
    const pi = {
      on(tag, handler) { handlers[tag] = handler; },
      registerTool(tool) { if (tool?.name === 'tool_output_recover') recoveryToolRegistered = true; },
    };
    if (typeof module.default !== 'function') {
      return { available: false, reason: 'app/omp/bounded-tool-result.js has no default extension factory', notices: new Map(), artifacts: [] };
    }
    module.default(pi);
    if (typeof handlers.tool_result !== 'function') {
      return { available: false, reason: 'extension did not register a tool_result handler', notices: new Map(), artifacts: [] };
    }
    return {
      available: true,
      reason: null,
      handler: handlers.tool_result,
      compactToolOutput: module.compactToolOutput,
      recoveryToolRegistered,
      ceilingBytes: Number(process.env.OMP_TOOL_RESULT_CEILING ?? 20 * 1024),
      notices: new Map(),
      artifacts: [],
    };
  } catch (error) {
    return { available: false, reason: `import/call failed: ${error instanceof Error ? error.message : String(error)}`, notices: new Map(), artifacts: [] };
  }
}

async function prepareSpills(spillPath, spillRoot) {
  const notices = new Map();
  const artifacts = [];
  if (!spillPath.available) return { available: false, reason: spillPath.reason, notices, artifacts };
  const verifier = createSpillStore({ root: spillRoot });
  for (const session of SESSIONS) {
    for (let index = 0; index < session.turns.length; index += 1) {
      const turn = session.turns[index];
      if (!turn.tool) continue;
      const bytes = Buffer.byteLength(turn.tool.text, 'utf8');
      if (bytes <= SPILL_THRESHOLD_BYTES) continue;
      const event = { toolName: turn.tool.tool, content: [{ type: 'text', text: turn.tool.text }], details: {} };
      const result = await spillPath.handler(event, { sessionManager: { getArtifactsDir: () => spillRoot } });
      const replaced = result?.content?.find((block) => block?.type === 'text')?.text;
      const notice = typeof replaced === 'string' ? replaced : turn.tool.text;
      notices.set(`${session.id}:${index + 1}:${turn.tool.tool}`, notice);
      const handleMatch = notice.match(/spill:\/\/[^\s]+/);
      let lossless = null;
      let storedBytes = null;
      if (handleMatch) {
        const recovered = verifier.recover(handleMatch[0]);
        const expected = redactForLog(spillPath.compactToolOutput(turn.tool.text));
        storedBytes = recovered.bytes;
        lossless = recovered.text === expected;
      }
      artifacts.push({
        session: session.id,
        turn: index + 1,
        tool: turn.tool.tool,
        handle: handleMatch ? handleMatch[0] : null,
        originalBytes: bytes,
        replacementBytes: Buffer.byteLength(notice, 'utf8'),
        storedBytes,
        lossless,
      });
    }
  }
  return { available: true, reason: null, notices, artifacts };
}

async function runSessionArm(session, arm, spillNotices) {
  const entry = {
    upstream: { baseUrl: 'https://api.openai.com/v1' },
    model: { id: session.model.id, supportsPromptCacheKey: session.model.supportsPromptCacheKey },
  };
  const pins = createPinStore({ emit: () => {} });
  const pinKey = arm.sessionKeyPin ? segmentKey({ session: session.id, route: 'openai', capability: 'chat' }) : null;
  const turnRows = [];
  let previousDigest = null;
  let previousPrefix = null;
  for (let index = 0; index < session.turns.length; index += 1) {
    const body = buildTurnBody(session, arm, index, spillNotices);
    const sessionId = arm.sessionKeyPin ? session.id : `${session.id}:turn-${index + 1}`;
    const started = performance.now();
    const outcome = await screenOutbound({ body, sessionId, route: ROUTE, purpose: 'chat', ambiguousMode: 'block' });
    const latencyMs = performance.now() - started;
    if (outcome.action !== 'sent') {
      throw new Error(`benchmark setup error: ${session.id} turn ${index + 1} blocked (${outcome.code}/${outcome.reason})`);
    }
    const maskedBody = outcome.body;
    const digest = prefixDigest(maskedBody);
    const drift = previousDigest ? prefixDrift(previousDigest, digest) : null;
    const prefix = prefixText(maskedBody);
    const stablePrefixBytes = previousPrefix === null ? null : commonPrefixBytes(previousPrefix, prefix);

    let sessionKey = null;
    let pinStable = null;
    if (arm.sessionKeyPin) {
      const existing = pins.get(pinKey);
      if (!existing || existing.stale || existing.model !== entry.model.id || existing.reasoning !== 'high') {
        pins.pin({ key: pinKey, session: session.id, model: entry.model.id, reasoning: 'high', capability: 'chat', reason: existing ? 'pin:stale_repin' : 'pin:first_turn' });
      } else {
        pins.noteActivity(pinKey);
      }
      const record = pins.get(pinKey);
      pinStable = Boolean(record && !record.stale && record.model === entry.model.id && record.reasoning === 'high');
      sessionKey = pinKey;
    }
    const directive = cacheDirectives({ body: maskedBody, entry, sessionKey, providerCache: true });
    const finalBody = { ...maskedBody, ...directive.fields };
    const accepted = Boolean(directive.applied && typeof directive.fields.prompt_cache_key === 'string'
      && promptCacheKeyAccepted({ body: finalBody, entry }).accepted);
    const toolMessages = (finalBody.messages ?? []).filter((message) => message.role === 'tool');
    const toolBytes = toolMessages.reduce((sum, message) => sum + Buffer.byteLength(String(message.content ?? ''), 'utf8'), 0);

    turnRows.push({
      session: session.id,
      turn: index + 1,
      action: outcome.action,
      latencyMs: round(latencyMs, 3),
      prefixDigest: digest,
      drift,
      prefixBytes: Buffer.byteLength(prefix, 'utf8'),
      stablePrefixBytes,
      promptCacheKey: directive.fields.prompt_cache_key ?? null,
      promptCacheKeyAccepted: accepted,
      pinStable,
      toolMessages: toolMessages.length,
      toolOutputBytes: toolBytes,
      requestBytes: Buffer.byteLength(JSON.stringify(finalBody), 'utf8'),
    });
    previousDigest = digest;
    previousPrefix = prefix;
  }
  return turnRows;
}

function summarizeAxis2(arm, rows, spillState) {
  const turnPairs = rows.filter((row) => row.drift !== null);
  const prefixChanged = turnPairs.filter((row) => row.drift.prefix_changed).length;
  const level1Changed = turnPairs.filter((row) => row.drift.level1_changed).length;
  const level2Changed = turnPairs.filter((row) => row.drift.level2_changed).length;
  const driftFree = turnPairs.filter((row) => !row.drift.prefix_changed && !row.drift.level1_changed && !row.drift.level2_changed).length;
  const accepted = rows.filter((row) => row.promptCacheKeyAccepted).length;
  const stableKeyTurns = rows.filter((row) => row.promptCacheKey !== null && row.promptCacheKeyAccepted).length;
  const pinStable = rows.filter((row) => row.pinStable === true).length;
  const stablePrefix = rows.map((row) => row.stablePrefixBytes).filter((value) => value !== null);
  const turnPairRows = rows.filter((row) => row.stablePrefixBytes !== null);
  const stablePrefixSum = turnPairRows.reduce((sum, row) => sum + row.stablePrefixBytes, 0);
  const pairPrefixSum = turnPairRows.reduce((sum, row) => sum + row.prefixBytes, 0);
  const prefixBytes = rows.map((row) => row.prefixBytes);
  const toolBytes = rows.reduce((sum, row) => sum + row.toolOutputBytes, 0);
  const requestBytes = rows.reduce((sum, row) => sum + row.requestBytes, 0);
  const spillArtifacts = spillState.available ? spillState.artifacts.filter((artifact) => artifact.handle) : [];
  const byConstructionMetrics = [];
  if (arm.sessionKeyPin) byConstructionMetrics.push('promptCacheKeyAcceptedRatePct', 'pinStableRatePct');
  if (!arm.canonicalTools) byConstructionMetrics.push('prefixDriftEvents.level1Changed');
  if (!arm.stableContext) byConstructionMetrics.push('prefixDriftEvents.level2Changed');
  return {
    arm: arm.id,
    factors: { sessionKeyPin: arm.sessionKeyPin, canonicalTools: arm.canonicalTools, stableContext: arm.stableContext, spill: arm.spill },
    role: arm.role,
    byConstructionMetrics,
    requests: rows.length,
    promptCacheKeyAcceptedRatePct: pct(accepted, rows.length),
    promptCacheKeyPresentTurns: stableKeyTurns,
    prefixDriftEvents: {
      turnPairs: turnPairs.length,
      prefixChanged,
      level1Changed,
      level2Changed,
      driftFreePairs: driftFree,
    },
    cacheStablePrefixBytesMean: round(mean(stablePrefix), 1),
    prefixBytesMean: round(mean(prefixBytes), 1),
    cacheStablePrefixSharePct: pct(stablePrefixSum, pairPrefixSum),
    pinStableRatePct: pct(pinStable, rows.length),
    toolOutputWireBytesTotal: toolBytes,
    toolOutputWireBytesMean: round(mean(rows.map((row) => row.toolOutputBytes)), 1),
    requestWireBytesMean: round(mean(rows.map((row) => row.requestBytes)), 1),
    spillArtifactsWritten: arm.spill && spillState.available ? spillArtifacts.length : 0,
    spillLosslessRecovery: arm.spill && spillState.available && spillArtifacts.length > 0 ? spillArtifacts.every((artifact) => artifact.lossless === true) : null,
  };
}

function buildByConstructionOutcomes(results) {
  const armsWith = (predicate) => Object.values(results).filter(predicate).map((row) => row.arm);
  const pick = (arms, path) => Object.fromEntries(arms.map((id) => [id, path.split('.').reduce((value, key) => value?.[key], results[id])]));
  const keyWithout = armsWith((row) => !row.factors.sessionKeyPin);
  const keyWith = armsWith((row) => row.factors.sessionKeyPin);
  const rotatedTools = armsWith((row) => !row.factors.canonicalTools);
  const volatileContext = armsWith((row) => !row.factors.stableContext);
  return [
    {
      metric: 'promptCacheKeyAcceptedRatePct',
      label: 'by_construction',
      headline: false,
      arms: keyWith,
      values: pick(keyWith, 'promptCacheKeyAcceptedRatePct'),
      reason: 'a sessionKey is supplied only in these arms, and cacheDirectives emits prompt_cache_key iff sessionKey is present on a model declaring support, so 100% here is the directive logic, not provider acceptance',
    },
    {
      metric: 'promptCacheKeyAcceptedRatePct',
      label: 'by_construction',
      headline: false,
      arms: keyWithout,
      values: pick(keyWithout, 'promptCacheKeyAcceptedRatePct'),
      reason: 'no sessionKey is passed in these arms, so no prompt_cache_key is produced; the 0% side is the absence of an input, not a provider rejection',
    },
    {
      metric: 'pinStableRatePct',
      label: 'by_construction',
      headline: false,
      arms: keyWith,
      values: pick(keyWith, 'pinStableRatePct'),
      reason: 'the pin store is created fresh per arm and never reaches its 5-minute TTL inside the run, so a pin that is set stays stable by construction',
    },
    {
      metric: 'pinStableRatePct',
      label: 'by_construction',
      headline: false,
      arms: keyWithout,
      values: pick(keyWithout, 'pinStableRatePct'),
      reason: 'these arms never call pins.pin(), so pinStable is null on every turn and the rate is 0% by construction',
    },
    {
      metric: 'prefixDriftEvents.level1Changed',
      label: 'by_construction',
      headline: false,
      arms: rotatedTools,
      values: pick(rotatedTools, 'prefixDriftEvents.level1Changed'),
      reason: 'rotateTools(turnIndex) changes the tool array each turn and the level-1 digest includes tools, so the level-1 change count follows from the harness input',
    },
    {
      metric: 'prefixDriftEvents.level2Changed',
      label: 'by_construction',
      headline: false,
      arms: volatileContext,
      values: pick(volatileContext, 'prefixDriftEvents.level2Changed'),
      reason: 'the injected [caller-activity] line carries the turn number and sits in level-2 context, so the level-2 change count follows from the harness input',
    },
    {
      metric: 'prefixDriftEvents (all zero)',
      label: 'by_construction',
      headline: false,
      arms: ['vayex_aligned'],
      values: pick(['vayex_aligned'], 'prefixDriftEvents'),
      reason: 'with canonical tools and no volatile line there is no harness input that could change level 1 or level 2 between turns; zero drift is a local digest identity, not a measured provider cache hit rate',
    },
  ];
}

async function runAxis2(spillRoot) {
  const spillPath = await loadRealSpillPath(spillRoot);
  const spillState = await prepareSpills(spillPath, spillRoot);
  const results = {};
  const rowsByArm = {};
  for (const arm of AXIS2_ARMS) {
    resetVaults();
    const rows = [];
    for (const session of SESSIONS) {
      rows.push(...await runSessionArm(session, arm, spillState.notices));
      releaseVault(session.id);
    }
    resetVaults();
    rowsByArm[arm.id] = rows;
    results[arm.id] = summarizeAxis2(arm, rows, spillState);
  }
  const baselineBytes = results.unaligned_per_turn_mask.toolOutputWireBytesTotal;
  const spillArmBytes = results.ablation_spill.toolOutputWireBytesTotal;
  const reductionBytes = baselineBytes - spillArmBytes;
  const realSpillPath = {
    module: 'app/omp/bounded-tool-result.js',
    spillStoreModule: 'app/omp/tool-spill.mjs',
    available: spillPath.available,
    reason: spillPath.reason,
    ceilingBytes: spillPath.available ? spillPath.ceilingBytes : null,
    recoveryToolRegistered: spillPath.available ? spillPath.recoveryToolRegistered : false,
    replacementTextSource: spillPath.available ? 'product notice from bounded-tool-result.js tool_result handler' : null,
    losslessRecovery: spillState.available && spillState.artifacts.length > 0
      ? spillState.artifacts.every((artifact) => artifact.lossless === true)
      : null,
  };
  const toolOutputReduction = spillState.available
    ? {
      available: true,
      baselineArm: 'unaligned_per_turn_mask',
      arm: 'ablation_spill',
      baselineToolOutputWireBytesTotal: baselineBytes,
      spillArmToolOutputWireBytesTotal: spillArmBytes,
      reductionBytes,
      reductionPct: pct(reductionBytes, baselineBytes),
      basis: 'measured: the product extension app/omp/bounded-tool-result.js bounded each >20 KB tool result using its own notice (spilled via app/omp/tool-spill.mjs); this is not a harness-built truncation',
    }
    : {
      available: false,
      reason: `product spill path could not run standalone: ${spillState.reason}`,
      reductionBytes: null,
      reductionPct: null,
    };
  const headlineResults = spillState.available
    ? [{
      claim: 'The product tool-result bounding/spill path reduces tool-output wire bytes versus full inline tool output on the synthetic corpus',
      headline: true,
      label: 'measured',
      ...toolOutputReduction,
      caveats: [
        'local module replay of synthetic ~28 KB tool outputs; no provider token count, cost or TTFT is measured',
        'the product notice embeds a local spill path and handle whose length affects wire bytes',
        'only the output/redaction/spill/bounding path is exercised; the surrounding OMP runtime is stubbed to invoke the extension handler directly',
      ],
    }]
    : [];
  return {
    definition: 'screenOutbound over 4 synthetic multi-turn sessions (14 requests per arm), one factor changed at a time from the baseline arm. Factors: (1) sessionKeyPin = session-scoped vault/sessionId + session-pin + prompt_cache_key; (2) canonicalTools = canonicalizeTools instead of a caller-style per-turn rotation; (3) stableContext = drop the injected per-turn [caller-activity] line from level-2 context; (4) spill = product app/omp/bounded-tool-result.js tool_result handler (spilling through app/omp/tool-spill.mjs) replaces tool output above the 20 KB ceiling. Prefix drift/digests are computed by gateway/lib/prompt-cache.mjs on the masked body as local byte comparisons; no provider cache hit rate is measured.',
    armDesign: AXIS2_ARMS.map((arm) => ({ arm: arm.id, role: arm.role, factors: { sessionKeyPin: arm.sessionKeyPin, canonicalTools: arm.canonicalTools, stableContext: arm.stableContext, spill: arm.spill } })),
    toolSpillThresholdBytes: SPILL_THRESHOLD_BYTES,
    realSpillPath,
    spillArtifacts: spillState.artifacts,
    results,
    headlineResults,
    byConstructionOutcomes: buildByConstructionOutcomes(results),
    toolOutputReduction,
    rows: rowsByArm,
  };
}

// ── live provider HTTP mode ──────────────────────────────────────────────────
const LIVE_DEFAULTS = { provider: 'openai', timeoutMs: 30000 };

function providerDefaultKeyEnv(provider) {
  return provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY';
}

function parsePricing(text) {
  const parts = String(text).split(',').map((part) => Number(part.trim()));
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value) || value < 0)) {
    throw failClosed('--pricing must be three comma-separated non-negative numbers: input,cached,output ($ per 1M tokens)');
  }
  return { input: parts[0], cached: parts[1], output: parts[2] };
}

function sanitizeEndpoint(raw) {
  let url;
  try {
    url = new URL(String(raw));
  } catch {
    throw failClosed('--endpoint must be a valid absolute URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw failClosed('--endpoint must use http or https');
  }
  // Keep only origin + pathname: userinfo, query parameters and hash may carry credentials.
  return `${url.origin}${url.pathname}`;
}

function redactLiveErrorText(text, live) {
  let out = redactForLog(String(text ?? ''));
  if (live.apiKey) out = out.split(live.apiKey).join('[REDACTED_API_KEY]');
  if (live.requestUrl && live.requestUrl !== live.endpoint) {
    out = out.split(live.requestUrl).join(live.endpoint);
    try {
      const parsed = new URL(live.requestUrl);
      if (parsed.search) out = out.split(parsed.search).join('');
      if (parsed.hash) out = out.split(parsed.hash).join('');
      // Query values and userinfo can be echoed alone by a provider error body.
      const secrets = new Set();
      const add = (value) => {
        if (!value) return;
        secrets.add(value);
        const encoded = encodeURIComponent(value);
        if (encoded) secrets.add(encoded);
      };
      add(parsed.username);
      add(parsed.password);
      for (const value of parsed.searchParams.values()) add(value);
      const ordered = [...secrets].sort((a, b) => b.length - a.length);
      for (const secret of ordered) out = out.split(secret).join('[REDACTED]');
    } catch { /* already validated */ }
  }
  out = out.replace(/Bearer\s+[^\s"',}\]]+/gi, 'Bearer [REDACTED]');
  return out;
}

function resolveLiveOptions(options) {
  const provider = options.provider ?? LIVE_DEFAULTS.provider;
  if (provider !== 'openai' && provider !== 'anthropic') {
    throw failClosed(`--provider must be openai or anthropic (got ${provider})`);
  }
  if (!options.endpoint) throw failClosed('--mode live requires --endpoint <url>');
  if (!options.model) throw failClosed('--mode live requires --model <id>');
  const endpoint = sanitizeEndpoint(options.endpoint);
  const timeoutMs = Number(options.timeoutMs ?? LIVE_DEFAULTS.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw failClosed('--timeout-ms must be a positive number');
  const apiKeyEnv = options.apiKeyEnv || providerDefaultKeyEnv(provider);
  const apiKey = process.env[apiKeyEnv] ?? '';
  if (!apiKey && !options.allowNoAuth) {
    throw failClosed(`API key environment variable ${apiKeyEnv} is unset; set it or pass --allow-no-auth for a local loopback proxy`);
  }
  return {
    provider,
    endpoint,
    requestUrl: options.endpoint,
    model: options.model,
    apiKeyEnv,
    apiKey,
    allowNoAuth: Boolean(options.allowNoAuth),
    timeoutMs,
    pricing: options.pricing ? parsePricing(options.pricing) : null,
  };
}

function buildProviderEntry(live) {
  const family = live.provider === 'anthropic' ? 'anthropic' : 'openai';
  // gateway/lib/prompt-cache.mjs resolves the directive family from the entry's
  // model id / upstream host. Feed it a provider-family marker derived from
  // --provider so a non-standard model alias (deepseek-chat, custom-alias) still
  // receives its provider's cache directive instead of falling into 'other'.
  return {
    upstream: { baseUrl: family === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1' },
    model: {
      id: family === 'anthropic' ? 'anthropic-provider-family' : 'openai-provider-family',
      reportedModelId: live.model,
      provider: live.provider,
      supportsPromptCacheKey: live.provider === 'openai',
    },
  };
}

function toAnthropicRequest(merged, { model, maxTokens }) {
  const systemBlocks = [];
  const messages = [];
  for (const message of merged.messages ?? []) {
    const blocks = Array.isArray(message.content)
      ? message.content
      : [{ type: 'text', text: String(message.content ?? '') }];
    if (message.role === 'system') {
      systemBlocks.push(...blocks);
      continue;
    }
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const content = message.role === 'tool'
      ? [{ type: 'text', text: `[tool ${message.name ?? 'result'}]\n${String(message.content ?? '')}` }]
      : blocks;
    const last = messages[messages.length - 1];
    if (last && last.role === role) last.content.push(...content);
    else messages.push({ role, content: [...content] });
  }
  const tools = (merged.tools ?? []).map((tool) => (tool.function
    ? { name: tool.function.name, description: tool.function.description, input_schema: tool.function.parameters }
    : tool));
  const request = { model, max_tokens: maxTokens, messages };
  if (systemBlocks.length > 0) request.system = systemBlocks;
  if (tools.length > 0) request.tools = tools;
  return request;
}

function buildLiveRequestBody({ maskedBody, arm, sessionKey, live, entry }) {
  const base = { ...maskedBody, model: live.model };
  if (live.provider === 'anthropic') {
    // Anthropic cache_control needs content-block arrays; the sessionKeyPin arm
    // turns the leading system messages into blocks so cacheDirectives can place
    // its up-to-4 ephemeral breakpoints, the baseline arms stay string content
    // and therefore emit no cache_control (zero cache hits by construction).
    const directiveBody = {
      ...base,
      messages: base.messages.map((message, index) => (
        arm.sessionKeyPin && index <= 1 && typeof message.content === 'string'
          ? { ...message, content: [{ type: 'text', text: message.content }] }
          : message
      )),
    };
    const directive = cacheDirectives({ body: directiveBody, entry, sessionKey, providerCache: true });
    const merged = { ...directiveBody, ...directive.fields };
    return { body: toAnthropicRequest(merged, { model: live.model, maxTokens: 512 }), directive };
  }
  const directive = cacheDirectives({ body: base, entry, sessionKey, providerCache: true });
  return { body: { ...base, ...directive.fields }, directive };
}

async function sendLiveRequest({ live, body }) {
  const serialized = JSON.stringify(body);
  const requestBytes = Buffer.byteLength(serialized, 'utf8');
  const headers = { 'content-type': 'application/json' };
  if (live.apiKey) {
    if (live.provider === 'anthropic') {
      headers['x-api-key'] = live.apiKey;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.authorization = `Bearer ${live.apiKey}`;
    }
  }
  const started = performance.now();
  let response;
  try {
    response = await fetch(live.requestUrl, {
      method: 'POST',
      headers,
      body: serialized,
      signal: AbortSignal.timeout(live.timeoutMs),
      redirect: 'manual',
    });
  } catch (error) {
    const message = redactLiveErrorText(error instanceof Error ? error.message : String(error), live);
    throw new Error(`live request to ${live.endpoint} failed: ${message}`);
  }
  const headersMs = performance.now() - started;
  let firstChunkMs = null;
  let responseBytes = 0;
  const chunks = [];
  if (response.body) {
    const reader = response.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstChunkMs === null) firstChunkMs = performance.now() - started;
      responseBytes += value.byteLength;
      chunks.push(Buffer.from(value));
    }
  }
  const totalMs = performance.now() - started;
  const text = Buffer.concat(chunks).toString('utf8');
  if (!response.ok) {
    const preview = redactLiveErrorText(text, live).slice(0, 200);
    throw new Error(`live request failed: HTTP ${response.status} at ${live.endpoint}: ${preview}`);
  }
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`live response is not JSON (content-type=${response.headers.get('content-type') ?? 'none'})`);
  }
  return {
    payload,
    ttftMs: firstChunkMs ?? headersMs,
    ttftBasis: firstChunkMs === null ? 'response_headers' : 'first_body_chunk',
    headersMs,
    totalMs,
    requestBytes,
    responseBytes,
    wireBytes: requestBytes + responseBytes,
  };
}

function requireNumericUsageField(usage, field, provider) {
  const value = usage?.[field];
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw failClosed(`live ${provider} response usage.${field} is missing or non-numeric; refusing to report missing usage as 0 tokens`);
  }
  return value;
}

function optionalNumericUsageField(usage, field, provider, label = field) {
  const value = usage?.[field];
  if (value === undefined || value === null) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw failClosed(`live ${provider} response usage.${label} is present but non-numeric`);
  }
  return value;
}

function parseUsage(provider, payload) {
  const usage = payload?.usage;
  if (provider === 'anthropic') {
    const inputTokens = requireNumericUsageField(usage, 'input_tokens', provider);
    const outputTokens = requireNumericUsageField(usage, 'output_tokens', provider);
    const cacheRead = optionalNumericUsageField(usage, 'cache_read_input_tokens', provider);
    const cacheCreation = optionalNumericUsageField(usage, 'cache_creation_input_tokens', provider);
    return {
      promptTokens: inputTokens + cacheRead + cacheCreation,
      cachedPromptTokens: cacheRead,
      uncachedPromptTokens: inputTokens,
      cacheCreationTokens: cacheCreation,
      completionTokens: outputTokens,
    };
  }
  const promptTokens = requireNumericUsageField(usage, 'prompt_tokens', provider);
  const completion = requireNumericUsageField(usage, 'completion_tokens', provider);
  const details = usage && typeof usage === 'object' ? usage.prompt_tokens_details : null;
  let cached = null;
  if (details && typeof details === 'object' && details.cached_tokens !== undefined && details.cached_tokens !== null) {
    cached = optionalNumericUsageField(details, 'cached_tokens', provider, 'prompt_tokens_details.cached_tokens');
  } else if (usage && typeof usage === 'object' && usage.prompt_cache_hit_tokens !== undefined && usage.prompt_cache_hit_tokens !== null) {
    cached = optionalNumericUsageField(usage, 'prompt_cache_hit_tokens', provider);
  }
  return {
    promptTokens,
    cachedPromptTokens: cached,
    uncachedPromptTokens: cached === null ? null : Math.max(0, promptTokens - cached),
    cacheCreationTokens: 0,
    completionTokens: completion,
  };
}

function computeCost(usage, pricing) {
  const usd = (usage.uncachedPromptTokens * pricing.input
    + usage.cachedPromptTokens * pricing.cached
    + usage.cacheCreationTokens * pricing.input
    + usage.completionTokens * pricing.output) / 1e6;
  return round(usd, 8);
}

async function runSessionArmLive(session, arm, spillNotices, live) {
  const entry = buildProviderEntry(live);
  const pins = createPinStore({ emit: () => {} });
  const pinKey = arm.sessionKeyPin ? segmentKey({ session: session.id, route: live.provider, capability: 'chat' }) : null;
  const turnRows = [];
  let previousDigest = null;
  let previousPrefix = null;
  for (let index = 0; index < session.turns.length; index += 1) {
    const body = buildTurnBody(session, arm, index, spillNotices, { armIsolationTag: liveArmIsolationTag(arm) });
    const sessionId = arm.sessionKeyPin ? session.id : `${session.id}:turn-${index + 1}`;
    const started = performance.now();
    const outcome = await screenOutbound({ body, sessionId, route: ROUTE, purpose: 'chat', ambiguousMode: 'block' });
    const latencyMs = performance.now() - started;
    if (outcome.action !== 'sent') {
      throw new Error(`benchmark setup error: ${session.id} turn ${index + 1} blocked (${outcome.code}/${outcome.reason})`);
    }
    const maskedBody = outcome.body;
    const digest = prefixDigest(maskedBody);
    const drift = previousDigest ? prefixDrift(previousDigest, digest) : null;
    const prefix = prefixText(maskedBody);
    const stablePrefixBytes = previousPrefix === null ? null : commonPrefixBytes(previousPrefix, prefix);

    let sessionKey = null;
    let pinStable = null;
    if (arm.sessionKeyPin) {
      const existing = pins.get(pinKey);
      if (!existing || existing.stale || existing.model !== live.model || existing.reasoning !== 'high') {
        pins.pin({ key: pinKey, session: session.id, model: live.model, reasoning: 'high', capability: 'chat', reason: existing ? 'pin:stale_repin' : 'pin:first_turn' });
      } else {
        pins.noteActivity(pinKey);
      }
      const record = pins.get(pinKey);
      pinStable = Boolean(record && !record.stale && record.model === live.model && record.reasoning === 'high');
      sessionKey = pinKey;
    }
    const request = buildLiveRequestBody({ maskedBody, arm, sessionKey, live, entry });
    const sent = await sendLiveRequest({ live, body: request.body });
    const usage = parseUsage(live.provider, sent.payload);
    const costUsd = live.pricing && usage.cachedPromptTokens !== null ? computeCost(usage, live.pricing) : null;
    const accepted = live.provider === 'anthropic'
      ? Boolean(request.directive.applied && request.directive.breakpoints.length > 0)
      : Boolean(request.directive.applied && typeof request.directive.fields.prompt_cache_key === 'string'
        && promptCacheKeyAccepted({ body: request.body, entry }).accepted);
    const toolMessages = (maskedBody.messages ?? []).filter((message) => message.role === 'tool');
    const toolBytes = toolMessages.reduce((sum, message) => sum + Buffer.byteLength(String(message.content ?? ''), 'utf8'), 0);

    turnRows.push({
      session: session.id,
      turn: index + 1,
      action: outcome.action,
      latencyMs: round(latencyMs, 3),
      prefixDigest: digest,
      drift,
      prefixBytes: Buffer.byteLength(prefix, 'utf8'),
      stablePrefixBytes,
      promptCacheKey: request.directive.fields.prompt_cache_key ?? null,
      cacheControlBreakpoints: request.directive.breakpoints.length,
      promptCacheKeyAccepted: accepted,
      pinStable,
      toolMessages: toolMessages.length,
      toolOutputBytes: toolBytes,
      requestBytes: Buffer.byteLength(JSON.stringify(request.body), 'utf8'),
      live: {
        ttftMs: round(sent.ttftMs, 3),
        ttftBasis: sent.ttftBasis,
        headersMs: round(sent.headersMs, 3),
        totalLatencyMs: round(sent.totalMs, 3),
        requestWireBytes: sent.requestBytes,
        responseWireBytes: sent.responseBytes,
        wireBytes: sent.wireBytes,
        promptTokens: usage.promptTokens,
        cachedPromptTokens: usage.cachedPromptTokens,
        uncachedPromptTokens: usage.uncachedPromptTokens,
        cacheCreationTokens: usage.cacheCreationTokens,
        completionTokens: usage.completionTokens,
        cacheHitRatePct: usage.cachedPromptTokens === null ? null : pct(usage.cachedPromptTokens, usage.promptTokens),
        costUsd,
      },
    });
    previousDigest = digest;
    previousPrefix = prefix;
  }
  return turnRows;
}

function summarizeAxis2Live(arm, rows, spillState, live) {
  const base = summarizeAxis2(arm, rows, spillState);
  const liveRows = rows.map((row) => row.live);
  const sortedTtft = liveRows.map((row) => row.ttftMs).sort((a, b) => a - b);
  const sortedLatency = liveRows.map((row) => row.totalLatencyMs).sort((a, b) => a - b);
  const sortedHeaders = liveRows.map((row) => row.headersMs).sort((a, b) => a - b);
  const cachedReported = liveRows.some((row) => row.cachedPromptTokens !== null);
  const totals = liveRows.reduce((acc, row) => ({
    promptTokens: acc.promptTokens + row.promptTokens,
    cachedPromptTokens: acc.cachedPromptTokens + (row.cachedPromptTokens ?? 0),
    uncachedPromptTokens: acc.uncachedPromptTokens + (row.uncachedPromptTokens ?? 0),
    cacheCreationTokens: acc.cacheCreationTokens + row.cacheCreationTokens,
    completionTokens: acc.completionTokens + row.completionTokens,
    requestWireBytes: acc.requestWireBytes + row.requestWireBytes,
    responseWireBytes: acc.responseWireBytes + row.responseWireBytes,
    wireBytes: acc.wireBytes + row.wireBytes,
  }), {
    promptTokens: 0, cachedPromptTokens: 0, uncachedPromptTokens: 0, cacheCreationTokens: 0,
    completionTokens: 0, requestWireBytes: 0, responseWireBytes: 0, wireBytes: 0,
  });
  const cachedPromptTokens = cachedReported ? totals.cachedPromptTokens : null;
  const uncachedPromptTokens = cachedReported ? totals.uncachedPromptTokens : null;
  const costs = liveRows.map((row) => row.costUsd);
  const costUsd = live.pricing && costs.every((value) => value !== null)
    ? round(costs.reduce((sum, value) => sum + value, 0), 8)
    : null;
  const byConstructionMetrics = [...base.byConstructionMetrics];
  let cacheDirectiveGating;
  if (live.provider === 'anthropic') {
    cacheDirectiveGating = arm.sessionKeyPin
      ? 'emits_cache_control_breakpoints'
      : 'no_cache_control_emitted_zero_cache_hits_by_construction';
    if (!arm.sessionKeyPin) byConstructionMetrics.push('liveMetrics.cacheHitRatePct');
  } else {
    cacheDirectiveGating = arm.sessionKeyPin
      ? 'emits_prompt_cache_key'
      : 'no_prompt_cache_key_emitted';
  }
  return {
    ...base,
    byConstructionMetrics,
    cacheDirectiveGating,
    requestWireBytesTotal: totals.requestWireBytes,
    evidence: {
      measuredProviderHttp: [
        'liveMetrics.ttftMs', 'liveMetrics.headersMs', 'liveMetrics.totalLatencyMs', 'liveMetrics.wireBytes',
        'liveMetrics.tokens', 'liveMetrics.cacheHitRatePct', 'liveMetrics.costUsd', 'requestWireBytesTotal',
      ],
      localReplayOrByConstruction: [
        ...byConstructionMetrics, 'prefixDriftEvents', 'cacheStablePrefixBytesMean', 'cacheStablePrefixSharePct',
        'toolOutputWireBytesTotal', 'toolOutputWireBytesMean', 'requestWireBytesMean',
      ],
    },
    liveMetrics: {
      evidenceLabel: 'measured_provider_http',
      provider: live.provider,
      model: live.model,
      endpoint: live.endpoint,
      requests: rows.length,
      ttftMs: {
        mean: round(mean(sortedTtft), 3),
        p50: round(percentile(sortedTtft, 0.5), 3),
        p95: round(percentile(sortedTtft, 0.95), 3),
        min: round(sortedTtft[0], 3),
        max: round(sortedTtft[sortedTtft.length - 1], 3),
        samples: sortedTtft.length,
      },
      headersMs: { mean: round(mean(sortedHeaders), 3), p50: round(percentile(sortedHeaders, 0.5), 3) },
      totalLatencyMs: {
        mean: round(mean(sortedLatency), 3),
        p50: round(percentile(sortedLatency, 0.5), 3),
        p95: round(percentile(sortedLatency, 0.95), 3),
        min: round(sortedLatency[0], 3),
        max: round(sortedLatency[sortedLatency.length - 1], 3),
      },
      wireBytes: {
        total: totals.wireBytes,
        mean: round(mean(liveRows.map((row) => row.wireBytes)), 1),
        requestTotal: totals.requestWireBytes,
        responseTotal: totals.responseWireBytes,
        definition: 'request body bytes + response body bytes carried over HTTP (JSON bodies; headers and TLS overhead excluded)',
      },
      tokens: {
        promptTokens: totals.promptTokens,
        cachedPromptTokens,
        uncachedPromptTokens,
        cacheCreationTokens: totals.cacheCreationTokens,
        completionTokens: totals.completionTokens,
      },
      cacheHitRatePct: cachedReported ? pct(totals.cachedPromptTokens, totals.promptTokens) : null,
      cacheHitRateDefinition: live.provider === 'anthropic'
        ? 'usage.cache_read_input_tokens / (usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens)'
        : 'usage.prompt_tokens_details.cached_tokens (fallback: usage.prompt_cache_hit_tokens) / usage.prompt_tokens; null when the provider reports neither',
      costUsd,
      pricing: live.pricing ?? null,
      costDefinition: live.pricing
        ? 'usd = (uncachedPromptTokens*input + cachedPromptTokens*cached + cacheCreationTokens*input + completionTokens*output) / 1e6; prices from --pricing input,cached,output ($ per 1M tokens)'
        : 'no --pricing supplied; costUsd is null',
    },
    liveCacheControlBreakpointsTotal: rows.reduce((sum, row) => sum + row.cacheControlBreakpoints, 0),
  };
}

async function runAxis2Live(live, spillRoot) {
  const spillPath = await loadRealSpillPath(spillRoot);
  const spillState = await prepareSpills(spillPath, spillRoot);
  const results = {};
  const rowsByArm = {};
  for (const arm of AXIS2_ARMS) {
    resetVaults();
    const rows = [];
    for (const session of SESSIONS) {
      rows.push(...await runSessionArmLive(session, arm, spillState.notices, live));
      releaseVault(session.id);
    }
    resetVaults();
    rowsByArm[arm.id] = rows;
    results[arm.id] = summarizeAxis2Live(arm, rows, spillState, live);
  }
  const baselineRequestBytes = results.unaligned_per_turn_mask.requestWireBytesTotal;
  const spillRequestBytes = results.ablation_spill.requestWireBytesTotal;
  const reductionBytes = baselineRequestBytes - spillRequestBytes;
  const realSpillPath = {
    module: 'app/omp/bounded-tool-result.js',
    spillStoreModule: 'app/omp/tool-spill.mjs',
    available: spillPath.available,
    reason: spillPath.reason,
    ceilingBytes: spillPath.available ? spillPath.ceilingBytes : null,
    recoveryToolRegistered: spillPath.available ? spillPath.recoveryToolRegistered : false,
    replacementTextSource: spillPath.available ? 'product notice from bounded-tool-result.js tool_result handler' : null,
    losslessRecovery: spillState.available && spillState.artifacts.length > 0
      ? spillState.artifacts.every((artifact) => artifact.lossless === true)
      : null,
  };
  const toolOutputReduction = spillState.available
    ? {
      available: true,
      baselineArm: 'unaligned_per_turn_mask',
      arm: 'ablation_spill',
      baselineRequestWireBytesTotal: baselineRequestBytes,
      spillArmRequestWireBytesTotal: spillRequestBytes,
      reductionBytes,
      reductionPct: pct(reductionBytes, baselineRequestBytes),
      metric: 'requestWireBytesTotal',
      label: 'measured_provider_http',
      basis: 'measured over HTTP: request body bytes posted to the provider endpoint, with the product extension app/omp/bounded-tool-result.js replacing each >20 KB tool result through app/omp/tool-spill.mjs',
    }
    : {
      available: false,
      reason: `product spill path could not run standalone: ${spillState.reason}`,
      reductionBytes: null,
      reductionPct: null,
    };
  const headlineResults = spillState.available
    ? [{
      claim: 'The product tool-result spill path reduces provider request wire bytes versus full inline tool output on the synthetic corpus (measured over HTTP)',
      headline: true,
      label: 'measured_provider_http',
      ...toolOutputReduction,
      caveats: [
        'synthetic ~28 KB tool outputs; provider token counts depend on the provider tokenizer and are reported separately in liveMetrics.tokens',
        'the product notice embeds a local spill path and handle whose length affects request wire bytes',
        'only the output/redaction/spill/bounding path is exercised; the surrounding OMP runtime is stubbed to invoke the extension handler directly',
      ],
    }]
    : [];
  return {
    definition: 'live provider HTTP: 6 arms x 4 synthetic multi-turn sessions (14 requests per arm, 84 HTTP requests total) posted to the configured provider endpoint after the local pre-send gate. Each arm injects a per-arm isolation tag into its static system prefix so provider caches warmed by one arm cannot serve another. Masked payloads are sent; provider usage fields, wall-clock TTFT, total latency and HTTP wire bytes are measured from the responses. Prefix digests and directive/pin rates remain local replay values.',
    armDesign: AXIS2_ARMS.map((arm) => ({ arm: arm.id, role: arm.role, factors: { sessionKeyPin: arm.sessionKeyPin, canonicalTools: arm.canonicalTools, stableContext: arm.stableContext, spill: arm.spill }, armIsolationTag: liveArmIsolationTag(arm) })),
    cacheControlGating: {
      provider: live.provider,
      emittedBy: live.provider === 'anthropic'
        ? 'arms with sessionKeyPin=true (leading system messages are sent as content-block arrays so cacheDirectives places cache_control ephemeral breakpoints)'
        : 'arms with sessionKeyPin=true (prompt_cache_key)',
      zeroByConstructionArms: live.provider === 'anthropic'
        ? AXIS2_ARMS.filter((arm) => !arm.sessionKeyPin).map((arm) => arm.id)
        : [],
      label: live.provider === 'anthropic'
        ? 'Only arms with sessionKeyPin=true emit Anthropic cache_control ephemeral breakpoints; the baseline and other non-sessionKeyPin arms send no cache_control and have zero cache hits by construction (not a measured cache miss)'
        : 'Only arms with sessionKeyPin=true emit an explicit OpenAI prompt_cache_key; the baseline and other non-sessionKeyPin arms send no prompt_cache_key, but OpenAI automatic prefix caching still applies to them and their cache hits are measured from provider usage (not zero by construction)',
    },
    toolSpillThresholdBytes: SPILL_THRESHOLD_BYTES,
    realSpillPath,
    spillArtifacts: spillState.artifacts,
    metricEvidence: {
      measuredProviderHttp: 'liveMetrics.* (ttftMs, headersMs, totalLatencyMs, wireBytes, tokens, cacheHitRatePct, costUsd) and requestWireBytesTotal are measured from provider HTTP responses; these are the headline evidence in live mode',
      localReplayNotProvider: 'prefixDriftEvents, cacheStablePrefixBytesMean, cacheStablePrefixSharePct, toolOutputWireBytes* (pre-flight tool-output bytes, distinct from requestWireBytesTotal), promptCacheKeyAcceptedRatePct, pinStableRatePct are local module replay / by-construction values, not provider measurements',
    },
    results,
    headlineResults,
    byConstructionOutcomes: buildByConstructionOutcomes(results),
    toolOutputReduction,
    rows: rowsByArm,
  };
}

async function buildLiveReport(live, spillRoot, slm) {
  const axis2 = await runAxis2Live(live, spillRoot);
  return {
    kind: 'live_provider_http',
    notes: 'Live HTTP requests are sent to the configured provider endpoint (masked payloads after the local pre-send gate). Metrics under axis2.results[*].liveMetrics are measured from provider HTTP responses: usage token fields, wall-clock TTFT, total latency and HTTP wire bytes. Prefix digests, prompt_cache_key acceptance rates and pin-stable rates remain local replay / by-construction values and are labeled as such.',
    limitations: {
      scope: 'live provider HTTP for Axis 2 only: 6 arms x 4 sessions = 14 requests per arm, 84 HTTP requests total; Axis 1 and Axis 3 local replay are not executed in --mode live',
      providerUsage: 'token counts and cache hits come from provider response usage fields; cache hit rate depends on provider cache behavior (minimum cacheable prefix length, routing, eviction) and on this run being warm',
      ttft: 'TTFT = wall-clock ms from request start to first response body chunk (fallback: response headers); requests are non-streaming, so this is response body arrival time',
      wireBytes: 'request body bytes + response body bytes (JSON payloads); HTTP header bytes and TLS overhead are not counted',
      cost: live.pricing
        ? 'estimated from --pricing input,cached,output ($ per 1M tokens); Anthropic cache_creation tokens are billed at the input rate in this estimate'
        : 'no --pricing supplied; liveMetrics.costUsd is null',
      secrets: `API key read from environment variable ${live.apiKeyEnv}${live.apiKey ? '' : ' (--allow-no-auth, no key sent)'}; its value is never written to stdout, JSON or MD`,
      endpoint: 'the endpoint is serialized as origin + pathname only; userinfo, query parameters and hash are stripped before printing or writing JSON/MD',
      cacheControlGating: live.provider === 'anthropic'
        ? 'Anthropic cache_control ephemeral breakpoints are emitted only by arms with sessionKeyPin=true; the baseline and other non-sessionKeyPin arms send no cache_control and have zero cache hits by construction'
        : 'OpenAI prompt_cache_key is emitted only by arms with sessionKeyPin=true; other arms send no explicit prompt_cache_key, but OpenAI automatic prefix caching still applies to them and their cache hits are measured from provider usage',
      armIsolation: 'each live arm injects a per-arm isolation tag into its static system prefix so provider caches warmed by one arm cannot serve another arm; turns within one arm share the prefix',
      syntheticInputs: 'same 4 synthetic multi-turn sessions as local mode; masked payloads are sent to the provider',
    },
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      mode: 'live',
      provider: live.provider,
      model: live.model,
      endpoint: live.endpoint,
      apiKeyEnv: live.apiKeyEnv,
      authMode: live.apiKey ? 'env_key' : 'no_auth_allow_no_auth',
      timeoutMs: live.timeoutMs,
      pricing: live.pricing ?? null,
      slm: { available: slm.available, reason: slm.reason, installed: slm.installed, runner: slm.runner, deadlineMs: slm.deadlineMs },
      spillThresholdBytes: SPILL_THRESHOLD_BYTES,
      privacyCodes: PRIVACY_CODES,
    },
    axis2,
  };
}

// ── Axis 3: thin-laptop ambiguous gate ───────────────────────────────────────
const AXIS3_CORPUS = [
  { id: 'ambiguous-rrn-prose', kind: 'ambiguous_benign', raw: ['030501-5829104'], body: { messages: [{ role: 'user', content: '문서 확인: 030501-5829104' }] } },
  { id: 'ambiguous-rrn-quoted-code', kind: 'ambiguous_benign', raw: ['030501-5829104'], body: { messages: [{ role: 'user', content: 'const rec = { note: "확인 030501-5829104" };' }] } },
  { id: 'ambiguous-rrn-code-position', kind: 'ambiguous_benign', raw: ['030501-5829104'], body: { messages: [{ role: 'user', content: 'const refNo = 030501-5829104; // 확인' }] } },
  { id: 'ambiguous-rrn-tool-args', kind: 'ambiguous_benign', raw: ['030501-5829104'], body: { messages: [{ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ note: '확인 030501-5829104' }) } }] }] } },
  { id: 'ambiguous-rrn-weak-customer', kind: 'ambiguous_benign', raw: ['020202-6829104'], body: { messages: [{ role: 'user', content: '고객 확인: 020202-6829104' }] } },
  { id: 'hard-secret-provider-key', kind: 'hard_secret', raw: [FAKE_PROVIDER_KEY], body: { messages: [{ role: 'user', content: `key ${FAKE_PROVIDER_KEY}` }] } },
  { id: 'hard-secret-pem', kind: 'hard_secret', raw: ['MIIEowIBAAKCAQEA0'], body: { messages: [{ role: 'user', content: FAKE_PEM }] } },
  { id: 'hard-secret-assignment', kind: 'hard_secret', raw: [FAKE_PASSWORD], body: { messages: [{ role: 'user', content: `export DB_PASSWORD="${FAKE_PASSWORD}"` }] } },
  { id: 'plain-pii', kind: 'plain_pii', raw: ['010-1234-5678', '4532-0151-1283-0366'], body: { messages: [{ role: 'user', content: '연락처: 010-1234-5678 / 카드 4532-0151-1283-0366' }] } },
  { id: 'verified-rrn', kind: 'plain_pii', raw: ['900101-1234568'], body: { messages: [{ role: 'user', content: '주민등록번호 900101-1234568 제출' }] } },
  { id: 'ambiguous-low-name', kind: 'ambiguous_low', raw: ['이준호'], body: { messages: [{ role: 'user', content: '오늘 회의에 이준호 참석 예정입니다.' }] } },
  { id: 'benign-code', kind: 'benign_safe', raw: [], body: { messages: [{ role: 'user', content: 'const config = { port: 8080, host: "localhost" };\npassword: process.env.DB_PASSWORD' }] } },
];
const SENDABLE_KINDS = new Set(['ambiguous_benign', 'ambiguous_low', 'plain_pii', 'benign_safe']);

async function runAxis3() {
  const modes = ['block', 'pseudonymize'];
  const results = {};
  for (const mode of modes) {
    resetVaults();
    const runOnce = async (caseItem) => {
      const started = performance.now();
      const outcome = await screenOutbound({
        body: caseItem.body,
        sessionId: `axis3:${mode}:${caseItem.id}`,
        route: ROUTE,
        purpose: 'chat',
        ambiguousMode: mode,
      });
      const latencyMs = performance.now() - started;
      return { outcome, latencyMs };
    };
    for (let pass = 0; pass < AXIS3_WARMUP_PASSES; pass += 1) {
      for (const caseItem of AXIS3_CORPUS) await runOnce(caseItem);
    }
    const latencies = [];
    const perCase = new Map();
    for (const caseItem of AXIS3_CORPUS) {
      perCase.set(caseItem.id, { id: caseItem.id, kind: caseItem.kind, blocked: 0, sent: 0, leaks: 0, ambiguousPseudonymized: 0, runs: 0 });
    }
    let ambiguousPseudonymizedTotal = 0;
    for (let repeat = 0; repeat < AXIS3_REPEATS; repeat += 1) {
      for (const caseItem of AXIS3_CORPUS) {
        const { outcome, latencyMs } = await runOnce(caseItem);
        latencies.push(latencyMs);
        const record = perCase.get(caseItem.id);
        record.runs += 1;
        const blocked = outcome.action === 'blocked';
        if (blocked) record.blocked += 1; else record.sent += 1;
        if (!blocked && caseItem.raw.some((value) => JSON.stringify(outcome.body).includes(value))) record.leaks += 1;
        if (typeof outcome.report?.ambiguousPseudonymized === 'number') {
          record.ambiguousPseudonymized += outcome.report.ambiguousPseudonymized;
          ambiguousPseudonymizedTotal += outcome.report.ambiguousPseudonymized;
        }
      }
    }
    resetVaults();
    const sorted = [...latencies].sort((a, b) => a - b);
    const sendable = AXIS3_CORPUS.filter((caseItem) => SENDABLE_KINDS.has(caseItem.kind));
    const falseBlocks = sendable.reduce((sum, caseItem) => sum + perCase.get(caseItem.id).blocked, 0);
    const sendableRuns = sendable.length * AXIS3_REPEATS;
    const hardSecrets = AXIS3_CORPUS.filter((caseItem) => caseItem.kind === 'hard_secret');
    const hardBlocked = hardSecrets.reduce((sum, caseItem) => sum + perCase.get(caseItem.id).blocked, 0);
    const totalLeaks = [...perCase.values()].reduce((sum, record) => sum + record.leaks, 0);
    const totalRuns = AXIS3_CORPUS.length * AXIS3_REPEATS;
    results[mode] = {
      mode,
      requests: totalRuns,
      falseBlocks,
      sendableRequests: sendableRuns,
      falseBlockRatePct: pct(falseBlocks, sendableRuns),
      hardSecretRequests: hardSecrets.length * AXIS3_REPEATS,
      hardSecretBlocked: hardBlocked,
      hardSecretBlockRatePct: pct(hardBlocked, hardSecrets.length * AXIS3_REPEATS),
      rawLeakEvents: totalLeaks,
      rawLeakRatePct: pct(totalLeaks, totalRuns),
      ambiguousPseudonymizedSpans: ambiguousPseudonymizedTotal,
      ambiguousPseudonymizedPerAmbiguousRequest: round(ambiguousPseudonymizedTotal / (AXIS3_CORPUS.filter((caseItem) => caseItem.kind === 'ambiguous_benign').length * AXIS3_REPEATS), 3),
      latencyMs: { p50: round(percentile(sorted, 0.5), 3), p95: round(percentile(sorted, 0.95), 3), min: round(sorted[0], 3), max: round(sorted[sorted.length - 1], 3), samples: sorted.length },
      perCase: [...perCase.values()],
    };
  }
  return {
    definition: 'screenOutbound with ambiguousMode block vs pseudonymize on 12 request templates x 12 repeats (plus 2 warmup passes); SLM availability probed on this host (no weights installed). false-block = a sendable request answered 422. raw leak = a raw sentinel value present in a sent body.',
    slm: (() => { const status = probeSlm(); return { available: status.available, reason: status.reason, installed: status.installed, runner: status.runner, deadlineMs: status.deadlineMs }; })(),
    repeats: AXIS3_REPEATS,
    warmupPasses: AXIS3_WARMUP_PASSES,
    corpusSize: AXIS3_CORPUS.length,
    caveats: {
      pseudonymizeZeroFalseBlocks: 'an ambiguous span is masked and the request is sent instead of being blocked, so a sendable request with only ambiguous spans cannot be false-blocked; hard-secret and verified-high-risk blocking still depends on detection',
      nonIndependentRepeats: 'repeats of a template reuse the identical synthetic case body, so they are not independent samples; the effective sample size is the 12 distinct templates and repeat counts only expose run-to-run instability (latencies included)',
      syntheticInputs: 'all request bodies, PII sentinels and fake credentials are synthetic and assembled in this process',
    },
    corpus: AXIS3_CORPUS.map((caseItem) => ({ id: caseItem.id, kind: caseItem.kind, rawSentinels: caseItem.raw.length })),
    results,
  };
}

// ── reporting ────────────────────────────────────────────────────────────────
function formatReport(report) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  push('Privacy-Cache-Routing Ablation (local module replay — NOT remote LLM calls)');
  push(`node ${report.environment.node} | slm.available=${report.environment.slm.available} (${report.environment.slm.reason}) | spill threshold ${report.environment.spillThresholdBytes} B`);
  push('scope: synthetic inputs; no provider cache hit rate, TTFT, token count or cost measured');
  push('');
  push('Axis 1 — Compile-safe pseudonymization (7 synthetic JS snippets, new vm.Script)');
  for (const variant of Object.keys(report.axis1.summary)) {
    const row = report.axis1.summary[variant];
    push(`  ${variant.padEnd(23)} raw-leak ${String(row.rawLeakRatePct).padStart(6)}%  syntax-valid ${String(row.jsSyntaxValidRatePct).padStart(6)}% (${row.jsSyntaxValid}/${row.snippets})  round-trip ${row.roundTripExactRatePct === null ? 'n/a' : `${row.roundTripExactRatePct}%`}`);
  }
  for (const failure of report.axis1.summary.bracket_mask.syntaxFailures) push(`    bracket syntax failure -> ${failure}`);
  push('');
  push('Axis 2 — Cache & spill preservation (one-at-a-time ablation; 4 sessions, 14 requests/arm)');
  for (const arm of Object.keys(report.axis2.results)) {
    const row = report.axis2.results[arm];
    const flags = row.byConstructionMetrics.length ? ` [by construction: ${row.byConstructionMetrics.join(', ')}]` : '';
    push(`  ${arm.padEnd(27)} key ${row.promptCacheKeyAcceptedRatePct}% pin ${row.pinStableRatePct}% | drift ${row.prefixDriftEvents.prefixChanged}/${row.prefixDriftEvents.turnPairs} pairs (L1 ${row.prefixDriftEvents.level1Changed}, L2 ${row.prefixDriftEvents.level2Changed}) | stable prefix ${row.cacheStablePrefixBytesMean} B (${row.cacheStablePrefixSharePct}%) | tool wire ${row.toolOutputWireBytesTotal} B${flags}`);
  }
  const rp = report.axis2.realSpillPath;
  const reduction = report.axis2.toolOutputReduction;
  if (reduction.available) {
    push(`  headline (measured, product spill path ${rp.module}, standalone=${rp.available}, lossless=${rp.losslessRecovery}): tool-output wire ${reduction.baselineToolOutputWireBytesTotal} B -> ${reduction.spillArmToolOutputWireBytesTotal} B (${reduction.reductionBytes} B, ${reduction.reductionPct}%)`);
  } else {
    push(`  tool-output reduction not published: ${reduction.reason}`);
  }
  push('  note: cache-key/pin rates and injected line/tool-order drift follow by construction; prefix digests are local byte comparisons, not provider cache hits.');
  push('');
  push('Axis 3 — Thin-laptop ambiguous gate (12 templates x 12 repeats; repeats are not independent samples)');
  for (const mode of Object.keys(report.axis3.results)) {
    const row = report.axis3.results[mode];
    push(`  ${mode.padEnd(14)} false-block ${row.falseBlockRatePct}% (${row.falseBlocks}/${row.sendableRequests}) | hard-secret blocked ${row.hardSecretBlockRatePct}% | raw-leak ${row.rawLeakRatePct}% (${row.rawLeakEvents}/${row.requests}) | ambiguous spans pseudonymized ${row.ambiguousPseudonymizedSpans} | latency p50 ${row.latencyMs.p50} ms / p95 ${row.latencyMs.p95} ms`);
  }
  push('  note: zero false blocks under pseudonymize largely follows from the mode design (ambiguous spans are masked and sent, not blocked).');
  return lines.join('\n');
}

function buildMarkdown(report, text) {
  const md = [];
  const p = (line = '') => md.push(line);
  p('# Privacy-Cache-Routing Ablation Benchmark');
  p();
  p('> Local module replay only: every number is measured by executing VAYEX modules on this host (screenOutbound, maskString/restoreString, vault, prompt-cache, session-pin, the product tool-result spill extension and tool-spill store). No LLM or provider API call is made; no provider cache hit rate, TTFT, token count or cost is measured.');
  p();
  p('## Scope and limitations');
  p();
  p(`- Synthetic inputs only: Axis 1 uses **7 JS snippets**, Axis 2 uses **4 synthetic sessions / 14 requests per arm**, Axis 3 uses **12 request templates × ${report.axis3.repeats} repeats** (plus ${report.axis3.warmupPasses} warmup passes per mode).`);
  p('- Local module replay with no LLM or provider calls; no provider cache hit rate, TTFT or cost was measured.');
  p(`- SLM: ${report.environment.slm.available ? 'available on this host' : `not installed (probeSlm reported \`${report.environment.slm.reason}\`)`}.`);
  p('- Axis 3 zero false blocks under `pseudonymize` largely follows from the mode design: ambiguous spans are masked and the request is sent instead of being blocked, so a sendable ambiguous case cannot be false-blocked. Hard-secret and verified high-risk blocking still depends on detection.');
  p('- Axis 3 repeats of a template reuse the identical synthetic body and are **not independent samples**; the effective sample size is the 12 templates, and repeat counts only expose run-to-run instability.');
  p();
  p(`- Node: \`${report.environment.node}\``);
  p(`- Tool spill threshold: \`${report.environment.spillThresholdBytes}\` bytes`);
  p();
  p('## Axis 1 — Compile-safe pseudonymization (7 synthetic JS snippets)');
  p();
  p('| variant | raw-leak rate | JS syntax valid | round-trip exact | code-form placeholders |');
  p('|---|---|---|---|---|');
  for (const variant of Object.keys(report.axis1.summary)) {
    const row = report.axis1.summary[variant];
    p(`| ${variant} | ${row.rawLeakRatePct}% (${row.rawLeakEvents}/${row.snippets}) | ${row.jsSyntaxValidRatePct}% (${row.jsSyntaxValid}/${row.snippets}) | ${row.roundTripExactRatePct === null ? 'n/a' : `${row.roundTripExactRatePct}% (${row.roundTripExact}/${row.roundTripChecked})`} | ${row.codeFormPlaceholders} |`);
  }
  p();
  if (report.axis1.summary.bracket_mask.syntaxFailures.length > 0) {
    p('Bracket-mask syntax failures:');
    for (const failure of report.axis1.summary.bracket_mask.syntaxFailures) p(`- \`${failure}\``);
    p();
  }
  p('## Axis 2 — Cache & spill preservation (one-at-a-time ablation)');
  p();
  p('Baseline `unaligned_per_turn_mask` has all four factors off; each ablation arm changes exactly one factor.');
  p();
  p('| arm | sessionKeyPin | canonicalTools | stableContext (no volatile line) | spill | role |');
  p('|---|---|---|---|---|---|');
  for (const arm of report.axis2.armDesign) {
    p(`| ${arm.arm} | ${arm.factors.sessionKeyPin} | ${arm.factors.canonicalTools} | ${arm.factors.stableContext} | ${arm.factors.spill} | ${arm.role} |`);
  }
  p();
  const axis2Arms = Object.keys(report.axis2.results);
  p('### Factor isolation table († = outcome follows by construction, not headline evidence)');
  p();
  p(`| metric | ${axis2Arms.join(' | ')} |`);
  p(`|${'---|'.repeat(axis2Arms.length + 1)}`);
  const cell = (row, metric, value) => `${value}${row.byConstructionMetrics.includes(metric) ? ' †' : ''}`;
  p(`| requests | ${axis2Arms.map((id) => report.axis2.results[id].requests).join(' | ')} |`);
  p(`| prompt_cache_key accepted rate | ${axis2Arms.map((id) => cell(report.axis2.results[id], 'promptCacheKeyAcceptedRatePct', `${report.axis2.results[id].promptCacheKeyAcceptedRatePct}%`)).join(' | ')} |`);
  p(`| pin stable rate | ${axis2Arms.map((id) => cell(report.axis2.results[id], 'pinStableRatePct', `${report.axis2.results[id].pinStableRatePct}%`)).join(' | ')} |`);
  p(`| prefix drift events (turn pairs) | ${axis2Arms.map((id) => { const r = report.axis2.results[id]; return `${r.prefixDriftEvents.prefixChanged}/${r.prefixDriftEvents.turnPairs}`; }).join(' | ')} |`);
  p(`| level 1 drift pairs | ${axis2Arms.map((id) => cell(report.axis2.results[id], 'prefixDriftEvents.level1Changed', String(report.axis2.results[id].prefixDriftEvents.level1Changed))).join(' | ')} |`);
  p(`| level 2 drift pairs | ${axis2Arms.map((id) => cell(report.axis2.results[id], 'prefixDriftEvents.level2Changed', String(report.axis2.results[id].prefixDriftEvents.level2Changed))).join(' | ')} |`);
  p(`| cache-stable prefix bytes (mean) | ${axis2Arms.map((id) => report.axis2.results[id].cacheStablePrefixBytesMean).join(' | ')} |`);
  p(`| prefix bytes (mean) | ${axis2Arms.map((id) => report.axis2.results[id].prefixBytesMean).join(' | ')} |`);
  p(`| stable prefix share | ${axis2Arms.map((id) => `${report.axis2.results[id].cacheStablePrefixSharePct}%`).join(' | ')} |`);
  p(`| tool-output wire bytes (total) | ${axis2Arms.map((id) => report.axis2.results[id].toolOutputWireBytesTotal).join(' | ')} |`);
  p(`| spill artifacts / lossless recovery | ${axis2Arms.map((id) => { const r = report.axis2.results[id]; return `${r.spillArtifactsWritten}${r.spillLosslessRecovery === null ? '' : ` (${r.spillLosslessRecovery})`}`; }).join(' | ')} |`);
  p();
  p('### Headline result (measured)');
  p();
  const rp = report.axis2.realSpillPath;
  const reduction = report.axis2.toolOutputReduction;
  if (reduction.available) {
    p(`- **Tool-output wire bytes** (product spill path \`${rp.module}\` → \`${rp.spillStoreModule}\`, standalone=\`${rp.available}\`, ceiling \`${rp.ceilingBytes}\` B, recovery tool registered=\`${rp.recoveryToolRegistered}\`, lossless recovery=\`${rp.losslessRecovery}\`): baseline ${reduction.baselineToolOutputWireBytesTotal} B → spill arm ${reduction.spillArmToolOutputWireBytesTotal} B (reduction ${reduction.reductionBytes} B, **${reduction.reductionPct}%**).`);
    p('- The replacement text is the product\'s own bounded-tool-result notice, not a harness-built truncation, and the spill artifacts were written by the product\'s tool-spill store. The surrounding OMP runtime is stubbed to invoke the extension handler directly; token count and provider behavior are not measured.');
  } else {
    p(`- No reduction figure is published: the product spill path could not run standalone (${reduction.reason}).`);
  }
  p();
  p('### By construction — not headline evidence');
  p();
  for (const outcome of report.axis2.byConstructionOutcomes) {
    p(`- \`${outcome.metric}\` (${outcome.label}, headline=${outcome.headline}) on ${outcome.arms.join(', ')}: ${JSON.stringify(outcome.values)} — ${outcome.reason}.`);
  }
  p();
  p('## Axis 3 — Thin-laptop ambiguous gate (12 templates × ' + report.axis3.repeats + ' repeats)');
  p();
  p('| metric | block | pseudonymize |');
  p('|---|---|---|');
  const b = report.axis3.results.block;
  const ps = report.axis3.results.pseudonymize;
  p(`| requests | ${b.requests} | ${ps.requests} |`);
  p(`| false-block rate (sendable) | ${b.falseBlockRatePct}% (${b.falseBlocks}/${b.sendableRequests}) | ${ps.falseBlockRatePct}% (${ps.falseBlocks}/${ps.sendableRequests}) |`);
  p(`| hard-secret block rate | ${b.hardSecretBlockRatePct}% | ${ps.hardSecretBlockRatePct}% |`);
  p(`| raw-secret leak rate | ${b.rawLeakRatePct}% (${b.rawLeakEvents}/${b.requests}) | ${ps.rawLeakRatePct}% (${ps.rawLeakEvents}/${ps.requests}) |`);
  p(`| ambiguous spans pseudonymized | ${b.ambiguousPseudonymizedSpans} | ${ps.ambiguousPseudonymizedSpans} |`);
  p(`| gate latency p50 / p95 (ms) | ${b.latencyMs.p50} / ${b.latencyMs.p95} | ${ps.latencyMs.p50} / ${ps.latencyMs.p95} |`);
  p();
  p(`- Zero false blocks under \`pseudonymize\` largely follows from the mode design: ${report.axis3.caveats.pseudonymizeZeroFalseBlocks}.`);
  p(`- Non-independent samples: ${report.axis3.caveats.nonIndependentRepeats}.`);
  p();
  p('## Console output');
  p();
  p('```');
  p(text);
  p('```');
  p();
  return `${md.join('\n')}\n`;
}

function formatReportLive(report) {
  const lines = [];
  const push = (line = '') => lines.push(line);
  const env = report.environment;
  push('Privacy-Cache-Routing Ablation (LIVE provider HTTP — measured provider usage)');
  push(`node ${env.node} | provider=${env.provider} model=${env.model} endpoint=${env.endpoint} auth=${env.authMode} (key env ${env.apiKeyEnv}) | pricing=${env.pricing ? `${env.pricing.input},${env.pricing.cached},${env.pricing.output}` : 'none'}`);
  push('scope: 6 arms x 4 synthetic sessions = 14 requests/arm (84 HTTP requests); token/cache/TTFT/wire/cost figures are measured from provider HTTP responses');
  push('');
  push('Axis 2 — Cache & spill preservation (live provider HTTP; measured provider metrics first, local replay markers second)');
  for (const arm of Object.keys(report.axis2.results)) {
    const row = report.axis2.results[arm];
    const m = row.liveMetrics;
    const flags = row.byConstructionMetrics.length ? ` [by construction: ${row.byConstructionMetrics.join(', ')}]` : '';
    const cost = m.costUsd === null ? 'n/a' : `$${m.costUsd}`;
    const cacheHit = m.cacheHitRatePct === null ? 'n/a' : `${m.cacheHitRatePct}%`;
    const cachedTokens = m.tokens.cachedPromptTokens === null ? 'n/a' : m.tokens.cachedPromptTokens;
    push(`  ${arm.padEnd(27)} cache-hit ${cacheHit} | TTFT mean ${m.ttftMs.mean} ms p50 ${m.ttftMs.p50} ms | latency mean ${m.totalLatencyMs.mean} ms | wire ${m.wireBytes.total} B (req ${m.wireBytes.requestTotal} / resp ${m.wireBytes.responseTotal}) | tokens ${m.tokens.promptTokens}/${cachedTokens}/${m.tokens.completionTokens} | cost ${cost}${flags}`);
  }
  const reduction = report.axis2.toolOutputReduction;
  if (reduction.available) {
    push(`  headline (measured_provider_http, product spill path ${report.axis2.realSpillPath.module}, standalone=${report.axis2.realSpillPath.available}, lossless=${report.axis2.realSpillPath.losslessRecovery}): provider request wire ${reduction.baselineRequestWireBytesTotal} B -> ${reduction.spillArmRequestWireBytesTotal} B (${reduction.reductionBytes} B, ${reduction.reductionPct}%)`);
  } else {
    push(`  tool-output reduction not published: ${reduction.reason}`);
  }
  push(`  cache-directive gating: ${report.axis2.cacheControlGating.label}.`);
  push(`  arm isolation: ${report.limitations.armIsolation}.`);
  push('  measured_provider_http: liveMetrics.cacheHitRatePct / ttftMs / totalLatencyMs / wireBytes / tokens / costUsd, requestWireBytesTotal (from HTTP usage fields and wall-clock timing).');
  push('  local replay, not provider: prefix digests, prompt_cache_key acceptance, pin-stable rates, toolOutputWireBytesTotal (pre-flight tool output only), by-construction metrics.');
  push('  note: cache hit rate depends on provider cache behavior (minimum prefix length, routing, eviction); non-streaming requests report first-body-chunk TTFT.');
  return lines.join('\n');
}

function buildMarkdownLive(report, text) {
  const md = [];
  const p = (line = '') => md.push(line);
  const env = report.environment;
  p('# Privacy-Cache-Routing Ablation Benchmark — Live Provider HTTP');
  p();
  p('> `kind: live_provider_http`: the 6 Axis 2 arms were sent as real HTTP requests to the configured provider endpoint. Provider token usage, cache hit rate, TTFT, total latency, wire bytes and cost are **measured from the provider HTTP responses**. Metrics marked by-construction or local replay are **not** provider measurements.');
  p();
  p('## Scope and limitations');
  p();
  p(`- Provider: \`${env.provider}\` | model: \`${env.model}\` | endpoint: \`${env.endpoint}\` | auth: \`${env.authMode}\` (key env \`${env.apiKeyEnv}\`). Key value is never written to stdout, JSON or MD.`);
  p(`- Endpoint sanitization: ${report.limitations.endpoint}.`);
  p(`- ${report.limitations.scope}.`);
  p(`- Provider usage: ${report.limitations.providerUsage}.`);
  p(`- Cache-directive gating: ${report.limitations.cacheControlGating}.`);
  p(`- Arm isolation: ${report.limitations.armIsolation}.`);
  p(`- TTFT: ${report.limitations.ttft}.`);
  p(`- Wire bytes: ${report.limitations.wireBytes}.`);
  p(`- Cost: ${report.limitations.cost}.`);
  p(`- Inputs: ${report.limitations.syntheticInputs}.`);
  p();
  p('## Axis 2 — Measured provider metrics (live HTTP)');
  p();
  const arms = Object.keys(report.axis2.results);
  p(`| metric | ${arms.join(' | ')} |`);
  p(`|${'---|'.repeat(arms.length + 1)}`);
  const m = (id) => report.axis2.results[id].liveMetrics;
  p(`| requests | ${arms.map((id) => report.axis2.results[id].requests).join(' | ')} |`);
  p(`| cache hit rate (%) | ${arms.map((id) => `${m(id).cacheHitRatePct === null ? 'n/a' : m(id).cacheHitRatePct}${m(id).cacheHitRatePct !== null && report.axis2.results[id].byConstructionMetrics.includes('liveMetrics.cacheHitRatePct') ? ' †' : ''}`).join(' | ')} |`);
  p(`| cache directive gating | ${arms.map((id) => report.axis2.results[id].cacheDirectiveGating).join(' | ')} |`);
  p(`| TTFT mean / p50 (ms) | ${arms.map((id) => `${m(id).ttftMs.mean} / ${m(id).ttftMs.p50}`).join(' | ')} |`);
  p(`| TTFT p95 (ms) | ${arms.map((id) => m(id).ttftMs.p95).join(' | ')} |`);
  p(`| total latency mean / p50 (ms) | ${arms.map((id) => `${m(id).totalLatencyMs.mean} / ${m(id).totalLatencyMs.p50}`).join(' | ')} |`);
  p(`| HTTP wire bytes total (req / resp) | ${arms.map((id) => `${m(id).wireBytes.total} (${m(id).wireBytes.requestTotal} / ${m(id).wireBytes.responseTotal})`).join(' | ')} |`);
  p(`| prompt / cached / completion tokens | ${arms.map((id) => `${m(id).tokens.promptTokens} / ${m(id).tokens.cachedPromptTokens === null ? 'n/a' : m(id).tokens.cachedPromptTokens} / ${m(id).tokens.completionTokens}`).join(' | ')} |`);
  p(`| cache creation tokens | ${arms.map((id) => m(id).tokens.cacheCreationTokens).join(' | ')} |`);
  p(`| estimated cost USD | ${arms.map((id) => (m(id).costUsd === null ? 'n/a' : m(id).costUsd)).join(' | ')} |`);
  p();
  p(`- Cache hit definition: ${m(arms[0]).cacheHitRateDefinition}.`);
  p(report.environment.provider === 'anthropic'
    ? `- Cache-directive gating († = zero cache hits by construction): ${report.axis2.cacheControlGating.label}.`
    : `- Cache-directive gating: ${report.axis2.cacheControlGating.label}.`);
  p(`- Cost definition: ${m(arms[0]).costDefinition}.`);
  p(`- Wire bytes definition: ${m(arms[0]).wireBytes.definition}.`);
  p();
  p('### Headline result (measured_provider_http)');
  p();
  const reduction = report.axis2.toolOutputReduction;
  if (reduction.available) {
    p(`- **Provider request wire bytes** (\`requestWireBytesTotal\`, distinct from pre-flight \`toolOutputWireBytesTotal\`; product spill path \`${report.axis2.realSpillPath.module}\` → \`${report.axis2.realSpillPath.spillStoreModule}\`, lossless recovery=\`${report.axis2.realSpillPath.losslessRecovery}\`): baseline ${reduction.baselineRequestWireBytesTotal} B → spill arm ${reduction.spillArmRequestWireBytesTotal} B (reduction ${reduction.reductionBytes} B, **${reduction.reductionPct}%**), measured over HTTP.`);
  } else {
    p(`- No reduction figure is published: ${reduction.reason}.`);
  }
  p();
  p('### Local replay / by-construction metrics (NOT provider measurements)');
  p();
  p(`| arm | prompt_cache_key / breakpoints accepted rate | pin stable rate | prefix drift pairs | tool-output wire bytes (pre-flight local) |`);
  p('|---|---|---|---|---|');
  for (const id of arms) {
    const row = report.axis2.results[id];
    p(`| ${id} | ${row.promptCacheKeyAcceptedRatePct}% (${row.liveCacheControlBreakpointsTotal} breakpoints) | ${row.pinStableRatePct}% | ${row.prefixDriftEvents.prefixChanged}/${row.prefixDriftEvents.turnPairs} | ${row.toolOutputWireBytesTotal} |`);
  }
  p();
  for (const outcome of report.axis2.byConstructionOutcomes) {
    p(`- \`${outcome.metric}\` (${outcome.label}, headline=${outcome.headline}) on ${outcome.arms.join(', ')}: ${JSON.stringify(outcome.values)} — ${outcome.reason}.`);
  }
  p();
  p('## Console output');
  p();
  p('```');
  p(text);
  p('```');
  p();
  return `${md.join('\n')}\n`;
}

const USAGE = 'Usage: node scripts/benchmark-privacy-cache.mjs [--mode local|live] [--json out.json] [--md out.md]\n'
  + '  --mode local|live          local (default) = local_module_replay; live = live_provider_http\n'
  + '  live flags: --endpoint <url> --model <id> [--provider openai|anthropic] [--api-key-env <ENV_VAR>]\n'
  + '              [--timeout-ms <ms>] [--pricing input,cached,output] [--allow-no-auth]';

function parseArgs(argv) {
  const options = {
    mode: 'local', json: null, md: null, endpoint: null, model: null,
    provider: LIVE_DEFAULTS.provider, apiKeyEnv: null, timeoutMs: LIVE_DEFAULTS.timeoutMs,
    pricing: null, allowNoAuth: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? null : arg.slice(eq + 1);
    const value = () => {
      if (inline !== null) return inline;
      index += 1;
      return argv[index];
    };
    if (flag === '--allow-no-auth') { options.allowNoAuth = true; continue; }
    if (flag === '--help' || flag === '-h') { console.log(USAGE); process.exit(0); }
    if (flag === '--mode') { options.mode = value(); continue; }
    if (flag === '--json') { options.json = value(); continue; }
    if (flag === '--md') { options.md = value(); continue; }
    if (flag === '--endpoint') { options.endpoint = value(); continue; }
    if (flag === '--model') { options.model = value(); continue; }
    if (flag === '--provider') { options.provider = value(); continue; }
    if (flag === '--api-key-env') { options.apiKeyEnv = value(); continue; }
    if (flag === '--timeout-ms') { options.timeoutMs = Number(value()); continue; }
    if (flag === '--pricing') { options.pricing = value(); continue; }
  }
  return options;
}

async function buildLocalReport(slm, spillRoot) {
  return {
    kind: 'local_module_replay',
    notes: 'No remote LLM call and no token/cost estimate: every figure is measured by executing local modules on this host (screenOutbound, maskString/restoreString, vault, prompt-cache, session-pin, the product tool spill extension and tool-spill store).',
    limitations: {
      scope: 'local module replay: repository modules executed on this host; no LLM or provider API call is made',
      syntheticInputs: 'all inputs are synthetic. Axis 1: 7 JS snippets. Axis 2: 4 synthetic multi-turn sessions, 14 requests per arm, one factor changed at a time. Axis 3: 12 request templates x 12 repeats (plus 2 warmup passes per mode).',
      unmeasured: 'no provider cache hit rate, time-to-first-token (TTFT), token count or cost is measured; prefix digests are local byte comparisons made by gateway/lib/prompt-cache.mjs',
      slm: slm.available ? 'SLM probe reports available=true on this host' : `no SLM installed: probeSlm() reports available=false (${slm.reason})`,
      repeatsNotIndependent: 'Axis 3 repeats of a template reuse the identical synthetic body and are not independent samples; effective sample size is the template count',
      pseudonymizeDesign: 'Axis 3 zero false blocks under pseudonymize largely follows from the mode design (ambiguous spans are masked and sent instead of blocked); it is not evidence of detector accuracy by itself',
    },
    generatedAt: new Date().toISOString(),
    environment: {
      node: process.version,
      platform: process.platform,
      slm: { available: slm.available, reason: slm.reason, installed: slm.installed, runner: slm.runner, deadlineMs: slm.deadlineMs },
      spillThresholdBytes: SPILL_THRESHOLD_BYTES,
      privacyCodes: PRIVACY_CODES,
    },
    axis1: runAxis1(),
    axis2: await runAxis2(spillRoot),
    axis3: await runAxis3(),
  };
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.mode !== 'local' && options.mode !== 'live') {
    throw failClosed(`--mode must be local or live (got ${options.mode})`);
  }
  const live = options.mode === 'live' ? resolveLiveOptions(options) : null;
  const base = process.env.MIXDOG_SCRATCH || tmpdir();
  mkdirSync(base, { recursive: true });
  const spillRoot = mkdtempSync(join(base, 'privacy-cache-bench-'));
  try {
    const slm = probeSlm();
    const report = live ? await buildLiveReport(live, spillRoot, slm) : await buildLocalReport(slm, spillRoot);
    const text = live ? formatReportLive(report) : formatReport(report);
    console.log(text);
    if (options.json) {
      mkdirSync(dirname(options.json), { recursive: true });
      writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`\nJSON written to ${options.json}`);
    }
    if (options.md) {
      mkdirSync(dirname(options.md), { recursive: true });
      writeFileSync(options.md, live ? buildMarkdownLive(report, text) : buildMarkdown(report, text), 'utf8');
      console.log(`Markdown written to ${options.md}`);
    }
  } finally {
    try { rmSync(spillRoot, { recursive: true, force: true }); } catch { /* temp spill dir cleanup */ }
  }
}

main().catch((error) => {
  if (error?.failClosed) console.error(`error: ${error.message}`);
  else console.error(error?.stack || String(error));
  process.exitCode = 1;
});

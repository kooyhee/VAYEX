import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  DEFAULT_AMBIGUOUS_MODE,
  DEFAULT_PRESET,
  DEFAULT_ROUTE,
  PRESETS,
  approvalModeForPreset,
  checkTurnBudget,
  createPolicyStore,
  enforceCoreArgsPolicy,
  evaluateCommandGuardrail,
} from '../control/policy.mjs';
import { createSessionStore } from '../control/sessions.mjs';
import { createTurnStore } from '../control/turns.mjs';
import { createBridge, resolveCoreArgs } from '../server.mjs';
import { createInference } from '../lib/inference.mjs';
import { runVerification, scrubSensitiveEnv } from '../dx/auto-verify.mjs';
import { createDxRouter } from '../dx/routes.mjs';

test('policy SSOT defaults to autopilot, maps presets to approval modes, and enforces guardrails', () => {
  assert.equal(DEFAULT_PRESET, 'autopilot');
  assert.equal(DEFAULT_ROUTE, 'any_cloud');
  assert.equal(DEFAULT_AMBIGUOUS_MODE, 'pseudonymize');
  assert.equal(approvalModeForPreset('careful'), 'always-ask');
  assert.equal(approvalModeForPreset('balanced'), 'write');
  assert.equal(approvalModeForPreset('autopilot'), 'yolo');
  assert.ok(PRESETS.autopilot.destructiveDenyRules.length > 0);
  assert.ok(PRESETS.autopilot.budgetCaps.maxTurns > 0);

  const mapped = resolveCoreArgs(['--no-title', '--approval-mode', 'yolo', '--config', 'omp-overlay.yml'], 'careful');
  assert.equal(mapped.includes('--approval-mode'), true);
  assert.equal(mapped[mapped.indexOf('--approval-mode') + 1], 'always-ask');
  assert.equal(mapped.filter((x) => x === '--approval-mode').length, 1);

  assert.throws(
    () => enforceCoreArgsPolicy(['--dangerously-skip-permissions'], 'autopilot'),
    /Disallowed destructive core flag/,
  );

  const blockedCmd = evaluateCommandGuardrail('rm -rf /', { preset: 'autopilot' });
  assert.equal(blockedCmd.allowed, false);
  assert.equal(blockedCmd.ruleId, 'rm_rf_root_or_home');

  const safeCmd = evaluateCommandGuardrail('npm test', { preset: 'autopilot' });
  assert.equal(safeCmd.allowed, true);

  assert.equal(checkTurnBudget({ turnsInSession: 50 }, { preset: 'autopilot' }).allowed, false);
  assert.equal(checkTurnBudget({ turnsInSession: 10 }, { preset: 'autopilot' }).allowed, true);
});

test('policy store persists overrides atomically and locks configured workspace against clearing', () => {
  const root = mkdtempSync(join(tmpdir(), 'ctl-policy-'));
  const wsA = join(root, 'wsA');
  const wsB = join(root, 'wsB');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  try {
    const store1 = createPolicyStore({ stateDir: root, initialWorkspace: wsA });
    assert.equal(store1.get().revision, 1);
    assert.equal(store1.get().preset, 'autopilot');
    assert.equal(store1.get().ambiguousMode, 'pseudonymize');
    assert.equal(store1.get().workspace, resolve(wsA));

    const updated = store1.update({
      workspace: wsB,
      preset: 'balanced',
      route: 'zdr_cloud',
      ambiguousMode: 'block',
    });
    assert.equal(updated.revision, 2);
    assert.equal(updated.workspace, resolve(wsB));
    assert.equal(updated.preset, 'balanced');
    assert.equal(updated.route, 'zdr_cloud');
    assert.equal(updated.ambiguousMode, 'block');

    assert.throws(() => store1.update({ workspace: null }), /cannot be cleared/);

    const store2 = createPolicyStore({ stateDir: root, initialWorkspace: wsA });
    assert.equal(store2.get().revision, 2);
    assert.equal(store2.get().workspace, resolve(wsB));
    assert.equal(store2.get().preset, 'balanced');
    assert.equal(store2.get().route, 'zdr_cloud');
    assert.equal(store2.get().ambiguousMode, 'block');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('sessions and turns persist atomically across restarts', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctl-sessions-'));
  try {
    const policy = createPolicyStore({ stateDir: root, initialWorkspace: root });
    const sessions1 = createSessionStore({ stateDir: root, getPolicy: () => policy.get() });
    const created = await sessions1.upsert({
      id: 'sess-1',
      title: '첫 작업',
      draft: '작성 중인 프롬프트',
    });
    assert.equal(created.preset, 'autopilot');
    assert.equal(created.route, 'any_cloud');
    assert.equal(created.policyRevision, 1);
    assert.equal(created.draft, '작성 중인 프롬프트');

    const turns1 = createTurnStore({ stateDir: root });
    turns1.record({
      sessionId: 'sess-1',
      turnId: 'turn-1',
      policyRevision: 1,
      role: 'backend',
      route: 'any_cloud',
      preset: 'autopilot',
      primaryModel: 'combo/worker',
    });
    await turns1.flush();

    const sessions2 = createSessionStore({ stateDir: root, getPolicy: () => policy.get() });
    const loaded = sessions2.get('sess-1');
    assert.equal(loaded.title, '첫 작업');
    assert.equal(loaded.draft, '작성 중인 프롬프트');

    const turns2 = createTurnStore({ stateDir: root });
    const loadedTurn = turns2.get('sess-1', 'turn-1');
    assert.equal(loadedTurn.policyRevision, 1);
    assert.equal(loadedTurn.role, 'backend');
    assert.equal(loadedTurn.route, 'any_cloud');
    assert.equal(loadedTurn.preset, 'autopilot');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('server control API, turn recording, and ambiguousMode wiring work end-to-end', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ctl-srv-'));
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  const workspace2 = join(root, 'workspace2');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(workspace2, { recursive: true });

  const capturedGates = [];
  let noteFrameCalls = 0;
  let noteFrameConcurrent = 0;
  let noteFrameMaxConcurrent = 0;

  const app = await createBridge({
    mock: true,
    config: {
      stateDir,
      coreCwd: workspace,
      previewRoot: workspace,
      inference: {
        route: { default: 'any_cloud' },
        quota: { identity_header: 'x-user-id', ledger_path: join(stateDir, 'quota.json') },
        logging: { level: 'warn', file: null, log_request_bodies: false },
        upstreams: [{
          id: 'stub-local',
          class: 'server_local',
          kind: 'openai',
          base_url: 'http://127.0.0.1:8799/local/v1',
          auth_mode: 'none',
          models: [{
            id: 'stub-chat',
            capabilities: ['chat'],
            zero_data_retention: true,
            training_opt_out: true,
            context_window: 32768,
            thinking_limit: 8192,
          }],
        }],
      },
    },
    dxRouter: {
      async handle() { return false; },
      async noteFrame() {
        noteFrameCalls += 1;
        noteFrameConcurrent += 1;
        noteFrameMaxConcurrent = Math.max(noteFrameMaxConcurrent, noteFrameConcurrent);
        await new Promise((r) => setTimeout(r, 15));
        noteFrameConcurrent -= 1;
      },
    },
  });

  const url = await app.start(0);
  t.after(async () => {
    await app.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });

  const getPolicyRes = await fetch(`${url}/api/control/policy`);
  assert.equal(getPolicyRes.status, 200);
  const policyBody = await getPolicyRes.json();
  assert.equal(policyBody.ok, true);
  const initialPolicy = policyBody.policy;
  assert.equal(initialPolicy.preset, 'autopilot');
  assert.equal(initialPolicy.ambiguousMode, 'pseudonymize');
  assert.equal(initialPolicy.workspace, resolve(workspace));
  assert.equal(initialPolicy.coreCwd, resolve(workspace));
  assert.equal(initialPolicy.previewRoot, resolve(workspace));
  assert.ok(initialPolicy.presets.careful && initialPolicy.presets.balanced && initialPolicy.presets.autopilot);

  const patchRes = await fetch(`${url}/api/control/policy`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({
      workspace: workspace2,
      preset: 'balanced',
      route: 'zdr_cloud',
      ambiguousMode: 'block',
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = await patchRes.json();
  assert.equal(patched.ok, true);
  assert.equal(patched.policy.revision, 2);
  assert.equal(patched.policy.workspace, resolve(workspace2));
  assert.equal(patched.policy.preset, 'balanced');

  const createSess = await fetch(`${url}/api/control/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ id: 'api-sess-1', title: 'API 세션', draft: '초안 텍스트' }),
  });
  assert.equal(createSess.status, 200);
  assert.equal((await createSess.json()).ok, true);

  const listSess = await fetch(`${url}/api/control/sessions`);
  assert.equal(listSess.status, 200);
  const listed = await listSess.json();
  assert.equal(listed.ok, true);
  assert.ok(listed.sessions.some((s) => s.id === 'api-sess-1' && s.draft === '초안 텍스트'));
  assert.equal(listed.drafts['api-sess-1'], '초안 텍스트');
  assert.equal(listed.activeSessionId, 'api-sess-1');

  const pathSess = await fetch(`${url}/api/control/sessions/api-sess-1`);
  assert.equal(pathSess.status, 200);
  const pathSessBody = await pathSess.json();
  assert.equal(pathSessBody.ok, true);
  assert.equal(pathSessBody.session.id, 'api-sess-1');
  assert.ok(Array.isArray(pathSessBody.turns));
  assert.equal((await fetch(`${url}/api/control/sessions/does-not-exist`)).status, 404);

  // Connect WebSocket, send a prompt, verify TurnPlan recorded + serialized noteFrame + destructive block
  const ws = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const frames = [];
  ws.addEventListener('message', (ev) => frames.push(JSON.parse(ev.data)));
  await new Promise((ok) => {
    const check = () => {
      if (frames.some((f) => f.type === 'bridge_ready')) ok();
      else setTimeout(check, 20);
    };
    check();
  });

  const hello = frames.find((f) => f.type === 'bridge_connected');
  assert.equal(hello.preset, 'balanced');
  assert.equal(hello.policyRevision, 2);
  assert.equal(hello.ambiguousMode, 'block');

  ws.send(JSON.stringify({ id: 'turn-api-1', type: 'prompt', message: '테스트 코드를 실행해줘' }));
  await new Promise((ok) => {
    const check = () => {
      if (frames.some((f) => f.type === 'prompt_result' && f.id === 'turn-api-1')) ok();
      else setTimeout(check, 20);
    };
    check();
  });
  assert.ok(noteFrameCalls >= 1);
  assert.equal(noteFrameMaxConcurrent, 1, 'noteFrame invocations must be serialized cleanly');

  const turnRecord = app.turnStore.get(hello.sessionId, 'turn-api-1');
  assert.ok(turnRecord);
  assert.equal(turnRecord.policyRevision, 2);
  assert.equal(turnRecord.preset, 'balanced');

  const turnsRes = await fetch(`${url}/api/control/turns?sessionId=${hello.sessionId}`);
  assert.equal(turnsRes.status, 200);
  const turnsBody = await turnsRes.json();
  assert.equal(turnsBody.ok, true);
  const listedTurn = turnsBody.turns.find((entry) => entry.turnId === 'turn-api-1');
  assert.ok(listedTurn, 'GET /api/control/turns returns the recorded turn ledger');
  assert.equal(listedTurn.policyRevision, 2);
  assert.equal(listedTurn.preset, 'balanced');
  assert.equal(listedTurn.primaryModel, turnRecord.primaryModel);
  assert.equal((await fetch(`${url}/api/control/turns`, { method: 'POST' })).status, 405);

  // The pre-execution guardrail lives in the omp extension (`tool_call`); ordinary chat
  // text containing destructive words must reach the core instead of being refused here.
  ws.send(JSON.stringify({ id: 'turn-ordinary-1', type: 'prompt', message: 'why does the shutdown handler hang?' }));
  await new Promise((ok) => {
    const check = () => {
      if (frames.some((f) => f.type === 'prompt_result' && f.id === 'turn-ordinary-1')) ok();
      else setTimeout(check, 20);
    };
    check();
  });
  assert.equal(frames.some((f) => f.id === 'turn-ordinary-1' && f.success === false), false);
  assert.equal(frames.some((f) => f.id === 'turn-ordinary-1' && f.type === 'bridge_error'), false);

  const delSess = await fetch(`${url}/api/control/sessions?id=api-sess-1`, {
    method: 'DELETE',
    headers: { Origin: url },
  });
  assert.equal(delSess.status, 200);
  assert.equal((await delSess.json()).ok, true);
  assert.equal((await fetch(`${url}/api/control/sessions?id=api-sess-1`)).status, 404);

  // The same delete is reachable through the resource path form.
  const createSess2 = await fetch(`${url}/api/control/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ id: 'api-sess-2', title: '삭제 대상' }),
  });
  assert.equal(createSess2.status, 200);
  const delPath = await fetch(`${url}/api/control/sessions/api-sess-2`, {
    method: 'DELETE',
    headers: { Origin: url },
  });
  assert.equal(delPath.status, 200);
  assert.equal((await fetch(`${url}/api/control/sessions/api-sess-2`)).status, 404);
  assert.equal((await delPath.json()).deleted, 'api-sess-2');

  // The policy endpoint accepts PATCH/POST/PUT as one update operation.
  const putPolicy = await fetch(`${url}/api/control/policy`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ preset: 'careful', ambiguousMode: 'pseudonymize' }),
  });
  assert.equal(putPolicy.status, 200);
  const putBody = await putPolicy.json();
  assert.equal(putBody.ok, true);
  assert.equal(putBody.policy.revision, 3);
  assert.equal(putBody.policy.preset, 'careful');
  assert.equal(putBody.policy.approvalMode, 'always-ask');

  const postPolicy = await fetch(`${url}/api/control/policy`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ route: 'any_cloud' }),
  });
  assert.equal(postPolicy.status, 200);
  assert.equal((await postPolicy.json()).policy.route, 'any_cloud');

  const badPolicy = await fetch(`${url}/api/control/policy`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ preset: 'reckless' }),
  });
  assert.equal(badPolicy.status, 400);
  assert.equal((await badPolicy.json()).error, 'INVALID_PRESET');
  ws.close();

  // Verify inference passes ambiguousMode into screenOutbound
  const infRoot = mkdtempSync(join(tmpdir(), 'ctl-inf-'));
  try {
    const inf = createInference({
      raw: {
        quota: { identity_header: 'x-user-id', ledger_path: join(infRoot, 'quota-ledger.json') },
        logging: { level: 'warn', file: null, log_request_bodies: false },
        upstreams: [{
          id: 'stub-local',
          class: 'server_local',
          kind: 'openai',
          base_url: 'http://127.0.0.1:8799/local/v1',
          auth_mode: 'none',
          models: [{ id: 'stub-chat', capabilities: ['chat'], zero_data_retention: true, training_opt_out: true }],
        }],
      },
      appRoot: resolve('.'),
      stateDir: infRoot,
      sessions: new Map(),
      getPolicy: () => ({ ambiguousMode: 'pseudonymize' }),
      privacyGate: async (args) => {
        capturedGates.push(args);
        return { action: 'blocked', status: 422, code: 'privacy_guard_blocked', reason: 'probe', body: args.body, report: {} };
      },
    });
    const fakeReq = new (await import('node:events')).EventEmitter();
    fakeReq.url = '/v1/chat/completions';
    fakeReq.method = 'POST';
    fakeReq.headers = { 'content-type': 'application/json', 'x-user-id': 'local-user', 'x-route': 'local_only' };
    const fakeRes = { statusCode: 200, headers: {}, setHeader() {}, writeHead(c) { this.statusCode = c; }, write() {}, end() {} };
    queueMicrotask(() => {
      fakeReq.emit('data', Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })));
      fakeReq.emit('end');
    });
    await inf.handle(fakeReq, fakeRes);
    assert.equal(capturedGates.length, 1);
    assert.equal(capturedGates[0].ambiguousMode, 'pseudonymize');

    // Background model with external endpoint routes through local /v1 gateway by default
    inf.prepareRuntime('http://127.0.0.1:4317/v1', {
      enabled: true,
      provider: 'harness-local-small',
      model: 'small-background',
      endpoint: 'https://api.example.com/v1',
    });
    const modelsJson = JSON.parse(readFileSync(inf.modelsFile, 'utf8'));
    assert.equal(modelsJson.providers['harness-local-small'].baseUrl, 'http://127.0.0.1:4317/v1');
  } finally {
    rmSync(infRoot, { recursive: true, force: true });
  }
});

test('auto-verify scrubs sensitive env vars and dx verify/run rejects unapproved commands', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ctl-verify-'));
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({
    name: 'verify-app',
    scripts: { test: 'node -e "process.exit(0)"' },
  }));

  try {
    const scrubbed = scrubSensitiveEnv({
      PATH: process.env.PATH,
      OPENAI_API_KEY: 'sk-test-123',
      ANTHROPIC_AUTH_TOKEN: 'ant-123',
      AWS_ACCESS_KEY_ID: 'AKIA123',
      MY_SECRET_VALUE: 'sec',
      DB_PASSWORD: 'pw',
      SAFE_VAR: 'keep-me',
    });
    assert.equal(scrubbed.SAFE_VAR, 'keep-me');
    assert.equal(scrubbed.OPENAI_API_KEY, undefined);
    assert.equal(scrubbed.ANTHROPIC_AUTH_TOKEN, undefined);
    assert.equal(scrubbed.AWS_ACCESS_KEY_ID, undefined);
    assert.equal(scrubbed.MY_SECRET_VALUE, undefined);
    assert.equal(scrubbed.DB_PASSWORD, undefined);

    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = 'must-not-leak';
    try {
      const res = await runVerification({
        projectRoot: workspace,
        command: 'node -e "console.log(String(process.env.OPENAI_API_KEY))"',
        timeoutMs: 5000,
      });
      assert.equal(res.status, 'passed');
      assert.equal(res.stdout.trim(), 'undefined');
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }

    const router = createDxRouter({ projectRoot: workspace, stateDir });
    const http = await import('node:http');
    const srv = http.createServer(async (req, res) => {
      if (!(await router.handle(req, res))) {
        res.writeHead(404);
        res.end();
      }
    });
    await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
    const base = `http://127.0.0.1:${srv.address().port}`;
    try {
      const blocked = await fetch(`${base}/api/dx/verify/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectRoot: workspace, command: 'whoami && dir' }),
      });
      assert.equal(blocked.status, 403);
      assert.equal((await blocked.json()).error, 'verify_command_not_allowed');

      const allowedDetected = await fetch(`${base}/api/dx/verify/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectRoot: workspace, command: 'npm test' }),
      });
      assert.equal(allowedDetected.status, 200);
      assert.equal((await allowedDetected.json()).status, 'passed');

      // Shell metacharacters are refused even when the prefix looks like a test command.
      const injected = await fetch(`${base}/api/dx/verify/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectRoot: workspace, command: 'npm test; whoami' }),
      });
      assert.equal(injected.status, 403);

      const explained = await fetch(`${base}/api/dx/explain-error`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ error: 'Error: Cannot find module \'express\'' }),
      });
      assert.equal(explained.status, 200);
      assert.ok((await explained.json()).cause);

      const revertMissing = await fetch(`${base}/api/dx/snapshot/revert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 'never-recorded', filePath: 'package.json' }),
      });
      assert.equal(revertMissing.status, 404);
      assert.ok((await revertMissing.json()).error);
    } finally {
      await new Promise((ok) => srv.close(ok));
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

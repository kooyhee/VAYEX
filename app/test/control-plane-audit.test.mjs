import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';
import { createPolicyStore, enforceCoreArgsPolicy } from '../control/policy.mjs';
import { evaluateToolCall } from '../control/guardrail-extension.mjs';
import { createBridge } from '../server.mjs';
import { createDxRouter } from '../dx/routes.mjs';

function tempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) };
}

function inferenceConfig(stateDir, routeDefault = 'any_cloud') {
  return {
    route: { default: routeDefault },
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
    }, {
      id: 'zdr-stub',
      class: 'proxy',
      kind: 'openai',
      base_url: 'https://zdr.invalid/v1',
      auth_mode: 'none',
      models: [{
        id: 'zdr-chat',
        capabilities: ['chat'],
        zero_data_retention: true,
        training_opt_out: true,
        context_window: 131072,
        thinking_limit: 8192,
      }],
    }],
  };
}

async function withRouter(router, run) {
  const server = http.createServer(async (req, res) => {
    if (!(await router.handle(req, res))) {
      res.writeHead(404);
      res.end('Not found');
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  try {
    return await run(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

async function connectBlank(url) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const frames = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(event.data)));
  await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('bridge_connected timed out')), 5000);
    const check = () => {
      if (frames.some((frame) => frame.type === 'bridge_connected')) { clearTimeout(timer); done(); }
      else setTimeout(check, 10);
    };
    check();
  });
  return { socket, frames };
}

for (const route of ['local_only', 'zdr_cloud']) test(`configured ${route} is effective in policy and /api/config`, async (t) => {
  const { root, cleanup } = tempRoot('audit-route-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const app = await createBridge({
    mock: true,
    config: { stateDir, coreCwd: workspace, previewRoot: workspace, inference: inferenceConfig(stateDir, route) },
  });
  t.after(async () => { await app.close(); cleanup(); });
  const url = await app.start(0);
  const policy = await (await fetch(`${url}/api/control/policy`)).json();
  assert.equal(policy.policy.route, route);
  const config = await (await fetch(`${url}/api/config`)).json();
  assert.equal(config.policy.route, route);
  assert.equal(config.defaultRoute, route);
  app.policyStore.update({ route: 'any_cloud' });
  assert.equal((await (await fetch(`${url}/api/config`)).json()).defaultRoute, 'any_cloud');
});

test('finding 2: only user-set fields persist; legacy full snapshots still load', () => {
  const { root, cleanup } = tempRoot('audit-policy-');
  const wsA = join(root, 'wsA');
  const wsB = join(root, 'wsB');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  try {
    const store1 = createPolicyStore({
      stateDir: root,
      initialCoreCwd: wsA,
      initialPreviewRoot: wsB,
      initialPreset: 'autopilot',
      initialPresetExplicit: false,
      initialRoute: 'local_only',
    });
    store1.update({ route: 'zdr_cloud' });
    const saved = JSON.parse(readFileSync(join(root, 'control', 'policy.json'), 'utf8'));
    assert.equal(Object.hasOwn(saved, 'workspace'), false);
    assert.equal(Object.hasOwn(saved, 'preset'), false);
    assert.equal(saved.overrides.route, 'zdr_cloud');

    const store2 = createPolicyStore({
      stateDir: root,
      initialCoreCwd: wsB,
      initialPreviewRoot: wsA,
      initialPreset: 'autopilot',
      initialPresetExplicit: false,
      initialRoute: 'local_only',
    });
    const reloaded = store2.get();
    assert.equal(reloaded.coreCwd, resolve(wsB), 'OMP_WORKSPACE/config is honored after restart');
    assert.equal(reloaded.previewRoot, resolve(wsA));
    assert.equal(reloaded.presetExplicit, false, 'default preset was not marked operator-explicit');
    assert.equal(reloaded.route, 'zdr_cloud');
    const kept = enforceCoreArgsPolicy(
      ['--approval-mode', 'always-ask'],
      reloaded.presetExplicit ? reloaded : { ...reloaded, preset: null },
    );
    assert.equal(kept[kept.indexOf('--approval-mode') + 1], 'always-ask',
      'operator always-ask survives when the user only saved a route');
  } finally {
    cleanup();
  }

  const legacyRoot = mkdtempSync(join(tmpdir(), 'audit-policy-legacy-'));
  try {
    const wsLegacy = join(legacyRoot, 'legacy');
    mkdirSync(join(legacyRoot, 'control'), { recursive: true });
    mkdirSync(wsLegacy, { recursive: true });
    writeFileSync(join(legacyRoot, 'control', 'policy.json'), JSON.stringify({
      revision: 4,
      workspace: wsLegacy,
      preset: 'careful',
      route: 'local_only',
      ambiguousMode: 'block',
      updatedAt: 123,
    }), 'utf8');
    const legacy = createPolicyStore({ stateDir: legacyRoot, initialCoreCwd: legacyRoot }).get();
    assert.equal(legacy.revision, 4);
    assert.equal(legacy.workspace, resolve(wsLegacy));
    assert.equal(legacy.preset, 'careful');
    assert.equal(legacy.presetExplicit, true);
    assert.equal(legacy.route, 'local_only');
    assert.equal(legacy.ambiguousMode, 'block');
  } finally {
    rmSync(legacyRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('finding 3: snapshots, diffs, reverts and rollbacks stay bound to their captured root', async (t) => {
  const { root, cleanup } = tempRoot('audit-snapshot-');
  const wsA = join(root, 'wsA');
  const wsB = join(root, 'wsB');
  const stateDir = join(root, 'state');
  mkdirSync(wsA, { recursive: true });
  mkdirSync(wsB, { recursive: true });
  await writeFile(join(wsA, 'app.js'), 'A-base\n', 'utf8');
  await writeFile(join(wsA, 'extra.js'), 'extra-base\n', 'utf8');
  await writeFile(join(wsB, 'app.js'), 'B-base\n', 'utf8');
  let activeRoot = wsA;
  const router = createDxRouter({
    projectRoot: wsA,
    editRoot: wsA,
    stateDir,
    getProjectRoot: () => activeRoot,
    getEditRoot: () => activeRoot,
  });
  t.after(cleanup);
  await withRouter(router, async (base) => {
    await router.noteFrame('task-a', {
      type: 'tool_execution_start', toolName: 'edit', args: { file_path: join(wsA, 'app.js') },
    }, wsA);
    await writeFile(join(wsA, 'app.js'), 'A-edited\n', 'utf8');

    activeRoot = wsB;
    await router.noteFrame('task-b', {
      type: 'tool_execution_start', toolName: 'edit', args: { file_path: join(wsB, 'app.js') },
    }, wsB);
    await writeFile(join(wsB, 'app.js'), 'B-edited\n', 'utf8');

    // The still-running A session keeps its own root after the global switch.
    await router.noteFrame('task-a', {
      type: 'tool_execution_start', toolName: 'edit', args: { file_path: join(wsA, 'extra.js') },
    }, wsA);
    await writeFile(join(wsA, 'extra.js'), 'extra-edited\n', 'utf8');

    const diff = await (await fetch(`${base}/api/dx/snapshot/diff?taskId=task-a`)).json();
    const appDiff = diff.files.find((file) => file.path === 'app.js');
    assert.equal(appDiff.afterContent, 'A-edited\n', 'diff reads the captured root, not the switched one');

    const restarted = createDxRouter({ projectRoot: wsB, stateDir });
    await withRouter(restarted, async url => {
      const revert = await fetch(`${url}/api/dx/snapshot/revert`, { method:'POST', body: JSON.stringify({ taskId:'task-a', filePath:'extra.js' }) });
      assert.equal(revert.status, 200);
      assert.equal(readFileSync(join(wsA, 'extra.js'), 'utf8'), 'extra-base\n');
      assert.equal(existsSync(join(wsB, 'extra.js')), false);
    });
    const rollback = await fetch(`${base}/api/dx/snapshot/rollback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: 'task-a' }),
    });
    assert.equal(rollback.status, 200);
    assert.equal(readFileSync(join(wsA, 'app.js'), 'utf8'), 'A-base\n');
    assert.equal(readFileSync(join(wsA, 'extra.js'), 'utf8'), 'extra-base\n');
    assert.equal(readFileSync(join(wsB, 'app.js'), 'utf8'), 'B-edited\n', 'rollback never writes A into B');
  });
});

test('finding 4: guardrail runs on bash tool_call commands and blocks force push anywhere in args', () => {
  const call = (command) => evaluateToolCall({ type: 'tool_call', toolName: 'bash', input: { command } }, {});
  for (const command of ['git push --force', 'git push origin main --force', 'git -C repo push origin main -f', 'git push -f origin']) {
    assert.equal(call(command)?.block, true, command);
    assert.match(call(command).reason, /git_destructive_history/);
  }
  assert.equal(call('shutdown /s /t 0')?.block, true);
  assert.equal(call('echo "why does the shutdown handler hang?"'), undefined);
  assert.equal(call('git commit -m "fix shutdown"'), undefined);
  assert.equal(evaluateToolCall({ type: 'tool_call', toolName: 'read', input: { file_path: 'rm -rf /' } }, {}), undefined);
});

test('finding 5: coreCwd and previewRoot are both honored; previewRoot alone leaves core cwd fallback', async (t) => {
  const { root, cleanup } = tempRoot('audit-cwd-');
  const stateDir = join(root, 'state');
  const coreCwd = join(root, 'core');
  const previewRoot = join(root, 'preview');
  mkdirSync(coreCwd, { recursive: true });
  mkdirSync(previewRoot, { recursive: true });
  const both = await createBridge({ mock: true, config: { stateDir, coreCwd, previewRoot } });
  t.after(async () => { await both.close(); cleanup(); });
  await both.start(0);
  const bothPolicy = both.policyStore.get();
  assert.equal(bothPolicy.coreCwd, resolve(coreCwd));
  assert.equal(bothPolicy.previewRoot, resolve(previewRoot));

  const { root: root2, cleanup: cleanup2 } = tempRoot('audit-cwd2-');
  const onlyPreview = join(root2, 'preview-only');
  mkdirSync(onlyPreview, { recursive: true });
  const app2 = await createBridge({ mock: true, config: { stateDir: join(root2, 'state'), previewRoot: onlyPreview } });
  t.after(async () => { await app2.close(); cleanup2(); });
  await app2.start(0);
  const policy2 = app2.policyStore.get();
  assert.equal(policy2.previewRoot, resolve(onlyPreview));
  assert.equal(policy2.coreCwd, null, 'only previewRoot configured keeps HEAD core cwd fallback, not previewRoot');
});

test('finding 6: blank WebSocket connections neither persist nor become active sessions', async (t) => {
  const { root, cleanup } = tempRoot('audit-sessions-');
  const stateDir = join(root, 'state');
  const app = await createBridge({ mock: true, config: { stateDir } });
  t.after(async () => { await app.close(); cleanup(); });
  const url = await app.start(0);
  await fetch(`${url}/api/control/sessions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: url },
    body: JSON.stringify({ id: 'real-session', title: '실제 작업', draft: '초안' }),
  });
  const blank = await connectBlank(url);
  const blankId = blank.frames.find((frame) => frame.type === 'bridge_connected').sessionId;
  blank.socket.close();
  const second = await connectBlank(url);
  second.socket.close();
  const list = await (await fetch(`${url}/api/control/sessions`)).json();
  assert.equal(list.sessions.some((entry) => entry.id === blankId), false);
  assert.equal(list.sessions.some((entry) => entry.id === 'real-session'), true, 'real sessions are preserved');
  assert.equal(list.activeSessionId, 'real-session');
});

test('finding 7: queued final frames are delivered before the terminal bridge error', { timeout: 15000 }, async (t) => {
  const { root, cleanup } = tempRoot('audit-framequeue-');
  const stateDir = join(root, 'state');
  const app = await createBridge({
    mock: true,
    config: { stateDir },
    dxRouter: {
      async handle() { return false; },
      async noteFrame() { await new Promise((done) => setTimeout(done, 60)); },
    },
  });
  t.after(async () => { await app.close(); cleanup(); });
  const url = await app.start(0);
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/ws');
  const frames = [];
  socket.addEventListener('message', (event) => frames.push(JSON.parse(event.data)));
  await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('bridge_ready timed out')), 5000);
    const check = () => {
      if (frames.some((frame) => frame.type === 'bridge_ready')) { clearTimeout(timer); done(); }
      else setTimeout(check, 10);
    };
    check();
  });
  socket.send(JSON.stringify({ id: 'crash-1', type: 'prompt', message: '/crash' }));
  await new Promise((done, fail) => {
    const timer = setTimeout(() => fail(new Error('terminal bridge_error timed out')), 8000);
    const check = () => {
      if (frames.some((frame) => frame.type === 'bridge_error')) { clearTimeout(timer); done(); }
      else setTimeout(check, 10);
    };
    check();
  });
  socket.close();
  const errorIndex = frames.findIndex((frame) => frame.type === 'bridge_error');
  const messageEndIndex = frames.findIndex((frame) => frame.type === 'message_end');
  assert.ok(messageEndIndex >= 0, 'the queued frame was delivered');
  assert.ok(messageEndIndex < errorIndex, 'queued frames arrive before bridge_error');
});

test('finding 8: HTTP verify/run ignores body.env so callers cannot set NODE_OPTIONS', async (t) => {
  const { root, cleanup } = tempRoot('audit-verify-env-');
  const workspace = join(root, 'workspace');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  const marker = join(root, 'env-boom.txt');
  const boom = join(workspace, 'boom.cjs');
  writeFileSync(boom, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, 'utf8');
  const router = createDxRouter({ projectRoot: workspace, stateDir });
  t.after(cleanup);
  await withRouter(router, async (base) => {
    const response = await fetch(`${base}/api/dx/verify/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectRoot: workspace,
        command: 'node -v',
        env: { NODE_OPTIONS: `--require ${boom}` },
      }),
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, 'passed');
    assert.equal(existsSync(marker), false, 'NODE_OPTIONS from the request body never reached the child');
  });
});

test('finding 9: verify/run refuses projectRoot outside the workspace, including links', async (t) => {
  const { root, cleanup } = tempRoot('audit-verify-root-');
  const workspace = join(root, 'app');
  const sibling = join(root, 'app2');
  const stateDir = join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const marker = join(root, 'outside-verify-ran.txt');
  writeFileSync(join(sibling, 'package.json'), JSON.stringify({
    name: 'outside',
    scripts: { test: 'node test.js' },
  }), 'utf8');
  writeFileSync(join(sibling, 'test.js'), `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran');\n`, 'utf8');
  const router = createDxRouter({ projectRoot: workspace, stateDir });
  t.after(cleanup);
  const link = join(workspace, 'link');
  await symlink(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  await withRouter(router, async (base) => {
    for (const target of [sibling, link]) {
      const response = await fetch(`${base}/api/dx/verify/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectRoot: target }),
      });
      assert.equal(response.status, 403, `outside root refused: ${target}`);
      assert.equal((await response.json()).error, 'verify_root_not_allowed');
    }
    assert.equal(existsSync(marker), false, 'the outside package.json script never ran');
  });
});

test('finding 10: preview is sandboxed to an opaque origin and Origin null is refused on APIs', async (t) => {
  const { root, cleanup } = tempRoot('audit-preview-origin-');
  const stateDir = join(root, 'state');
  const workspace = join(root, 'site');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'index.html'), '<!doctype html><html><body><h1>preview</h1></body></html>', 'utf8');
  const app = await createBridge({ mock: true, config: { stateDir, coreCwd: workspace, previewRoot: workspace } });
  t.after(async () => { await app.close(); cleanup(); });
  const url = await app.start(0);

  const preview = await fetch(`${url}/preview/index.html`);
  assert.equal(preview.status, 200);
  const csp = preview.headers.get('content-security-policy') || '';
  assert.match(csp, /(?:^|;\s*)sandbox\b/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.match(await preview.text(), /\/preview-inspector\.js/);

  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="preview-frame"[^>]*sandbox="[^"]*allow-scripts[^"]*"/);
  assert.doesNotMatch(html, /id="preview-frame"[^>]*allow-same-origin/);
  const appJs = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.includes('contentDocument'), false, 'preview is driven only through postMessage after sandboxing');

  const before = await (await fetch(`${url}/api/control/policy`)).json();
  const hostile = await fetch(`${url}/api/control/policy`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Origin: 'null' },
    body: JSON.stringify({ preset: 'careful' }),
  });
  assert.equal(hostile.status, 403);
  assert.equal((await hostile.json()).error, 'cross_origin_denied');
  const after = await (await fetch(`${url}/api/control/policy`)).json();
  assert.equal(after.policy.revision, before.policy.revision);
});

test('finding 11: preview containment is separator-aware and survives junctions', async (t) => {
  const { root, cleanup } = tempRoot('audit-preview-path-');
  const stateDir = join(root, 'state');
  const fileRoot = join(root, 'app');
  const sibling = join(root, 'app2');
  mkdirSync(fileRoot, { recursive: true });
  mkdirSync(sibling, { recursive: true });
  const marker = 'PREVIEW_SEPARATOR_CANARY';
  const secret = join(sibling, 'secret.txt');
  writeFileSync(secret, marker, 'utf8');
  writeFileSync(join(fileRoot, 'ok.txt'), 'inside', 'utf8');
  const app = await createBridge({ mock: true, config: { stateDir, coreCwd: fileRoot, previewRoot: fileRoot } });
  t.after(async () => { await app.close(); cleanup(); });
  const url = await app.start(0);
  assert.equal(await (await fetch(`${url}/preview/ok.txt`)).text(), 'inside');

  if (process.platform === 'win32') {
    const absolute = secret.replace(/\\/g, '/');
    const attack = await fetch(`${url}/preview/${absolute}`);
    assert.equal(attack.status, 403, 'prefix-shared sibling path is refused');
    assert.equal((await attack.text()).includes(marker), false);
  }
  const link = join(fileRoot, 'link');
  await symlink(sibling, link, process.platform === 'win32' ? 'junction' : 'dir');
  const viaLink = await fetch(`${url}/preview/link/secret.txt`);
  assert.equal(viaLink.status, 403, 'a junction outside the preview root is refused');
  assert.equal((await viaLink.text()).includes(marker), false);
});

test('preview root containment also covers the documented sibling-prefix case', async () => {
  const root = await mkdtemp(join(tmpdir(), 'audit-preview-prefix-'));
  const site = join(root, 'app');
  const sibling = join(root, 'app2');
  await mkdir(site, { recursive: true });
  await mkdir(sibling, { recursive: true });
  await writeFile(join(sibling, 'secret.txt'), 'CANARY', 'utf8');
  const app = await createBridge({ mock: true, config: { stateDir: join(root, 'state'), coreCwd: site, previewRoot: site } });
  try {
    const url = await app.start(0);
    const attackPath = process.platform === 'win32'
      ? join(sibling, 'secret.txt').replace(/\\/g, '/')
      : '../app2/secret.txt';
    const response = await fetch(`${url}/preview/${attackPath}`);
    assert.ok(response.status === 403 || response.status === 404, `expected refusal, got ${response.status}`);
    assert.equal((await response.text()).includes('CANARY'), false);
  } finally {
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

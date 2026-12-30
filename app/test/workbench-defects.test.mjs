import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { applyFrame, createViewModel, requestFailure, turnRunning } from '../public/protocol.js';
import { createActivity, ingestFrame, markPrompt } from '../public/activity.js';
import { createBridge } from '../server.mjs';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const refused = { type:'response', id:'p1', command:'prompt', success:false, error:'refused' };

function ready() {
  const vm = createViewModel();
  applyFrame(vm, { type:'bridge_ready' });
  return vm;
}

test('a refused prompt returns the page to idle', () => {
  const vm = ready(), activity = createActivity();
  markPrompt(activity, '/error');
  applyFrame(vm, { type:'response', id:'p1', command:'prompt', success:true });
  applyFrame(vm, refused);
  ingestFrame(activity, refused, { running:turnRunning(vm.phase) });
  assert.equal(turnRunning(vm.phase), false);
  assert.equal(activity.main.status, 'failed');
  assert.equal(activity.main.stage, '요청 거절');
});

test('a failed prompt result and a failed model switch are idle too', () => {
  const failed = ready();
  applyFrame(failed, { type:'agent_start' });
  applyFrame(failed, { type:'prompt_result', status:'error', error:{ message:'x' } });
  assert.equal(turnRunning(failed.phase), false);
  const switching = ready();
  applyFrame(switching, { type:'response', command:'set_model', success:false, error:'no' });
  assert.equal(turnRunning(switching.phase), false);
});

test('a refusal beside a running turn leaves that turn running', () => {
  const vm = ready(), activity = createActivity();
  applyFrame(vm, { type:'agent_start' });
  markPrompt(activity, 'second');
  applyFrame(vm, refused);
  applyFrame(vm, { type:'bridge_error', code:'invalid_command', message:'no' });
  ingestFrame(activity, refused, { running:turnRunning(vm.phase) });
  assert.equal(turnRunning(vm.phase), true);
  assert.equal(activity.main.status, 'running');
});

test('rollback tells an unknown task apart from a known one with nothing to revert', async t => {
  const root = await mkdtemp(join(tmpdir(), 'rollback-known-'));
  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const bridge = await createBridge({ mock:true, config:{ stateDir:join(root, 'state'), coreCwd:workspace, previewRoot:workspace } });
  const url = await bridge.start(0);
  t.after(async () => { await bridge.close(); await rm(root, { recursive:true, force:true, maxRetries:5, retryDelay:100 }); });
  const post = async (path, body) => {
    const response = await fetch(url + path, { method:'POST', headers:{ 'content-type':'application/json' }, body:JSON.stringify(body) });
    return { status:response.status, data:await response.json() };
  };

  const unknown = await post('/api/dx/snapshot/rollback', { taskId:'no-such-task' });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.data.code, 'ENOTASK');
  assert.match(requestFailure('전체 되돌리기', { status:404, ...unknown.data }, { snapshot:true }), /작업을 찾을 수 없음.*no-such-task/);

  const session = await post('/api/control/sessions', { id:'known-task', title:'t' });
  assert.equal(session.status, 200);
  const empty = await post('/api/dx/snapshot/rollback', { taskId:'known-task' });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.data.revertedFiles, []);
});

function inference() {
  return {
    route:{ default:'local_only' },
    quota:{ identity_header:'x-user-id', ledger_path:'./data/quota-ledger.json' },
    logging:{ level:'warn', file:null, log_request_bodies:false },
    upstreams:[{ id:'stub-local', class:'server_local', kind:'openai', base_url:'http://127.0.0.1:8799/local/v1', auth_mode:'none',
      models:[{ id:'stub-chat', capabilities:['chat'], zero_data_retention:true, training_opt_out:true, context_window:32768, thinking_limit:8192 }] }],
  };
}

test('an explicit state directory holds the quota ledger; without one it stays with the app', async t => {
  const stateDir = await mkdtemp(join(tmpdir(), 'ledger-state-'));
  const placed = await createBridge({ mock:true, config:{ stateDir, inference:inference() } });
  const bundled = await createBridge({ mock:true, config:{ inference:inference() } });
  t.after(async () => { await placed.close(); await bundled.close(); await rm(stateDir, { recursive:true, force:true, maxRetries:5, retryDelay:100 }); });
  assert.equal(placed.inference.config.quota.ledgerPath, join(stateDir, 'quota-ledger.json'));
  assert.equal(bundled.inference.config.quota.ledgerPath, join(appRoot, 'data', 'quota-ledger.json'));
});

const inspectorSource = await readFile(resolve(appRoot, 'public', 'preview-inspector.js'), 'utf8');

/* preview-inspector.js is a classic browser script and the app carries no DOM library, so the
   anchor tests execute the real file in a vm context holding only the nodes the handler touches.
   The fake browser resolves an unprevented link against the capability `<base href="/preview/<cap>/">`
   that server.mjs injects (line 1014) and records the resulting navigation, so a test can tell a
   prevented in-page jump from the full document load `<base>` would otherwise cause. */
function previewPage({ hash = '' } = {}) {
  const documentUrl = 'http://preview.test/preview/cap/index.html';
  const base = { href: 'http://preview.test/preview/cap/' };
  const listeners = new Map();
  const on = (target, type, handler) => listeners.set(`${target}:${type}`, [...(listeners.get(`${target}:${type}`) ?? []), handler]);
  const targets = new Map();
  const scrolled = [];
  const document = {
    body: { appendChild() {} },
    documentElement: { appendChild() {} },
    createElement: () => ({ style: {}, setAttribute() {} }),
    addEventListener: (type, handler) => on('document', type, handler),
    getElementById: id => targets.get(id) ?? null,
  };
  const state = { hash };
  const location = {
    get hash() { return state.hash; },
    // Assigning location.hash is the browser's same-document fragment navigation: it scrolls to the id.
    set hash(value) {
      state.hash = value;
      const id = value.startsWith('#') ? value.slice(1) : '';
      if (id) targets.get(id)?.scrollIntoView?.();
    },
  };
  const window = {
    addEventListener: (type, handler) => on('window', type, handler),
    parent: { postMessage() {} },
  };
  vm.runInNewContext(inspectorSource, { window, document, location });
  const navigation = [];
  return {
    base,
    documentUrl,
    location,
    scrolled,
    navigation,
    section(id) {
      targets.set(id, { id, scrollIntoView: () => scrolled.push(id) });
      return targets.get(id);
    },
    anchor(href, { attributes = {}, target = '' } = {}) {
      const attrs = { href, ...attributes };
      const link = {
        href,
        target,
        getAttribute: name => attrs[name] ?? null,
        hasAttribute: name => name in attrs,
        closest: selector => (selector === 'a[href^="#"]' && href.startsWith('#') ? link : null),
      };
      return link;
    },
    click(target) {
      const event = {
        target, button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() {},
      };
      for (const handler of listeners.get('document:click') ?? []) handler(event);
      for (const handler of listeners.get('window:click') ?? []) handler(event);
      if (!event.defaultPrevented) navigation.push(new URL(target.href, base.href).href);
      return event;
    },
  };
}

test('an in-page #anchor click under the injected capability <base> stays in the document', () => {
  const page = previewPage();
  page.section('section-2');
  const link = page.anchor('#section-2');
  // The hazard the handler exists for: <base> resolves #section-2 to the capability directory, a
  // different URL than the loaded index.html, so an unprevented click reloads the preview frame.
  assert.notEqual(new URL('#section-2', page.base.href).href, page.documentUrl);

  const first = page.click(link);
  assert.equal(first.defaultPrevented, true, '#section-2 must be preventDefault()ed');
  assert.deepEqual(page.navigation, [], 'no navigation away from the current document');
  assert.equal(page.location.hash, '#section-2');
  assert.deepEqual(page.scrolled, ['section-2']);

  // With location.hash already at the target, assigning it again would not scroll, so the handler
  // looks the element up and scrolls it itself.
  const again = page.click(link);
  assert.equal(again.defaultPrevented, true);
  assert.deepEqual(page.navigation, []);
  assert.equal(page.location.hash, '#section-2');
  assert.deepEqual(page.scrolled, ['section-2', 'section-2']);
});

test('external and non-hash links are left to the browser', () => {
  const page = previewPage();
  page.section('section-2');
  for (const href of ['page2.html', 'https://example.com/']) {
    const event = page.click(page.anchor(href));
    assert.equal(event.defaultPrevented, false, `${href} must not be hijacked as a hash scroll`);
  }
  assert.deepEqual(page.navigation, ['http://preview.test/preview/cap/page2.html', 'https://example.com/']);
  assert.equal(page.location.hash, '');
  assert.deepEqual(page.scrolled, []);
});

test('a #anchor with no matching id degrades without throwing', () => {
  const sameHash = previewPage({ hash: '#does-not-exist' });
  let event;
  assert.doesNotThrow(() => { event = sameHash.click(sameHash.anchor('#does-not-exist')); });
  assert.equal(event.defaultPrevented, true);
  assert.equal(sameHash.location.hash, '#does-not-exist');
  assert.deepEqual(sameHash.navigation, []);
  assert.deepEqual(sameHash.scrolled, []);
  const fresh = previewPage();
  const first = fresh.click(fresh.anchor('#does-not-exist'));
  assert.equal(first.defaultPrevented, true);
  assert.equal(fresh.location.hash, '#does-not-exist');
  assert.deepEqual(fresh.navigation, []);
  assert.deepEqual(fresh.scrolled, []);
});

test('a #anchor with a malformed percent-escape degrades without throwing on repeat click', () => {
  const page = previewPage();
  const link = page.anchor('#%');
  let first;
  assert.doesNotThrow(() => { first = page.click(link); });
  assert.equal(first.defaultPrevented, true);
  assert.equal(page.location.hash, '#%');
  let again;
  assert.doesNotThrow(() => { again = page.click(link); });
  assert.equal(again.defaultPrevented, true);
  assert.equal(page.location.hash, '#%');
  assert.deepEqual(page.navigation, []);
  assert.deepEqual(page.scrolled, []);
});

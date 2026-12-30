// Regressions for the preview endpoint's origin boundary:
//  - a foreign page (Origin: null from a sandboxed iframe, or a cross-site no-cors
//    subresource) cannot read preview content, and no ACAO header is ever answered
//  - dotfiles and the state directory are never served as preview content
//  - the legitimate same-origin shell preview and its sandboxed subresources still work

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from '../server.mjs';

const SECRET = 'PREVIEW_SECRET_CANARY_9f3a';

async function openPreviewBridge(t, { stateInsidePreview = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'preview-access-'));
  const workspace = join(root, 'site');
  const stateDir = stateInsidePreview ? join(workspace, 'control-state') : join(root, 'state');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(join(stateDir, 'control'), { recursive: true });
  writeFileSync(join(stateDir, 'control', 'policy.json'), JSON.stringify({ secret: SECRET }), 'utf8');
  writeFileSync(join(workspace, 'index.html'), [
    '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>',
    `<body><h1>Preview</h1><script src="app.js"></script></body></html>`,
  ].join(''), 'utf8');
  writeFileSync(join(workspace, 'style.css'), 'body { color: rgb(1, 2, 3); }', 'utf8');
  writeFileSync(join(workspace, 'app.js'), 'window.__previewLoaded = true;', 'utf8');
  writeFileSync(join(workspace, '.env'), `API_KEY=${SECRET}`, 'utf8');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  writeFileSync(join(workspace, '.git', 'config'), `[remote] url = ${SECRET}`, 'utf8');
  const app = await createBridge({ mock: true, config: { stateDir, coreCwd: workspace, previewRoot: workspace } });
  const url = await app.start(0);
  t.after(async () => {
    await app.close();
    try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  });
  return { url, workspace, stateDir };
}

async function capabilityBaseOf(url) {
  const html = await fetch(`${url}/preview/index.html`, { headers: { 'sec-fetch-site': 'same-origin' } });
  assert.equal(html.status, 200);
  const body = await html.text();
  const match = body.match(/<base href="(\/preview\/[^"]+\/)">/);
  assert.ok(match, 'preview HTML must inject the capability base');
  return { base: match[1], body, headers: html.headers };
}

test('a foreign opaque-origin page cannot read preview content and gets no ACAO', async (t) => {
  const { url } = await openPreviewBridge(t);
  for (const pathname of ['/preview/index.html', '/preview/.env', '/preview/app.js', '/preview-inspector.js']) {
    const opaque = await fetch(`${url}${pathname}`, { headers: { origin: 'null' } });
    assert.equal(opaque.status, 403, `${pathname} from Origin null must be refused`);
    assert.equal(opaque.headers.get('access-control-allow-origin'), null, `${pathname} must never echo ACAO`);
    assert.equal((await opaque.text()).includes(SECRET), false);
  }

  // A foreign page's no-cors script embedding carries no Origin, only fetch metadata.
  for (const pathname of ['/preview/index.html', '/preview/app.js', '/preview/style.css', '/preview-inspector.js']) {
    const embedded = await fetch(`${url}${pathname}`, {
      headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
    });
    assert.equal(embedded.status, 403, `${pathname} embedded cross-site must be refused`);
    assert.equal(embedded.headers.get('access-control-allow-origin'), null);
    assert.equal((await embedded.text()).includes('__previewLoaded'), false);
  }

  // Even with the capability path, an opaque-origin requester is refused.
  const { base } = await capabilityBaseOf(url);
  const opaqueCap = await fetch(`${url}${base}style.css`, { headers: { origin: 'null', 'sec-fetch-site': 'cross-site' } });
  assert.equal(opaqueCap.status, 403);
  assert.equal(opaqueCap.headers.get('access-control-allow-origin'), null);
});

test('dotfiles and the control state directory are not served by preview', async (t) => {
  const { url } = await openPreviewBridge(t);
  for (const pathname of ['/preview/.env', '/preview/.git/config', '/preview/control-state/control/policy.json']) {
    const response = await fetch(`${url}${pathname}`);
    assert.equal(response.status, 403, `${pathname} must be refused`);
    assert.equal((await response.text()).includes(SECRET), false);
  }
  const { base } = await capabilityBaseOf(url);
  const stateViaCap = await fetch(`${url}${base}control-state/control/policy.json`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
  });
  assert.equal(stateViaCap.status, 403);
  assert.equal((await stateViaCap.text()).includes(SECRET), false);
  const dotfileViaCap = await fetch(`${url}${base}.env`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' },
  });
  assert.equal(dotfileViaCap.status, 403);
  assert.equal((await dotfileViaCap.text()).includes(SECRET), false);
});

test('legitimate preview keeps working in the sandboxed iframe', async (t) => {
  const { url } = await openPreviewBridge(t);
  const { base, body, headers } = await capabilityBaseOf(url);
  assert.match(headers.get('content-security-policy') ?? '', /(?:^|;\s*)sandbox\b/);
  assert.match(headers.get('content-security-policy') ?? '', /base-uri http:\/\/[^/]+\/preview\/[0-9a-f]{48}\//);
  assert.ok(body.includes(`/preview/`) && body.includes('/preview-inspector.js'));
  assert.ok(base.includes('/preview/') && base.endsWith('/'));

  // Relative CSS, images and classic scripts from the opaque-origin frame inherit the
  // capability through the injected base and are classified cross-site by the browser.
  const css = await fetch(`${url}${base}style.css`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'style' },
  });
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /text\/css/);
  assert.match(await css.text(), /rgb\(1, 2, 3\)/);

  const script = await fetch(`${url}${base}app.js`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
  });
  assert.equal(script.status, 200);
  assert.match(await script.text(), /__previewLoaded/);

  const inspector = await fetch(`${url}${base}preview-inspector.js`, {
    headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors', 'sec-fetch-dest': 'script' },
  });
  assert.equal(inspector.status, 200);
  assert.match(await inspector.text(), /omp:element-selected/);

  // The shell's own iframe navigation and a non-browser client still reach the entry.
  assert.equal((await fetch(`${url}/preview/index.html`, { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await fetch(`${url}/preview/index.html`)).status, 200);
});

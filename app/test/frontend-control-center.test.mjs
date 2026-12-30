import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeControlPolicy, slashMatches, normalizeSessionRecords, mergeSessionRecords, requestFailure, verifyReport, costRows } from '../public/protocol.js';

test('a reply without policy fields is not a connected policy, and omitted fields stay null', () => {
  assert.equal(normalizeControlPolicy({ mock:true, route:{ route:'any_cloud' } }), null);
  assert.deepEqual(normalizeControlPolicy({ policy:{ workspace:'C:/w', revision:3 } }), { workspace:'C:/w', autonomy:null, route:null, ambiguousMode:null, revision:3 });
});

test('slash completion lists prefix hits first and closes once arguments start', () => {
  const commands = [{ name:'recompact' }, { name:'compact' }, { name:'compact' }];
  assert.deepEqual(slashMatches(commands, '/comp').map(x => x.name), ['compact','recompact']);
  assert.deepEqual(slashMatches(commands, '/compact now'), []);
});

test('session records: no list means no server store; the newer draft wins', () => {
  assert.equal(normalizeSessionRecords({ mock:true }), null);
  const old = { id:'a', updatedAt:1, draft:'old' }, fresh = { id:'a', updatedAt:2, draft:'new' };
  assert.equal(mergeSessionRecords([fresh], [old])[0].draft, 'new');
});

test('session records accept a bare array and a separate drafts map', () => {
  assert.equal(normalizeSessionRecords([{ id:'a', draft:'typed' }])[0].draft, 'typed');
  const reply = { ok:true, sessions:[{ id:'a' }, { id:'b' }], drafts:{ a:'from map' }, activeSessionId:'a' };
  assert.deepEqual(normalizeSessionRecords(reply).map(x => x.draft), ['from map','']);
});

test('the page markup ships the control strip with Autopilot selected and the finish-loop controls', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.match(html, /<option value="autopilot" selected>/);
  for (const id of ['control-strip','cc-autonomy','cc-route','cc-ambiguous','cc-workspace','verify-run','verify-result','diff-rollback','diff-error','widget-tray','notice-stack','slash-palette']) assert.ok(html.includes(`id="${id}"`), id);
});

test('only 404/ENOSNAPSHOT reads as a missing snapshot', () => {
  assert.match(requestFailure('diff', { status:404 }, { snapshot:true }), /스냅샷 없음/);
  for (const status of [0, 500]) assert.doesNotMatch(requestFailure('diff', { status }, { snapshot:true }), /스냅샷 없음/);
  assert.doesNotMatch(requestFailure('메모리', { status:404 }), /스냅샷/);
});

test('a skipped verification is not a pass, and estimates are never labelled as reported cost', () => {
  assert.match(verifyReport({ status:'skipped' }).label, /검증되지 않음/);
  const rows = costRows([{ name:'메인', cost:0.5 }], { totalTokens:10, totalSpendKrw:700, totalSavedKrw:0 });
  assert.deepEqual(rows.map(row => row.kind), ['reported','estimated','estimated']);
  assert.ok(rows.filter(row => row.kind === 'estimated').every(row => row.label.startsWith('추정')));
});

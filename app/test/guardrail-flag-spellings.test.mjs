// Regressions for split/reordered/long-option spellings of destructive commands,
// and for ordinary cleanup staying allowed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateCommandGuardrail } from '../control/policy.mjs';
import { evaluateToolCall } from '../control/guardrail-extension.mjs';

const blocked = (command, ruleId) => {
  const verdict = evaluateCommandGuardrail(command, { preset: 'autopilot' });
  assert.equal(verdict.allowed, false, `expected blocked: ${command}`);
  assert.equal(verdict.ruleId, ruleId, command);
};
const allowed = (command) => {
  const verdict = evaluateCommandGuardrail(command, { preset: 'autopilot' });
  assert.equal(verdict.allowed, true, `expected allowed: ${command} (${verdict.ruleId}: ${verdict.reason})`);
};

test('rm recursive+force blocks equivalent flag spellings against root and home', () => {
  for (const command of [
    'rm -rf /',
    'rm -r -f /',
    'rm -f -r /',
    'rm -R -f /',
    'rm -r --force /',
    'rm --recursive -f /',
    'rm --recursive --force /',
    'rm --force --recursive /',
    'rm -rf --no-preserve-root /',
    'rm -r -f --no-preserve-root /',
    'rm --no-preserve-root -r -f /',
    'sudo rm -r -f /',
    'sudo rm --recursive --force --no-preserve-root /',
    'rm -rf /*',
    'rm -r -f ~',
    'rm -r -f ~/',
    'rm -rf ~/*',
    'rm -rf $HOME',
    'rm -r -f "$HOME"',
    'rm -rf ${HOME}/',
    'rm -rf ..',
    'rm -r -f ../',
  ]) {
    blocked(command, 'rm_rf_root_or_home');
  }
});

test('ordinary rm cleanup stays allowed', () => {
  for (const command of [
    'rm -rf node_modules',
    'rm -r -f ./dist',
    'rm -rf ./dist',
    'rm -r -f build/cache',
    'rm -rf ../dist',
    'rm -rf ./dist/*',
    'rm -rf "My Folder"',
    'rm notes.txt',
  ]) {
    allowed(command);
  }
});

test('Windows recursive delete covers reordered and split switches', () => {
  for (const command of [
    'del /s /q build',
    'del /q /s build',
    'del /s/q build',
    'rd /s /q build',
    'rd /q /s build',
    'rmdir /q /s build',
    'rd /s/q build',
    'Remove-Item -Recurse -Force C:\\work\\out',
    'Remove-Item -Force -Recurse C:\\work\\out',
    'remove-item -r -fo C:\\work\\out',
  ]) {
    blocked(command, 'win_recursive_delete');
  }
  allowed('del file.txt');
  allowed('rmdir build');
});

test('git destructive patterns cover split flags', () => {
  for (const command of [
    'git push --force',
    'git push origin main -f',
    'git -C repo push origin main -f',
    'git push origin -fu',
    'git push --force-with-lease',
    'git reset --hard',
    'git -C repo reset --hard HEAD~1',
    'git clean -f -d',
    'git clean -d -f',
    'git clean -df',
    'git clean --force -d',
  ]) {
    blocked(command, 'git_destructive_history');
  }
  allowed('git status');
  allowed('git clean -n -d');
  allowed('git commit -m "mention push force in a message"');
});

test('recursive permission changes on root cover split and reordered flags', () => {
  for (const command of [
    'chmod -R 777 /',
    'chmod 777 -R /',
    'chmod --recursive 777 /',
    'chmod -Rf 000 /',
    'chmod 000 -R /*',
    'chown -R root /',
    'chown -R root:root /',
    'sudo chmod -R 777 /',
  ]) {
    blocked(command, 'root_permission_nuke');
  }
  allowed('chmod -R 755 ./dist');
  allowed('chown -R root ./dist');
  allowed('chmod +x script.sh');
});

test('the tool_call guardrail extension blocks split-flag forms without an approval prompt', () => {
  const denied = evaluateToolCall({ toolName: 'bash', input: { command: 'rm -r -f /' } }, {});
  assert.equal(denied?.block, true);
  assert.match(denied.reason, /rm_rf_root_or_home/);
  const deniedSudo = evaluateToolCall({ toolName: 'bash', input: { command: 'sudo rm --recursive --force /' } }, {});
  assert.equal(deniedSudo?.block, true);
  assert.equal(evaluateToolCall({ toolName: 'bash', input: { command: 'rm -r -f ./dist' } }, {}), undefined);
});

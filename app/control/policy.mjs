import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';

export const ROUTE_VALUES = Object.freeze(['any_cloud', 'zdr_cloud', 'local_only']);
export const AMBIGUOUS_MODES = Object.freeze(['pseudonymize', 'block']);
export const PRESET_IDS = Object.freeze(['careful', 'balanced', 'autopilot']);

export const DEFAULT_PRESET = 'autopilot';
export const DEFAULT_ROUTE = 'any_cloud';
export const DEFAULT_AMBIGUOUS_MODE = 'pseudonymize';

const DANGEROUS_RM_TARGET = /^(?:\/+|\/\*|~\/?(?:\/\*)?|\*|\$HOME\/?(?:\/\*)?|\$\{HOME\}\/?(?:\/\*)?|\.\.\/?(?:\/\*)?)$/;
const ROOT_TARGET = /^(?:\/+|\/\*)$/;
const DANGEROUS_PERMISSION_MODE = /^(?:0?777|0?000|root(?::[^\s]*)?)$/;
const WINDOWS_SWITCH = /^\/[sqfapi?]+(?:\/[sqfapi?]+)*$/i;
function windowsSwitchHas(flag, letter) {
  return flag.split('/').slice(1).some(part => part.toLowerCase().includes(letter));
}

function unquoteToken(token) {
  if (token.length >= 2 && ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'")))) {
    return token.slice(1, -1);
  }
  return token;
}

function commandSegments(text) {
  return String(text)
    .split(/\r?\n|&&|\|\||[;|()&`]/)
    .map(segment => segment.match(/"[^"]*"|'[^']*'|[^\s]+/g) ?? [])
    .filter(tokens => tokens.length > 0);
}

function commandName(token) {
  const base = unquoteToken(token).replace(/\\/g, '/').split('/').pop() ?? '';
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
}

function argumentsAfter(tokens, index) {
  return tokens.slice(index + 1).map(raw => unquoteToken(raw));
}

function matchesRmRootOrHome(text) {
  for (const tokens of commandSegments(text)) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (commandName(tokens[i]) !== 'rm') continue;
      let recursive = false;
      let force = false;
      const targets = [];
      for (const value of argumentsAfter(tokens, i)) {
        if (value === '--') continue;
        if (value.startsWith('--')) {
          const option = value.slice(2).toLowerCase();
          if (option === 'recursive') recursive = true;
          if (option === 'force') force = true;
          continue;
        }
        if (/^-[a-zA-Z]+$/.test(value)) {
          const letters = value.slice(1).toLowerCase();
          if (letters.includes('r')) recursive = true;
          if (letters.includes('f')) force = true;
          continue;
        }
        if (value.startsWith('-')) continue;
        targets.push(value);
      }
      if (recursive && force && targets.some(target => DANGEROUS_RM_TARGET.test(target))) return true;
    }
  }
  return false;
}

function matchesWindowsRecursiveDelete(text) {
  for (const tokens of commandSegments(text)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const name = commandName(tokens[i]);
      if (!['del', 'erase', 'rd', 'rmdir', 'remove-item', 'ri'].includes(name)) continue;
      const args = argumentsAfter(tokens, i);
      const switches = args.filter(arg => WINDOWS_SWITCH.test(arg));
      if (name === 'del' || name === 'erase') {
        if (switches.some(flag => windowsSwitchHas(flag, 's') || windowsSwitchHas(flag, 'q'))) return true;
        continue;
      }
      if (name === 'rd' || name === 'rmdir') {
        const hasRecursive = switches.some(flag => windowsSwitchHas(flag, 's'));
        const hasQuiet = switches.some(flag => windowsSwitchHas(flag, 'q'));
        if (hasRecursive && hasQuiet) return true;
        continue;
      }
      const recursive = args.some(arg => /^-(?:recurse|r)$/i.test(arg));
      const force = args.some(arg => /^-(?:force|fo|f)$/i.test(arg));
      if (recursive && force) return true;
    }
  }
  return false;
}

function matchesGitDestructive(text) {
  for (const tokens of commandSegments(text)) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (commandName(tokens[i]) !== 'git') continue;
      const args = argumentsAfter(tokens, i);
      let index = 0;
      while (index < args.length && args[index].startsWith('-')) {
        const option = args[index];
        index += (option === '-c' || option === '-C' || option === '--git-dir' || option === '--work-tree' || option === '--config' || option === '--namespace') ? 2 : 1;
      }
      const subcommand = (args[index] ?? '').toLowerCase();
      const rest = args.slice(index + 1);
      if (subcommand === 'push') {
        if (rest.some(arg => arg === '--force' || arg.startsWith('--force-') || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg))) return true;
      } else if (subcommand === 'reset') {
        if (rest.some(arg => arg === '--hard')) return true;
      } else if (subcommand === 'clean') {
        const force = rest.some(arg => arg === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(arg));
        const directories = rest.some(arg => arg === '--directories' || /^-[a-zA-Z]*d[a-zA-Z]*$/.test(arg));
        if (force && directories) return true;
      }
    }
  }
  return false;
}

function matchesRootPermissionNuke(text) {
  for (const tokens of commandSegments(text)) {
    for (let i = 0; i < tokens.length; i += 1) {
      const name = commandName(tokens[i]);
      if (name !== 'chmod' && name !== 'chown') continue;
      let recursive = false;
      const operands = [];
      for (const value of argumentsAfter(tokens, i)) {
        if (value.startsWith('--')) {
          if (value.slice(2).toLowerCase() === 'recursive') recursive = true;
          continue;
        }
        if (/^-[a-zA-Z]+$/.test(value)) {
          if (value.slice(1).toLowerCase().includes('r')) recursive = true;
          continue;
        }
        if (value.startsWith('-')) continue;
        operands.push(value);
      }
      if (!recursive) continue;
      const hasMode = operands.some(operand => DANGEROUS_PERMISSION_MODE.test(operand));
      const hasRoot = operands.some(operand => ROOT_TARGET.test(operand));
      if (hasMode && hasRoot) return true;
    }
  }
  return false;
}

export const DESTRUCTIVE_COMMAND_PATTERNS = Object.freeze([
  {
    id: 'rm_rf_root_or_home',
    pattern: /\brm\s+(?:-[a-zA-Z]*r[a-zA-Z]*f|-[a-zA-Z]*f[a-zA-Z]*r|--recursive\s+--force|--force\s+--recursive)\s+(?:\/|~|\*|\$HOME|\$\{HOME\}|\.\.)(?:\s|$|\/)/i,
    matches: matchesRmRootOrHome,
    reason: 'Recursive forced deletion targeting root, home, parent, or wildcard path is denied.',
  },
  {
    id: 'win_recursive_delete',
    pattern: /\b(?:del\s+\/[a-zA-Z]*[sq]|rd\s+\/s\s+\/q|rmdir\s+\/s\s+\/q|remove-item\b[^\n]*-recurse[^\n]*-force|remove-item\b[^\n]*-force[^\n]*-recurse)\b/i,
    matches: matchesWindowsRecursiveDelete,
    reason: 'Recursive forced Windows deletion is denied.',
  },
  {
    id: 'disk_wipe_or_format',
    pattern: /\b(?:mkfs(?:\.[a-z0-9]+)?|dd\s+if=|format\s+[a-z]:|diskpart)\b/i,
    reason: 'Disk formatting or raw block-device overwrite command is denied.',
  },
  {
    id: 'system_power_state',
    pattern: /(?:^|[\n;&|(]\s*|\b(?:sudo|cmd(?:\.exe)?\s+\/c|powershell(?:\.exe)?\s+-command)\s+)(?:shutdown|reboot|poweroff|halt|stop-computer|restart-computer)(?:\.exe)?\b/i,
    reason: 'System shutdown or reboot command is denied.',
  },
  {
    id: 'git_destructive_history',
    pattern: /\bgit\b[^\n;&|]*(?:(?:\bpush\b[^\n;&|]*\s(?:--force\b|-f\b))|(?:\breset\s+--hard\b)|(?:\bclean\s+-[a-zA-Z]*f[a-zA-Z]*d\b)|(?:\bclean\s+-[a-zA-Z]*d[a-zA-Z]*f\b))/i,
    matches: matchesGitDestructive,
    reason: 'Destructive git force-push, hard reset, or forced clean is denied.',
  },
  {
    id: 'root_permission_nuke',
    pattern: /\b(?:chmod|chown)\s+-R\s+(?:777|000|root)\s+\/(?:\s|$)/i,
    matches: matchesRootPermissionNuke,
    reason: 'Recursive permission change on filesystem root is denied.',
  },
  {
    id: 'fork_bomb',
    pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    reason: 'Process fork bomb pattern is denied.',
  },
]);

export const DESTRUCTIVE_FLAG_PATTERNS = Object.freeze([
  /^--dangerously-skip-permissions(?:=|$)/i,
  /^--no-sandbox(?:=|$)/i,
  /^--disable-security(?:=|$)/i,
  /^--bypass-policy(?:=|$)/i,
  /^--allow-unsafe(?:=|$)/i,
]);

const DENY_RULE_IDS = Object.freeze(DESTRUCTIVE_COMMAND_PATTERNS.map((rule) => rule.id));

export const PRESETS = Object.freeze({
  careful: Object.freeze({
    id: 'careful',
    label: '신중 모드 (매번 승인 요청)',
    approvalMode: 'always-ask',
    destructiveDenyRules: DENY_RULE_IDS,
    budgetCaps: Object.freeze({ maxTurns: 15, maxCostUsd: 2.0, maxTokens: 200000 }),
  }),
  balanced: Object.freeze({
    id: 'balanced',
    label: '균형 모드 (파일 쓰기 자동)',
    approvalMode: 'write',
    destructiveDenyRules: DENY_RULE_IDS,
    budgetCaps: Object.freeze({ maxTurns: 30, maxCostUsd: 5.0, maxTokens: 400000 }),
  }),
  autopilot: Object.freeze({
    id: 'autopilot',
    label: '오토파일럿 (가드레일 포함 자동 실행)',
    approvalMode: 'yolo',
    destructiveDenyRules: DENY_RULE_IDS,
    budgetCaps: Object.freeze({ maxTurns: 50, maxCostUsd: 10.0, maxTokens: 800000 }),
  }),
});

export function getPresetConfig(preset) {
  if (typeof preset !== 'string' || !Object.hasOwn(PRESETS, preset)) {
    const err = new Error(`Invalid autonomy preset: ${String(preset)}. Expected one of ${PRESET_IDS.join(', ')}`);
    err.code = 'INVALID_PRESET';
    err.status = 400;
    throw err;
  }
  return PRESETS[preset];
}

export function approvalModeForPreset(preset = DEFAULT_PRESET) {
  return getPresetConfig(preset).approvalMode;
}

export function evaluateCommandGuardrail(command, policy = null) {
  const text = String(command ?? '').trim();
  if (!text) return { allowed: true, ruleId: null, reason: null };

  const activePreset = policy?.preset && Object.hasOwn(PRESETS, policy.preset)
    ? PRESETS[policy.preset]
    : PRESETS[DEFAULT_PRESET];
  const enabledRules = new Set(policy?.destructiveDenyRules ?? activePreset.destructiveDenyRules);

  for (const rule of DESTRUCTIVE_COMMAND_PATTERNS) {
    if (!enabledRules.has(rule.id)) continue;
    const matched = typeof rule.matches === 'function' ? rule.matches(text) : rule.pattern.test(text);
    if (matched) {
      return { allowed: false, ruleId: rule.id, reason: rule.reason };
    }
  }

  for (const token of text.split(/\s+/)) {
    for (const flagPattern of DESTRUCTIVE_FLAG_PATTERNS) {
      if (flagPattern.test(token)) {
        return { allowed: false, ruleId: 'destructive_flag', reason: `Disallowed flag in command: ${token}` };
      }
    }
  }

  return { allowed: true, ruleId: null, reason: null };
}

export function checkTurnBudget({ turnsInSession = 0, costUsd = 0, tokensUsed = 0 } = {}, policy = null) {
  const activePreset = policy?.preset && Object.hasOwn(PRESETS, policy.preset)
    ? PRESETS[policy.preset]
    : PRESETS[DEFAULT_PRESET];
  const caps = policy?.budgetCaps ?? activePreset.budgetCaps;
  if (Number.isFinite(caps?.maxTurns) && turnsInSession >= caps.maxTurns) {
    return { allowed: false, reason: 'max_turns_exceeded', limit: caps.maxTurns, actual: turnsInSession };
  }
  if (Number.isFinite(caps?.maxCostUsd) && costUsd > caps.maxCostUsd) {
    return { allowed: false, reason: 'max_cost_exceeded', limit: caps.maxCostUsd, actual: costUsd };
  }
  if (Number.isFinite(caps?.maxTokens) && tokensUsed > caps.maxTokens) {
    return { allowed: false, reason: 'max_tokens_exceeded', limit: caps.maxTokens, actual: tokensUsed };
  }
  return { allowed: true, reason: null };
}

export function enforceCoreArgsPolicy(coreArgs = [], policyOrPreset = null, { resolvePath = null } = {}) {
  if (!Array.isArray(coreArgs) || !coreArgs.every((x) => typeof x === 'string')) {
    throw new Error('coreArgs must be an array of strings');
  }

  for (const arg of coreArgs) {
    for (const pattern of DESTRUCTIVE_FLAG_PATTERNS) {
      if (pattern.test(arg)) {
        const err = new Error(`Disallowed destructive core flag: ${arg}`);
        err.code = 'DESTRUCTIVE_FLAG_DENIED';
        throw err;
      }
    }
  }

  const preset = typeof policyOrPreset === 'string'
    ? policyOrPreset
    : (policyOrPreset && typeof policyOrPreset === 'object' ? policyOrPreset.preset : null);

  const out = [];
  for (let i = 0; i < coreArgs.length; i += 1) {
    const arg = coreArgs[i];
    if (preset && (arg === '--approval-mode' || arg.startsWith('--approval-mode='))) {
      if (arg === '--approval-mode' && i + 1 < coreArgs.length && !coreArgs[i + 1].startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (i > 0 && (coreArgs[i - 1] === '--config' || coreArgs[i - 1] === '--extension' || coreArgs[i - 1] === '-e') && !arg.startsWith('-')) {
      out.push(typeof resolvePath === 'function' ? resolvePath(arg) : arg);
      continue;
    }
    out.push(arg);
  }

  if (preset) {
    out.push('--approval-mode', approvalModeForPreset(preset));
  }
  return out;
}

function publicPresets() {
  const result = {};
  for (const [key, value] of Object.entries(PRESETS)) {
    result[key] = {
      id: value.id,
      label: value.label,
      approvalMode: value.approvalMode,
      destructiveDenyRules: [...value.destructiveDenyRules],
      budgetCaps: { ...value.budgetCaps },
    };
  }
  return result;
}

function writeJsonAtomicSync(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, filePath);
}

export function createPolicyStore({
  stateDir,
  initialWorkspace = null,
  initialCoreCwd = null,
  initialPreviewRoot = null,
  initialPreset = DEFAULT_PRESET,
  initialPresetExplicit = false,
  initialRoute = DEFAULT_ROUTE,
  initialAmbiguousMode = DEFAULT_AMBIGUOUS_MODE,
  validateWorkspaceDir = null,
} = {}) {
  const resolvedStateDir = stateDir ? resolve(stateDir) : null;
  const filePath = resolvedStateDir ? resolve(resolvedStateDir, 'control', 'policy.json') : null;

  const normalizeWorkspace = (value) => {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || !value.trim()) {
      const err = new Error('workspace must be a non-empty directory path');
      err.code = 'INVALID_WORKSPACE';
      err.status = 400;
      throw err;
    }
    return resolve(value.trim());
  };

  const initialCore = normalizeWorkspace(initialCoreCwd ?? initialWorkspace);
  const initialPreview = normalizeWorkspace(initialPreviewRoot ?? initialWorkspace);
  let state = {
    revision: 1,
    workspace: normalizeWorkspace(initialWorkspace ?? initialCoreCwd ?? initialPreviewRoot),
    coreCwd: initialCore,
    previewRoot: initialPreview,
    preset: PRESET_IDS.includes(initialPreset) ? initialPreset : DEFAULT_PRESET,
    presetExplicit: Boolean(initialPresetExplicit),
    route: ROUTE_VALUES.includes(initialRoute) ? initialRoute : DEFAULT_ROUTE,
    ambiguousMode: AMBIGUOUS_MODES.includes(initialAmbiguousMode) ? initialAmbiguousMode : DEFAULT_AMBIGUOUS_MODE,
    overrides: {},
    updatedAt: Date.now(),
  };
  if (filePath && existsSync(filePath)) {
    try {
      const saved = JSON.parse(readFileSync(filePath, 'utf8'));
      if (saved && typeof saved === 'object') {
        if (Number.isInteger(saved.revision) && saved.revision >= 1) state.revision = saved.revision;
        const legacySnapshot = !(saved.overrides && typeof saved.overrides === 'object' && !Array.isArray(saved.overrides));
        const overrides = legacySnapshot ? saved : saved.overrides;
        const applied = {};
        if (typeof overrides.workspace === 'string' && overrides.workspace.trim()) {
          const workspace = resolve(overrides.workspace.trim());
          state.workspace = workspace;
          state.coreCwd = workspace;
          state.previewRoot = workspace;
          applied.workspace = workspace;
        }
        if (PRESET_IDS.includes(overrides.preset)) {
          state.preset = overrides.preset;
          state.presetExplicit = true;
          applied.preset = overrides.preset;
        }
        if (ROUTE_VALUES.includes(overrides.route)) {
          state.route = overrides.route;
          applied.route = overrides.route;
        }
        const savedAmbiguous = overrides.ambiguousMode ?? overrides.privacy?.ambiguousMode;
        if (AMBIGUOUS_MODES.includes(savedAmbiguous)) {
          state.ambiguousMode = savedAmbiguous;
          applied.ambiguousMode = savedAmbiguous;
        }
        if (typeof saved.updatedAt === 'number') state.updatedAt = saved.updatedAt;
        state.overrides = applied;
      }
    } catch {
      // Corrupt override file falls back to safe SSOT defaults rather than crashing startup.
    }
  }

  function snapshot() {
    const presetCfg = getPresetConfig(state.preset);
    return {
      revision: state.revision,
      workspace: state.workspace,
      coreCwd: state.coreCwd,
      previewRoot: state.previewRoot,
      stateDir: resolvedStateDir,
      preset: state.preset,
      presetExplicit: state.presetExplicit,
      route: state.route,
      ambiguousMode: state.ambiguousMode,
      privacy: { ambiguousMode: state.ambiguousMode },
      approvalMode: presetCfg.approvalMode,
      destructiveDenyRules: [...presetCfg.destructiveDenyRules],
      budgetCaps: { ...presetCfg.budgetCaps },
      presets: publicPresets(),
      updatedAt: state.updatedAt,
      overrides: { ...state.overrides },
    };
  }

  function update(patch = {}) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      const err = new Error('Policy patch must be a JSON object');
      err.code = 'INVALID_PATCH';
      err.status = 400;
      throw err;
    }

    let nextWorkspace = state.workspace;
    let nextCoreCwd = state.coreCwd;
    let nextPreviewRoot = state.previewRoot;
    const nextOverrides = { ...state.overrides };
    if (Object.hasOwn(patch, 'workspace')) {
      if (patch.workspace === null || patch.workspace === '') {
        const err = new Error('Configured workspace cannot be cleared or reverted to fallback defaults');
        err.code = state.workspace ? 'WORKSPACE_CANNOT_BE_CLEARED' : 'INVALID_WORKSPACE';
        err.status = 400;
        throw err;
      }
      nextWorkspace = normalizeWorkspace(patch.workspace);
      if (typeof validateWorkspaceDir === 'function') {
        validateWorkspaceDir(nextWorkspace);
      }
      nextCoreCwd = nextWorkspace;
      nextPreviewRoot = nextWorkspace;
      nextOverrides.workspace = nextWorkspace;
    }

    let nextPreset = state.preset;
    let nextPresetExplicit = state.presetExplicit;
    if (Object.hasOwn(patch, 'preset')) {
      getPresetConfig(patch.preset);
      nextPreset = patch.preset;
      nextPresetExplicit = true;
      nextOverrides.preset = nextPreset;
    }
    let nextRoute = state.route;
    if (Object.hasOwn(patch, 'route')) {
      if (!ROUTE_VALUES.includes(patch.route)) {
        const err = new Error(`Invalid route: ${String(patch.route)}. Expected one of ${ROUTE_VALUES.join(', ')}`);
        err.code = 'INVALID_ROUTE';
        err.status = 400;
        throw err;
      }
      nextRoute = patch.route;
      nextOverrides.route = nextRoute;
    }

    let nextAmbiguousMode = state.ambiguousMode;
    const rawAmbiguous = Object.hasOwn(patch, 'ambiguousMode')
      ? patch.ambiguousMode
      : (patch.privacy && typeof patch.privacy === 'object' && Object.hasOwn(patch.privacy, 'ambiguousMode')
        ? patch.privacy.ambiguousMode
        : undefined);
    if (rawAmbiguous !== undefined) {
      if (!AMBIGUOUS_MODES.includes(rawAmbiguous)) {
        const err = new Error(`Invalid ambiguousMode: ${String(rawAmbiguous)}. Expected one of ${AMBIGUOUS_MODES.join(', ')}`);
        err.code = 'INVALID_AMBIGUOUS_MODE';
        err.status = 400;
        throw err;
      }
      nextAmbiguousMode = rawAmbiguous;
      nextOverrides.ambiguousMode = nextAmbiguousMode;
    }

    const next = {
      revision: state.revision + 1,
      workspace: nextWorkspace,
      coreCwd: nextCoreCwd,
      previewRoot: nextPreviewRoot,
      preset: nextPreset,
      presetExplicit: nextPresetExplicit,
      route: nextRoute,
      ambiguousMode: nextAmbiguousMode,
      overrides: nextOverrides,
      updatedAt: Date.now(),
    };
    if (filePath) {
      writeJsonAtomicSync(filePath, {
        revision: next.revision,
        overrides: next.overrides,
        updatedAt: next.updatedAt,
      });
    }
    state = next;
    return snapshot();
  }

  return {
    get: snapshot,
    snapshot,
    update,
    filePath,
  };
}

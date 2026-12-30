import { DESTRUCTIVE_COMMAND_PATTERNS, evaluateCommandGuardrail } from './policy.mjs';

export function enabledGuardrailRules(env = process.env) {
  const known = DESTRUCTIVE_COMMAND_PATTERNS.map((rule) => rule.id);
  const raw = typeof env?.OMP_GUARDRAIL_RULES === 'string' ? env.OMP_GUARDRAIL_RULES.trim() : '';
  if (!raw) return known;
  const allowed = new Set(known);
  return raw.split(',').map((id) => id.trim()).filter((id) => allowed.has(id));
}

/**
 * omp's `tool_call` event fires before approval and before execution, and a
 * `{ block: true }` result refuses the call without an approval prompt.
 */
export function evaluateToolCall(event, env = process.env) {
  if (!event || event.toolName !== 'bash') return undefined;
  const command = typeof event.input?.command === 'string' ? event.input.command : '';
  if (!command.trim()) return undefined;
  const verdict = evaluateCommandGuardrail(command, {
    destructiveDenyRules: enabledGuardrailRules(env),
  });
  if (verdict.allowed) return undefined;
  return {
    block: true,
    reason: `파괴적 명령 가드레일 (${verdict.ruleId}): ${verdict.reason}`,
  };
}

export default function guardrailExtension(pi) {
  if (!pi || typeof pi.on !== 'function') return;
  pi.on('tool_call', async (event) => evaluateToolCall(event, process.env));
}

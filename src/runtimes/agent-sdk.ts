// src/runtimes/agent-sdk.ts
//
// A Claude Agent SDK session in the user's repo. The role decides the tools;
// nothing is loaded from settings files on disk, so a repo the agent can
// write cannot hand the next session hooks, MCP servers or instructions.

import { query, type HookCallback, type Options, type SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { config } from '../shared/config';
import type { Role } from '../roles';
import type { AgentRuntime } from './index';
import { guardToolUse, mask, redactGrep } from './secrets';

/** A session that stopped on one of its own limits. Retrying it would hit the same limit. */
export class AgentLimitError extends Error {}

export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'];

/** The worker's own secrets (webhook key, Temporal address) stay out of the session. */
const PASSED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|TERM|LC_.*|ANTHROPIC_.*|CLAUDE_CODE_.*)$/;

export function sessionEnv(env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && PASSED_ENV.test(k)) out[k] = v;
  out.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '1';
  return out;
}

/**
 * Why a Bash command falls outside the role's "Bash(...)" rules, or undefined to let it through.
 * The SDK approves read-only commands (cat, ls) and, under acceptEdits, rm/mv/cp/sed without
 * any rule, so a role whose Bash comes only from rules must refuse those here: a hook deny
 * wins over every permission mode. A role with Bash in `tools`, or a "Bash", "Bash(*)" or
 * "Bash(:*)" rule, is not gated.
 */
export function bashOutsideRules(role: Pick<Role, 'tools' | 'allow'>, command: string): string | undefined {
  const allow = role.allow ?? [];
  if (role.tools?.includes('Bash') || allow.some((r) => /^Bash(\(:?\*\))?$/.test(r))) return undefined;
  const cmd = command.trim();
  // ponytail: no shell operators at all, so `git diff; cat x` cannot ride on an approved prefix.
  if (/[;&|`$<>()\n\\]/.test(cmd)) return 'run one command on its own, with no shell operators, redirects or substitutions';
  // The shell drops quotes, so `"--output=x"` reaches git as --output=x: compare without them.
  const args = cmd.split(/\s+/).map((a) => a.replace(/['"]/g, ''));
  if (args.some((a) => a === '--no-index' || a === '--ext-diff' || a.startsWith('--output'))) {
    return '--no-index, --ext-diff and --output reach outside the project or write files';
  }
  const ok = allow.some((rule) => {
    const m = /^Bash\((.+)\)$/.exec(rule);
    if (!m) return false;
    const prefix = m[1].replace(/(:\*| \*|\*)$/, '');
    return prefix === m[1] ? cmd === prefix : cmd === prefix || cmd.startsWith(`${prefix} `);
  });
  return ok ? undefined : `"${cmd.split(/\s+/).slice(0, 2).join(' ')}" is not one of this role's Bash rules`;
}

function secretGuard(cwd: string, role: Role): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const reason = (input.tool_name === 'Bash' ? bashOutsideRules(role, String(toolInput.command ?? '')) : undefined) ??
      guardToolUse(input.tool_name, toolInput, cwd, !!input.agent_id);
    if (!reason) return {};
    return {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    };
  };
}

function grepRedactor(cwd: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse') return {};
    const updatedToolOutput = redactGrep(input.tool_response, cwd);
    return updatedToolOutput ? { hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput } } : {};
  };
}

const LIMITS = new Set(['error_max_turns', 'error_max_budget_usd', 'error_max_structured_output_retries']);

export const agentSdkRuntime: AgentRuntime = {
  async run(role, input, ctx) {
    if (!ctx.cwd) throw new Error(`${role.name}: the agent-sdk runtime needs a project directory`);
    const abortController = new AbortController();
    if (ctx.signal?.aborted) abortController.abort();
    ctx.signal?.addEventListener('abort', () => abortController.abort(), { once: true });

    const tools = role.tools ?? READ_ONLY_TOOLS;
    const mcpServers = role.mcpServers ?? {};
    // A rule like "Bash(git diff:*)" only matters if its tool exists in the session, but it must
    // not approve every call to that tool, so the tool is made available, left out of `allowedTools`,
    // and the PreToolUse hook refuses any command outside the rules (see bashOutsideRules).
    const ruleTools = (role.allow ?? []).map((rule) => rule.split('(')[0]).filter((name) => !name.startsWith('mcp__'));
    const options: Options = {
      cwd: ctx.cwd,
      model: role.model ?? config.model,
      tools: [...new Set([...tools, ...ruleTools])],
      allowedTools: [...tools, ...(role.allow ?? []), ...Object.keys(mcpServers).map((s) => `mcp__${s}`)],
      permissionMode: role.permissionMode ?? 'dontAsk',
      settingSources: [],
      systemPrompt: { type: 'preset', preset: 'claude_code', ...(role.prompt ? { append: role.prompt } : {}) },
      mcpServers: Object.fromEntries(Object.entries(mcpServers).map(([k, s]) => [k, { type: 'http' as const, ...s }])),
      maxTurns: role.maxTurns ?? 50,
      ...(role.maxBudgetUsd !== undefined ? { maxBudgetUsd: role.maxBudgetUsd } : {}),
      ...(role.effort ? { effort: role.effort } : {}),
      ...(input.schema ? { outputFormat: { type: 'json_schema', schema: input.schema } } : {}),
      ...(ctx.resume ? { resume: ctx.resume } : {}),
      abortController,
      env: sessionEnv(),
      hooks: {
        PreToolUse: [{ hooks: [secretGuard(ctx.cwd, role)] }],
        PostToolUse: [{ matcher: 'Grep', hooks: [grepRedactor(ctx.cwd)] }],
      },
      stderr: (data) => ctx.log?.(mask(data)),
    };

    let result: SDKResultMessage | undefined;
    try {
      for await (const message of query({ prompt: input.prompt, options })) {
        ctx.onMessage?.(message.type);
        if (message.type === 'result') result = message;
      }
    } catch (err) {
      // After an error result the CLI exits non-zero and the SDK throws; the result says more.
      if (!result || abortController.signal.aborted) throw err;
    }
    if (!result) throw new Error(`${role.name}: the session ended without a result`);

    const stats = {
      turns: result.num_turns,
      costUsd: result.total_cost_usd,
      sessionId: result.session_id,
      denied: result.permission_denials?.map((d) => d.tool_name),
    };
    if (result.subtype !== 'success') {
      const reason = mask(`${role.name}: ${result.subtype} after ${result.num_turns} turns ($${result.total_cost_usd.toFixed(4)})` +
        (result.errors?.length ? `: ${result.errors.join('; ')}` : ''));
      throw LIMITS.has(result.subtype) ? new AgentLimitError(reason) : new Error(reason);
    }
    if (input.schema && result.structured_output === undefined) {
      throw new Error(`${role.name}: no structured answer; the session said: ${mask(result.result).slice(0, 500)}`);
    }
    return {
      content: result.result,
      costUsd: result.total_cost_usd,
      sessionId: result.session_id,
      structured: result.structured_output,
      stats,
    };
  },
};

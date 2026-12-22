// test/threadbase/session.ts
//
// One session workflow on a test worker, driven by hand: send a message, wait
// for an event, answer or stop, query. The roles file is a temporary one; the
// flow is submitted as a definition, so no flows directory is read.

import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { vi } from 'vitest';
import { Context } from '@temporalio/activity';
import type { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { nanoid } from 'nanoid';
import type { FlowDefinition, ProgressEvent } from '@threadbase-sh/agent-types';
import { resolveFlow } from '../../src/activities/agents';
import type { AgentCall, Draft, Review, Task } from '../../src/shared/types';

const workflowsPath = path.resolve(__dirname, '../../src/workflows/index.ts');

export const BUILD_FEATURE: FlowDefinition = {
  name: 'build-feature',
  steps: [
    { id: 'spec', role: 'spec-writer' },
    { id: 'dev', role: 'developer' },
    { id: 'review', role: 'reviewer', onReject: { backTo: 'dev', max: 2 } },
    { id: 'tests', role: 'tester', onReject: { backTo: 'dev', max: 2 } },
  ],
};

/** An agent fake that works until its activity is cancelled, heartbeating meanwhile. */
export function busy() {
  const seen = { started: false, cancelled: false };
  async function agent(): Promise<string> {
    seen.started = true;
    const ctx = Context.current();
    const beat = setInterval(() => ctx.heartbeat(), 20);
    try {
      await ctx.cancelled;
    } catch (err) {
      seen.cancelled = true;
      throw err;
    } finally {
      clearInterval(beat);
    }
    return 'never';
  }
  return { agent, seen };
}

export interface Fakes {
  processTask?: (task: Task, call: AgentCall) => Promise<Draft>;
  projectPath?: string;
  /** Per checking role, whether each of its calls approves. A call with no entry approves. */
  verdicts?: Record<string, boolean[]>;
  /** Replaces the agent fake for a role. */
  agent?: Record<string, (task: Task) => Promise<string>>;
  /** Replaces the check fake for a role. */
  check?: Record<string, () => Promise<Review>>;
  /** Replaces the flow lookup. */
  resolveFlow?: typeof resolveFlow;
  /** Runs before each progress event is recorded; may hold it. */
  progress?: (ev: ProgressEvent) => Promise<void>;
}

export type Session = Awaited<ReturnType<typeof open>>;

async function open(env: TestWorkflowEnvironment, taskQueue: string, events: ProgressEvent[], definition: FlowDefinition | null, projectPath?: string) {
  const handle = await env.client.workflow.start('orchestratorWorkflow', {
    taskQueue,
    workflowId: `session-${nanoid(6)}`,
    args: ['sess-run', definition ? { definition, projectPath } : {}],
  });
  const of = (turnId: string) => events.filter((e) => e.turnId === turnId);
  const ended = (turnId: string) =>
    of(turnId).some((e) => e.type === 'terminal_failure' || (e.type === 'agent_output' && e.stage === 'done'));
  async function until(ready: () => boolean | Promise<boolean>, what = 'the condition'): Promise<void> {
    for (const start = Date.now(); !(await ready()); await new Promise((r) => setTimeout(r, 20))) {
      if (Date.now() - start > 20_000) throw new Error(`timed out waiting for ${what}`);
    }
  }
  return {
    handle,
    events,
    of,
    ended,
    until,
    turn: (turnId: string) => env.client.workflow.getHandle(`turn-${turnId}`),
    async send(prompt = 'do it'): Promise<string> {
      const turnId = `t-${nanoid(6)}`;
      await handle.signal('userInput', { turnId, prompt, conversationHistory: [] });
      return turnId;
    },
    stop: (turnId: string) => handle.signal('stop', { turnId }),
    /** Waits for the turn's open card and answers it with the option labelled `label`. */
    async answer(turnId: string, label: string): Promise<void> {
      await until(() => of(turnId).some((e) => e.type === 'gate_open'), 'a card');
      const card = of(turnId).filter((e) => e.type === 'gate_open').pop()!;
      const { gateId, options } = card.payload as { gateId: string; options: string[] };
      await env.client.workflow.getHandle(`turn-${turnId}`).signal('gateAnswer', { gateId, optionIndex: options.indexOf(label) });
    },
    /** Waits for the turn to end and the session to be idle. */
    async idle(turnId: string): Promise<void> {
      await until(async () => ended(turnId) && (await handle.query('stage')) === 'idle', 'the session to be idle');
    },
  };
}

/** Runs `body` against a new session on its own worker, then ends the session. */
export async function withSession(
  env: TestWorkflowEnvironment,
  fakes: Fakes,
  body: (s: Session) => Promise<void>,
  /** `null` starts a session without a flow, which runs today's pipeline. */
  definition: FlowDefinition | null = BUILD_FEATURE,
): Promise<void> {
  const rolesFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'roles-')), 'roles.yaml');
  writeFileSync(rolesFile, ['spec-writer', 'developer', 'reviewer', 'tester'].map((n) => `${n}:\n  model: m\n`).join(''));
  vi.stubEnv('ROLES_FILE', rolesFile);

  const events: ProgressEvent[] = [];
  const count: Record<string, number> = {};
  const next = (role: string) => (count[role] = (count[role] ?? 0) + 1);
  const taskQueue = `tq-${nanoid(6)}`;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.client.options.namespace,
    taskQueue,
    workflowsPath,
    // Heartbeats reach the server at once, so a cancel reaches an activity at its next heartbeat.
    maxHeartbeatThrottleInterval: 50,
    defaultHeartbeatThrottleInterval: 50,
    activities: {
      resolveFlow: fakes.resolveFlow ?? resolveFlow,
      processTask: fakes.processTask ?? (async (task: Task, call: AgentCall): Promise<Draft> => {
        const n = next(call.role);
        const content = (await fakes.agent?.[call.role]?.(task)) ?? `${call.role} ${n}`;
        return { taskId: task.id, content };
      }),
      reviewTask: async (draft: Draft, call: AgentCall): Promise<Review> => {
        const own = fakes.check?.[call.role];
        if (own) return own();
        const n = next(call.role);
        return { taskId: draft.taskId, approved: fakes.verdicts?.[call.role]?.[n - 1] ?? true, notes: `${call.role} notes ${n}` };
      },
      roleRuntimes: async () => ({}),
      escalationAvailable: async () => false,
      sendProgressEvent: async (ev: ProgressEvent) => {
        await fakes.progress?.(ev);
        events.push(ev);
      },
    },
  });
  await worker.runUntil(async () => {
    const s = await open(env, taskQueue, events, definition, fakes.projectPath);
    try {
      await body(s);
    } finally {
      // The session may close between the two calls; a closed one needs no ending.
      if ((await s.handle.describe()).status.name === 'RUNNING') await s.handle.terminate().catch(() => undefined);
    }
  });
}

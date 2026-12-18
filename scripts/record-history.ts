// scripts/record-history.ts
//
// Records workflow histories from the code in this checkout into
// test/fixtures/, for test/workflows/replay.test.ts. Run it on the commit whose
// behaviour must keep replaying, BEFORE the change that could break it, and
// name the scenarios to record: a fixture recorded on older code must not be
// overwritten.
//
//   npx tsx scripts/record-history.ts flow-send-back flow-stopped flow-session
//
// Each scenario is one turn with stub agents; a gate is answered while its
// `gate_open` event is being sent, as test/threadbase/approve-gates.ts does.
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { temporal } from '@temporalio/proto';
import type { FlowDefinition, ProgressEvent } from '@threadbase-sh/agent-types';
import { resolveFlow } from '../src/activities/agents';
import type { AgentCall, Draft, Review, Task } from '../src/shared/types';

interface Scenario {
  /** The file is `pipeline-<name>-history.json`, the workflow id `turn-turn-<name>`. */
  name: string;
  /** The first review call (0-based) that approves. */
  approvesAt: number;
  /** One option label per gate, in the order the gates open. */
  answers: string[];
}

const scenarios: Scenario[] = [
  { name: 'request-changes', approvesAt: 0, answers: ['Request changes', 'Approve'] },
  { name: 'cap-retry', approvesAt: 3, answers: ['Retry on a stronger model', 'Approve'] },
  { name: 'cap-accept', approvesAt: Infinity, answers: ['Accept anyway'] },
];

async function recordPipeline(env: TestWorkflowEnvironment, { name, approvesAt, answers }: Scenario): Promise<void> {
  const workflowId = `turn-turn-${name}`;
  const left = [...answers];
  let drafts = 0;
  let reviews = 0;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.client.options.namespace,
    taskQueue: 'rec',
    workflowsPath: path.resolve(__dirname, '../src/workflows/index.ts'),
    activities: {
      processTask: async (task: { id: string }) => ({ taskId: task.id, content: `draft ${drafts++}` }),
      reviewTask: async (draft: { taskId: string }) => {
        const n = reviews++;
        return { taskId: draft.taskId, approved: n >= approvesAt, notes: `notes ${n}` };
      },
      productSignOff: async () => true,
      roleRuntimes: async () => ({}),
      escalationAvailable: async () => true,
      sendProgressEvent: async (ev: ProgressEvent) => {
        if (ev.type !== 'gate_open') return;
        const { gateId, options } = ev.payload as { gateId: string; options: string[] };
        const optionIndex = options.indexOf(left.shift() ?? '');
        if (optionIndex < 0) throw new Error(`${name}: no scripted answer among ${options.join(', ')}`);
        await env.client.workflow.getHandle(workflowId).signal('gateAnswer', { gateId, optionIndex });
      },
    },
  });
  const history = await worker.runUntil(async () => {
    const handle = await env.client.workflow.start('pipelineWorkflow', {
      taskQueue: 'rec',
      workflowId,
      args: [{ sessionId: 'sess-rec', turnId: `turn-${name}`, prompt: 'p', conversationHistory: [] }],
    });
    await handle.result();
    return handle.fetchHistory();
  });
  if (left.length) throw new Error(`${name}: the turn ended with ${left.length} scripted answers unused`);
  save(`pipeline-${name}-history.json`, history);
}

const SIGN_OFF_FLOW: FlowDefinition = {
  name: 'sign-off-flow',
  steps: [
    { id: 'spec', role: 'spec-writer' },
    { id: 'dev', role: 'developer' },
    { id: 'review', role: 'reviewer', onReject: { backTo: 'dev', max: 2 } },
    {
      id: 'sign-off',
      question: 'Release this answer?',
      options: [
        { label: 'Approve', action: 'continue' },
        { label: 'Request changes', action: 'retry' },
        { label: 'Stop', action: 'stop' },
      ],
    },
  ],
};

interface FlowScenario {
  /** The session is `session-sess-<name>`, its one run `turn-turn-<name>`. */
  name: string;
  /** Which history the fixture holds: the run's, or the session's. */
  keep: 'run' | 'session';
  /** Answers the sign-off card; `stop` stops the run while the card is open. */
  atSignOff: 'Approve' | 'stop';
}

// `review` rejects its first call in each.
const flowScenarios: FlowScenario[] = [
  { name: 'flow-send-back', keep: 'run', atSignOff: 'Approve' },
  { name: 'flow-stopped', keep: 'run', atSignOff: 'stop' },
  { name: 'flow-session', keep: 'session', atSignOff: 'Approve' },
];

async function recordFlow(env: TestWorkflowEnvironment, { name, keep, atSignOff }: FlowScenario): Promise<void> {
  const sessionId = `session-sess-${name}`;
  const turnId = `turn-${name}`;
  let reviews = 0;
  let ended = false;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.client.options.namespace,
    taskQueue: 'rec',
    workflowsPath: path.resolve(__dirname, '../src/workflows/index.ts'),
    activities: {
      resolveFlow,
      processTask: async (task: Task, call: AgentCall): Promise<Draft> => ({ taskId: task.id, content: `${call.role} out` }),
      reviewTask: async (draft: Draft): Promise<Review> => {
        const n = reviews++;
        return { taskId: draft.taskId, approved: n > 0, notes: `notes ${n}` };
      },
      roleRuntimes: async () => ({}),
      escalationAvailable: async () => false,
      sendProgressEvent: async (ev: ProgressEvent) => {
        if (ev.type === 'agent_output' && ev.stage === 'done') ended = true;
        if (ev.type !== 'gate_open') return;
        if (atSignOff === 'stop') {
          await env.client.workflow.getHandle(sessionId).signal('stop', { turnId });
          return;
        }
        const { gateId, options } = ev.payload as { gateId: string; options: string[] };
        await env.client.workflow.getHandle(`turn-${turnId}`).signal('gateAnswer', { gateId, optionIndex: options.indexOf(atSignOff) });
      },
    },
  });
  const history = await worker.runUntil(async () => {
    const session = await env.client.workflow.start('orchestratorWorkflow', {
      taskQueue: 'rec',
      workflowId: sessionId,
      args: [`sess-${name}`, { definition: SIGN_OFF_FLOW }],
    });
    await session.signal('userInput', { turnId, prompt: 'p', conversationHistory: [] });
    const run = env.client.workflow.getHandle(`turn-${turnId}`);
    // No `result()`: awaiting one lets the test server skip time, up to the session's execution timeout.
    const waiting = async () =>
      !ended || (await run.describe()).status.name === 'RUNNING' || (await session.query('stage')) !== 'idle';
    while (await waiting()) await new Promise((r) => setTimeout(r, 20));
    // The session's history is kept while it waits for the next message.
    const history = await (keep === 'run' ? run : session).fetchHistory();
    await session.terminate();
    return history;
  });
  if (reviews === 0) throw new Error(`${name}: review never ran`);
  save(`${name}-history.json`, history);
}

function save(name: string, history: temporal.api.history.v1.IHistory): void {
  const file = path.resolve(__dirname, '../test/fixtures', name);
  const json = temporal.api.history.v1.History.toObject(history as temporal.api.history.v1.History, {
    longs: String,
    enums: String,
    bytes: String,
  });
  writeFileSync(file, `${JSON.stringify(json, null, 1)}\n`);
  console.log(`${file}: ${history.events?.length} events`);
}

async function main(): Promise<void> {
  const names = process.argv.slice(2);
  const all = [...scenarios.map((s) => s.name), ...flowScenarios.map((s) => s.name)];
  const unknown = names.filter((n) => !all.includes(n));
  if (!names.length || unknown.length) {
    console.error(`Name the scenarios to record${unknown.length ? ` (unknown: ${unknown.join(', ')})` : ''}: ${all.join(', ')}`);
    process.exit(2);
  }
  // The flow scenarios' roles; a real roles file is not read.
  const roles = path.join(mkdtempSync(path.join(os.tmpdir(), 'roles-')), 'roles.yaml');
  writeFileSync(roles, ['spec-writer', 'developer', 'reviewer'].map((n) => `${n}:\n  model: m\n`).join(''));
  process.env.ROLES_FILE = roles;
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  try {
    for (const scenario of scenarios) if (names.includes(scenario.name)) await recordPipeline(env, scenario);
    for (const scenario of flowScenarios) if (names.includes(scenario.name)) await recordFlow(env, scenario);
  } finally {
    await env.teardown();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

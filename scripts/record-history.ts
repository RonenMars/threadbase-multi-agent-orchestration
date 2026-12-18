// scripts/record-history.ts
//
// Records `pipelineWorkflow` histories from the code in this checkout into
// test/fixtures/, for test/workflows/replay.test.ts. Run it on the commit whose
// behaviour must keep replaying, BEFORE the change that could break it:
//
//   npx tsx scripts/record-history.ts
//
// Each scenario is one turn with stub agents; a gate is answered while its
// `gate_open` event is being sent, as test/threadbase/approve-gates.ts does.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { temporal } from '@temporalio/proto';
import type { ProgressEvent } from '@threadbase-sh/agent-types';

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

async function record(env: TestWorkflowEnvironment, { name, approvesAt, answers }: Scenario): Promise<void> {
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
  const file = path.resolve(__dirname, '../test/fixtures', `pipeline-${name}-history.json`);
  const json = temporal.api.history.v1.History.toObject(history as temporal.api.history.v1.History, {
    longs: String,
    enums: String,
    bytes: String,
  });
  writeFileSync(file, `${JSON.stringify(json, null, 1)}\n`);
  console.log(`${file}: ${history.events?.length} events`);
}

async function main(): Promise<void> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  try {
    for (const scenario of scenarios) await record(env, scenario);
  } finally {
    await env.teardown();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

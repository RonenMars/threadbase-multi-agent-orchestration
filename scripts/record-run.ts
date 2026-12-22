// scripts/record-run.ts
//
// Records the progress events of one `build-feature` run, from the flow and
// roles this checkout ships, for threadbase-agent-types to publish as
// fixtures/build-feature-run.json. The streamer and the app replay that file.
//
//   npx tsx scripts/record-run.ts ../../tb-agent-types/<worktree>/fixtures/build-feature-run.json
//
// The run is scripted with stub agents: the spec check approves, `review`
// rejects once, `verify` rejects once, the spec is approved, and dev asks which database to use.
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import type { ProgressEvent } from '@threadbase-sh/agent-types';
import { resolveFlow } from '../src/activities/agents';
import type { AgentCall, Draft, Review, Task } from '../src/shared/types';

const SESSION = 'sess-build-feature';
const TURN = 'turn-build-feature';

// Every `burler` call in order: check-spec, review, review, verify, review, verify.
const VERDICTS = [true, false, true, false, true, true];

export async function recordRun(): Promise<ProgressEvent[]> {
  const env = await TestWorkflowEnvironment.createTimeSkipping();
  const events: ProgressEvent[] = [];
  const count: Record<string, number> = {};
  let checks = 0;
  try {
    const worker = await Worker.create({
      connection: env.nativeConnection,
      namespace: env.client.options.namespace,
      taskQueue: 'rec-run',
      workflowsPath: path.resolve(__dirname, '../src/workflows/index.ts'),
      activities: {
        resolveFlow,
        processTask: async (task: Task, call: AgentCall): Promise<Draft> => {
          if (call.role === 'weaver' && count.weaver === 1) {
            if (!call.resume) {
              return { taskId: task.id, content: '', question: { sessionId: 'sdk-dev', question: 'Which database?', suggestions: ['SQLite'] } };
            }
            if (call.resume !== 'sdk-dev' || task.prompt !== 'SQLite') throw new Error('Wrong question resume');
          }
          count[call.role] = (count[call.role] ?? 0) + 1;
          return { taskId: task.id, content: `${call.role} output ${count[call.role]}` };
        },
        reviewTask: async (draft: Draft): Promise<Review> => {
          const n = checks++;
          return { taskId: draft.taskId, approved: VERDICTS[n] ?? true, notes: `check notes ${n + 1}` };
        },
        roleRuntimes: async () => ({}),
        escalationAvailable: async () => false,
        sendProgressEvent: async (ev: ProgressEvent) => {
          events.push(ev);
          if (ev.type !== 'gate_open') return;
          const { gateId, options } = ev.payload as { gateId: string; options: string[] };
          await env.client.workflow.getHandle(`turn-${TURN}`).signal('gateAnswer', { gateId, optionIndex: options.indexOf(ev.step?.id === 'dev' ? 'SQLite' : 'Approve') });
        },
      },
    });
    await worker.runUntil(async () => {
      const session = await env.client.workflow.start('orchestratorWorkflow', {
        taskQueue: 'rec-run',
        workflowId: `session-${SESSION}`,
        args: [SESSION, { flow: 'build-feature', projectPath: '/recording' }],
      });
      await session.signal('userInput', { turnId: TURN, prompt: 'Add a contact form to the site.', conversationHistory: [] });
      // No `result()`: awaiting one lets the test server skip time, up to the session's execution timeout.
      const ended = () => events.some((e) => e.ending !== undefined || e.type === 'terminal_failure');
      for (const start = Date.now(); !ended(); await new Promise((r) => setTimeout(r, 20))) {
        if (Date.now() - start > 60_000) throw new Error('the run did not end within a minute');
      }
      await session.terminate();
    });
  } finally {
    await env.teardown();
  }
  if (checks !== VERDICTS.length) throw new Error(`expected ${VERDICTS.length} checks, ran ${checks}`);
  return events;
}

if (require.main === module) {
  const out = process.argv[2];
  if (!out) {
    console.error('Usage: npx tsx scripts/record-run.ts <out.json>');
    process.exit(2);
  }
  recordRun().then(
    (events) => {
      writeFileSync(out, `${JSON.stringify(events, null, 1)}\n`);
      console.log(`${out}: ${events.length} events`);
    },
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}

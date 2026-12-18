// test/threadbase/default-parity.test.ts
//
// The shipped `default` flow, run through the new loop, emits what today's
// `pipelineWorkflow` emits: the same events in the same order with the same
// stages and payloads. The new optional fields are left out of the comparison.
// The one difference in events is stated in the last case: after "Request
// changes" the reviewer checks the new answer before the sign-off reopens.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { nanoid } from 'nanoid';
import path from 'node:path';
import type { ProgressEvent } from '@threadbase-sh/agent-types';
import { resolveFlow } from '../../src/activities/agents';
import { loadFlows } from '../../src/flows';
import type { Draft, Review, Task } from '../../src/shared/types';

let env: TestWorkflowEnvironment;
const workflowsPath = path.resolve(__dirname, '../../src/workflows/index.ts');
const definition = loadFlows(['weaver', 'burler'], path.resolve(__dirname, '../../flows')).flows.find((f) => f.name === 'default')!;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
});
afterAll(async () => {
  await env?.teardown();
});

/** Runs one message; `answers` holds one option label per card, or 'timeout'. */
async function run(workflowType: 'pipelineWorkflow' | 'flowRunWorkflow', approvesAt: number, answers: string[]) {
  const calls: unknown[] = [];
  const events: ProgressEvent[] = [];
  let reviews = 0;
  let drafts = 0;
  const taskQueue = `tq-${nanoid(6)}`;
  const workflowId = `turn-${nanoid(6)}`;
  const left = [...answers];
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.client.options.namespace,
    taskQueue,
    workflowsPath,
    activities: {
      resolveFlow,
      processTask: async (task: Task): Promise<Draft> => {
        calls.push(['processTask', task]);
        return { taskId: task.id, content: `draft ${drafts++}` };
      },
      reviewTask: async (draft: Draft): Promise<Review> => {
        calls.push(['reviewTask', draft]);
        const approved = reviews >= approvesAt;
        reviews += 1;
        return { taskId: draft.taskId, approved, notes: approved ? '' : `fix ${reviews}` };
      },
      roleRuntimes: async () => ({}),
      escalationAvailable: async () => true,
      sendProgressEvent: async (ev: ProgressEvent) => {
        events.push(ev);
        if (ev.type !== 'gate_open') return;
        const { gateId, options } = ev.payload as { gateId: string; options: string[] };
        const answer = left.shift()!;
        if (answer === 'timeout') return;
        expect(options).toContain(answer);
        await env.client.workflow.getHandle(workflowId).signal('gateAnswer', { gateId, optionIndex: options.indexOf(answer) });
      },
    },
  });
  return worker.runUntil(async () => {
    const handle = await env.client.workflow.start(workflowType, {
      taskQueue,
      workflowId,
      args: [{ sessionId: 'sess-parity', turnId: 'turn-parity', prompt: 'do it', conversationHistory: [], definition }],
    });
    await handle.result();
    return { calls, events, stage: await handle.query<string>('stage') };
  });
}

/** An event as a build released before flows reads it. */
function old(events: ProgressEvent[]) {
  const gates: string[] = [];
  return events.map(({ eventId: _e, timestamp: _t, flow: _f, step: _s, ending: _n, payload, ...rest }) => {
    const { noteOptions: _o, ...kept } = (payload ?? {}) as Record<string, unknown>;
    if (typeof kept.gateId === 'string') {
      if (!gates.includes(kept.gateId)) gates.push(kept.gateId);
      kept.gateId = `gate ${gates.indexOf(kept.gateId)}`;
    }
    return { ...rest, payload: kept };
  });
}

describe('default through the new loop', () => {
  it.each([
    ['an approval', 0, ['Approve']],
    ['one rework', 1, ['Approve']],
    ['two reworks', 2, ['Approve']],
    ['a sign-off nobody answers', 0, ['timeout']],
    ['a stop at the sign-off', 0, ['Stop']],
    ['"Accept anyway" at the rework limit', 9, ['Accept anyway']],
    ['a stop at the rework limit', 9, ['Stop']],
  ] as const)('emits the events of today for %s', async (_name, approvesAt, answers) => {
    const today = await run('pipelineWorkflow', approvesAt, [...answers]);
    const flow = await run('flowRunWorkflow', approvesAt, [...answers]);

    expect(old(flow.events)).toEqual(old(today.events));
    expect(flow.stage).toBe(today.stage);
    // The worker's first input and every reviewer input are today's.
    expect(flow.calls[0]).toEqual(today.calls[0]);
    expect(flow.calls.filter(([name]: any) => name === 'reviewTask')).toEqual(
      today.calls.filter(([name]: any) => name === 'reviewTask'),
    );
  });

  it('differs after "Request changes" only by the review of the new answer and the return to the sign-off', async () => {
    const today = await run('pipelineWorkflow', 0, ['Request changes', 'Approve']);
    const flow = await run('flowRunWorkflow', 0, ['Request changes', 'Approve']);

    const noSeq = (events: ProgressEvent[]) => old(events).map(({ seq: _q, ...rest }) => rest);
    const reworked = flow.events.findIndex((e) => e.type === 'agent_output' && e.stage === 'rework');
    // Today the sign-off reopens straight after the rework, with no stage of its own.
    const review = flow.events.slice(reworked + 1, reworked + 4);
    expect(review.map((e) => [e.type, e.stage])).toEqual([
      ['stage_transition', 'review'],
      ['agent_output', 'review'],
      ['stage_transition', 'sign-off'],
    ]);
    expect(noSeq(flow.events.filter((e) => !review.includes(e)))).toEqual(noSeq(today.events));
  });
});

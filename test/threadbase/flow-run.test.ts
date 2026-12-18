// test/threadbase/flow-run.test.ts
//
// A session bound to a flow: each message runs the flow's steps through the
// new loop, with the roles and flow files read from disk by the real
// `resolveFlow` activity.

import { copyFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkflowHandle } from '@temporalio/client';
import { defaultPayloadConverter } from '@temporalio/common';
import { temporal } from '@temporalio/proto';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { Worker } from '@temporalio/worker';
import { nanoid } from 'nanoid';
import type { ConversationTurn, FlowDefinition, ProgressEvent } from '@threadbase-sh/agent-types';
import { resolveFlow } from '../../src/activities/agents';
import { size } from '../../src/engine/flow';
import type { AgentCall, Draft, Review, Task } from '../../src/shared/types';
import { BUDGET, fit, toSteps } from '../../src/threadbase/flow';

const workflowsPath = path.resolve(__dirname, '../../src/workflows/index.ts');
const ROLES = ['weaver', 'burler', 'spec-writer', 'developer', 'reviewer', 'tester'];
const SPEC_INSTRUCTIONS =
  'Read the existing site first. Write a spec for the requested change only, and list what has to stay as it is.';
const BUILD_FEATURE = `name: build-feature
steps:
  - { id: spec,   role: spec-writer }
  - { id: dev,    role: developer }
  - { id: review, role: reviewer, onReject: { backTo: dev, max: 2 } }
  - { id: tests,  role: tester,   onReject: { backTo: dev, max: 2 } }
`;
const FIX_WEBSITE = `name: fix-website
steps:
  - id: spec
    role: spec-writer
    instructions: "${SPEC_INSTRUCTIONS}"
  - { id: fix,    role: developer }
  - { id: review, role: reviewer, onReject: { backTo: fix, max: 2 } }
  - { id: tests,  role: tester,   onReject: { backTo: fix, max: 2 } }
`;

let env: TestWorkflowEnvironment;
let rolesFile: string;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
});
afterAll(async () => {
  await env?.teardown();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const writeRoles = (names: string[]) => writeFileSync(rolesFile, names.map((n) => `${n}:\n  model: m\n`).join(''));

/** Points the activities at a roles file and a flows directory of their own. */
function files() {
  rolesFile = path.join(mkdtempSync(path.join(os.tmpdir(), 'roles-')), 'roles.yaml');
  writeRoles(ROLES);
  const flows = mkdtempSync(path.join(os.tmpdir(), 'flows-'));
  copyFileSync(path.resolve(__dirname, '../../flows/default.yaml'), path.join(flows, 'default.yaml'));
  writeFileSync(path.join(flows, 'build-feature.yaml'), BUILD_FEATURE);
  writeFileSync(path.join(flows, 'fix-website.yaml'), FIX_WEBSITE);
  vi.stubEnv('ROLES_FILE', rolesFile);
  vi.stubEnv('FLOWS_DIR', flows);
}

interface Script {
  options: { flow?: string; definition?: FlowDefinition };
  /** One per message. Default: one message with no history. */
  messages?: Array<{ history?: ConversationTurn[]; prompt?: string; before?: () => void }>;
  /** One per card, in order: an option label, 'timeout' to leave it unanswered, or a label with a note. */
  answers?: Array<string | { label: string; text: string }>;
  /** Per checking role, whether each of its calls approves. A call with no entry approves. */
  verdicts?: Record<string, boolean[]>;
  escalation?: boolean;
  /** Pads each agent's output to this many characters. */
  pad?: number;
}

/** Sends the messages to one session, one after the other, and answers the cards. */
async function run({ options, messages = [{}], answers = [], verdicts = {}, escalation = true, pad = 0 }: Script) {
  const events: ProgressEvent[] = [];
  const calls: Array<{ task: Task; call: AgentCall }> = [];
  const reviews: Array<{ draft: Draft; call: AgentCall }> = [];
  const count: Record<string, number> = {};
  const next = (role: string) => (count[role] = (count[role] ?? 0) + 1);
  const taskQueue = `tq-${nanoid(6)}`;
  const worker = await Worker.create({
    connection: env.nativeConnection,
    namespace: env.client.options.namespace,
    taskQueue,
    workflowsPath,
    activities: {
      resolveFlow,
      processTask: async (task: Task, call: AgentCall): Promise<Draft> => {
        calls.push({ task, call });
        return { taskId: task.id, content: `${call.role} ${next(call.role)}`.padEnd(pad, 'x') };
      },
      reviewTask: async (draft: Draft, call: AgentCall): Promise<Review> => {
        reviews.push({ draft, call });
        const n = next(call.role);
        return { taskId: draft.taskId, approved: verdicts[call.role]?.[n - 1] ?? true, notes: `${call.role} notes ${n}` };
      },
      roleRuntimes: async () => ({}),
      escalationAvailable: async () => escalation,
      sendProgressEvent: async (ev: ProgressEvent) => {
        events.push(ev);
      },
    },
  });
  let open = false;
  let continued = false;
  let firstRunId = '';
  const workflowId = `session-${nanoid(6)}`;
  await worker.runUntil(async () => {
    const session = await env.client.workflow.start('orchestratorWorkflow', {
      taskQueue,
      workflowId,
      args: ['sess-flow', options],
    });
    let handled = 0;
    for (const [index, message] of messages.entries()) {
      message.before?.();
      const turnId = `turn-${index}-${nanoid(6)}`;
      const ended = () =>
        events.some(
          (e) => e.turnId === turnId && (e.type === 'terminal_failure' || (e.type === 'agent_output' && e.stage === 'done')),
        );
      await session.signal('userInput', { turnId, prompt: message.prompt ?? 'do it', conversationHistory: message.history ?? [] });
      for (let timingOut = false; !ended() && !timingOut; ) {
        const opens = events.filter((e) => e.type === 'gate_open');
        if (opens.length > handled) {
          const { gateId, options: labels } = opens[handled].payload as { gateId: string; options: string[] };
          const answer = answers[handled++];
          if (answer === undefined) throw new Error(`unscripted card: ${labels.join(', ')}`);
          if (answer === 'timeout') {
            timingOut = true;
            continue;
          }
          const { label, text } = typeof answer === 'string' ? { label: answer, text: undefined } : answer;
          expect(labels).toContain(label);
          await env.client.workflow
            .getHandle(`turn-${turnId}`)
            .signal('gateAnswer', { gateId, optionIndex: labels.indexOf(label), ...(text ? { text } : {}) });
        }
        await new Promise((r) => setTimeout(r, 20));
      }
      // Waiting on the run's result lets the test clock skip to a card's time limit.
      if (!ended()) await env.client.workflow.getHandle(`turn-${turnId}`).result();
      // Wait for the session to be idle: ending it with an activity in flight stops the test clock from skipping in later tests.
      while (!ended() || !(await idle(session))) await new Promise((r) => setTimeout(r, 20));
    }
    const described = await session.describe();
    open = described.status.name === 'RUNNING';
    firstRunId = session.firstExecutionRunId;
    continued = described.runId !== firstRunId;
    await session.terminate();
  });
  return { events, calls, reviews, open, continued, workflowId, firstRunId };
}

const { EventType } = temporal.api.enums.v1;

/**
 * Whether the session waits for its next message: no step or child pending, and its last workflow task done.
 * Read from the server, not by query: a query that reaches the session as it continues as new
 * goes unanswered, and stops the test clock from skipping.
 */
async function idle(session: WorkflowHandle): Promise<boolean> {
  const { raw } = await session.describe();
  if (raw.pendingActivities!.length || raw.pendingChildren!.length) return false;
  const types = (await session.fetchHistory()).events!.map((e) => e.eventType);
  return types.lastIndexOf(EventType.EVENT_TYPE_WORKFLOW_TASK_COMPLETED) > types.lastIndexOf(EventType.EVENT_TYPE_WORKFLOW_TASK_SCHEDULED);
}

const trace = (events: ProgressEvent[]) =>
  events.map((e) => [e.type, e.stage, e.step?.id, e.step?.attempt].filter((x) => x !== undefined).join(' '));
const last = (events: ProgressEvent[]) => events[events.length - 1];
const cards = (events: ProgressEvent[]) => events.filter((e) => e.type === 'gate_open');
const failures = (events: ProgressEvent[]) => events.filter((e) => e.type === 'terminal_failure');

describe('a session bound to build-feature', () => {
  it('runs spec, dev, review and tests, and names the step on every step event', async () => {
    files();
    const { events } = await run({ options: { flow: 'build-feature' }, verdicts: { reviewer: [false] } });

    expect(trace(events)).toEqual([
      'stage_transition processing spec 1',
      'agent_output processing spec 1',
      'stage_transition processing dev 1',
      'agent_output processing dev 1',
      'stage_transition review review 1',
      'agent_output review review 1',
      'stage_transition rework dev 2',
      'agent_output rework dev 2',
      'stage_transition review review 2',
      'agent_output review review 2',
      'stage_transition review tests 1',
      'agent_output review tests 1',
      'stage_transition done',
      'agent_output done',
    ]);
    expect(events[4].step).toEqual({ id: 'review', label: 'review', kind: 'check', position: 3, attempt: 1, role: 'reviewer' });
    expect(events[6]).toMatchObject({ reworkAttempt: 1, step: { kind: 'agent', position: 2, role: 'developer' } });
    expect(events.every((e) => e.flow?.name === 'build-feature')).toBe(true);
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(last(events)).toMatchObject({ ending: 'finished', payload: { content: 'developer 2' } });
    expect(events.filter((e) => e.ending)).toHaveLength(1);
  });

  it('is readable by a consumer that knows only the stages and event types of today', async () => {
    files();
    const { events } = await run({ options: { flow: 'build-feature' } });

    for (const e of events) {
      expect(['stage_transition', 'agent_output', 'gate_open', 'gate_closed']).toContain(e.type);
      expect(['processing', 'review', 'rework', 'sign-off', 'done']).toContain(e.stage);
    }
  });

  it('fails a run before its first step when a role it names has been removed, and takes the next message', async () => {
    files();
    const { events, calls, open } = await run({
      options: { flow: 'build-feature' },
      messages: [{}, { before: () => writeRoles(ROLES.filter((r) => r !== 'tester')) }, { before: () => writeRoles(ROLES) }],
    });

    const [failure] = failures(events);
    expect(failures(events)).toHaveLength(1);
    expect(failure.turnId).toMatch(/^turn-1-/);
    expect(failure.payload).toMatchObject({ faults: [{ path: 'steps[3].role', code: 'UNKNOWN_ROLE' }] });
    expect(failure.payload!.reason).toContain('step "tests"');
    expect(failure.payload!.reason).toContain('The role "tester" does not exist.');
    expect(events.filter((e) => e.turnId === failure.turnId)).toHaveLength(1);
    // Two agent steps in the first run and two in the third, none in the second.
    expect(calls.map((c) => c.task.id.slice(0, 6))).toEqual(['turn-0', 'turn-0', 'turn-2', 'turn-2']);
    expect(open).toBe(true);
  });
});

describe('a fix-website run', () => {
  it('gives each step the outputs before it, and the notes with a send-back', async () => {
    files();
    const history: ConversationTurn[] = [{ role: 'user', content: 'earlier' }];
    const { events, calls, reviews } = await run({
      options: { flow: 'fix-website' },
      messages: [{ history }],
      verdicts: { reviewer: [false] },
    });

    expect(calls.map((c) => c.call)).toEqual([{ role: 'spec-writer' }, { role: 'developer' }, { role: 'developer' }]);
    expect(calls.map((c) => c.task.prompt)).toEqual(['do it', 'do it', 'do it']);
    expect(calls[0].task.context).toBe(`USER: earlier\n\nInstructions for this step:\n${SPEC_INSTRUCTIONS}`);
    expect(calls[1].task.context).toBe('USER: earlier\n\nOutput of step "spec":\nspec-writer 1');
    expect(calls[2].task.context).toBe(
      'USER: earlier\n\nOutput of step "spec":\nspec-writer 1\n\nYour previous answer:\ndeveloper 1\n\nNotes to address:\nreviewer notes 1',
    );
    const spec = 'Output of step "spec":\nspec-writer 1';
    expect(reviews.map((r) => [r.call.role, r.draft.content])).toEqual([
      ['reviewer', `${spec}\n\nWork to review, from step "fix":\ndeveloper 1`],
      ['reviewer', `${spec}\n\nWork to review, from step "fix":\ndeveloper 2`],
      ['tester', `${spec}\n\nWork to review, from step "fix":\ndeveloper 2`],
    ]);
    expect(last(events)).toMatchObject({ stage: 'done', ending: 'finished', payload: { content: 'developer 2' } });
  });

  it('keeps a step input within the size budget by leaving the oldest turns out', async () => {
    files();
    const history: ConversationTurn[] = Array.from({ length: 16 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `${i}`.padEnd(100_000, 'x'),
    }));
    const { calls, workflowId } = await run({ options: { flow: 'fix-website' }, messages: [{ history }] });

    for (const { task } of calls) expect(size(task.context!) + size(task.prompt)).toBeLessThanOrEqual(BUDGET);
    expect(calls[0].task.context).toMatch(/^\[Earlier turns left out to fit the size limit: 1\]\n\nASSISTANT: 1x/);
    // What the session hands the run is within the budget too.
    const session = await env.client.workflow.getHandle(workflowId).fetchHistory();
    const started = session.events!.find((e) => e.startChildWorkflowExecutionInitiatedEventAttributes)!;
    const input = started.startChildWorkflowExecutionInitiatedEventAttributes!.input!.payloads![0].data!;
    expect(input.length).toBeLessThanOrEqual(BUDGET);
  });
});

describe('a fix-website run near the size budget', () => {
  const within = (calls: Array<{ task: Task }>) =>
    calls.forEach(({ task }) => expect(size(task.context!) + size(task.prompt)).toBeLessThanOrEqual(BUDGET));

  it('leaves more turns out for a later step when the outputs before it need the room', async () => {
    files();
    const history: ConversationTurn[] = Array.from({ length: 15 }, (_, i) => ({
      role: i % 2 ? 'assistant' : 'user',
      content: `${i}`.padEnd(104_000, 'x'),
    }));
    const { calls } = await run({ options: { flow: 'fix-website' }, messages: [{ history }], pad: 70_000 });

    within(calls);
    expect(calls[0].task.context).toMatch(/^USER: 0x/);
    expect(calls[1].task.context).toMatch(/^\[Earlier turns left out to fit the size limit: 1\]\n\nASSISTANT: 1x/);
  });

  it('cuts an earlier output when the request alone nearly fills the budget', async () => {
    files();
    const { calls } = await run({
      options: { flow: 'fix-website' },
      messages: [{ prompt: 'p'.repeat(1_540_000), history: [{ role: 'user', content: 'earlier' }] }],
      pad: 70_000,
    });

    within(calls);
    expect(calls[1].task.context).toMatch(/^\[Earlier turns left out to fit the size limit: 1\]\n\nOutput of step "spec":\nspec-writer 1x/);
    expect(calls[1].task.context).toContain('\n[cut to fit the size limit]');
  });
});

describe('a session bound to default', () => {
  const cap = {
    prompt: 'The reviewer still rejects this answer after 2 reworks. What now?',
    options: ['Accept anyway', 'Retry on a stronger model', 'Stop'],
  };

  it('opens the "what now?" card when "Request changes" follows two reworks and the reviewer rejects again', async () => {
    files();
    const { events, calls } = await run({
      options: { flow: 'default' },
      verdicts: { burler: [false, false, true, false] },
      answers: [{ label: 'Request changes', text: 'shorter' }, 'Stop'],
    });

    expect(cards(events).map((e) => [e.stage, e.step?.id])).toEqual([['sign-off', 'sign-off'], ['review', 'review']]);
    expect(cards(events)[0].payload).toMatchObject({ prompt: 'Release this answer?', noteOptions: [1] });
    expect(cards(events)[1].payload).toMatchObject({ ...cap, detail: 'burler notes 4' });
    expect(calls).toHaveLength(4);
    expect(calls[3].task.context).toBe('Your previous answer:\nweaver 3\n\nNotes to address:\nshorter');
    expect(last(events)).toMatchObject({
      ending: 'stopped',
      payload: { content: 'Stopped at review. The answer was not released.' },
    });
  });

  it('finishes without the sign-off on "Accept anyway" at the rework limit', async () => {
    files();
    const { events } = await run({
      options: { flow: 'default' },
      verdicts: { burler: [false, false, false] },
      answers: ['Accept anyway'],
    });

    expect(cards(events)).toHaveLength(1);
    expect(cards(events)[0]).toMatchObject({ stage: 'review', payload: { ...cap, detail: 'burler notes 3', noteOptions: [1] } });
    expect(events.some((e) => e.stage === 'sign-off')).toBe(false);
    expect(last(events)).toMatchObject({ ending: 'finished', payload: { content: 'weaver 3', reviewerOverruled: true } });
  });

  it('runs the worker on the stronger model on "Retry on a stronger model"', async () => {
    files();
    const { events, calls } = await run({
      options: { flow: 'default' },
      verdicts: { burler: [false, false, false] },
      answers: ['Retry on a stronger model', 'Approve'],
    });

    expect(calls.map((c) => !!c.call.escalate)).toEqual([false, false, false, true]);
    // The stronger model gets the long time limit, 30 minutes against 5.
    const history = await env.client.workflow.getHandle(`turn-${calls[0].task.id}`).fetchHistory();
    const limits = history.events!.flatMap((e) => {
      const scheduled = e.activityTaskScheduledEventAttributes;
      return scheduled?.activityType?.name === 'processTask' ? [Number(scheduled.startToCloseTimeout!.seconds)] : [];
    });
    expect(limits).toEqual([300, 300, 300, 1800]);
    expect(last(events)).toMatchObject({ ending: 'finished', payload: { content: 'weaver 4' } });
  });

  it('leaves the stronger model off the card for a role that has none', async () => {
    files();
    const { events } = await run({
      options: { flow: 'default' },
      verdicts: { burler: [false, false, false] },
      answers: ['Stop'],
      escalation: false,
    });

    expect(cards(events)[0].payload).toMatchObject({ options: ['Accept anyway', 'Stop'] });
    expect(cards(events)[0].payload).not.toHaveProperty('noteOptions');
  });

  it('ends the run as stopped when the card is not answered in 12 hours', async () => {
    files();
    const { events } = await run({
      options: { flow: 'default' },
      verdicts: { burler: [false, false, false] },
      answers: ['timeout'],
    });

    const closed = events.find((e) => e.type === 'gate_closed')!;
    expect(closed.payload).toMatchObject({ optionIndex: 2, timedOut: true });
    expect(closed.timestamp - cards(events)[0].timestamp).toBeGreaterThanOrEqual(12 * 60 * 60);
    expect(last(events)).toMatchObject({ ending: 'stopped' });
  });
});

describe('a check that has instructions', () => {
  it('reads them with the work, though no other step ran before it', async () => {
    files();
    const definition: FlowDefinition = {
      name: 'mine',
      steps: [
        { id: 'write', role: 'weaver' },
        { id: 'check', role: 'burler', instructions: 'Check the tone.', onReject: { backTo: 'write', max: 1 } },
      ],
    };
    const { reviews } = await run({ options: { definition } });

    expect(reviews.map((r) => r.draft.content)).toEqual([
      'Instructions for this step:\nCheck the tone.\n\nWork to review, from step "write":\nweaver 1',
    ]);
  });
});

describe('a session that continues as new', () => {
  it('keeps the flow it read at its start, though the file has gone since', async () => {
    files();
    const { events, calls, continued, workflowId, firstRunId } = await run({
      options: { flow: 'fix-website' },
      messages: Array.from({ length: 22 }, (_, i) =>
        i === 1 ? { before: () => rmSync(path.join(process.env.FLOWS_DIR!, 'fix-website.yaml')) } : {},
      ),
    });

    expect(continued).toBe(true);
    expect(failures(events)).toEqual([]);
    expect(events.filter((e) => e.ending === 'finished')).toHaveLength(22);
    expect(calls.slice(-2).map((c) => c.call.role)).toEqual(['spec-writer', 'developer']);

    // The session carries its latest run's ending into its next run.
    const first = await env.client.workflow.getHandle(workflowId, firstRunId).fetchHistory();
    const cont = first.events!.at(-1)!.workflowExecutionContinuedAsNewEventAttributes!;
    const [, carried] = cont.input!.payloads!.map((p) => defaultPayloadConverter.fromPayload(p));
    const ended = events.filter((e) => e.ending === 'finished');
    expect(carried).toMatchObject({ latest: { turnId: ended[19].turnId, ending: 'finished' } });
  }, 60_000);
});

describe('a session whose flow cannot run', () => {
  it('answers each message with the reason when no flow has the name, and stays open', async () => {
    files();
    const { events, calls, open } = await run({ options: { flow: 'nope' }, messages: [{}, {}] });

    expect(events.map((e) => e.type)).toEqual(['terminal_failure', 'terminal_failure']);
    expect(events[0].payload).toEqual({ reason: 'There is no flow named "nope".', faults: [] });
    expect(calls).toEqual([]);
    expect(open).toBe(true);
  });

  it('fails only the message when the flow cannot be read, and reads it again for the next one', async () => {
    files();
    const flows = process.env.FLOWS_DIR!;
    vi.stubEnv('FLOWS_DIR', path.join(flows, 'missing'));
    const { events, open } = await run({
      options: { flow: 'build-feature' },
      messages: [{}, { before: () => vi.stubEnv('FLOWS_DIR', flows) }],
    });

    const [failure] = events;
    expect(failure.type).toBe('terminal_failure');
    expect(failure.payload!.reason).toMatch(/^The flow could not be read: ENOENT/);
    expect(failure).toMatchObject({ ending: 'failed', flow: { name: 'build-feature' } });
    expect(events.filter((e) => e.turnId !== failure.turnId).pop()).toMatchObject({ ending: 'finished', flow: { name: 'build-feature' } });
    expect(open).toBe(true);
  }, 40_000);

  it('answers with the fault list when the flow file has a fault', async () => {
    files();
    writeRoles(ROLES.filter((r) => r !== 'tester'));
    const { events } = await run({ options: { flow: 'build-feature' } });

    expect(events.map((e) => e.type)).toEqual(['terminal_failure']);
    expect(events[0].payload).toMatchObject({ faults: [{ path: 'steps[3].role', code: 'UNKNOWN_ROLE' }] });
    expect(events[0]).toMatchObject({ ending: 'failed', flow: { name: 'build-feature' } });
    expect(events[0].payload!.reason).toContain('The role "tester" does not exist.');
  });

  it('refuses a submitted definition that sets a time limit on a card', async () => {
    files();
    const definition = {
      name: 'mine',
      steps: [
        { id: 'write', role: 'weaver' },
        {
          id: 'ok',
          question: 'ok?',
          options: [{ label: 'Yes', action: 'continue' }, { label: 'No', action: 'stop' }],
          timeout: '1 hour',
          onTimeout: 1,
        },
      ],
    } as FlowDefinition;
    const { events, calls } = await run({ options: { definition } });

    const { faults } = failures(events)[0].payload as { faults: Array<{ code: string }> };
    expect(faults.map((f) => f.code)).toContain('NOT_ALLOWED_WHEN_SUBMITTED');
    expect(calls).toEqual([]);
  });

  it('names where a fault is when it is in no step', async () => {
    files();
    const { events } = await run({ options: { definition: { name: 'mine', steps: [] } } });

    const { reason, faults } = failures(events)[0].payload as { reason: string; faults: Array<{ path: string; message: string }> };
    expect(faults[0].path).not.toMatch(/^steps\[/);
    expect(reason).toBe(`The flow "mine" cannot run. ${faults.map((f) => `${f.path}: ${f.message}`).join(' ')}`);
  });

  it('answers with the fault list when a submitted definition has a fault', async () => {
    files();
    const definition = { name: 'mine', steps: [{ id: 'write', role: 'nobody' }] };
    const { events, calls } = await run({ options: { definition } });

    expect(events.map((e) => e.type)).toEqual(['terminal_failure']);
    expect(events[0].payload).toEqual({
      reason: 'The flow "mine" cannot run. step "write": The role "nobody" does not exist.',
      faults: [{ path: 'steps[0].role', code: 'UNKNOWN_ROLE', message: 'The role "nobody" does not exist.' }],
    });
    expect(calls).toEqual([]);
  });

  it('runs a submitted definition that has no fault', async () => {
    files();
    const definition = { name: 'mine', version: 2, steps: [{ id: 'write', role: 'weaver', label: 'Write it' }] };
    const { events } = await run({ options: { definition } });

    expect(events[0]).toMatchObject({ flow: { name: 'mine', version: 2 }, step: { id: 'write', label: 'Write it' } });
    expect(last(events)).toMatchObject({ ending: 'finished', payload: { content: 'weaver 1' } });
  });
});

describe('the steps the loop runs', () => {
  it('takes the kind from the fields when the step does not state it', () => {
    const steps = toSteps({
      name: 'f',
      steps: [
        { id: 'a', role: 'r' },
        { id: 'b', role: 'c', onReject: { backTo: 'a', max: 1 }, onLimit: { question: 'q' } },
        { id: 'c', question: 'ok?', options: [{ label: 'Yes', action: 'continue' }], timeout: '1 hour', onTimeout: 0 },
        { id: 'd', kind: 'check', role: 'c' },
      ],
    });

    expect(steps).toEqual([
      { kind: 'agent', id: 'a', role: 'r' },
      { kind: 'check', id: 'b', role: 'c', backTo: 'a', max: 1, onLimit: { question: 'q' } },
      { kind: 'decision', id: 'c', question: 'ok?', options: [{ label: 'Yes', action: 'continue' }], timeout: '1 hour', onTimeout: 0 },
      { kind: 'check', id: 'd', role: 'c', max: 0 },
    ]);
  });
});

describe('the size budget', () => {
  const turn = (i: number): ConversationTurn => ({ role: 'user', content: `${i}`.padEnd(100_000, 'x') });
  const outputs = Array.from({ length: 19 }, (_, i) => ({ id: `s${i}`, content: 'y'.repeat(64 * 1024) }));
  const total = (f: ReturnType<typeof fit>, fixed: number) =>
    fixed + f.history.reduce((n, t) => n + size(t.content), 0) + f.outputs.reduce((n, o) => n + size(o.content), 0);

  it('leaves everything as it is under the budget', () => {
    const history = [turn(0), turn(1)];
    expect(fit(history, outputs.slice(0, 2), 100)).toEqual({ history, dropped: 0, outputs: outputs.slice(0, 2) });
  });

  it('drops the oldest turns first and keeps every output of a 20-step run whole', () => {
    const fitted = fit(Array.from({ length: 15 }, (_, i) => turn(i)), outputs, 100);

    expect(fitted.dropped).toBe(12);
    expect(fitted.history.map((t) => t.content.slice(0, 2))).toEqual(['12', '13', '14']);
    expect(fitted.outputs).toEqual(outputs);
    expect(total(fitted, 100)).toBeLessThanOrEqual(BUDGET);
  });

  it('then cuts the oldest outputs further and marks each one it cut', () => {
    const fitted = fit([turn(0)], outputs, 1_000_000);

    expect(fitted).toMatchObject({ dropped: 1, history: [] });
    expect(total(fitted, 1_000_000)).toBeLessThanOrEqual(BUDGET);
    expect(fitted.outputs.map((o) => o.id)).toEqual(outputs.map((o) => o.id));
    expect(fitted.outputs[0].content.endsWith('\n[cut to fit the size limit]')).toBe(true);
    expect(size(fitted.outputs[0].content)).toBe(1024);
    expect(fitted.outputs[18]).toEqual(outputs[18]);
    const cut = fitted.outputs.filter((o) => o.content.length < 64 * 1024);
    expect(cut.every((o) => o.content.endsWith('\n[cut to fit the size limit]'))).toBe(true);
  });
});

describe('the shipped build-feature flow', () => {
  const shipped = () => {
    files();
    copyFileSync(
      path.resolve(__dirname, '../../flows/build-feature.yaml'),
      path.join(process.env.FLOWS_DIR!, 'build-feature.yaml'),
    );
  };

  it('has the spec checked before the person sees it, and builds on the approved one', async () => {
    shipped();
    const { calls, reviews, events } = await run({
      options: { flow: 'build-feature' },
      answers: [{ label: 'Request changes', text: 'cover empty input' }, 'Approve'],
      // The spec check rejects the first spec; verify rejects the first build.
      verdicts: { burler: [false, true, true, true, false] },
    });

    expect(calls.map((c) => c.call.role)).toEqual([
      'spec-writer', 'spec-writer', 'spec-writer', 'weaver', 'weaver', 'weaver',
    ]);
    expect(reviews[0].draft.content).toContain('has no acceptance scenario');
    expect(calls[1].task.context).toBe('Your previous answer:\nspec-writer 1\n\nNotes to address:\nburler notes 1');
    expect(calls[2].task.context).toBe('Your previous answer:\nspec-writer 2\n\nNotes to address:\ncover empty input');
    // One card per spec that passed the check, none for the rejected one.
    expect(events.filter((e) => e.type === 'gate_open')).toHaveLength(2);
    // Three spec checks, then review and verify twice each.
    expect(reviews).toHaveLength(7);
    for (const { draft } of reviews.slice(3)) {
      expect(draft.content).toContain('Output of step "spec":\nspec-writer 3');
      expect(draft.content).not.toContain('spec-writer 2');
    }
    // verify rejected once: back to dev, not design.
    expect(calls[5].task.context).toContain('Instructions for this step:\nBuild what the approved spec');
    expect(last(events)).toMatchObject({ stage: 'done', ending: 'finished' });
  });

  it.each(['Stop', 'timeout'])('starts no work on a spec that was not approved (%s)', async (answer) => {
    shipped();
    const { calls, reviews, events } = await run({ options: { flow: 'build-feature' }, answers: [answer] });

    expect(calls.map((c) => c.call.role)).toEqual(['spec-writer']);
    expect(reviews).toHaveLength(1); // the spec check, and nothing after it
    expect(last(events)).toMatchObject({ stage: 'done', ending: 'stopped' });
  });
});

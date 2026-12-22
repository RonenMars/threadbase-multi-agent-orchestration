// src/threadbase/flow-run.ts
//
// One message of a session bound to a flow: runs the definition's steps through
// the send-back loop and reports each as progress events. It stands beside
// `pipelineWorkflow`, which sessions without a flow use.

import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  condition,
  isCancellation,
  log,
  patched,
  proxyActivities,
  proxyLocalActivities,
  setHandler,
  uuid4,
} from '@temporalio/workflow';
import type { Duration } from '@temporalio/common';
import type { ProgressEvent, RunEnding } from '@threadbase-sh/agent-types';
import { AnswerInbox, overrules, runFlow, size, type FlowEvent, type Pair, type Start, type Step } from '../engine/flow';
import type * as agentActivities from '../activities/agents';
import type { AgentCall, FlowRunInput, RunState } from '../shared/types';
import { createSeq } from '../workflows/eventSeq';
import { agentContext, checkDraft, fit, flowRef, kindOf, stepRef, toProgress, toSteps } from './flow';
import type * as progressActivities from './progress';
import { attemptOutputQuery, gateAnswerSignal, runStateQuery, stageQuery, stopSignal } from './signals';
import type { ProgressPartial } from './stages';

// The same activity tiers as `pipelineWorkflow`.
const text = proxyActivities<typeof agentActivities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '60 seconds',
  retry: { maximumAttempts: 3, initialInterval: '2 seconds', backoffCoefficient: 2 },
});
const sdk = proxyActivities<typeof agentActivities>({
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '60 seconds',
  retry: { maximumAttempts: 2, initialInterval: '10 seconds' },
});
const { roleRuntimes, escalationAvailable, resolveFlow } = proxyLocalActivities<typeof agentActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 3 },
});
const { sendProgressEvent } = proxyActivities<typeof progressActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 }, // helper has its own retry window
});

/** The activities that run a step; their failure past the retries fails the step, not the run's code. */
const STEP_ACTIVITIES = ['processTask', 'reviewTask'];

export interface FlowRunResult {
  taskId: string;
  content: string;
  ending: RunEnding;
  /** The checks whose reject the user overruled. */
  overruled: string[];
  /** Whether it continued `last`, and so worked on that run's message. */
  continued?: true;
  /** False when the run ended before it ran a step, such as at the where-to-start card. */
  ran: boolean;
  /** When it stopped or failed past its first step: the step it ended at. */
  at?: string;
  /** With `at`: the latest output of each agent step before it. */
  outputs?: Record<string, string>;
}

export async function flowRunWorkflow(input: FlowRunInput): Promise<FlowRunResult> {
  const { sessionId, turnId, conversationHistory, projectPath, definition, leftOut = 0, last, chosen } = input;
  let prompt = input.prompt;
  let continued = false;
  const flow = flowRef(definition);

  let stage = 'processing';
  setHandler(stageQuery, () => stage);
  const inbox = new AnswerInbox();
  setHandler(gateAnswerSignal, (answer) => {
    if (!inbox.answer(answer)) log.info('gate answer dropped', { sessionId, turnId, gateId: answer.gateId });
  });

  // Run state, kept from the loop's events and read back by query, also after the run closed.
  const state: RunState = {
    flow,
    steps: definition.steps.map((s) => ({
      id: s.id,
      ...(s.label === undefined ? {} : { label: s.label }),
      kind: kindOf(s),
      ...(s.role ? { role: s.role } : {}),
    })),
    attempts: [],
    overruled: [],
  };
  const outputs = new Map<string, string>(); // by JSON of [step id, attempt]
  const latest = new Map<string, string>(); // each agent step's latest output, by step id
  let card: Extract<FlowEvent, { kind: 'gate_open' }> | undefined;
  const running = () => [...state.attempts].reverse().find((a) => a.status === 'running');
  setHandler(runStateQuery, () => state);
  setHandler(attemptOutputQuery, (step, attempt) => outputs.get(JSON.stringify([step, attempt])) ?? null);

  // A stop cancels the loop's scope; the run then sends its last events and
  // returns, so it closes as completed. A session cancel is no stop: it ends the run as cancelled.
  const scope = new CancellationScope();
  let stopping = false;
  let finishing = false; // the loop is sending its last events: too late to stop
  setHandler(stopSignal, () => {
    if (stopping || finishing) return;
    stopping = true;
    scope.cancel();
  });

  // The roles file may have changed since the session read its flow.
  const checked = await resolveFlow({ definition });
  if ('faults' in checked) throw ApplicationFailure.nonRetryable(checked.reason, 'FlowFault', checked.faults);

  const seq = createSeq();
  async function send(partial: ProgressPartial): Promise<void> {
    if (partial.type === 'stage_transition') stage = partial.stage!;
    const ev: ProgressEvent = {
      ...partial,
      flow,
      sessionId,
      turnId,
      eventId: uuid4(),
      seq: seq(),
      timestamp: Math.floor(Date.now() / 1000),
    };
    await sendProgressEvent(ev);
  }

  const questions = projectPath && patched('agent-questions');
  const runtimeOf = projectPath ? await roleRuntimes() : {};
  const call = (role: string): AgentCall => ({ role, ...(projectPath ? { cwd: projectPath } : {}) });
  const tier = (role: string) => (runtimeOf[role] === 'agent-sdk' ? sdk : text);
  const instructions = (id: string, pairs?: Pair[]) => {
    const own = definition.steps.find((s) => s.id === id)?.instructions;
    if (!pairs) return own;
    const answers = pairs.map(pair => `Question: ${pair.question}\nAnswer: ${pair.answer}`);
    return [own, ...answers].filter(Boolean).join('\n\n');
  };
  const noted = new Set<string>();
  // A role's note, such as a fallback it took, is shown once a run.
  async function note(event: { step: Step; attempt: number }, role: string, out: { note?: string }): Promise<void> {
    if (!out.note || noted.has(role)) return;
    noted.add(role);
    for (const partial of toProgress(definition, { kind: 'output', ...event, content: out.note })) await send(partial);
  }

  async function emit(event: FlowEvent): Promise<void> {
    const at = 'step' in event ? [...state.attempts].reverse().find((a) => a.step === event.step.id && a.attempt === event.attempt) : undefined;
    switch (event.kind) {
      case 'started':
        state.attempts.push({
          step: event.step.id,
          attempt: event.attempt,
          status: 'running',
          ...(event.sentBackBy === undefined ? {} : { sentBackBy: event.sentBackBy, notes: event.notes }),
        });
        break;
      case 'output':
        at!.status = 'done';
        if (event.approved !== undefined) at!.approved = event.approved;
        outputs.set(JSON.stringify([event.step.id, event.attempt]), event.content);
        if (event.step.kind === 'agent') latest.set(event.step.id, event.content);
        break;
      case 'gate_open':
        card = event;
        state.card = {
          ...(event.step.kind === 'agent' ? { intent: 'question' as const } : {}),
          step: event.step.id,
          attempt: event.attempt,
          gateId: event.gateId,
          question: event.question,
          options: event.options.map((o) => o.label),
        };
        break;
      case 'gate_closed': {
        const action = card?.options[event.optionIndex]?.action;
        if (overrules(event.step, action) && !state.overruled.includes(event.step.id)) {
          state.overruled.push(event.step.id);
        }
        if (event.step.kind === 'decision') at!.status = 'done';
        card = undefined;
        delete state.card;
        break;
      }
      case 'finished':
        finishing = true;
        if (event.ending === 'stopped') {
          const active = running();
          if (active) active.status = 'stopped';
        }
        state.ending = event.ending;
        break;
    }
    for (const partial of toProgress(definition, event)) await send(partial);
  }

  /** After a stop: closes the open card, marks the step cut short, and sends the last events. */
  async function stopped(): Promise<Ended> {
    const open = card;
    const cut = running();
    if (cut) cut.status = 'stopped';
    if (open) {
      const optionIndex = open.options.findIndex((o) => o.action === 'stop');
      await emit({ kind: 'gate_closed', step: open.step, attempt: open.attempt, gateId: open.gateId, optionIndex, timedOut: false });
    }
    const at = open?.step.id ?? cut?.step ?? definition.steps[0].id;
    await emit({ kind: 'finished', content: '', ending: 'stopped', overruled: state.overruled, stoppedAt: at });
    return { content: '', ending: 'stopped', stoppedAt: at };
  }

  /** After a step failed past its retries: names it in the run's last event. */
  async function failed(err: ActivityFailure): Promise<Ended> {
    const at = running()!;
    at.status = 'failed';
    state.ending = 'failed';
    const reason = `Step "${at.step}" failed: ${err.cause?.message ?? err.message}`;
    await send({ type: 'terminal_failure', ending: 'failed', step: stepRef(definition, at.step, at.attempt), payload: { reason } });
    return { content: '', ending: 'failed', stoppedAt: at.step };
  }

  /** Asks where a run after a stopped or failed one starts. Undefined when stopped or unanswered for 24 hours. */
  async function whereToStart(at: string): Promise<'start' | 'continue' | undefined> {
    const label = definition.steps.find((s) => s.id === at)!.label;
    const gateId = uuid4();
    const question = 'Where should this run start?';
    const options = ['Start from the beginning', `Continue from ${typeof label === 'string' ? label : label?.en ?? at}`];
    inbox.open(gateId, options.length);
    state.card = { step: at, attempt: 0, gateId, question, options };
    await send({ type: 'stage_transition', stage: 'sign-off' });
    await send({ type: 'gate_open', stage: 'sign-off', payload: { gateId, prompt: question, options } });
    const answered = await condition(() => inbox.answered !== undefined || stopping, '24 hours');
    const optionIndex = inbox.answered ?? -1;
    inbox.close();
    delete state.card;
    await send({ type: 'gate_closed', stage: 'sign-off', payload: { gateId, optionIndex, timedOut: !answered } });
    return (['start', 'continue'] as const)[optionIndex];
  }

  let begin: Start = {};
  if (last) {
    const choice = chosen ? 'continue' : await whereToStart(last.at);
    if (choice === undefined || stopping) {
      state.ending = 'stopped';
      await send({ type: 'stage_transition', stage: 'done' });
      await send({ type: 'agent_output', stage: 'done', ending: 'stopped', payload: { content: 'Stopped before it started.' } });
      return { taskId: turnId, content: '', ending: 'stopped', overruled: [], ran: false };
    }
    if (choice === 'continue') {
      // The new message, if any, goes to the step as notes; the run keeps the message it continues.
      begin = { index: definition.steps.findIndex((s) => s.id === last.at), outputs: last.outputs, ...(chosen ? {} : { notes: prompt }) };
      prompt = last.prompt;
      continued = true;
      for (const [id, content] of Object.entries(last.outputs)) latest.set(id, content);
    }
  }

  const loop = () => runFlow(toSteps(definition), {
    async agent(step, { attempt, earlier, previous, notes, stronger, pairs, resume }) {
      const own = instructions(step.id, pairs);
      const fixed = [prompt, own, previous, notes].reduce((n, part) => n + size(part ?? ''), 0);
      const fitted = fit(conversationHistory, earlier, fixed);
      const draft = await (stronger ? sdk : tier(step.role)).processTask(
        {
          id: turnId,
          sessionId,
          prompt: resume ? resume.answer : prompt,
          context: resume ? undefined : agentContext({
            leftOut: leftOut + fitted.dropped,
            history: fitted.history,
            earlier: fitted.outputs,
            instructions: own,
            previous,
            notes,
          }),
        },
        {
          ...call(step.role),
          ...(stronger ? { escalate: true } : {}),
          ...(questions ? { questions: true } : {}),
          ...(resume ? { resume: resume.sessionId } : {}),
        },
      );
      await note({ step, attempt }, step.role, draft);
      return questions && draft.question ? draft.question : draft.content;
    },
    async check(step, { attempt, target, earlier, pairs }) {
      const review = await tier(step.role).reviewTask(
        { taskId: turnId, content: checkDraft(target, earlier, instructions(step.id, pairs)) },
        call(step.role),
      );
      await note({ step, attempt }, step.role, review);
      return review;
    },
    canEscalate: (role) => escalationAvailable(role),
    newId: () => uuid4(),
    wait: (ready, timeout) => condition(ready, timeout as Duration),
    emit,
  }, inbox, begin);

  let result: Ended;
  try {
    result = await scope.run(loop);
  } catch (err) {
    if (stopping && isCancellation(err)) {
      result = await stopped();
    } else if (err instanceof ActivityFailure && !isCancellation(err) && STEP_ACTIVITIES.includes(err.activityType)) {
      result = await failed(err);
    } else {
      throw err;
    }
  }

  log.info('run ended', { sessionId, turnId, flow: flow.name, ending: result.ending });
  const { ending, stoppedAt: at } = result;
  const upTo = definition.steps.findIndex((s) => s.id === at);
  const kept = definition.steps.slice(0, upTo).filter((s) => latest.has(s.id)).map((s) => [s.id, latest.get(s.id)!]);
  return {
    taskId: turnId,
    content: result.content,
    ending,
    overruled: state.overruled,
    ...(continued ? { continued: true as const } : {}),
    ran: state.attempts.length > 0,
    // A run that ended at its first step leaves nothing to continue.
    ...(ending !== 'finished' && upTo > 0 ? { at, outputs: Object.fromEntries(kept) } : {}),
  };
}

/** How the loop ended, and at which step when it did not finish. */
interface Ended {
  content: string;
  ending: RunEnding;
  stoppedAt?: string;
}

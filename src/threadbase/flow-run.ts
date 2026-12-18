// src/threadbase/flow-run.ts
//
// One message of a session bound to a flow: runs the definition's steps through
// the send-back loop and reports each as progress events. It stands beside
// `pipelineWorkflow`, which sessions without a flow keep using unchanged.

import { ApplicationFailure, condition, log, proxyActivities, proxyLocalActivities, setHandler, uuid4 } from '@temporalio/workflow';
import type { Duration } from '@temporalio/common';
import type { ProgressEvent, RunEnding } from '@threadbase-sh/agent-types';
import { AnswerInbox, runFlow, size, type Step } from '../engine/flow';
import type * as agentActivities from '../activities/agents';
import type { AgentCall, FlowRunInput } from '../shared/types';
import { createSeq } from '../workflows/eventSeq';
import { agentContext, checkDraft, fit, toProgress, toSteps } from './flow';
import type * as progressActivities from './progress';
import { gateAnswerSignal, stageQuery } from './signals';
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

export interface FlowRunResult {
  taskId: string; // same as turnId
  content: string;
  ending: RunEnding;
  /** The checks whose reject the user overruled. */
  overruled: string[];
}

export async function flowRunWorkflow(input: FlowRunInput): Promise<FlowRunResult> {
  const { sessionId, turnId, prompt, conversationHistory, projectPath, definition, leftOut = 0 } = input;
  const flow = { name: definition.name, ...(definition.version !== undefined ? { version: definition.version } : {}) };

  let stage = 'processing';
  setHandler(stageQuery, () => stage);
  const inbox = new AnswerInbox();
  setHandler(gateAnswerSignal, (answer) => {
    if (!inbox.answer(answer)) log.info('gate answer dropped', { sessionId, turnId, gateId: answer.gateId });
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

  const runtimeOf = projectPath ? await roleRuntimes() : {};
  const call = (role: string): AgentCall => ({ role, ...(projectPath ? { cwd: projectPath } : {}) });
  const tier = (role: string) => (runtimeOf[role] === 'agent-sdk' ? sdk : text);
  const instructions = (id: string) => definition.steps.find((s) => s.id === id)?.instructions;
  const noted = new Set<string>();
  // A role's note, such as a fallback it took, is shown once a run.
  async function note(event: { step: Step; attempt: number }, role: string, out: { note?: string }): Promise<void> {
    if (!out.note || noted.has(role)) return;
    noted.add(role);
    for (const partial of toProgress(definition, { kind: 'output', ...event, content: out.note })) await send(partial);
  }

  const result = await runFlow(toSteps(definition), {
    async agent(step, { attempt, earlier, previous, notes, stronger }) {
      const own = instructions(step.id);
      const fixed = [prompt, own, previous, notes].reduce((n, part) => n + size(part ?? ''), 0);
      const fitted = fit(conversationHistory, earlier, fixed);
      const draft = await (stronger ? sdk : tier(step.role)).processTask(
        {
          id: turnId,
          sessionId,
          prompt,
          context: agentContext({
            leftOut: leftOut + fitted.dropped,
            history: fitted.history,
            earlier: fitted.outputs,
            instructions: own,
            previous,
            notes,
          }),
        },
        { ...call(step.role), ...(stronger ? { escalate: true } : {}) },
      );
      await note({ step, attempt }, step.role, draft);
      return draft.content;
    },
    async check(step, { attempt, target, earlier }) {
      const review = await tier(step.role).reviewTask(
        { taskId: turnId, content: checkDraft(target, earlier, instructions(step.id)) },
        call(step.role),
      );
      await note({ step, attempt }, step.role, review);
      return review;
    },
    canEscalate: (role) => escalationAvailable(role),
    newId: () => uuid4(),
    wait: (ready, timeout) => condition(ready, timeout as Duration),
    async emit(event) {
      for (const partial of toProgress(definition, event)) await send(partial);
    },
  }, inbox);

  log.info('run ended', { sessionId, turnId, flow: flow.name, ending: result.ending });
  return { taskId: turnId, content: result.content, ending: result.ending, overruled: result.overruled };
}

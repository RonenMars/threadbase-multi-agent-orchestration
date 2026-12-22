// src/threadbase/flow.ts
//
// What a flow definition means outside the loop: the steps the loop runs, the
// progress events a run emits, the text each role receives, and the size that
// text has to fit. Pure, so the run workflow and the tests share it.

import type { ConversationTurn, FlowDefinition, FlowRef, FlowStep, Stage, StepKind, StepRef } from '@threadbase-sh/agent-types';
import { cut, size, type FlowEvent, type Output, type Step } from '../engine/flow';
import type { ProgressPartial } from './stages';

export const kindOf = (step: FlowStep): StepKind => step.kind ?? (step.onReject ? 'check' : step.options ? 'decision' : 'agent');

/** The steps of a validated definition, as the loop runs them. */
export function toSteps(definition: FlowDefinition): Step[] {
  return definition.steps.map((step): Step => {
    const kind = kindOf(step);
    if (kind === 'agent') return { kind, id: step.id, role: step.role! };
    if (kind === 'check') {
      return { kind, id: step.id, role: step.role!, backTo: step.onReject?.backTo, max: step.onReject?.max ?? 0, onLimit: step.onLimit };
    }
    return { kind, id: step.id, question: step.question, options: step.options!, timeout: step.timeout, onTimeout: step.onTimeout };
  });
}

/**
 * The progress events for one event of the loop. `stage` keeps the five values
 * a build released before flows knows: an agent step is `processing`, then
 * `rework` from its second attempt; a check and its "what now?" card are
 * `review`; a decision is `sign-off`; the run ends with `done`.
 */
export function toProgress(definition: FlowDefinition, event: FlowEvent): ProgressPartial[] {
  if (event.kind === 'finished') {
    const stopped = definition.steps.find((s) => s.id === event.stoppedAt);
    // A stop at a check's card leaves the answer rejected, as an overruled check does.
    const overruled = event.overruled.length > 0 || (!!stopped && kindOf(stopped) === 'check');
    const content = event.ending === 'stopped' ? `Stopped at ${event.stoppedAt}. The answer was not released.` : event.content;
    return [
      { type: 'stage_transition', stage: 'done' },
      { type: 'agent_output', stage: 'done', ending: event.ending, payload: { content, reviewerOverruled: overruled || undefined } },
    ];
  }
  const step = stepRef(definition, event.step.id, event.attempt);
  const kind = step.kind;
  const again = kind === 'agent' && event.attempt > 1;
  const stage: Stage = kind === 'check' ? 'review' : kind === 'decision' ? 'sign-off' : again ? 'rework' : 'processing';
  const base = { stage, ...(again ? { reworkAttempt: event.attempt - 1 } : {}), step };
  switch (event.kind) {
    case 'started':
      return [{ type: 'stage_transition', ...base }];
    case 'output':
      return [{ type: 'agent_output', ...base, payload: { content: event.content || (event.approved ? 'approved' : '') } }];
    case 'gate_open': {
      const noteOptions = event.options.flatMap((o, i) => (o.action === 'retry' || o.action === 'retry-stronger' ? [i] : []));
      return [{
        type: 'gate_open',
        ...base,
        payload: {
          gateId: event.gateId,
          prompt: event.question,
          ...(kind === 'agent' ? { intent: 'question' } : {}),
          ...(event.detail ? { detail: event.detail } : {}),
          options: event.options.map((o) => o.label),
          ...(noteOptions.length ? { noteOptions } : {}),
        },
      }];
    }
    case 'gate_closed':
      return [{ type: 'gate_closed', ...base, payload: { gateId: event.gateId, optionIndex: event.optionIndex, timedOut: event.timedOut } }];
  }
}

/** How an event names the flow. */
export const flowRef = (d: FlowDefinition): FlowRef => ({ name: d.name, ...(d.version !== undefined ? { version: d.version } : {}) });

/** How an event names one attempt of a step. */
export function stepRef(definition: FlowDefinition, id: string, attempt: number): StepRef {
  const position = definition.steps.findIndex((s) => s.id === id) + 1;
  const from = definition.steps[position - 1];
  return {
    id: from.id,
    label: from.label ?? from.id,
    kind: kindOf(from),
    position,
    attempt,
    ...(from.role ? { role: from.role } : {}),
  };
}

const join = (parts: string[]) => parts.filter(Boolean).join('\n\n');
const titled = (title: string, body?: string) => (body ? `${title}\n${body}` : '');
const named = (outputs: Output[]) => outputs.map((o) => `Output of step "${o.id}":\n${o.content}`);

/** What an agent step receives beside the request itself. */
export function agentContext(parts: {
  leftOut: number;
  history: ConversationTurn[];
  earlier: Output[];
  instructions?: string;
  previous?: string;
  notes?: string;
}): string | undefined {
  return join([
    parts.leftOut ? `[Earlier turns left out to fit the size limit: ${parts.leftOut}]` : '',
    parts.history.map((t) => `${t.role.toUpperCase()}: ${t.content}`).join('\n'),
    ...named(parts.earlier),
    titled('Instructions for this step:', parts.instructions),
    titled('Your previous answer:', parts.previous),
    titled('Notes to address:', parts.notes),
  ]) || undefined;
}

/** What a checking step reviews: the work alone, unless the flow gives it more to go on. */
export function checkDraft(target: Output, earlier: Output[], instructions?: string): string {
  const others = earlier.filter((o) => o.id !== target.id);
  if (!others.length && !instructions) return target.content;
  return join([
    ...named(others),
    titled('Instructions for this step:', instructions),
    `Work to review, from step "${target.id}":\n${target.content}`,
  ]);
}

/** One budget for what a session passes to a run and a run passes to a step, under Temporal's 2 MB a payload. */
export const BUDGET = 1.5 * 1024 * 1024;
const FLOOR = 1024; // ponytail: an output is never cut below 1 KB, so 20 of them can still overshoot a budget already spent on `fixed`
const MARK = '\n[cut to fit the size limit]';

/** Fits history and outputs into the budget: the oldest turns go first, then the oldest outputs are cut and marked. */
export function fit(history: ConversationTurn[], outputs: Output[], fixed: number, budget = BUDGET) {
  const turn = (t: ConversationTurn) => size(t.content) + 16; // its role and line break
  const heading = 64; // an output's "Output of step" line
  const labels = 256; // the line that counts the turns left out, and the titles of the other parts
  let over = fixed + labels + history.reduce((n, t) => n + turn(t), 0) + outputs.reduce((n, o) => n + size(o.content) + heading, 0) - budget;
  let dropped = 0;
  while (over > 0 && dropped < history.length) over -= turn(history[dropped++]);
  const fitted = outputs.map((o) => {
    const before = size(o.content);
    if (over <= 0 || before <= FLOOR) return o;
    const content = cut(o.content, Math.max(FLOOR, before - over), MARK);
    over -= before - size(content);
    return { ...o, content };
  });
  return { history: history.slice(dropped), dropped, outputs: fitted };
}

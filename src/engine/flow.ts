// src/engine/flow.ts
//
// Runs a list of steps in order, with send-backs. A step is an agent, a check
// or a decision. A check that rejects sends the run back to an earlier agent
// step, and the run then moves forward again through every step after it. A
// check that has used up its send-backs asks a person "what now?".
//
// Like run.ts, this file names no product and does no IO of its own.

import type { PipelineIO, Verdict } from './pipeline';
import { GateInbox } from './run';

export type Action = 'continue' | 'continue-skip-decisions' | 'retry' | 'retry-stronger' | 'stop';

/** A "continue" on a check's card accepts work the check rejected: the check is overruled. */
export const overrules = (step: Step, action: Action | undefined): boolean =>
  step.kind === 'check' && (action === 'continue' || action === 'continue-skip-decisions');

export interface Option {
  label: string;
  action: Action;
}

/** A card put to a person. With no `onTimeout` an unanswered card stops the run. */
export interface Ask {
  question?: string;
  options?: Option[];
  timeout?: string | number;
  onTimeout?: number;
}

export interface AgentStep {
  kind: 'agent';
  id: string;
  role: string;
}

export interface CheckStep {
  kind: 'check';
  id: string;
  role: string;
  /** The agent step a reject returns to. Default: the nearest one before this step. */
  backTo?: string;
  /** How many times this step may send the run back, counted over the whole run. */
  max: number;
  /** Replaces the "what now?" card's question, options and time limit. */
  onLimit?: Ask;
}

export interface DecisionStep extends Ask {
  kind: 'decision';
  id: string;
  options: Option[];
}

export type Step = AgentStep | CheckStep | DecisionStep;

export interface Output {
  id: string;
  content: string;
}

export interface AgentQuestion {
  question: string;
  suggestions: string[];
  sessionId: string;
}

export interface Pair {
  question: string;
  answer: string;
}

export interface AgentInput {
  pairs?: Pair[];
  resume?: { sessionId: string; answer: string };
  /** 1 on the step's first run. */
  attempt: number;
  /** The latest output of every earlier agent step, in step order. */
  earlier: Output[];
  /** This step's own latest output, when it runs again. */
  previous?: string;
  /** Why it runs again: a check's notes or a person's note. */
  notes?: string;
  stronger?: true;
}

export interface CheckInput {
  pairs?: Pair[];
  attempt: number;
  target: Output;
  earlier: Output[];
}

export type FlowEvent =
  // An agent step that runs again names the step that sent it back and the notes.
  | { kind: 'started'; step: Step; attempt: number; sentBackBy?: string; notes?: string }
  | { kind: 'output'; step: Step; attempt: number; content: string; approved?: boolean }
  // On a check step this is its "what now?" card.
  | { kind: 'gate_open'; step: Step; attempt: number; gateId: string; question: string; detail?: string; options: Option[] }
  | { kind: 'gate_closed'; step: Step; attempt: number; gateId: string; optionIndex: number; timedOut: boolean; text?: string }
  | { kind: 'finished'; content: string; ending: 'finished' | 'stopped'; overruled: string[]; stoppedAt?: string };

export interface FlowIO extends Pick<PipelineIO, 'canEscalate' | 'newId' | 'wait'> {
  agent(step: AgentStep, input: AgentInput): Promise<string | AgentQuestion>;
  check(step: CheckStep, input: CheckInput): Promise<Verdict>;
  emit(event: FlowEvent): Promise<void>;
}

/** Where a run starts: at a step other than the first, with the outputs earlier steps left. */
export interface Start {
  index?: number;
  outputs?: Record<string, string>;
  /** Given to the step the run starts at, when it is an agent step. */
  notes?: string;
}

export interface FlowResult {
  /** The latest output of the last agent step that ran. */
  content: string;
  ending: 'finished' | 'stopped';
  stoppedAt?: string;
  /** The checks a person overruled with "continue". */
  overruled: string[];
  outputs: Record<string, string>;
}

/** A GateInbox that also keeps the note sent with the accepted answer. */
export class AnswerInbox extends GateInbox {
  text: string | undefined;

  private question = false;

  open(gateId: string, optionCount: number, question = false): void {
    super.open(gateId, optionCount);
    this.question = question;
    this.text = undefined;
  }

  answer(answer: { gateId: string; optionIndex?: number; text?: string }): boolean {
    const { gateId, optionIndex = -1, text } = answer;
    if (optionIndex === -1 && !(this.question && typeof text === 'string' && text.trim())) return false;
    if (!super.answer({ gateId, optionIndex }, this.question)) return false;
    this.text = answer.text;
    return true;
  }
}

const WHAT_NOW: Option[] = [
  { label: 'Try again', action: 'retry' },
  { label: 'Continue anyway', action: 'continue' },
  { label: 'Retry on a stronger model', action: 'retry-stronger' },
  { label: 'Stop', action: 'stop' },
];

const LIMIT = 64 * 1024;
const CUT = '\n[cut to 64 KB]';

const width = (char: string): number => {
  const code = char.codePointAt(0)!;
  return code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
};

/** The size of text in bytes of UTF-8. */
export function size(text: string): number {
  let bytes = 0;
  for (const char of text) bytes += width(char);
  return bytes;
}

/** Cuts text to `limit` bytes of UTF-8 (64 KB unless given), on a character boundary, and says so. */
export function cut(text: string, limit = LIMIT, mark = CUT): string {
  let bytes = 0;
  let keep = -1; // where the text ends if it has to be cut
  let at = 0;
  for (const char of text) {
    bytes += width(char);
    if (keep < 0 && bytes > limit - mark.length) keep = at;
    if (bytes > limit) break;
    at += char.length;
  }
  return bytes > limit ? text.slice(0, keep) + mark : text;
}

export async function runFlow(
  steps: Step[],
  io: FlowIO,
  inbox: AnswerInbox = new AnswerInbox(),
  start: Start = {},
): Promise<FlowResult> {
  // Maps, not objects: a step id may be the name of an object method.
  const outputs = new Map(Object.entries(start.outputs ?? {}));
  const pairs: Pair[] = [];
  const attempts = new Map<string, number>();
  const sentBack = new Map<string, number>();
  const overruled: string[] = [];
  /** Cards that already tried again on a timeout in this run. */
  const retriedOnTimeout = new Set<string>();
  let notes: string | undefined;
  let sentBy: string | undefined; // the step that set `notes`
  let stronger: string | undefined; // the step to run on the stronger model next
  let skipDecisions = false;
  let stoppedAt: string | undefined;

  const earlier = (index: number): Output[] =>
    steps
      .slice(0, index)
      .filter((s) => s.kind === 'agent' && outputs.has(s.id))
      .map((s) => ({ id: s.id, content: outputs.get(s.id)! }));

  function agentBefore(index: number): number {
    let at = index - 1;
    while (at > 0 && steps[at].kind !== 'agent') at -= 1;
    return at;
  }

  /** Opens a card and waits for the answer. `back` is the step a retry returns to. */
  async function ask(step: Step, attempt: number, card: Ask, back: number, detail?: string) {
    let options = card.options!;
    let onTimeout = card.onTimeout;
    if (
      options.some((o) => o.action === 'retry-stronger') &&
      !(await io.canEscalate?.((steps[back] as AgentStep).role))
    ) {
      const kept = options.filter((o) => o.action !== 'retry-stronger');
      // Dropping an option moves the indexes, so find the timeout's option again.
      if (onTimeout !== undefined) onTimeout = kept.indexOf(options[onTimeout]);
      options = kept;
    }
    const gateId = io.newId();
    inbox.open(gateId, options.length, step.kind === 'agent');
    await io.emit({
      kind: 'gate_open',
      step,
      attempt,
      gateId,
      question: card.question ?? step.id,
      ...(detail === undefined ? {} : { detail }),
      options,
    });
    const answered = await io.wait(() => inbox.answered !== undefined, card.timeout ?? '24 hours');
    // An unanswered card with no option named for that stops the run.
    const stop = options.findIndex((o) => o.action === 'stop');
    let optionIndex = answered ? inbox.answered! : onTimeout ?? stop;
    // A timeout tries again once a run: a second would loop for as long as nobody answers.
    if (!answered && options[optionIndex]?.action.startsWith('retry')) {
      if (retriedOnTimeout.has(step.id)) optionIndex = stop;
      retriedOnTimeout.add(step.id);
    }
    const text = answered ? inbox.text : undefined;
    inbox.close();
    await io.emit({
      kind: 'gate_closed',
      step,
      attempt,
      gateId,
      optionIndex,
      timedOut: !answered,
      ...(text === undefined ? {} : { text }),
    });
    const chosen = options[optionIndex];
    if (step.kind === 'agent' && answered && optionIndex === -1) return { action: 'continue' as const, text };
    return { action: chosen?.action ?? 'stop', text, label: chosen?.label };
  }

  let i = start.index ?? 0;
  let carried = start.notes; // waits for the first agent step that runs
  while (i < steps.length && stoppedAt === undefined) {
    const step = steps[i];
    if (step.kind === 'decision' && skipDecisions) {
      i += 1;
      continue;
    }
    const attempt = (attempts.get(step.id) ?? 0) + 1;
    attempts.set(step.id, attempt);
    const previous = step.kind === 'agent' ? outputs.get(step.id) : undefined;
    const again = previous !== undefined && notes !== undefined;
    await io.emit({ kind: 'started', step, attempt, ...(again ? { sentBackBy: sentBy, notes } : {}) });

    if (step.kind === 'agent') {
      // Notes travel with a send-back, so to a step that runs again. The notes a run starts with
      // go to its first agent step, after any send-back notes.
      const told = [previous !== undefined ? notes : undefined, carried].filter(Boolean).join('\n\n') || undefined;
      carried = undefined;
      const input: AgentInput = {
        attempt,
        earlier: earlier(i),
        ...(pairs.length ? { pairs: [...pairs] } : {}),
        ...(previous === undefined ? {} : { previous }),
        ...(told === undefined ? {} : { notes: told }),
        ...(stronger === step.id ? { stronger: true } : {}),
      };
      let reply = await io.agent(step, input);
      while (typeof reply !== 'string') {
        const options: Option[] = reply.suggestions.map(label => ({ label, action: 'continue' }));
        options.push({ label: 'Stop the run', action: 'stop' });
        const choice = await ask(step, attempt, { question: reply.question, options }, i);
        if (choice.action === 'stop') {
          stoppedAt = step.id;
          break;
        }
        const answer = choice.label ?? choice.text!;
        pairs.push({ question: reply.question, answer });
        reply = await io.agent(step, { ...input, resume: { sessionId: reply.sessionId, answer } });
      }
      if (typeof reply !== 'string') break;
      const content = cut(reply);
      if (stronger === step.id) stronger = undefined;
      outputs.set(step.id, content);
      await io.emit({ kind: 'output', step, attempt, content });
      i += 1;
      continue;
    }

    const back =
      step.kind === 'check' && step.backTo !== undefined
        ? steps.findIndex((s) => s.id === step.backTo)
        : agentBefore(i);
    let rejected: string | undefined;
    let card: Ask;
    if (step.kind === 'decision') {
      card = step;
    } else {
      const target = steps[back].id;
      const verdict = await io.check(step, {
        attempt,
        ...(pairs.length ? { pairs: [...pairs] } : {}),
        target: { id: target, content: outputs.get(target) ?? '' },
        earlier: earlier(i),
      });
      await io.emit({ kind: 'output', step, attempt, content: verdict.notes, approved: verdict.approved });
      if (verdict.approved) {
        i += 1;
        continue;
      }
      const count = sentBack.get(step.id) ?? 0;
      if (count < step.max) {
        sentBack.set(step.id, count + 1);
        notes = verdict.notes;
        sentBy = step.id;
        i = back;
        continue;
      }
      // Past the limit a person decides, every time: "continue" is not remembered.
      rejected = verdict.notes;
      card = {
        question: `Still rejected after ${step.max} send-back${step.max === 1 ? '' : 's'}. What now?`,
        options: WHAT_NOW,
        ...step.onLimit,
      };
    }

    const { action, text } = await ask(step, attempt, card, back, rejected);
    if (action === 'stop') {
      stoppedAt = step.id;
    } else if (action === 'retry' || action === 'retry-stronger') {
      notes = text ?? rejected;
      sentBy = step.id;
      if (action === 'retry-stronger') stronger = steps[back].id;
      i = back;
    } else {
      if (overrules(step, action) && !overruled.includes(step.id)) overruled.push(step.id);
      // Skips later decision steps, never a later "what now?".
      if (action === 'continue-skip-decisions') skipDecisions = true;
      i += 1;
    }
  }

  const result: FlowResult = {
    content: earlier(steps.length).pop()?.content ?? '',
    ending: stoppedAt === undefined ? 'finished' : 'stopped',
    ...(stoppedAt === undefined ? {} : { stoppedAt }),
    overruled,
    outputs: Object.fromEntries(outputs),
  };
  const { outputs: _all, ...summary } = result;
  await io.emit({ kind: 'finished', ...summary });
  return result;
}

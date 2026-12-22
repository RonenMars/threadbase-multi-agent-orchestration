// test/engine/flow.test.ts
//
// The send-back loop against a fake IO: no Temporal, no clock.

import { describe, expect, it } from 'vitest';

import { AnswerInbox, runFlow } from '../../src/engine/flow';
import type { AgentQuestion, AgentInput, CheckInput, FlowEvent, Option, Start, Step } from '../../src/engine/flow';

type Answer = number | 'timeout' | { option: number; text: string };

interface Script {
  /** Verdicts per checking step, in order; a check with none left approves. */
  verdicts?: Record<string, boolean[]>;
  answers?: Answer[];
  canEscalate?: boolean;
  output?: (id: string, attempt: number) => string | AgentQuestion;
  start?: Start;
}

async function run(steps: Step[], script: Script = {}) {
  const inbox = new AnswerInbox();
  const events: FlowEvent[] = [];
  const calls: string[] = [];
  const waits: (string | number)[] = [];
  const agentInputs: Record<string, AgentInput> = {};
  const checkInputs: Record<string, CheckInput> = {};
  const verdicts = structuredClone(script.verdicts ?? {}); // a copy: the lists are used up
  const answers = [...(script.answers ?? [])];
  const result = await runFlow(steps, {
    async agent(step, input) {
      const call = `${step.id}#${input.attempt}`;
      calls.push(call);
      agentInputs[call] = input;
      return script.output?.(step.id, input.attempt) ?? `${step.id} out ${input.attempt}`;
    },
    async check(step, input) {
      const call = `${step.id}#${input.attempt}`;
      calls.push(call);
      checkInputs[call] = input;
      return { approved: verdicts[step.id]?.shift() ?? true, notes: `${step.id} notes ${input.attempt}` };
    },
    ...(script.canEscalate === undefined ? {} : { canEscalate: async () => script.canEscalate! }),
    newId: () => `g${events.filter((e) => e.kind === 'gate_open').length}`,
    // No clock: take the next scripted answer, delivered while the card is open.
    async wait(ready, timeout) {
      waits.push(timeout);
      const next = answers.shift();
      if (next === undefined) throw new Error('an unscripted card opened');
      if (next !== 'timeout') {
        const answer = typeof next === 'number' ? { optionIndex: next } : { optionIndex: next.option, text: next.text };
        inbox.answer({ gateId: inbox.openGateId!, ...answer });
      }
      return ready();
    },
    emit: async (event) => {
      events.push(event);
    },
  }, inbox, script.start);
  const opened = events.filter((e): e is Extract<FlowEvent, { kind: 'gate_open' }> => e.kind === 'gate_open');
  const closed = events.filter((e): e is Extract<FlowEvent, { kind: 'gate_closed' }> => e.kind === 'gate_closed');
  return { result, events, calls, waits, agentInputs, checkInputs, opened, closed };
}

const buildFeature: Step[] = [
  { kind: 'agent', id: 'spec', role: 'spec-writer' },
  { kind: 'agent', id: 'dev', role: 'developer' },
  { kind: 'check', id: 'review', role: 'reviewer', backTo: 'dev', max: 2 },
  { kind: 'check', id: 'tests', role: 'tester', backTo: 'dev', max: 2 },
];

const signOff: Step = {
  kind: 'decision',
  id: 'sign-off',
  question: 'Release this answer?',
  options: [
    { label: 'Approve', action: 'continue' },
    { label: 'Request changes', action: 'retry' },
    { label: 'Stop', action: 'stop' },
  ],
};

const labels = (options: Option[]) => options.map((o) => o.label);

describe('runFlow: send-backs', () => {
  it('runs every step once when each check approves', async () => {
    const { result, calls, events } = await run(buildFeature);
    expect(calls).toEqual(['spec#1', 'dev#1', 'review#1', 'tests#1']);
    expect(result).toEqual({
      content: 'dev out 1',
      ending: 'finished',
      overruled: [],
      outputs: { spec: 'spec out 1', dev: 'dev out 1' },
    });
    expect(events.map((e) => e.kind)).toEqual([
      'started', 'output', 'started', 'output', 'started', 'output', 'started', 'output', 'finished',
    ]);
    expect(events[5]).toEqual({ kind: 'output', step: buildFeature[2], attempt: 1, content: 'review notes 1', approved: true });
    expect(events.at(-1)).toEqual({ kind: 'finished', content: 'dev out 1', ending: 'finished', overruled: [] });
  });

  it('AE1: a reject returns to the target with the notes and runs forward again', async () => {
    const { calls, agentInputs, result } = await run(buildFeature, { verdicts: { review: [false] } });
    expect(calls).toEqual(['spec#1', 'dev#1', 'review#1', 'dev#2', 'review#2', 'tests#1']);
    expect(agentInputs['dev#2'].notes).toBe('review notes 1');
    expect(result.ending).toBe('finished');
    expect(result.content).toBe('dev out 2');
  });

  it('AE21: a step that runs again receives its own latest output and the notes', async () => {
    const { agentInputs } = await run(buildFeature, { verdicts: { review: [false] } });
    expect(agentInputs['dev#1']).toEqual({ attempt: 1, earlier: [{ id: 'spec', content: 'spec out 1' }] });
    expect(agentInputs['dev#2']).toEqual({
      attempt: 2,
      earlier: [{ id: 'spec', content: 'spec out 1' }],
      previous: 'dev out 1',
      notes: 'review notes 1',
    });
  });

  it('says on a step\'s start which step sent it back and with what notes', async () => {
    const { events } = await run([...buildFeature, signOff], {
      verdicts: { review: [false] },
      answers: [{ option: 1, text: 'shorter' }, 0],
    });
    const starts = events.filter((e) => e.kind === 'started' && e.step.id === 'dev');
    expect(starts).toEqual([
      { kind: 'started', step: buildFeature[1], attempt: 1 },
      { kind: 'started', step: buildFeature[1], attempt: 2, sentBackBy: 'review', notes: 'review notes 1' },
      { kind: 'started', step: buildFeature[1], attempt: 3, sentBackBy: 'sign-off', notes: 'shorter' },
    ]);
    // A step that runs for the first time after a send-back was not sent back.
    expect(events.find((e) => e.kind === 'started' && e.step.id === 'tests')).toEqual({ kind: 'started', step: buildFeature[3], attempt: 1 });
  });

  it('AE2: a later check sends back past an approved one, and each check keeps its own count', async () => {
    // review: reject, approve, reject, reject. tests: reject once.
    const { calls, agentInputs, opened } = await run(buildFeature, {
      verdicts: { review: [false, true, false, false], tests: [false] },
      answers: [2],
    });
    expect(calls).toEqual([
      'spec#1', 'dev#1', 'review#1',
      'dev#2', 'review#2', 'tests#1',
      'dev#3', 'review#3',
      'dev#4', 'review#4',
    ]);
    expect(agentInputs['dev#3'].notes).toBe('tests notes 1');
    // review sent back at #1 and #3: its fourth reject is past its limit of 2.
    expect(opened.map((g) => g.step.id)).toEqual(['review']);
  });

  it('a check with no target sends back to the nearest earlier agent step', async () => {
    const { calls } = await run(
      [
        { kind: 'agent', id: 'a', role: 'r' },
        { kind: 'agent', id: 'b', role: 'r' },
        { kind: 'check', id: 'c', role: 'r', max: 1 },
      ],
      { verdicts: { c: [false] } },
    );
    expect(calls).toEqual(['a#1', 'b#1', 'c#1', 'b#2', 'c#2']);
  });

  it('returns to the step a check names, and a later first-time step gets no notes', async () => {
    const { calls, agentInputs } = await run(
      [
        { kind: 'agent', id: 'a', role: 'r' },
        { kind: 'agent', id: 'b', role: 'r' },
        { kind: 'check', id: 'c', role: 'r', backTo: 'a', max: 1 },
        { kind: 'agent', id: 'd', role: 'r' },
      ],
      { verdicts: { c: [false] } },
    );
    expect(calls).toEqual(['a#1', 'b#1', 'c#1', 'a#2', 'b#2', 'c#2', 'd#1']);
    expect(agentInputs['b#2']).toMatchObject({ previous: 'b out 1', notes: 'c notes 1' });
    expect(agentInputs['d#1']).toEqual({
      attempt: 1,
      earlier: [{ id: 'a', content: 'a out 2' }, { id: 'b', content: 'b out 2' }],
    });
  });

  it('gives a step the latest output of every earlier agent step, and a check its target', async () => {
    const { agentInputs, checkInputs } = await run(buildFeature, { verdicts: { tests: [false] } });
    expect(agentInputs['spec#1']).toEqual({ attempt: 1, earlier: [] });
    expect(checkInputs['review#2']).toEqual({
      attempt: 2,
      target: { id: 'dev', content: 'dev out 2' },
      earlier: [{ id: 'spec', content: 'spec out 1' }, { id: 'dev', content: 'dev out 2' }],
    });
  });

  it('cuts an output over 64 KB on a character boundary and marks it', async () => {
    const big = '😀'.repeat(20_000); // 80,000 bytes
    const { agentInputs, result, events } = await run(buildFeature, {
      output: (id, attempt) => (id === 'spec' ? big : `${id} out ${attempt}`),
    });
    const passed = agentInputs['dev#1'].earlier[0].content;
    const mark = '\n[cut to 64 KB]';
    expect(passed.endsWith(mark)).toBe(true);
    expect(Buffer.byteLength(passed)).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(passed)).toBeGreaterThan(64 * 1024 - 8);
    expect([...passed.slice(0, -mark.length)].every((c) => c === '😀')).toBe(true);
    expect(result.outputs.spec).toBe(passed);
    expect(events[1]).toMatchObject({ kind: 'output', content: passed });
    // Exactly at the limit is left alone.
    const exact = 'a'.repeat(64 * 1024);
    const kept = await run(buildFeature, { output: (id) => (id === 'spec' ? exact : 'x') });
    expect(kept.agentInputs['dev#1'].earlier[0].content).toBe(exact);
  });

  it('starts at a given step with the outputs it is handed, counting attempts afresh', async () => {
    const { calls, checkInputs, agentInputs } = await run(buildFeature, {
      start: { index: 2, outputs: { spec: 's', dev: 'd' } },
      verdicts: { review: [false] },
    });
    expect(calls).toEqual(['review#1', 'dev#1', 'review#2', 'tests#1']);
    expect(checkInputs['review#1'].target).toEqual({ id: 'dev', content: 'd' });
    expect(agentInputs['dev#1']).toEqual({
      attempt: 1,
      earlier: [{ id: 'spec', content: 's' }],
      previous: 'd',
      notes: 'review notes 1',
    });
  });

  it('gives the notes it starts with to the step it starts at, once', async () => {
    const { calls, agentInputs, events } = await run(buildFeature, {
      start: { index: 1, outputs: { spec: 's' }, notes: 'use staging' },
      verdicts: { review: [false] },
    });
    expect(calls).toEqual(['dev#1', 'review#1', 'dev#2', 'review#2', 'tests#1']);
    expect(agentInputs['dev#1']).toEqual({ attempt: 1, earlier: [{ id: 'spec', content: 's' }], notes: 'use staging' });
    expect(agentInputs['dev#2'].notes).toBe('review notes 1');
    expect(events[0]).toEqual({ kind: 'started', step: buildFeature[1], attempt: 1 });
  });

  it('gives the notes to the agent step a check it starts at sends back to, with the check\'s own', async () => {
    const { calls, agentInputs } = await run(buildFeature, {
      start: { index: 2, outputs: { spec: 's', dev: 'd' }, notes: 'use staging' },
      verdicts: { review: [false, true], tests: [false] },
    });
    expect(calls).toEqual(['review#1', 'dev#1', 'review#2', 'tests#1', 'dev#2', 'review#3', 'tests#2']);
    expect(agentInputs['dev#1'].notes).toBe('review notes 1\n\nuse staging');
    expect(agentInputs['dev#2'].notes).toBe('tests notes 1');
  });

  it('continues at a check that approves with no agent step running, so the notes reach no step', async () => {
    const { calls, agentInputs, result } = await run(buildFeature, {
      start: { index: 2, outputs: { spec: 's', dev: 'd' }, notes: 'use staging' },
    });
    expect(calls).toEqual(['review#1', 'tests#1']);
    expect(agentInputs).toEqual({});
    expect(result).toMatchObject({ ending: 'finished', content: 'd', overruled: [] });
  });

  it('gives the notes to the first agent step after a decision it starts at', async () => {
    const steps: Step[] = [{ kind: 'agent', id: 'spec', role: 'r' }, signOff, { kind: 'agent', id: 'design', role: 'r' }];
    const { calls, agentInputs } = await run(steps, {
      start: { index: 1, outputs: { spec: 's' }, notes: 'use staging' },
      answers: [0],
    });
    expect(calls).toEqual(['design#1']);
    expect(agentInputs['design#1'].notes).toBe('use staging');
  });

  it('keeps a step id that names an object method apart from the method', async () => {
    const { calls, result } = await run([
      { kind: 'agent', id: 'constructor', role: 'r' },
      { kind: 'check', id: 'toString', role: 'r', max: 1 },
    ], { verdicts: { toString: [false] } });
    expect(calls).toEqual(['constructor#1', 'toString#1', 'constructor#2', 'toString#2']);
    expect(result.outputs).toEqual({ constructor: 'constructor out 2' });
  });
});

describe('runFlow: "what now?" at the send-back limit', () => {
  const rejecting = { review: [false, false, false] };
  const upToTheLimit = ['spec#1', 'dev#1', 'review#1', 'dev#2', 'review#2', 'dev#3', 'review#3'];

  it('AE3: the reject past the limit opens the card with the default options', async () => {
    const { opened, waits, events } = await run(buildFeature, { verdicts: rejecting, answers: [2] });
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ step: buildFeature[2], attempt: 3, gateId: 'g0', detail: 'review notes 3' });
    expect(opened[0].question).toMatch(/2 send-backs/);
    expect(labels(opened[0].options)).toEqual(['Try again', 'Continue anyway', 'Stop']);
    expect(waits).toEqual(['24 hours']);
    // The card is not a step of its own: nothing "started" between the verdict and the card.
    const at = events.indexOf(opened[0]);
    expect(events[at - 1]).toMatchObject({ kind: 'output', approved: false, attempt: 3 });
  });

  it('AE3: "Try again" runs the target and the check once more, with the count unchanged', async () => {
    const { calls, opened, result } = await run(buildFeature, { verdicts: rejecting, answers: [0] });
    expect(calls).toEqual([...upToTheLimit, 'dev#4', 'review#4', 'tests#1']);
    expect(opened).toHaveLength(1);
    expect(result).toMatchObject({ ending: 'finished', overruled: [] });
  });

  it('"Try again" carries the note when one is given, and the check\'s notes when not', async () => {
    const noted = await run(buildFeature, { verdicts: rejecting, answers: [{ option: 0, text: 'use the cache' }] });
    expect(noted.agentInputs['dev#4']).toMatchObject({ notes: 'use the cache', previous: 'dev out 3' });
    expect(noted.closed[0]).toMatchObject({ optionIndex: 0, timedOut: false, text: 'use the cache' });
    const bare = await run(buildFeature, { verdicts: rejecting, answers: [0] });
    expect(bare.agentInputs['dev#4'].notes).toBe('review notes 3');
    expect(bare.closed[0]).not.toHaveProperty('text');
  });

  it('AE3: "Continue anyway" moves on and lists the check as overruled', async () => {
    const { calls, result, events } = await run(buildFeature, { verdicts: rejecting, answers: [1] });
    expect(calls).toEqual([...upToTheLimit, 'tests#1']);
    expect(result).toMatchObject({ ending: 'finished', overruled: ['review'], content: 'dev out 3' });
    expect(events.at(-1)).toMatchObject({ kind: 'finished', overruled: ['review'] });
  });

  it('AE3: "Stop" ends the run as stopped', async () => {
    const { calls, result, events } = await run(buildFeature, { verdicts: rejecting, answers: [2] });
    expect(calls).toEqual(upToTheLimit);
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'review' });
    expect(events.at(-1)).toEqual({
      kind: 'finished', content: 'dev out 3', ending: 'stopped', overruled: [], stoppedAt: 'review',
    });
  });

  it('ends as stopped when nobody answers in 24 hours', async () => {
    const { result, closed } = await run(buildFeature, { verdicts: rejecting, answers: ['timeout'] });
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'review' });
    expect(closed[0]).toMatchObject({ optionIndex: 2, timedOut: true });
  });

  it('offers the stronger model only when the target\'s role has one', async () => {
    const asked: string[] = [];
    const inbox = new AnswerInbox();
    await runFlow(buildFeature.slice(0, 3), {
      agent: async () => 'out',
      check: async () => ({ approved: false, notes: '' }),
      canEscalate: async (role) => {
        asked.push(role);
        return true;
      },
      newId: () => 'g',
      wait: async (ready) => {
        inbox.answer({ gateId: 'g', optionIndex: 3 });
        return ready();
      },
      emit: async () => {},
    }, inbox);
    expect(asked).toEqual(['developer']);

    const yes = await run(buildFeature, { verdicts: rejecting, canEscalate: true, answers: [2] });
    expect(labels(yes.opened[0].options)).toEqual(['Try again', 'Continue anyway', 'Retry on a stronger model', 'Stop']);
    expect(yes.calls).toEqual([...upToTheLimit, 'dev#4', 'review#4', 'tests#1']);
    expect(yes.agentInputs['dev#4']).toMatchObject({ stronger: true, notes: 'review notes 3' });
    expect(yes.agentInputs['dev#3']).not.toHaveProperty('stronger');
    // Only the next run of the step is on the stronger model.
    const again = await run(buildFeature, {
      verdicts: { review: [false, false, false, false] },
      canEscalate: true,
      answers: [2, 0],
    });
    expect(again.agentInputs['dev#4']).toHaveProperty('stronger', true);
    expect(again.agentInputs['dev#5']).not.toHaveProperty('stronger');
    const no = await run(buildFeature, { verdicts: rejecting, canEscalate: false, answers: [2] });
    expect(labels(no.opened[0].options)).toEqual(['Try again', 'Continue anyway', 'Stop']);
  });

  it('AE22: "Continue anyway" is not remembered, and the check is listed once', async () => {
    const { calls, opened, result } = await run(buildFeature, {
      verdicts: { review: [false, false, false, false], tests: [false] },
      answers: [1, 1],
    });
    expect(calls).toEqual([...upToTheLimit, 'tests#1', 'dev#4', 'review#4', 'tests#2']);
    expect(opened.map((g) => [g.step.id, g.attempt, g.gateId])).toEqual([['review', 3, 'g0'], ['review', 4, 'g1']]);
    expect(result).toMatchObject({ ending: 'finished', overruled: ['review'] });
  });

  const onLimit: Step = {
    kind: 'check',
    id: 'review',
    role: 'reviewer',
    max: 0,
    onLimit: {
      question: 'Still rejected. What now?',
      options: [
        { label: 'Accept anyway', action: 'continue-skip-decisions' },
        { label: 'Retry on a stronger model', action: 'retry-stronger' },
        { label: 'Stop', action: 'stop' },
      ],
      timeout: '12 hours',
      onTimeout: 2,
    },
  };
  const withOnLimit: Step[] = [{ kind: 'agent', id: 'work', role: 'worker' }, onLimit, signOff];

  it('a check\'s own limit card replaces the question, the options and the limit', async () => {
    const { opened, waits, closed, result } = await run(withOnLimit, {
      verdicts: { review: [false] },
      canEscalate: true,
      answers: ['timeout'],
    });
    expect(opened[0].question).toBe('Still rejected. What now?');
    expect(labels(opened[0].options)).toEqual(['Accept anyway', 'Retry on a stronger model', 'Stop']);
    expect(waits).toEqual(['12 hours']);
    expect(closed[0]).toMatchObject({ optionIndex: 2, timedOut: true });
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'review' });
  });

  it('finds the timeout\'s option again when the stronger-model option is dropped', async () => {
    const { opened, closed, result } = await run(withOnLimit, {
      verdicts: { review: [false] },
      canEscalate: false,
      answers: ['timeout'],
    });
    expect(labels(opened[0].options)).toEqual(['Accept anyway', 'Stop']);
    expect(closed[0]).toMatchObject({ optionIndex: 1, timedOut: true });
    expect(result.ending).toBe('stopped');
  });

  it('AE22: "continue and skip later decisions" skips a later decision, never a later "what now?"', async () => {
    const steps: Step[] = [
      { kind: 'agent', id: 'work', role: 'worker' },
      { ...signOff, id: 'first', options: [...signOff.options, { label: 'Approve all', action: 'continue-skip-decisions' }] },
      { kind: 'check', id: 'review', role: 'reviewer', max: 0 },
      { ...signOff, id: 'last' },
    ];
    const { opened, result, events } = await run(steps, { verdicts: { review: [false] }, answers: [3, 1] });
    expect(opened.map((g) => g.step.id)).toEqual(['first', 'review']);
    expect(result).toMatchObject({ ending: 'finished', overruled: ['review'] });
    expect(events.some((e) => e.kind === 'started' && e.step.id === 'last')).toBe(false);

    // The same choice at a "what now?" skips the decision after it.
    const skipped = await run(withOnLimit, { verdicts: { review: [false] }, canEscalate: true, answers: [0] });
    expect(skipped.opened.map((g) => g.step.id)).toEqual(['review']);
    expect(skipped.result).toMatchObject({ ending: 'finished', overruled: ['review'] });
  });
});

describe('runFlow: decision steps', () => {
  const withSignOff = [...buildFeature, signOff];
  const once = ['spec#1', 'dev#1', 'review#1', 'tests#1'];

  it('opens the card and moves on at "continue"', async () => {
    const { opened, closed, events, result, waits } = await run(withSignOff, { answers: [0] });
    expect(opened[0]).toEqual({
      kind: 'gate_open', step: signOff, attempt: 1, gateId: 'g0', question: 'Release this answer?', options: signOff.options,
    });
    expect(closed[0]).toEqual({ kind: 'gate_closed', step: signOff, attempt: 1, gateId: 'g0', optionIndex: 0, timedOut: false });
    expect(events[events.indexOf(opened[0]) - 1]).toEqual({ kind: 'started', step: signOff, attempt: 1 });
    expect(waits).toEqual(['24 hours']);
    expect(result).toMatchObject({ ending: 'finished', content: 'dev out 1' });
  });

  it('"continue" at one decision leaves the next one open', async () => {
    const { opened } = await run([...buildFeature, { ...signOff, id: 'first' }, signOff], { answers: [0, 0] });
    expect(opened.map((g) => g.step.id)).toEqual(['first', 'sign-off']);
  });

  it('AE10: "Request changes" with a note runs the steps between again before the card reopens', async () => {
    const { calls, agentInputs, opened, closed, result } = await run(withSignOff, {
      answers: [{ option: 1, text: 'shorter' }, 0],
    });
    expect(calls).toEqual([...once, 'dev#2', 'review#2', 'tests#2']);
    expect(agentInputs['dev#2']).toMatchObject({ notes: 'shorter', previous: 'dev out 1' });
    expect(opened.map((g) => [g.step.id, g.attempt])).toEqual([['sign-off', 1], ['sign-off', 2]]);
    expect(closed[0]).toMatchObject({ optionIndex: 1, text: 'shorter' });
    expect(result).toMatchObject({ ending: 'finished', content: 'dev out 2' });
  });

  it('"stop" ends the run as stopped at that step', async () => {
    const { result } = await run(withSignOff, { answers: [2] });
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'sign-off' });
  });

  it('takes its onTimeout option when the limit passes', async () => {
    const steps = [...buildFeature, { ...signOff, timeout: '12 hours', onTimeout: 0 }];
    const { result, closed, waits } = await run(steps, { answers: ['timeout'] });
    expect(waits).toEqual(['12 hours']);
    expect(closed[0]).toMatchObject({ optionIndex: 0, timedOut: true });
    expect(result.ending).toBe('finished');
  });

  it('tries again on a timeout only once a run, then stops, so a retry on timeout cannot loop', async () => {
    const steps = [...buildFeature, { ...signOff, timeout: '12 hours', onTimeout: 1 }];
    const { result, closed, calls } = await run(steps, { answers: ['timeout', 'timeout'] });
    expect(closed.map((c) => [c.optionIndex, c.timedOut])).toEqual([[1, true], [2, true]]);
    expect(calls.filter((c) => c.startsWith('dev#'))).toEqual(['dev#1', 'dev#2']);
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'sign-off' });
  });

  it('ends as stopped when the limit passes and it names no onTimeout option', async () => {
    const { result, closed } = await run(withSignOff, { answers: ['timeout'] });
    expect(closed[0]).toMatchObject({ optionIndex: 2, timedOut: true });
    expect(result).toMatchObject({ ending: 'stopped', stoppedAt: 'sign-off' });
    // With no "stop" option to point at, the closed card names none.
    const noStop = [...buildFeature, { ...signOff, options: signOff.options.slice(0, 2) }];
    const bare = await run(noStop, { answers: ['timeout'] });
    expect(bare.closed[0]).toMatchObject({ optionIndex: -1, timedOut: true });
    expect(bare.result.ending).toBe('stopped');
  });

  it('drops an answer for a card that is not open, and a note is kept only with its answer', async () => {
    const inbox = new AnswerInbox();
    inbox.open('g1', 2);
    expect(inbox.answer({ gateId: 'g0', optionIndex: 0, text: 'stale' })).toBe(false);
    expect(inbox.text).toBeUndefined();
    expect(inbox.answer({ gateId: 'g1', optionIndex: 1, text: 'note' })).toBe(true);
    expect(inbox.text).toBe('note');
    expect(inbox.answer({ gateId: 'g1', optionIndex: 0, text: 'second' })).toBe(false);
    expect(inbox.text).toBe('note');
    inbox.open('g2', 2);
    expect(inbox.text).toBeUndefined();
  });

  it('takes no option and no note from an answer that lost the race with the time limit', async () => {
    const inbox = new AnswerInbox();
    const events: FlowEvent[] = [];
    const result = await runFlow(
      [{ kind: 'agent', id: 'dev', role: 'developer' }, signOff],
      {
        agent: async () => 'out',
        check: async () => ({ approved: true, notes: '' }),
        emit: async (event) => void events.push(event),
        newId: () => 'g1',
        wait: async () => {
          inbox.answer({ gateId: 'g1', optionIndex: 0, text: 'too late' });
          return false;
        },
      },
      inbox,
    );
    const closed = events.find((e) => e.kind === 'gate_closed');
    expect(closed).toMatchObject({ optionIndex: 2, timedOut: true });
    expect(closed).not.toHaveProperty('text');
    expect(result.ending).toBe('stopped');
  });
});

describe('agent questions', () => {
  const question = { question: 'Which database?', suggestions: ['SQLite'], sessionId: 'sdk-dev' };
  const steps = buildFeature.slice(1);

  it('resumes the same attempt and gives the pair to rework and later checks', async () => {
    let first = true;
    const r = await run(steps, {
      output: () => {
        if (!first) return 'done';
        first = false;
        return question;
      },
      answers: [0],
      verdicts: { review: [false, true] },
    });
    expect(r.calls).toEqual(['dev#1', 'dev#1', 'review#1', 'dev#2', 'review#2', 'tests#1']);
    expect(r.agentInputs['dev#1'].resume).toEqual({ sessionId: 'sdk-dev', answer: 'SQLite' });
    const pairs = [{ question: 'Which database?', answer: 'SQLite' }];
    expect(r.agentInputs['dev#2'].pairs).toEqual(pairs);
    expect(r.checkInputs['tests#1'].pairs).toEqual(pairs);
    expect(r.opened[0].options.map(o => o.label)).toEqual(['SQLite', 'Stop the run']);
  });

  it('allows a typed answer only on a question', async () => {
    const inbox = new AnswerInbox();
    inbox.open('decision', 2);
    expect(inbox.answer({ gateId: 'decision', text: 'Postgres' })).toBe(false);
    let first = true;
    const r = await run(steps, {
      output: () => {
        if (!first) return 'done';
        first = false;
        return { ...question, suggestions: [] };
      },
      answers: [{ option: -1, text: 'Postgres' }],
    });
    expect(r.agentInputs['dev#1'].resume?.answer).toBe('Postgres');
    expect(r.closed[0]).toMatchObject({ optionIndex: -1, timedOut: false });
  });

  it.each([1, 'timeout'] as const)('stops without resuming on %s', async answer => {
    const r = await run(steps, { output: () => question, answers: [answer] });
    expect(r.result).toMatchObject({ ending: 'stopped', stoppedAt: 'dev' });
    expect(r.waits).toEqual(['24 hours']);
    expect(r.calls).toEqual(['dev#1']);
  });
});

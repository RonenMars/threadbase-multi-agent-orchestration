// test/threadbase/continue.test.ts
//
// After a run that stopped or failed past its first step, the next run can
// start at the step that was current, with the results of the steps before it.

import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { latestRunQuery } from '../../src/threadbase/signals';
import type { Task } from '../../src/shared/types';
import { BUILD_FEATURE, busy, withSession, type Session } from './session';

let env: TestWorkflowEnvironment;

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createTimeSkipping();
});
afterAll(async () => {
  await env?.teardown();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const CARD = ['Start from the beginning', 'Continue from dev'];

/** Every task an agent role received, and a developer whose first call works until it is stopped. */
function recorded() {
  const tasks: Array<Task & { role: string }> = [];
  const first = busy();
  const keep = (role: string) => async (task: Task) => {
    tasks.push({ ...task, role });
    return `${role} ${tasks.filter((t) => t.role === role).length}`;
  };
  let devCalls = 0;
  const developer = async (task: Task) => (++devCalls === 1 ? first.agent() : keep('developer')(task));
  return { tasks, seen: first.seen, agent: { 'spec-writer': keep('spec-writer'), developer } };
}

/** Runs one message and stops it while the developer works. */
async function stopDuringDev(s: Session, seen: { started: boolean; cancelled: boolean }): Promise<string> {
  const turnId = await s.send('build the form');
  await s.until(() => seen.started, 'the developer to start');
  await s.stop(turnId);
  await s.idle(turnId);
  // A running activity holds the test clock still.
  await s.until(() => seen.cancelled, 'the developer to be cancelled');
  return turnId;
}

const cardOf = (s: Session, turnId: string) =>
  s.of(turnId).find((e) => e.type === 'gate_open')?.payload as { prompt: string; options: string[] } | undefined;
const rerun = (s: Session, turnId: string, choice: 'start' | 'continue', runId: string) =>
  s.handle.signal('userInput', { turnId, prompt: '', conversationHistory: [], rerun: { choice, runId } });

describe('continuing after a stop', () => {
  it('AE18: offers to continue from the step that was running, and "continue" runs it with the kept result and the message as notes', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      await stopDuringDev(s, r.seen);

      const next = await s.send('use the staging API');
      await s.until(() => cardOf(s, next) !== undefined, 'the where-to-start card');
      expect(s.of(next).slice(0, 2).map((e) => [e.type, e.stage])).toEqual([['stage_transition', 'sign-off'], ['gate_open', 'sign-off']]);
      expect(cardOf(s, next)!.options).toEqual(CARD);

      await s.answer(next, 'Continue from dev');
      await s.idle(next);
      expect(r.tasks.map((t) => t.role)).toEqual(['spec-writer', 'developer']);
      const dev = r.tasks[1];
      expect(dev.prompt).toBe('build the form');
      expect(dev.context).toContain('Output of step "spec":\nspec-writer 1');
      expect(dev.context).toContain('Notes to address:\nuse the staging API');
      expect(s.of(next).filter((e) => e.type === 'stage_transition').map((e) => e.step?.id)).toEqual([undefined, 'dev', 'review', 'tests', undefined]);
      expect(s.of(next).pop()).toMatchObject({ ending: 'finished' });
    });
  });

  it('AE18: "Start from the beginning" runs the first step with the new message', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      await stopDuringDev(s, r.seen);
      const next = await s.send('use the staging API');
      await s.answer(next, 'Start from the beginning');
      await s.idle(next);
      expect(r.tasks.map((t) => [t.role, t.prompt])).toEqual([
        ['spec-writer', 'build the form'],
        ['spec-writer', 'use the staging API'],
        ['developer', 'use the staging API'],
      ]);
    });
  });

  it('AE18: opens no card after a stop during the first step, nor after a finished run', async () => {
    const spec = busy();
    let specCalls = 0;
    const agent = { 'spec-writer': async () => (++specCalls === 1 ? spec.agent() : 'spec') };
    await withSession(env, { agent }, async (s) => {
      const first = await s.send();
      await s.until(() => spec.seen.started, 'the spec writer to start');
      await s.stop(first);
      await s.idle(first);

      const second = await s.send();
      await s.idle(second);
      expect(s.of(second).some((e) => e.type === 'gate_open')).toBe(false);
      expect(s.of(second)[0].step?.id).toBe('spec');
      expect(s.of(second).pop()).toMatchObject({ ending: 'finished' });

      const third = await s.send();
      await s.idle(third);
      expect(s.of(third).some((e) => e.type === 'gate_open')).toBe(false);
    });
  });

  it('AE19: a rerun choice of "continue" starts at the step with no card and no notes', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      const stopped = await stopDuringDev(s, r.seen);
      const next = 't-rerun';
      await rerun(s, next, 'continue', stopped);
      await s.idle(next);
      expect(s.of(next).some((e) => e.type === 'gate_open')).toBe(false);
      expect(r.tasks.map((t) => t.role)).toEqual(['spec-writer', 'developer']);
      expect(r.tasks[1].prompt).toBe('build the form');
      expect(r.tasks[1].context).toContain('spec-writer 1');
      expect(r.tasks[1].context).not.toContain('Notes to address');
    });
  });

  it('a rerun choice of "start" runs the stopped run\'s message from the first step', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      const stopped = await stopDuringDev(s, r.seen);
      await rerun(s, 't-again', 'start', stopped);
      await s.idle('t-again');
      expect(r.tasks.map((t) => [t.role, t.prompt])).toEqual([
        ['spec-writer', 'build the form'],
        ['spec-writer', 'build the form'],
        ['developer', 'build the form'],
      ]);
    });
  });

  it('a stop while the card is open keeps the stopped run to continue', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      await stopDuringDev(s, r.seen);
      const waiting = await s.send('one');
      await s.until(() => cardOf(s, waiting) !== undefined, 'the card');
      await s.stop(waiting);
      await s.idle(waiting);
      expect(s.of(waiting).pop()).toMatchObject({ ending: 'stopped', payload: { content: 'Stopped before it started.' } });
      expect(s.of(waiting).find((e) => e.type === 'gate_closed')!.payload).toMatchObject({ optionIndex: -1, timedOut: false });

      const again = await s.send('two');
      await s.until(() => cardOf(s, again) !== undefined, 'the card again');
      expect(cardOf(s, again)!.options).toEqual(CARD);
    });
  });

  it('answers a rerun choice that names another run with terminal_failure and starts no run', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      await stopDuringDev(s, r.seen);
      await rerun(s, 't-wrong', 'continue', 't-someone-else');
      await s.until(() => s.ended('t-wrong'), 'the rerun to be answered');
      expect(s.of('t-wrong')).toEqual([
        expect.objectContaining({ type: 'terminal_failure', payload: expect.objectContaining({ code: 'RERUN_NOT_LATEST' }) }),
      ]);
      await expect(s.turn('t-wrong').describe()).rejects.toThrow();

      // The stopped run is still the one to continue.
      const next = await s.send();
      await s.until(() => cardOf(s, next) !== undefined, 'the card');
    });
  });

  it('keeps the stopped run to continue after a run that failed before its first step', async () => {
    const r = recorded();
    await withSession(env, { agent: r.agent }, async (s) => {
      await stopDuringDev(s, r.seen);
      // A roles file without the tester fails the next run before its first step.
      const roles = process.env.ROLES_FILE!;
      const full = readFileSync(roles, 'utf8');
      writeFileSync(roles, full.replace('tester:\n  model: m\n', ''));
      const broken = await s.send();
      await s.idle(broken);
      expect(s.of(broken).pop()).toMatchObject({ type: 'terminal_failure', ending: 'failed', flow: { name: BUILD_FEATURE.name } });
      writeFileSync(roles, full);

      const next = await s.send();
      await s.until(() => cardOf(s, next) !== undefined, 'the where-to-start card');
      expect(cardOf(s, next)!.options).toEqual(CARD);
    });
  });

  it('a continued run that stops again keeps the first message and the results before the step, not the step\'s own', async () => {
    const tasks: Array<Task & { role: string }> = [];
    const second = busy();
    const third = busy();
    let devCalls = 0;
    const keep = (role: string) => async (task: Task) => {
      tasks.push({ ...task, role });
      return `${role} ${tasks.filter((t) => t.role === role).length}`;
    };
    const developer = async (task: Task) => {
      const n = ++devCalls;
      return n === 2 ? second.agent() : n === 3 ? third.agent() : keep('developer')(task);
    };
    await withSession(env, { verdicts: { reviewer: [false] }, agent: { 'spec-writer': keep('spec-writer'), developer } }, async (s) => {
      // Run 1: review sends dev back, and its second attempt is stopped.
      const first = await stopDuringDev(s, second.seen);
      expect(await s.turn(first).result()).toMatchObject({ at: 'dev', outputs: { spec: 'spec-writer 1' } });

      // Run 2 continues from dev and is stopped there again.
      const next = await s.send('use the staging API');
      await s.answer(next, 'Continue from dev');
      await s.until(() => third.seen.started, 'the developer to start again');
      await s.stop(next);
      await s.idle(next);
      await s.until(() => third.seen.cancelled, 'the developer to be cancelled again');
      expect(await s.turn(next).result()).toMatchObject({ at: 'dev', outputs: { spec: 'spec-writer 1' } });

      const last = await s.send('and log it');
      await s.answer(last, 'Continue from dev');
      await s.idle(last);
      const dev = tasks.find((t) => t.role === 'developer' && t.context.includes('Notes to address:\nand log it'))!;
      expect(dev.prompt).toBe('build the form');
      expect(dev.context).toContain('Output of step "spec":\nspec-writer 1');
    });
  });

  it('counts send-backs afresh in the continued run', async () => {
    // Run 1: review rejects three times and its "what now?" card is stopped. Run 2 continues from review.
    await withSession(env, { verdicts: { reviewer: [false, false, false, false] } }, async (s) => {
      const first = await s.send();
      await s.answer(first, 'Stop');
      await s.idle(first);

      const next = await s.send();
      await s.until(() => cardOf(s, next) !== undefined, 'the card');
      expect(cardOf(s, next)!.options).toEqual(['Start from the beginning', 'Continue from review']);
      await s.answer(next, 'Continue from review');
      await s.idle(next);
      // The fourth reject sends the run back to dev, where a used-up counter would have opened "what now?".
      const steps = s.of(next).filter((e) => e.type === 'stage_transition').map((e) => [e.step?.id, e.step?.attempt]);
      expect(steps.slice(0, 4)).toEqual([[undefined, undefined], ['review', 1], ['dev', 1], ['review', 2]]);
      expect(s.of(next).filter((e) => e.type === 'gate_open')).toHaveLength(1);
    });
  });
});

describe('continuing after a stop, when the card times out', () => {
  // Its own test server: a step a stop cancelled stays pending there and stops the clock from skipping,
  // so the first run here stops at a card, not during a step.
  let quiet: TestWorkflowEnvironment;
  beforeAll(async () => {
    quiet = await TestWorkflowEnvironment.createTimeSkipping();
  });
  afterAll(async () => {
    await quiet?.teardown();
  });

  it('a card left unanswered for 24 hours ends the run as stopped and keeps the stopped run to continue', async () => {
    await withSession(quiet, { verdicts: { reviewer: [false, false, false] } }, async (s) => {
      const stopped = await s.send();
      await s.answer(stopped, 'Stop');
      await s.idle(stopped);
      const waiting = await s.send('one');
      await s.until(() => cardOf(s, waiting) !== undefined, 'the card');
      // Waiting on the result lets the test clock skip the 24 hours.
      expect(await s.turn(waiting).result()).toMatchObject({ ending: 'stopped' });
      await s.idle(waiting);
      expect(s.of(waiting).map((e) => [e.type, e.stage, e.ending])).toEqual([
        ['stage_transition', 'sign-off', undefined],
        ['gate_open', 'sign-off', undefined],
        ['gate_closed', 'sign-off', undefined],
        ['stage_transition', 'done', undefined],
        ['agent_output', 'done', 'stopped'],
      ]);
      expect(s.of(waiting)[2].payload).toMatchObject({ optionIndex: -1, timedOut: true });
      // Timestamps are whole seconds, so the close can round one second past the open's.
      const waited = s.of(waiting)[2].timestamp - s.of(waiting)[1].timestamp;
      expect(waited - 24 * 60 * 60).toBeGreaterThanOrEqual(0);
      expect(waited - 24 * 60 * 60).toBeLessThanOrEqual(1);
      expect(await s.handle.query(latestRunQuery)).toEqual({ turnId: stopped, ending: 'stopped' });

      const again = await s.send('two');
      await s.answer(again, 'Continue from review');
      await s.idle(again);
      const steps = s.of(again).filter((e) => e.type === 'stage_transition').map((e) => e.step?.id);
      expect(steps.slice(0, 3)).toEqual([undefined, 'review', 'tests']);
      expect(s.of(again).pop()).toMatchObject({ ending: 'finished' });
    });
  });
});

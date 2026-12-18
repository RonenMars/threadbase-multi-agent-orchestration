// test/threadbase/run-state.test.ts
//
// A run's state, read back from its workflow while it runs and after it
// closed: the steps, one record per attempt, the open card and the ending.
// The session answers which run is the latest and how it ended.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { attemptOutputQuery, latestRunQuery, runStateQuery } from '../../src/threadbase/signals';
import { busy, withSession } from './session';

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

describe('runState', () => {
  it('AE17: lists every attempt, the step that sent it back and its notes, and returns one attempt\'s output', async () => {
    await withSession(env, { verdicts: { reviewer: [false, false] } }, async (s) => {
      const turnId = await s.send();
      await s.idle(turnId);

      const state = await s.turn(turnId).query(runStateQuery);
      expect(state).toEqual({
        flow: { name: 'build-feature' },
        steps: [
          { id: 'spec', kind: 'agent', role: 'spec-writer' },
          { id: 'dev', kind: 'agent', role: 'developer' },
          { id: 'review', kind: 'check', role: 'reviewer' },
          { id: 'tests', kind: 'check', role: 'tester' },
        ],
        attempts: [
          { step: 'spec', attempt: 1, status: 'done' },
          { step: 'dev', attempt: 1, status: 'done' },
          { step: 'review', attempt: 1, status: 'done', approved: false },
          { step: 'dev', attempt: 2, status: 'done', sentBackBy: 'review', notes: 'reviewer notes 1' },
          { step: 'review', attempt: 2, status: 'done', approved: false },
          { step: 'dev', attempt: 3, status: 'done', sentBackBy: 'review', notes: 'reviewer notes 2' },
          { step: 'review', attempt: 3, status: 'done', approved: true },
          { step: 'tests', attempt: 1, status: 'done', approved: true },
        ],
        overruled: [],
        ending: 'finished',
      });
      expect(await s.turn(turnId).query(attemptOutputQuery, 'dev', 2)).toBe('developer 2');
      expect(await s.turn(turnId).query(attemptOutputQuery, 'review', 1)).toBe('reviewer notes 1');
      expect(await s.turn(turnId).query(attemptOutputQuery, 'dev', 9)).toBeNull();
      expect(await s.handle.query(latestRunQuery)).toEqual({ turnId, ending: 'finished' });
    });
  });

  it('shows the open card while the run waits, and AE15: answers after a stopped run closed', async () => {
    await withSession(env, { verdicts: { reviewer: [false, false, false] } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).some((e) => e.type === 'gate_open'), 'the card');
      const { gateId } = s.of(turnId).find((e) => e.type === 'gate_open')!.payload as { gateId: string };

      const waiting = await s.turn(turnId).query(runStateQuery);
      expect(waiting.card).toEqual({
        step: 'review',
        attempt: 3,
        gateId,
        question: 'Still rejected after 2 send-backs. What now?',
        options: ['Try again', 'Continue anyway', 'Stop'],
      });
      expect(waiting.ending).toBeUndefined();

      await s.stop(turnId);
      await s.idle(turnId);
      expect((await s.turn(turnId).describe()).status.name).toBe('COMPLETED');

      const stopped = await s.turn(turnId).query(runStateQuery);
      expect(stopped.ending).toBe('stopped');
      expect(stopped.card).toBeUndefined();
      expect(stopped.attempts.at(-1)).toEqual({ step: 'review', attempt: 3, status: 'done', approved: false });
      expect(await s.handle.query(latestRunQuery)).toEqual({ turnId, ending: 'stopped' });
    });
  });

  it('records a check the user chose to continue past as overruled', async () => {
    await withSession(env, { verdicts: { reviewer: [false, false, false] } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).some((e) => e.type === 'gate_open'), 'the card');
      await s.answer(turnId, 'Continue anyway');
      await s.idle(turnId);
      const state = await s.turn(turnId).query(runStateQuery);
      expect(state.overruled).toEqual(['review']);
      expect(state.ending).toBe('finished');
    });
  });

  it('marks the attempt a stop cut short as stopped', async () => {
    const { agent, seen } = busy();
    await withSession(env, { agent: { developer: agent } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => seen.started, 'the developer to start');
      await s.stop(turnId);
      await s.idle(turnId);
      await s.until(() => seen.cancelled, 'the activity to be cancelled');

      const state = await s.turn(turnId).query(runStateQuery);
      expect(state.attempts).toEqual([
        { step: 'spec', attempt: 1, status: 'done' },
        { step: 'dev', attempt: 1, status: 'stopped' },
      ]);
      expect(state.ending).toBe('stopped');
    });
  });

  it('ends the run as failed when a step fails after its retries, names it, and keeps the earlier outputs', async () => {
    let tries = 0;
    const broken = async () => {
      tries += 1;
      throw new Error('tester is down');
    };
    await withSession(env, { check: { tester: broken } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).length > 0, 'the run to start');
      // Waiting on the result lets the test clock skip the retry delays.
      expect(await s.turn(turnId).result()).toMatchObject({ ending: 'failed' });
      await s.idle(turnId);

      expect(tries).toBe(3);
      const failure = s.of(turnId).pop()!;
      expect(failure).toMatchObject({ type: 'terminal_failure', ending: 'failed', step: { id: 'tests', attempt: 1 } });
      expect(failure.payload!.reason).toContain('tester is down');
      expect(s.of(turnId).filter((e) => e.type === 'terminal_failure')).toHaveLength(1);
      expect((await s.turn(turnId).describe()).status.name).toBe('COMPLETED');

      const state = await s.turn(turnId).query(runStateQuery);
      expect(state.ending).toBe('failed');
      expect(state.attempts.at(-1)).toEqual({ step: 'tests', attempt: 1, status: 'failed' });
      expect(await s.turn(turnId).query(attemptOutputQuery, 'dev', 1)).toBe('developer 1');
      expect(await s.handle.query(latestRunQuery)).toEqual({ turnId, ending: 'failed' });
    });
  });
});

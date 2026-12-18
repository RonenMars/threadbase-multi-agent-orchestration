// test/threadbase/stop.test.ts
//
// Stopping a run: the session passes the stop to the running run, or drops a
// message no run has taken yet. A stopped run closes as completed.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { nanoid } from 'nanoid';
import { runStateQuery } from '../../src/threadbase/signals';
import { BUILD_FEATURE, busy, withSession } from './session';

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

const rejectsAlways = { verdicts: { reviewer: [false, false, false] } };
const endings = (events: Array<{ ending?: string }>) => events.filter((e) => e.ending).map((e) => e.ending);

describe('a stop', () => {
  it('AE16: closes the open "what now?" card and ends the run as stopped, and a later answer changes nothing', async () => {
    await withSession(env, rejectsAlways, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).some((e) => e.type === 'gate_open'), 'the card');
      const card = s.of(turnId).find((e) => e.type === 'gate_open')!;
      const { gateId, options } = card.payload as { gateId: string; options: string[] };

      await s.stop(turnId);
      await s.idle(turnId);

      const tail = s.of(turnId).slice(-3);
      expect(tail.map((e) => [e.type, e.stage])).toEqual([
        ['gate_closed', 'review'],
        ['stage_transition', 'done'],
        ['agent_output', 'done'],
      ]);
      expect(tail[0].payload).toMatchObject({ gateId, optionIndex: options.indexOf('Stop'), timedOut: false });
      expect(tail[2]).toMatchObject({ ending: 'stopped', payload: { content: 'Stopped at review. The answer was not released.' } });
      expect((await s.turn(turnId).describe()).status.name).toBe('COMPLETED');
      expect(await s.turn(turnId).result()).toMatchObject({ ending: 'stopped' });

      const before = s.events.length;
      await s.turn(turnId).signal('gateAnswer', { gateId, optionIndex: 0 }).catch(() => undefined);
      expect(s.events.length).toBe(before);
    });
  });

  it('cancels the agent step in progress at its next heartbeat', async () => {
    const { agent, seen } = busy();
    await withSession(env, { agent: { developer: agent } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => seen.started, 'the developer to start');

      await s.stop(turnId);
      await s.idle(turnId);
      await s.until(() => seen.cancelled, 'the activity to be cancelled');

      expect(s.of(turnId).pop()).toMatchObject({
        type: 'agent_output',
        stage: 'done',
        ending: 'stopped',
        payload: { content: 'Stopped at dev. The answer was not released.' },
      });
      expect((await s.turn(turnId).describe()).status.name).toBe('COMPLETED');
    });
  });

  it('changes nothing the second time, nor for a run that has ended', async () => {
    await withSession(env, rejectsAlways, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).some((e) => e.type === 'gate_open'), 'the card');
      await s.stop(turnId);
      await s.stop(turnId);
      await s.idle(turnId);
      const count = s.of(turnId).length;

      await s.stop(turnId);
      // A query is answered after the signal before it, so the stop has been handled.
      expect(await s.handle.query('stage')).toBe('idle');
      expect(s.of(turnId)).toHaveLength(count);
      expect(endings(s.of(turnId))).toEqual(['stopped']);
    });
  });

  it('drops a message no run has taken yet, and answers its turn as stopped', async () => {
    const prompts: string[] = [];
    const agent = async (task: { prompt: string }) => {
      prompts.push(task.prompt);
      return 'out';
    };
    await withSession(env, { ...rejectsAlways, agent: { 'spec-writer': agent } }, async (s) => {
      const first = await s.send('first');
      await s.until(() => s.of(first).some((e) => e.type === 'gate_open'), 'the card');
      const queued = await s.send('second');
      await s.until(() => s.of(queued).some((e) => e.stage === 'queued'), 'the queued event');

      await s.stop(queued);
      await s.until(() => s.ended(queued), 'the queued turn to end');
      expect(s.of(queued).map((e) => [e.type, e.stage, e.ending])).toEqual([
        ['stage_transition', 'queued', undefined],
        ['agent_output', 'done', 'stopped'],
      ]);
      expect(s.of(queued)[1].flow).toEqual({ name: 'build-feature' });

      await s.answer(first, 'Continue anyway');
      await s.idle(first);
      expect(await s.handle.query('queueDepth')).toBe(0);
      await expect(s.turn(queued).describe()).rejects.toThrow();
      expect(prompts).toEqual(['first']);
    });
  });

  it('on a session without a flow drops a queued message and leaves the running turn alone', async () => {
    let release!: () => void;
    const held = new Promise<string>((r) => (release = () => r('woven')));
    let started = false;
    const weaver = async () => {
      started = true;
      return held;
    };
    await withSession(env, { agent: { weaver } }, async (s) => {
      const running = await s.send();
      await s.until(() => started, 'the weaver to start');
      const queued = await s.send();
      await s.until(() => s.of(queued).some((e) => e.stage === 'queued'), 'the second message to queue');

      await s.stop(queued);
      await s.until(() => s.ended(queued), 'the queued message to end');
      expect(s.of(queued).filter((e) => e.stage !== 'queued').map((e) => [e.type, e.ending, e.flow])).toEqual([
        ['agent_output', 'stopped', undefined],
      ]);

      await s.stop(running);
      release();
      await s.answer(running, 'Approve');
      await s.idle(running);
      expect(s.of(running).filter((e) => e.type === 'agent_output' && e.stage === 'done')).toHaveLength(1);
      expect(endings(s.of(running))).not.toContain('stopped');
    }, null);
  });

  it('drops a carried message when the stop arrives with the session start', async () => {
    await withSession(env, {}, async (s) => {
      const { taskQueue } = await s.handle.describe();
      const turnId = `t-${nanoid(6)}`;
      // The stop is buffered until its handler is set, which runs it before the session's first await.
      const h = await env.client.workflow.signalWithStart('orchestratorWorkflow', {
        taskQueue,
        workflowId: `session-${nanoid(6)}`,
        args: ['sess-carried', { definition: BUILD_FEATURE, queue: [{ turnId, prompt: 'x', conversationHistory: [] }] }],
        signal: 'stop',
        signalArgs: [{ turnId }],
      });
      try {
        await s.until(() => s.ended(turnId), 'the carried turn to end');
        expect(s.of(turnId).map((e) => [e.type, e.ending])).toEqual([['agent_output', 'stopped']]);
      } finally {
        await h.terminate().catch(() => undefined);
      }
    });
  });

  it('changes nothing once the run is sending its ending', async () => {
    let held = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const progress = async (ev: { ending?: string }) => {
      if (ev.ending && !held) {
        held = true;
        await gate;
      }
    };
    await withSession(env, { progress }, async (s) => {
      const turnId = await s.send();
      await s.until(() => held, 'the ending to be sent');
      await s.turn(turnId).signal('stop', { turnId });
      // A query is answered after the signal before it, so the stop has been handled.
      await s.turn(turnId).query('runState');
      release();
      await s.idle(turnId);

      expect(endings(s.of(turnId))).toEqual(['finished']);
      expect(await s.turn(turnId).result()).toMatchObject({ ending: 'finished' });
    });
  });

  it('is not what a session cancel is: the run is cancelled and reports no ending', async () => {
    await withSession(env, rejectsAlways, async (s) => {
      const turnId = await s.send();
      await s.until(() => s.of(turnId).some((e) => e.type === 'gate_open'), 'the card');

      await s.handle.cancel();
      await s.until(async () => (await s.turn(turnId).describe()).status.name === 'CANCELLED', 'the run to be cancelled');

      expect(endings(s.of(turnId))).toEqual([]);
    });
  });

  it('is not what a session cancel is while a step runs: the step is cancelled, not failed', async () => {
    const { agent, seen } = busy();
    await withSession(env, { agent: { developer: agent } }, async (s) => {
      const turnId = await s.send();
      await s.until(() => seen.started, 'the developer to start');

      await s.handle.cancel();
      await s.until(async () => (await s.turn(turnId).describe()).status.name === 'CANCELLED', 'the run to be cancelled');

      await s.until(() => seen.cancelled, 'the activity to be cancelled');
      expect(endings(s.of(turnId))).toEqual([]);
      // A cancelled step is no failed step: the run names no ending and no failed attempt.
      const state = await s.turn(turnId).query(runStateQuery);
      expect(state.ending).toBeUndefined();
      expect(state.attempts.at(-1)).toMatchObject({ step: 'dev', status: 'running' });
    });
  });
});

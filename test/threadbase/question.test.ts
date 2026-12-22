import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { runStateQuery } from '../../src/threadbase/signals';
import type { AgentCall, Task } from '../../src/shared/types';
import { withSession } from './session';

let env: TestWorkflowEnvironment;
beforeAll(async () => { env = await TestWorkflowEnvironment.createTimeSkipping(); });
afterAll(async () => { await env?.teardown(); });
afterEach(() => vi.unstubAllEnvs());

it('resumes dev with free text and passes the answer through a send-back', async () => {
  const calls: { task: Task; call: AgentCall }[] = [];
  await withSession(env, {
    projectPath: '/repo',
    verdicts: { reviewer: [false, true] },
    async processTask(task, call) {
      calls.push({ task, call });
      if (calls.length === 2) {
        return { taskId: task.id, content: '', question: { question: 'Which database?', suggestions: [], sessionId: 'sdk-dev' } };
      }
      return { taskId: task.id, content: 'done' };
    },
  }, async s => {
    const id = await s.send();
    const turn = s.turn(id);
    await s.until(() => s.of(id).some(e => e.type === 'gate_open'));
    const { card } = await turn.query(runStateQuery);
    expect(card).toMatchObject({ intent: 'question', step: 'dev', attempt: 1, options: ['Stop the run'] });
    await turn.signal('gateAnswer', { gateId: card!.gateId, text: 'Postgres' });
    await s.idle(id);
    expect(calls[2]).toMatchObject({ task: { prompt: 'Postgres' }, call: { resume: 'sdk-dev', cwd: '/repo' } });
    expect(calls[3].call.resume).toBeUndefined();
    expect(calls[3].task.context).toContain('Which database?\nAnswer: Postgres');
    const state = await turn.query(runStateQuery);
    expect(state.attempts.filter(a => a.step === 'dev').map(a => a.attempt)).toEqual([1, 2]);
    expect(state.ending).toBe('finished');
  });
});

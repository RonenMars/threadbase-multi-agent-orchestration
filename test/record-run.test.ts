// test/record-run.test.ts
//
// scripts/record-run.ts records the `build-feature` run that threadbase-agent-types
// publishes as fixtures/build-feature-run.json.
import { describe, expect, it } from 'vitest';
import { STAGES, type ProgressEvent } from '@threadbase-sh/agent-types';
import { recordRun } from '../scripts/record-run';

/** The faults of an event against the 1.2.0 `ProgressEvent` type, which has no runtime check of its own. */
function faults(e: ProgressEvent): string[] {
  const out: string[] = [];
  const known = ['sessionId', 'turnId', 'eventId', 'seq', 'type', 'stage', 'reworkAttempt', 'timestamp', 'flow', 'step', 'ending', 'payload'];
  for (const k of Object.keys(e)) if (!known.includes(k)) out.push(`unknown field ${k}`);
  for (const k of ['sessionId', 'turnId', 'eventId'] as const) if (typeof e[k] !== 'string') out.push(k);
  if (!Number.isInteger(e.seq) || !Number.isInteger(e.timestamp)) out.push('seq or timestamp');
  if (!['stage_transition', 'agent_output', 'terminal_failure', 'gate_open', 'gate_closed'].includes(e.type)) out.push('type');
  if (e.stage !== undefined && !(STAGES as readonly string[]).includes(e.stage)) out.push('stage');
  if (e.reworkAttempt !== undefined && !Number.isInteger(e.reworkAttempt)) out.push('reworkAttempt');
  if (e.flow !== undefined && typeof e.flow.name !== 'string') out.push('flow');
  if (e.step !== undefined) {
    const s = e.step;
    const label = typeof s.label === 'string' || (typeof s.label === 'object' && s.label !== null);
    const counts = [s.position, s.attempt].every((n) => Number.isInteger(n) && n >= 1);
    if (typeof s.id !== 'string' || !label || !['agent', 'check', 'decision'].includes(s.kind) || !counts) out.push('step');
    if (s.role !== undefined && typeof s.role !== 'string') out.push('step.role');
  }
  if (e.ending !== undefined && !['finished', 'stopped', 'failed'].includes(e.ending)) out.push('ending');
  if (e.payload !== undefined && (typeof e.payload !== 'object' || e.payload === null)) out.push('payload');
  return out;
}

/** An event without what changes from one recording to the next. */
function stable({ eventId, timestamp, payload, ...rest }: ProgressEvent) {
  const { gateId, ...kept } = (payload ?? {}) as Record<string, unknown>;
  return { ...rest, payload: kept };
}

describe('scripts/record-run.ts', () => {
  it('records every event of the scripted build-feature run, in order, each matching the 1.2.0 type', async () => {
    const events = await recordRun();
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i));
    expect(events.filter((e) => e.type === 'stage_transition').map((e) => [e.step?.id, e.step?.attempt])).toEqual([
      ['spec', 1], ['check-spec', 1], ['approve-spec', 1], ['design', 1], ['dev', 1], ['review', 1], ['dev', 2],
      ['review', 2], ['verify', 1], ['dev', 3], ['review', 3], ['verify', 2], [undefined, undefined],
    ]);
    expect(events.filter(e => e.type === 'gate_open')).toMatchObject([
      { step: { id: 'approve-spec' } },
      { step: { id: 'dev', attempt: 1 }, payload: { intent: 'question', prompt: 'Which database?', options: ['SQLite', 'Stop the run'] } },
    ]);
    expect(events.filter((e) => e.type === 'gate_closed').map((e) => e.payload)).toMatchObject([{ optionIndex: 0, timedOut: false }, { optionIndex: 0, timedOut: false }]);
    expect(events.at(-1)).toMatchObject({ type: 'agent_output', stage: 'done', ending: 'finished', flow: { name: 'build-feature' } });
    expect(events.filter((e) => e.ending !== undefined)).toHaveLength(1);
    expect(events.map(faults).flat()).toEqual([]);
  });

  it('records the same events again, apart from ids and times', async () => {
    const [first, second] = [await recordRun(), await recordRun()];
    expect(second.map(stable)).toEqual(first.map(stable));
    expect(second[0].eventId).not.toBe(first[0].eventId);
  });
});

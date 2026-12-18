// Shared Temporal signal and query identities for the multi-agent workflows.
//
// Kept in their own file so both workflow modules AND src/client.ts can import
// the SAME signal/query objects — Temporal compares by identity (.name) so
// re-declaration in two places would be a sneaky bug.

import { defineQuery, defineSignal } from '@temporalio/workflow';
import type { GateAnswerSignal, UserInputSignal } from '@threadbase-sh/agent-types';
import type { LatestRun, RunState } from '../shared/types';

export const userInputSignal = defineSignal<[UserInputSignal]>('userInput');

/** A human's answer to an open gate, sent to the turn's own child workflow (`turn-<turnId>`). */
export const gateAnswerSignal = defineSignal<[GateAnswerSignal]>('gateAnswer');

/**
 * Stops one run. Sent to the session workflow (`session-<sessionId>`), which
 * passes it to the run or drops the message no run has taken yet.
 */
export const stopSignal = defineSignal<[{ turnId: string }]>('stop');

/** Current high-level stage of the orchestrator (or the active turn). */
export const stageQuery = defineQuery<string>('stage');

/** Number of turns enqueued but not yet processing (0 when idle). */
export const queueDepthQuery = defineQuery<number>('queueDepth');

/** A run's steps, attempts, open card and ending, on `turn-<turnId>`; answered after the run closed too. */
export const runStateQuery = defineQuery<RunState>('runState');

/** One attempt's output, on `turn-<turnId>`; null when that attempt left none. */
export const attemptOutputQuery = defineQuery<string | null, [step: string, attempt: number]>('attemptOutput');

/** The session's latest run that started and how it ended; null before the first. */
export const latestRunQuery = defineQuery<Pick<LatestRun, 'turnId' | 'ending'> | null>('latestRun');

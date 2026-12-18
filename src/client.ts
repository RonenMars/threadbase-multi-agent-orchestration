// src/client.ts
//
// Temporal client helpers used by tb-streamer (and by the local smoke scripts).
//
// Two public surfaces:
// - Session API (multi-agent mode): startSession + sendUserInput.
// - Legacy task API (single-shot for ad-hoc smoke): startTask + getStage + awaitResult.
//   The legacy API is kept so the existing `smoke:task` script still works.

import { Connection, Client } from '@temporalio/client';
import { config } from './shared/config';
import {
  orchestratorWorkflow,
  pipelineWorkflow,
  stageQuery,
  userInputSignal,
  stopSignal,
  runStateQuery,
  attemptOutputQuery,
  latestRunQuery,
} from './workflows';
import type { UserInputSignal } from '@threadbase-sh/agent-types';
import type { LatestRun, RunState, TurnInput } from './shared/types';

let client: Client | undefined;

export async function getClient(): Promise<Client> {
  if (!client) {
    const connection = await Connection.connect({ address: config.address });
    client = new Client({ connection, namespace: config.namespace });
  }
  return client;
}

const sessionWorkflowId = (sessionId: string): string => `session-${sessionId}`;

// ─── multi-agent session API ──────────────────────────────────────────────

/**
 * Start the long-lived orchestrator workflow for a session. Idempotent on the
 * Temporal side: starting twice with the same sessionId is a no-op because of
 * the workflowId reuse policy.
 */
export async function startSession(sessionId: string): Promise<string> {
  const c = await getClient();
  const handle = await c.workflow.start(orchestratorWorkflow, {
    taskQueue: config.taskQueue,
    workflowId: sessionWorkflowId(sessionId),
    args: [sessionId],
    workflowIdReusePolicy: 'REJECT_DUPLICATE',
  });
  return handle.workflowId;
}

/** Send a user message to a running session. */
export async function sendUserInput(sessionId: string, signal: UserInputSignal): Promise<void> {
  const c = await getClient();
  await c.workflow.getHandle(sessionWorkflowId(sessionId)).signal(userInputSignal, signal);
}

/**
 * Stop one run of a session. A run that has ended, or a second stop, changes nothing.
 * On a session without a flow it only drops a message still queued: a running turn goes on.
 */
export async function stopRun(sessionId: string, turnId: string): Promise<void> {
  const c = await getClient();
  await c.workflow.getHandle(sessionWorkflowId(sessionId)).signal(stopSignal, { turnId });
}

/** The session's latest run that ran a step and how it ended; null before the first. */
export async function getLatestRun(sessionId: string): Promise<Pick<LatestRun, 'turnId' | 'ending'> | null> {
  const c = await getClient();
  return c.workflow.getHandle(sessionWorkflowId(sessionId)).query(latestRunQuery);
}

/** One run's steps, attempts, open card and ending. Readable after the run closed, while Temporal keeps it. */
export async function getRunState(turnId: string): Promise<RunState> {
  const c = await getClient();
  return c.workflow.getHandle(`turn-${turnId}`).query(runStateQuery);
}

/** One attempt's output; null when that attempt left none. */
export async function getAttemptOutput(turnId: string, step: string, attempt: number): Promise<string | null> {
  const c = await getClient();
  return c.workflow.getHandle(`turn-${turnId}`).query(attemptOutputQuery, step, attempt);
}

/** Cancel a session (cleanly ends the orchestrator workflow). */
export async function endSession(sessionId: string): Promise<void> {
  const c = await getClient();
  await c.workflow.getHandle(sessionWorkflowId(sessionId)).cancel();
}

/** Query the orchestrator's current stage (returns 'idle' when no turn is active). */
export async function getSessionStage(sessionId: string): Promise<string> {
  const c = await getClient();
  return c.workflow.getHandle(sessionWorkflowId(sessionId)).query(stageQuery);
}

// ─── legacy single-turn API (smoke only) ─────────────────────────────────

export async function startTurn(turnInput: TurnInput): Promise<string> {
  const c = await getClient();
  const handle = await c.workflow.start(pipelineWorkflow, {
    taskQueue: config.taskQueue,
    workflowId: `turn-${turnInput.turnId}`,
    args: [turnInput],
  });
  return handle.workflowId;
}

export async function awaitTurnResult(turnId: string) {
  const c = await getClient();
  return c.workflow.getHandle(`turn-${turnId}`).result();
}

export async function getTurnStage(turnId: string): Promise<string> {
  const c = await getClient();
  return c.workflow.getHandle(`turn-${turnId}`).query(stageQuery);
}

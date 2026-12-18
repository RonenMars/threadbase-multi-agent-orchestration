// src/threadbase/orchestrator.ts
//
// LONG-LIVED workflow per session. Holds a serialized queue of user inputs and
// spawns a one-shot child `pipelineWorkflow` for each. Catches child failures so
// the session survives a bad turn.

import {
  proxyActivities,
  setHandler,
  condition,
  uuid4,
  executeChild,
  startChild,
  type ChildWorkflowHandle,
  proxyLocalActivities,
  ActivityFailure,
  ApplicationFailure,
  ChildWorkflowFailure,
  CancelledFailure,
  isCancellation,
  log,
  patched,
  workflowInfo,
  allHandlersFinished,
  continueAsNew,
} from '@temporalio/workflow';
import type { FlowDefinition, FlowRef, ProgressEvent, UserInputSignal } from '@threadbase-sh/agent-types';
import type * as agentActivities from '../activities/agents';
import type { Resolved } from '../flows';
import type { LatestRun } from '../shared/types';
import { fit, flowRef } from './flow';
import { flowRunWorkflow } from './flow-run';
import { size } from '../engine/flow';

import type * as progressActivities from './progress';
import {
  userInputSignal,
  stageQuery,
  queueDepthQuery,
  stopSignal,
  latestRunQuery,
} from './signals';
import { turnWorkflow } from '../workflows/turn';
import { pipelineWorkflow } from './pipeline';

const { sendProgressEvent } = proxyActivities<typeof progressActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 1 },
});

const { resolveFlow } = proxyLocalActivities<typeof agentActivities>({
  startToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 3 },
});

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

// A run continues as new after this many turns, or once its history passes
// MAX_HISTORY_EVENTS. A turn costs about 13 events, so the event limit only
// trips when a flood of inputs queues up behind one turn.
const MAX_TURNS_PER_RUN = 20;
const MAX_HISTORY_EVENTS = 500;

/** The second start argument. Continue-as-new carries it to the next run. */
export interface OrchestratorOptions {
  /** Inputs still waiting. Each already got its `queued` event. Set only by continue-as-new. */
  queue?: UserInputSignal[];
  /** The session's project directory. agent-sdk roles work in it; without it they run as text. */
  projectPath?: string;
  /** The name of the flow this session runs. Without `flow` or `definition` it runs `pipelineWorkflow`. */
  flow?: string;
  /** A flow definition submitted for this session, in place of a name. */
  definition?: FlowDefinition;
  /** Set by continue-as-new: what `flow` or `definition` resolved to when the session started. */
  resolved?: Resolved;
  /** Set by continue-as-new: the latest run that ran a step, how it ended, and what a next run may continue. */
  latest?: LatestRun;
}

/**
 * @param sessionId  tb-streamer's session id (used as the routing key on the
 *                   webhook and as part of the workflowId by convention).
 * @param opts       The streamer passes `{ projectPath }`; continue-as-new adds `queue`.
 *                   Older streamers start with `[sessionId]` alone.
 */
export async function orchestratorWorkflow(sessionId: string, opts?: OrchestratorOptions): Promise<void> {
  const queue: UserInputSignal[] = opts?.queue ?? [];
  const projectPath = opts?.projectPath;
  let turnsThisRun = 0;
  let currentTurnId: string | undefined;
  let stage: string = 'thinking';
  let latest = opts?.latest;
  // Declared before the handlers: a stop buffered at start runs inside setHandler.
  let resolved = opts?.resolved;
  let child: ChildWorkflowHandle<typeof flowRunWorkflow> | undefined;

  log.info('orchestrator session started', { sessionId });

  setHandler(stageQuery, () => currentTurnId ? stage : 'idle');
  setHandler(queueDepthQuery, () => queue.length);
  setHandler(latestRunQuery, () => (latest ? { turnId: latest.turnId, ending: latest.ending } : null));

  setHandler(userInputSignal, async (sig: UserInputSignal) => {
    queue.push(sig);
    const willBeQueued = currentTurnId !== undefined || queue.length > 1;
    log.info('userInput signal received', {
      sessionId,
      turnId: sig.turnId,
      queueDepth: queue.length,
      willBeQueued,
    });
    // Spec §7.2: emit a `queued` stage_transition for any signal that won't
    // start immediately. That's either:
    //   - a turn is already running, OR
    //   - other turns are ahead in the queue (e.g. both signals arrived in the
    //     same workflow task before the main loop drained any of them).
    if (willBeQueued) {
      const ev: ProgressEvent = {
        sessionId,
        turnId: sig.turnId,
        eventId: uuid4(),
        seq: 0,
        type: 'stage_transition',
        stage: 'queued',
        timestamp: nowSeconds(),
      };
      await sendProgressEvent(ev);
    }
  });

  // A stop for a message still queued drops it and ends its turn here, as no
  // run will. A stop for the running run goes to it once it has started. Any
  // other stop, such as one for a run that ended, changes nothing.
  setHandler(stopSignal, async ({ turnId }) => {
    const at = queue.findIndex((q) => q.turnId === turnId);
    if (at >= 0) {
      queue.splice(at, 1);
      log.info('queued message stopped', { sessionId, turnId });
      const flow = flowOf();
      await sendProgressEvent({
        sessionId,
        turnId,
        eventId: uuid4(),
        seq: 0,
        type: 'agent_output',
        stage: 'done',
        ending: 'stopped',
        ...(flow ? { flow } : {}),
        timestamp: nowSeconds(),
        payload: { content: 'Stopped before it started.' },
      });
      return;
    }
    const workflowId = `turn-${turnId}`;
    await condition(() => child?.workflowId === workflowId || currentTurnId !== turnId);
    if (child?.workflowId !== workflowId) return;
    try {
      await child.signal(stopSignal, { turnId });
    } catch (err) {
      log.info('stop not delivered: the run has ended', { sessionId, turnId, err: String(err) });
    }
  });

  /** The flow a session's events name: by its name alone while it is unread or cannot run. */
  function flowOf(): FlowRef | undefined {
    if (resolved && 'definition' in resolved) return flowRef(resolved.definition);
    const name = opts?.flow ?? opts?.definition?.name;
    return typeof name === 'string' ? { name } : undefined;
  }

  /** Ends one message without a result; the session goes on to the next. */
  async function fail(turnId: string, reason: string, faults?: unknown, code?: string): Promise<void> {
    const flow = flowOf();
    await sendProgressEvent({
      sessionId,
      turnId,
      eventId: uuid4(),
      seq: 0,
      type: 'terminal_failure',
      // A flow session's message always ends with `ending`; a session without a flow is unchanged.
      ...(boundToFlow ? { ending: 'failed' as const, ...(flow ? { flow } : {}) } : {}),
      timestamp: nowSeconds(),
      payload: { reason, ...(faults ? { faults } : {}), ...(code ? { code } : {}) },
    });
  }

  // A session bound to a flow reads it once and carries it from then on. A
  // session bound to none reaches no new command, so it needs no patch marker.
  const boundToFlow = opts?.flow !== undefined || opts?.definition !== undefined;
  /** Reads the session's flow; a read that throws answers why, and the next message reads again. */
  async function lookUp(): Promise<string | undefined> {
    try {
      resolved = await resolveFlow(
        opts?.definition !== undefined ? { definition: opts.definition, submitted: true } : { flow: opts?.flow },
      );
    } catch (err) {
      if (isCancellation(err)) throw err;
      const reason = String((err as ActivityFailure).cause?.message ?? (err as Error).message);
      log.warn('flow could not be read', { sessionId, reason });
      return `The flow could not be read: ${reason}`;
    }
  }
  if (!resolved && boundToFlow) await lookUp();

  // Main loop. Cancel the workflow to end the session.
  try {
    while (true) {
      // Between turns only. Sessions that started before this patch replay
      // their recorded turns without it.
      if (
        patched('continue-as-new') &&
        (turnsThisRun >= MAX_TURNS_PER_RUN || workflowInfo().historyLength > MAX_HISTORY_EVENTS)
      ) {
        // Let a `userInput` handler finish its `queued` event first.
        await condition(allHandlersFinished);
        log.info('orchestrator continuing as new', { sessionId, turnsThisRun, queueDepth: queue.length });
        await continueAsNew<typeof orchestratorWorkflow>(sessionId, {
          queue,
          ...(projectPath ? { projectPath } : {}),
          ...(resolved ? { resolved } : {}),
          // A flow not read yet is read again after continuing.
          ...(!resolved && opts?.flow !== undefined ? { flow: opts.flow } : {}),
          ...(!resolved && opts?.definition !== undefined ? { definition: opts.definition } : {}),
          ...(latest ? { latest } : {}),
        });
      }
      await condition(() => queue.length > 0);
      const sig = queue.shift()!;
      turnsThisRun++;
      currentTurnId = sig.turnId;
      stage = 'processing';
      log.info('dispatching child turn workflow', {
        sessionId,
        turnId: sig.turnId,
        queueDepth: queue.length,
      });

      // A rerun button runs the latest run's message again; a new message brings its own.
      const prompt = sig.rerun && latest ? latest.prompt : sig.prompt;
      try {
        const unread = !resolved && boundToFlow ? await lookUp() : undefined;
        if (unread) {
          await fail(sig.turnId, unread);
          continue;
        }
        if (resolved && 'faults' in resolved) {
          await fail(sig.turnId, resolved.reason, resolved.faults);
          continue;
        }
        if (resolved) {
          const { rerun } = sig;
          const last = latest?.at !== undefined && rerun?.choice !== 'start' ? latest : undefined;
          if (rerun && (rerun.runId !== latest?.turnId || (rerun.choice === 'continue' && !last))) {
            const what = rerun.choice === 'start' ? 'run again' : 'continue';
            await fail(sig.turnId, `Run ${rerun.runId} is not the latest run that can ${what}.`, undefined, 'RERUN_NOT_LATEST');
            continue;
          }
          const fixed = size(prompt) + size(last?.prompt ?? '') + size(JSON.stringify(resolved.definition));
          const kept = Object.entries(last?.outputs ?? {}).map(([id, content]) => ({ id, content }));
          const fitted = fit(sig.conversationHistory, kept, fixed);
          child = await startChild(flowRunWorkflow, {
            workflowId: `turn-${sig.turnId}`,
            args: [{
              sessionId,
              turnId: sig.turnId,
              prompt,
              conversationHistory: fitted.history,
              ...(projectPath ? { projectPath } : {}),
              definition: resolved.definition,
              ...(fitted.dropped ? { leftOut: fitted.dropped } : {}),
              ...(last
                ? { last: { prompt: last.prompt, at: last.at!, outputs: Object.fromEntries(fitted.outputs.map((o) => [o.id, o.content])) } }
                : {}),
              ...(rerun?.choice === 'continue' ? { chosen: true as const } : {}),
            }],
          });
          const result = await child.result();
          // A run that ended before its first step, such as at the where-to-start card, leaves the latest run as it was.
          if (result.ran) {
            latest = {
              turnId: sig.turnId,
              ending: result.ending,
              prompt: result.continued ? last!.prompt : prompt,
              ...(result.at === undefined ? {} : { at: result.at, outputs: result.outputs }),
            };
          }
        } else {
          // Sessions that started before the pipeline child keep replaying their
          // recorded turns as `turnWorkflow`; every new turn runs the pipeline.
          await executeChild(patched('pipeline-child') ? pipelineWorkflow : turnWorkflow, {
            workflowId: `turn-${sig.turnId}`,
            args: [{
              sessionId,
              turnId: sig.turnId,
              prompt: sig.prompt,
              conversationHistory: sig.conversationHistory,
              ...(projectPath ? { projectPath } : {}),
            }],
          });
        }
        log.info('child turn workflow completed', { sessionId, turnId: sig.turnId });
      } catch (err) {
        if (err instanceof CancelledFailure || isCancellation(err)) {
          throw err; // propagate session cancellation
        }
        if (err instanceof ChildWorkflowFailure) {
          // Spec §7.5: catch and continue. Emit a per-turn terminal_failure;
          // do NOT touch session status.
          const reason = String(
            (err as ChildWorkflowFailure).cause?.message ?? (err as Error).message,
          );
          log.warn('child turn workflow failed; emitting terminal_failure', {
            sessionId,
            turnId: sig.turnId,
            reason,
          });
          const cause = err.cause;
          const fault = cause instanceof ApplicationFailure && cause.type === 'FlowFault';
          // A flow fault fails the run before its first step, so the latest run stays as it was.
          if (resolved && !fault) latest = { turnId: sig.turnId, ending: 'failed', prompt };
          await fail(sig.turnId, reason, fault ? cause.details?.[0] : undefined);
        } else {
          // Unexpected non-child failure (orchestrator-side bug). Re-throw —
          // spec §7.5 says session-level `failed` is reserved for this case.
          log.error('orchestrator-level failure (re-throwing to fail session)', {
            sessionId,
            turnId: sig.turnId,
          });
          throw err;
        }
      } finally {
        child = undefined;
        currentTurnId = undefined;
        stage = 'thinking';
      }
    }
  } catch (err) {
    // If we got cancelled (session ending), exit cleanly.
    if (err instanceof CancelledFailure || isCancellation(err)) {
      log.info('orchestrator session cancelled cleanly', { sessionId });
      return;
    }
    throw err;
  }
}


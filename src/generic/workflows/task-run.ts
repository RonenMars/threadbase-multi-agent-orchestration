// `taskRunWorkflow` (contract §3, §5, §11-§13): the attempts of one task instance in one rework round. Each attempt is one
// task-execution activity with maximumAttempts 1; this workflow counts attempts, classifies a failure by
// `ApplicationFailure.type`, retries the retryable classes, keeps the budget and signals `taskEvent` to its parent.
// Imports only @temporalio/workflow (contract §3).
import {
  ActivityCancellationType, ActivityFailure, ApplicationFailure, CancellationScope, CancelledFailure, ChildWorkflowCancellationType, ParentClosePolicy,
  TimeoutFailure, defineSignal, getExternalWorkflowHandle, isCancellation, proxyActivities, workflowInfo,
} from "@temporalio/workflow";

/** The contract's ArtifactRef (artifact-ref.schema.json), the same shape as artifacts/store.ts, which workflow code may not import. */
export interface ArtifactRef {
  artifactId: string; type: string; mediaType: string; bytes: number; visibility: "internal" | "publishable"; redaction: "none" | "applied";
  producedBy?: { runId: string; taskInstanceId: string; reworkRound: number; attempt: number };
}
/** The contract's TaskResult (task-result.schema.json), as the task-execution activity returns it. */
export interface TaskResult {
  contractVersion: "1.0"; runId: string; definitionRef: ArtifactRef; taskInstanceId: string; itemKey?: string; reworkRound: number; attempt: number;
  status: "succeeded" | "failed"; inputs: Record<string, ArtifactRef | ArtifactRef[]>; failure?: { class: string; message: string; retryable: boolean };
  outputs: Record<string, ArtifactRef>; executions: unknown[]; enforcement: "os" | "none"; parts: unknown[];
  usage: { costMicroUsd: number | null; inputTokens: number | null; outputTokens: number | null; durationMs: number; model: string; effort: string };
}
export interface Leftover { kind: "worktree" | "process" | "resource"; id: string; path?: string; detail?: string }

/** The child's input (refs and control values only, §7 4 KB). The child reads its TaskSpec from `definitionRef` by `taskId`. */
export interface TaskRunInput {
  contractVersion: "1.0";
  runId: string; definitionRef: ArtifactRef; runConfigRef: ArtifactRef;
  taskId: string; taskInstanceId: string; itemKey?: string; reworkRound: number;
  inputs: Record<string, ArtifactRef | ArtifactRef[]>;
  /** Workspace id → the 40-hex SHA its ref resolved to at run start. */
  workspaceShas: Record<string, string>;
  /** This round's budget reservation (§13); 0 means the task has no budget and its cost is settled as reported. */
  reservationMicroUsd: number;
}
/** The TaskSpec values the child needs before its first attempt. */
export interface TaskSpecLimits { retry: { maxAttempts: number; retryOn?: string[] }; timeoutSec: number }
/** One attempt, as the task-execution activity receives it. */
export interface TaskAttemptInput extends Omit<TaskRunInput, "contractVersion" | "reservationMicroUsd"> {
  attempt: number; retryOn?: string[]; heartbeatSec: number; timeoutSec: number;
  /** reservation − spent; null when the task has no budget. */
  remainingMicroUsd: number | null;
}
export interface TaskAttemptOutput { result: TaskResult; leftovers: Leftover[] }
/** The child's result: the accepted attempt's TaskResult, what all attempts spent (for the parent's ledger) and what they left. */
export interface TaskRunResult { result: TaskResult; spentMicroUsd: number; leftovers: Leftover[] }

/** The `taskEvent` signal payload (child → parent `run-<runId>`). The parent adds contractVersion, eventId, seq, runId and definition (§11). */
export interface TaskEvent {
  type: "task_started" | "artifact_committed" | "task_retrying" | "task_succeeded" | "task_failed";
  ts: string;
  task: { taskInstanceId: string; reworkRound: number; attempt: number };
  /** failure on task_retrying and task_failed; outputs (the attempt's committed refs) on artifact_committed; leftovers and cleanup on a cancelled child's task_failed (§14). */
  payload: { failure?: { class: string; message: string }; outputs?: Record<string, ArtifactRef>; leftovers?: Leftover[]; cleanup?: "complete" | "incomplete" };
}
export const taskEvent = defineSignal<[TaskEvent]>("taskEvent");

export const MAX_ATTEMPTS = 3; // §4 admission envelope
export const DEFAULT_RETRYABLE = ["infrastructure", "resource_timeout", "tool_unavailable"]; // §12
const FAILURE_CLASSES = [
  "invalid_definition", "contract_version_unsupported", "config_unavailable", "permission_denied", "permission_unenforceable", "resource_timeout",
  "tool_unavailable", "tool_failed", "agent_error", "agent_limit", "output_invalid", "verdict_invalid", "verification_failed", "rework_exhausted",
  "budget_exceeded", "limit_exceeded", "timeout", "cancelled", "dependency_failed", "infrastructure", "internal",
];

export const taskRunWorkflowId = (runId: string, taskInstanceId: string, reworkRound: number) => `run-${runId}:${taskInstanceId}:r${reworkRound}`;
export const idempotencyKey = (runId: string, taskInstanceId: string, reworkRound: number, attempt: number) => `${runId}/${taskInstanceId}/r${reworkRound}/a${attempt}`;
/** Options for the parent's startChild/executeChild (contract §3). */
export const taskRunChildOptions = (i: TaskRunInput) => ({
  workflowId: taskRunWorkflowId(i.runId, i.taskInstanceId, i.reworkRound), args: [i] as [TaskRunInput],
  parentClosePolicy: ParentClosePolicy.TERMINATE, cancellationType: ChildWorkflowCancellationType.WAIT_CANCELLATION_COMPLETED,
});

type Activities = {
  loadTaskSpec(i: { runId: string; definitionRef: ArtifactRef; taskId: string }): Promise<TaskSpecLimits>;
  executeTaskAttempt(i: TaskAttemptInput): Promise<TaskAttemptOutput>;
};
const LOAD_TIMEOUT_SEC = 60;

export async function taskRunWorkflow(i: TaskRunInput): Promise<TaskRunResult> {
  const parent = workflowInfo().parent;
  const emit = async (type: TaskEvent["type"], attempt: number, payload: TaskEvent["payload"] = {}) => {
    if (!parent) return;
    // §3: the parent is run-<runId>; addressed by ID only, so the signal follows it to its current run.
    await getExternalWorkflowHandle(`run-${i.runId}`).signal(taskEvent, {
      type, ts: new Date().toISOString(), task: { taskInstanceId: i.taskInstanceId, reworkRound: i.reworkRound, attempt }, payload,
    });
  };
  const failure = (r: TaskResult) => ({ failure: { class: r.failure!.class, message: r.failure!.message.slice(0, 1024) } }); // §7 4 KB event limit

  let spec: TaskSpecLimits;
  try {
    const { loadTaskSpec } = proxyActivities<Activities>({ startToCloseTimeout: LOAD_TIMEOUT_SEC * 1000, retry: { maximumAttempts: 1 } });
    spec = await loadTaskSpec({ runId: i.runId, definitionRef: i.definitionRef, taskId: i.taskId });
  } catch (e) {
    const r = failed(i, 1, LOAD_TIMEOUT_SEC, [], e, 0).result; // no attempt started: nothing spent, nothing to retry
    await emit("task_failed", 1, failure(r));
    return { result: r, spentMicroUsd: 0, leftovers: [] };
  }
  // §13: heartbeat interval at most 60 s, heartbeatTimeout twice the interval; a tenth of the attempt timeout, at least 1 s.
  const heartbeatSec = Math.min(60, Math.max(1, Math.floor(spec.timeoutSec / 10)));
  const retryOn = spec.retry.retryOn ?? DEFAULT_RETRYABLE;
  const maxAttempts = Math.min(spec.retry.maxAttempts, MAX_ATTEMPTS);
  const leftovers: Leftover[] = [];
  let spent = 0;
  let attempt = 1;
  try {
    for (; ; attempt++) {
      const remaining = Math.max(0, i.reservationMicroUsd - spent);
      await emit("task_started", attempt);
      const started = Date.now();
      let out: TaskAttemptOutput;
      const { executeTaskAttempt } = proxyActivities<Activities>({
        activityId: idempotencyKey(i.runId, i.taskInstanceId, i.reworkRound, attempt),
        startToCloseTimeout: spec.timeoutSec * 1000, heartbeatTimeout: 2 * heartbeatSec * 1000,
        retry: { maximumAttempts: 1 }, cancellationType: ActivityCancellationType.WAIT_CANCELLATION_COMPLETED,
      });
      try {
        out = await executeTaskAttempt({
          runId: i.runId, definitionRef: i.definitionRef, runConfigRef: i.runConfigRef, taskId: i.taskId, taskInstanceId: i.taskInstanceId,
          ...(i.itemKey === undefined ? {} : { itemKey: i.itemKey }), reworkRound: i.reworkRound, attempt, inputs: i.inputs, workspaceShas: i.workspaceShas, timeoutSec: spec.timeoutSec,
          ...(spec.retry.retryOn ? { retryOn: spec.retry.retryOn } : {}), heartbeatSec, remainingMicroUsd: i.reservationMicroUsd > 0 ? remaining : null,
        });
      } catch (e) {
        out = failed(i, attempt, spec.timeoutSec, retryOn, e, Date.now() - started);
      }
      const r = out.result;
      leftovers.push(...out.leftovers);
      // §13: no result or an unknown cost settles at the attempt's full remaining reservation.
      spent += r.usage.costMicroUsd ?? remaining;
      if (Object.keys(r.outputs).length) await emit("artifact_committed", attempt, { outputs: r.outputs }); // §11: one per attempt
      if (r.status === "succeeded") {
        await emit("task_succeeded", attempt);
        return { result: r, spentMicroUsd: spent, leftovers };
      }
      const retry = retryOn.includes(r.failure!.class) && attempt < maxAttempts;
      if (retry && i.reservationMicroUsd > 0 && spent >= i.reservationMicroUsd)
        r.failure = { class: "budget_exceeded", message: `no budget left for attempt ${attempt + 1} after ${r.failure!.class}: ${r.failure!.message}`, retryable: false };
      else if (retry) {
        await emit("task_retrying", attempt, failure(r));
        continue;
      }
      await emit("task_failed", attempt, failure(r));
      return { result: r, spentMicroUsd: spent, leftovers };
    }
  } catch (e) {
    if (!isCancellation(e)) throw e;
    // §14: a cancelled child reports what its attempts left, the cancelled one's included, before its cancellation
    // completes; the parent carries it into run_cancelled.
    const cause = e instanceof ActivityFailure ? e.cause : e;
    if (cause instanceof CancelledFailure) leftovers.push(...((cause.details?.[0] as { leftovers?: Leftover[] } | undefined)?.leftovers ?? []));
    await CancellationScope.nonCancellable(() =>
      emit("task_failed", attempt, { failure: { class: "cancelled", message: "the run was cancelled" }, leftovers, cleanup: leftovers.length ? "incomplete" : "complete" }));
    throw e;
  }
}

/** The attempt's failure as a TaskResult: the activity's own when it sent one, else one built from the Temporal failure. */
function failed(i: TaskRunInput, attempt: number, timeoutSec: number, retryOn: string[], e: unknown, durationMs: number): TaskAttemptOutput {
  if (!(e instanceof ActivityFailure)) throw e;
  const cause = e.cause;
  let cls: string, message = cause?.message ?? e.message, leftovers: Leftover[] = [];
  if (cause instanceof ApplicationFailure) {
    const sent = cause.details?.[0] as Partial<TaskAttemptOutput> | undefined;
    if (sent?.result) return sent as TaskAttemptOutput;
    leftovers = sent?.leftovers ?? [];
    cls = FAILURE_CLASSES.includes(cause.type ?? "") ? cause.type! : "internal";
  } else if (cause instanceof TimeoutFailure) {
    // §14: a lost worker is an interrupted attempt, retried as infrastructure; a start-to-close expiry is the attempt timeout.
    cls = cause.timeoutType === "HEARTBEAT" ? "infrastructure" : "timeout";
    message = cls === "infrastructure" ? "the worker stopped heartbeating" : `the attempt ran past timeoutSec ${timeoutSec}`;
  } else throw e; // cancellation and anything else is not an attempt failure
  return {
    leftovers,
    result: {
      contractVersion: "1.0", runId: i.runId, definitionRef: i.definitionRef, taskInstanceId: i.taskInstanceId, ...(i.itemKey === undefined ? {} : { itemKey: i.itemKey }),
      reworkRound: i.reworkRound, attempt, status: "failed", inputs: i.inputs, failure: { class: cls, message, retryable: retryOn.includes(cls) },
      outputs: {}, executions: [], enforcement: "none", parts: [],
      usage: { costMicroUsd: null, inputTokens: null, outputTokens: null, durationMs, model: "unknown", effort: "unknown" },
    },
  };
}

// The task-execution activity (contract §5, §13, §14): one attempt of one task instance. It heartbeats so a lost worker
// is seen, runs the mock runtime or tool.command, tears the attempt's workspaces down on every exit path, and turns a
// failed TaskResult into an ApplicationFailure of its class (maximumAttempts is 1; taskRunWorkflow decides on retries).
import { ApplicationFailure, CancelledFailure, Context } from "@temporalio/activity";
import { createHash } from "node:crypto";
import path from "node:path";
import { AdapterFailure, result, type AttemptContext, type OutputSpec, type TaskResult } from "../adapters/attempt";
import { runCommand, type CommandRun } from "../adapters/command";
import { runMock } from "../adapters/mock";
import { ArtifactStore } from "../artifacts/store";
import { prepareWorkspaces } from "../workspaces/workspaces";
import type { ArtifactRef } from "../artifacts/store";
import type { Leftover, TaskAttemptInput, TaskAttemptOutput, TaskSpecLimits } from "../workflows/task-run";

export interface TaskExecutionDeps {
  /** Each run's store is `<runsDir>/<runId>/artifacts`, where loadRun committed its definition and run config. */
  runsDir: string;
  /** The mock runtime's fixture file (adapters/mock.ts). */
  mockFixtures?: string;
  recordDir: string; claimDir: string;
  /** Each tool.command attempt gets a directory under it, outside every workspace. */
  attemptRoot: string;
  /** Where worktrees go (prepareWorkspaces `root`). */
  workspaceRoot?: string;
  /** What every tool.command may read besides its workspaces (the node toolchain, the probe child). */
  read: string[];
  hostEnv: Record<string, string | undefined>;
  probe: CommandRun["probe"];
  secrets?: string[];
}

/** Ends the attempt: a failed result becomes a non-retryable ApplicationFailure of its class, carrying the result. */
export function settle(out: TaskAttemptOutput): TaskAttemptOutput {
  const f = out.result.failure;
  if (out.result.status === "succeeded" || !f) return out;
  throw ApplicationFailure.create({ type: f.class, message: f.message, nonRetryable: true, details: [out] });
}

/** §3 lets a runId hold dots, which attemptMarker reserves as its separator: the process-tree, host-lock and claim layers get this injective, marker-safe stand-in. The real runId stays in idempotency keys, TaskResults and workflow IDs. */
export const markerRunId = (runId: string) => `r${createHash("sha256").update(runId).digest("hex").slice(0, 40)}`;
/** The attempt's marker-safe id: injective over taskInstanceIds (attempts of one run share claims and the process scan) and under attemptMarker's 80 chars. */
export const attemptIdOf = (taskInstanceId: string, round: number, attempt: number) =>
  `t${createHash("sha256").update(taskInstanceId).digest("hex").slice(0, 40)}-r${round}-a${attempt}`;

const storeOf = (d: TaskExecutionDeps, runId: string) => new ArtifactStore(path.join(d.runsDir, runId, "artifacts"));

export function createTaskExecutionActivities(d: TaskExecutionDeps) {
  return {
    /** The TaskSpec's retry and timeoutSec; a task the definition does not have is invalid_definition. */
    async loadTaskSpec(i: { runId: string; definitionRef: ArtifactRef; taskId: string }): Promise<TaskSpecLimits> {
      const task = (JSON.parse(storeOf(d, i.runId).read(i.definitionRef).toString("utf8")) as Def).tasks.find((t) => t.id === i.taskId);
      if (!task) throw ApplicationFailure.create({ type: "invalid_definition", message: `the definition has no task ${i.taskId}`, nonRetryable: true });
      return { retry: task.retry, timeoutSec: task.timeoutSec };
    },
    async executeTaskAttempt(i: TaskAttemptInput): Promise<TaskAttemptOutput> {
      const ctx = Context.current();
      ctx.heartbeat();
      const beat = setInterval(() => ctx.heartbeat(), i.heartbeatSec * 1000);
      const leftovers: Leftover[] = [];
      let r: TaskResult;
      try {
        r = await attempt(d, i, leftovers);
      } catch (e) {
        if (ctx.cancellationSignal.aborted) throw new CancelledFailure("the attempt was cancelled", [{ leftovers }]);
        // Not a task failure the adapter reported: a workspace refusal keeps its class; anything else, an invalid
        // TaskResult included, is an engine fault.
        const cls = (e as { failureClass?: string }).failureClass ?? "internal";
        throw ApplicationFailure.create({ type: cls, message: (e as Error).message, nonRetryable: true, details: [{ leftovers }] });
      } finally {
        clearInterval(beat);
      }
      // §14: a cancelled attempt acknowledges once it has ended and torn down, with what it left behind.
      if (ctx.cancellationSignal.aborted) throw new CancelledFailure("the attempt was cancelled", [{ leftovers }]);
      return settle({ result: r, leftovers });
    },
  };
}

type Def = {
  roles: Record<string, { runtime: string; effort: string }>;
  artifactTypes: Record<string, { schema: unknown; mediaType: string; visibility?: "internal" | "publishable" }>;
  workspaces: Record<string, { repo: string }>;
  permissionProfiles: Record<string, { env?: string[] }>;
  limits: { maxArtifactBytes: number };
  tasks: {
    id: string; kind: string; role?: string; adapter?: string; args?: CommandRun["args"]; outputs?: Record<string, { type: string; required: boolean }>;
    workspaces?: { id: string; mode: "ro" | "rw" }[]; permissionProfile?: string; maxOutputBytes?: number;
    retry: TaskSpecLimits["retry"]; timeoutSec: number;
  }[];
};

async function attempt(d: TaskExecutionDeps, i: TaskAttemptInput, leftovers: Leftover[]): Promise<TaskResult> {
  const store = storeOf(d, i.runId);
  const def = JSON.parse(store.read(i.definitionRef).toString("utf8")) as Def;
  const task = def.tasks.find((t) => t.id === i.taskId)!; // loadTaskSpec refused a missing task before the first attempt
  const outputs: Record<string, OutputSpec> = {};
  for (const [name, o] of Object.entries(task.outputs ?? {})) {
    const t = def.artifactTypes[o.type];
    outputs[name] = { type: o.type, mediaType: t.mediaType, required: o.required, schema: t.schema, visibility: t.visibility };
  }
  const c: AttemptContext = {
    runId: i.runId, definitionRef: i.definitionRef, taskInstanceId: i.taskInstanceId, ...(i.itemKey === undefined ? {} : { itemKey: i.itemKey }),
    reworkRound: i.reworkRound, attempt: i.attempt, inputs: i.inputs, outputs, store,
    maxOutputBytes: task.maxOutputBytes ?? def.limits.maxArtifactBytes, maxArtifactBytes: def.limits.maxArtifactBytes, secrets: d.secrets ?? [],
    ...(i.retryOn ? { retryOn: i.retryOn } : {}),
  };
  const role = task.role === undefined ? undefined : def.roles[task.role];
  if (task.kind === "agent" && role?.runtime === "mock" && d.mockFixtures) return runMock(c, { fixtures: d.mockFixtures, effort: role.effort });
  if (task.kind !== "tool" || task.adapter !== "tool.command" || !task.args)
    return result(c, { outputs: {}, error: new AdapterFailure("config_unavailable", `this worker runs the mock runtime and tool.command only; task ${task.id} needs another`), parts: [], usage: zeroUsage() });

  const ids = { runId: markerRunId(i.runId), attemptId: attemptIdOf(i.taskInstanceId, i.reworkRound, i.attempt) };
  const runConfig = JSON.parse(store.read(i.runConfigRef).toString("utf8"));
  const mounts = (task.workspaces ?? []).map((w) => ({ id: w.id, repo: def.workspaces[w.id].repo, mode: w.mode, sha: i.workspaceShas[w.id] }));
  const ws = await prepareWorkspaces({ runConfig, taskId: task.id, ids, claimDir: d.claimDir, mounts, root: d.workspaceRoot, taskWritable: [d.attemptRoot] });
  try {
    const cwd = task.args.cwd.workspace;
    const worktree = mounts.find((m) => m.id === cwd)?.mode === "rw" ? ws.worktree : ws.exports.find((e) => e.id === cwd)?.path;
    const { result: r, cleanup } = await runCommand(c, {
      args: task.args, worktree: worktree ?? "", read: [...d.read, ...ws.read], write: ws.write,
      profileEnv: def.permissionProfiles[task.permissionProfile ?? ""]?.env ?? [], hostEnv: d.hostEnv,
      ids, recordDir: d.recordDir, claimDir: d.claimDir, attemptDir: path.join(d.attemptRoot, ids.attemptId),
      timeoutMs: i.timeoutSec * 1000, probe: d.probe,
    });
    for (const l of cleanup?.leftovers ?? []) leftovers.push({ kind: "process", id: String(l.pid ?? ids.attemptId), detail: l.reason });
    return r;
  } finally {
    leftovers.push(...(await ws.teardown()).leftovers);
  }
}

const zeroUsage = () => ({ costMicroUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: 0, model: "none", effort: "none" });

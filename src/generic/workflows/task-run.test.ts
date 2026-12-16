// taskRunWorkflow on the cached Temporal time-skipping test server, run in real time (a plain Client never unlocks
// skipping). Queue "fake": a scripted activity for the retry, timeout, heartbeat and budget rules. Queue "real": the
// task-execution activity with the mock runtime and a confined tool.command.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Context } from "@temporalio/activity";
import { Client } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { bundleWorkflowCode, Worker } from "@temporalio/worker";
import { afterAll, beforeAll, expect, it } from "vitest";
import { attemptIdOf, createTaskExecutionActivities, markerRunId, settle } from "../activities/task-execution";
import { ArtifactStore } from "../artifacts/store";
import { validateTaskResult } from "../contract/validate";
import { GIT, GIT_ENV } from "../git/engine-git";
import { PROBE_CHILD, runProbe } from "../permissions/probe";
import { attemptMarker } from "../resources/process-tree";
import { fixture } from "../resources/test-support";
import { DEFAULT_RETRYABLE, type TaskAttemptInput, type TaskEvent, type TaskResult, type TaskRunInput, type TaskRunResult, type TaskSpecLimits } from "./task-run";

const SERVER = path.join(os.tmpdir(), "temporal-test-server-sdk-typescript-1.27.0");
const f = fixture();
const store = new ArtifactStore(f.sub("store"));
// The activities read the run's store at <runsDir>/<runId>/artifacts: every run of these tests links it to the one store above.
const runsDir = f.sub("runs");
const linkRun = (runId: string) => {
  const run = path.join(runsDir, runId);
  if (!fs.existsSync(run)) { fs.mkdirSync(run); fs.symlinkSync(f.sub("store"), path.join(run, "artifacts")); }
};
const commit = (name: string, o: object) =>
  store.commitBytes(Buffer.from(JSON.stringify(o)), { idempotencyKey: `setup/${name}`, outputName: name, type: `e3-${name}`, mediaType: "application/json", maxBytes: 1 << 20, secrets: [] }).ref;

// A repo for the tool.command workspace.
const repo = f.sub("repo"), root = f.sub("root");
const g = (...a: string[]) => {
  const r = spawnSync(GIT, a, { cwd: repo, env: GIT_ENV, encoding: "utf8" });
  if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
g("init", "-q", ".");
fs.writeFileSync(path.join(repo, "README"), "x\n");
g("add", ".");
g("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm", "a");
const SHA = g("rev-parse", "HEAD");
const worktrees = () => g("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

const role = (effort: string) => ({ runtime: "mock", modelTier: "t", effort, systemPrompt: "x", tools: [], maxTurns: 1, budgetMicroUsd: 0 });
const tool = (id: string, argv: string[]) => ({
  id, kind: "tool", adapter: "tool.command", args: { argv, cwd: { workspace: "app" }, env: ["PATH", "E3_MARK"] }, outputs: {},
  workspaces: [{ id: "app", mode: "rw" }], permissionProfile: "tool", retry: { maxAttempts: 3 }, timeoutSec: 20,
});
const DEF = commit("definition", {
  contractVersion: "1.0", id: "e3", version: "1.0.0", roles: { writer: role("low"), blank: role("") },
  artifactTypes: { doc: { schema: { type: "object", required: ["a"] }, mediaType: "application/json" } }, resources: {},
  workspaces: { app: { repo: "app", ref: { param: "sha" }, mode: "rw" }, other: { repo: "nope", ref: { param: "sha" }, mode: "rw" } },
  permissionProfiles: { tool: { fs: { read: [], write: ["app"] }, network: "none", env: ["PATH", "E3_MARK"] } },
  limits: { maxConcurrency: 1, maxTaskInstances: 5, budgetMicroUsd: 0, timeoutSec: 60, maxReworkRoundsTotal: 0, maxArtifactBytes: 1 << 20 },
  tasks: [
    { id: "write", kind: "agent", role: "writer", outputs: { doc: { type: "doc", required: true } }, retry: { maxAttempts: 3 }, timeoutSec: 20 },
    { id: "blank", kind: "agent", role: "blank", outputs: {}, retry: { maxAttempts: 3 }, timeoutSec: 20 },
    { ...tool("bad-argv", ["echo hi"]), retry: { maxAttempts: 2, retryOn: ["invalid_definition"] } },
    { ...tool("sleep", ["/bin/sh", "-c", "test \"$E3_MARK\" = 1 && sleep 3"]), timeoutSec: 10 }, // needs E3_MARK from the profile's env
    // HOME is <attemptRoot>/<attemptId>/home: the command checks the activity used this instance's attemptId.
    tool("ok", ["/bin/sh", "-c", `case "$HOME" in */${attemptIdOf("ok", 0, 1)}/home) ;; *) exit 1 ;; esac`]),
    { ...tool("norepo", ["/bin/true"]), args: { argv: ["/bin/true"], cwd: { workspace: "other" }, env: [] }, workspaces: [{ id: "other", mode: "rw" }] },
  ],
});
const CFG = commit("run-config", { contractVersion: "1.1", modelTiers: {}, repos: { app: repo } });
const fixtures = path.join(f.sub("mock"), "fixtures.json");
fs.writeFileSync(fixtures, JSON.stringify({ write: { doc: "doc.json" } }));
fs.writeFileSync(path.join(path.dirname(fixtures), "doc.json"), JSON.stringify({ a: 1 }));
const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const canary = path.join(f.sub("outside"), "canary");
fs.writeFileSync(canary, "x");
const real = createTaskExecutionActivities({
  runsDir, mockFixtures: fixtures, recordDir: f.records, claimDir: f.claims, attemptRoot: f.sub("attempts"), workspaceRoot: root,
  read: [NODE, PROBE_CHILD, f.records], hostEnv: { PATH: "/usr/bin:/bin", E3_MARK: "1" },
  probe: (p) => runProbe({ ...p, engineDir: f.records, claimDir: f.claims, stagingDir: p.cwd, engineSet: [], outsideWrite: path.join(f.tmp, "outside", "w"), outsideRead: canary, connect: [{ host: "127.0.0.1", port: 9 }] }),
});

// The scripted activity: step n of a task instance's script is attempt n.
type Step = { fail?: string; cost?: number | null; hang?: number; sleep?: number };
const script = new Map<string, Step[]>();
const seen = new Map<string, { input: TaskAttemptInput; activityId: string; workflowId: string }[]>();
const specs = new Map<string, TaskSpecLimits>(); // the fake's TaskSpecs, by taskId
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const resultOf = (i: TaskAttemptInput, cls: string | undefined, cost: number | null): TaskResult => ({
  contractVersion: "1.0", runId: i.runId, definitionRef: i.definitionRef, taskInstanceId: i.taskInstanceId, ...(i.itemKey ? { itemKey: i.itemKey } : {}), reworkRound: i.reworkRound, attempt: i.attempt,
  status: cls ? "failed" : "succeeded", inputs: i.inputs, ...(cls ? { failure: { class: cls, message: `scripted ${cls}`, retryable: (i.retryOn ?? DEFAULT_RETRYABLE).includes(cls) } } : {}),
  outputs: {}, executions: [], enforcement: "none", parts: [{ partId: "step", kind: "in-process-step", enforcement: "none" }],
  usage: { costMicroUsd: cost, inputTokens: 0, outputTokens: 0, durationMs: 1, model: "fake", effort: "fake" },
});
const fake = {
  async loadTaskSpec(i: { taskId: string }) { return specs.get(i.taskId)!; },
  async executeTaskAttempt(i: TaskAttemptInput) {
    const ctx = Context.current();
    if (!seen.has(i.taskInstanceId)) seen.set(i.taskInstanceId, []);
    seen.get(i.taskInstanceId)!.push({ input: i, activityId: ctx.info.activityId, workflowId: ctx.info.workflowExecution?.workflowId ?? "" });
    const s = script.get(i.taskInstanceId)![i.attempt - 1];
    if (s.hang) await wait(s.hang); // never heartbeats: what the server sees of a dead worker
    if (s.sleep) {
      const beat = setInterval(() => ctx.heartbeat(), 300);
      await wait(s.sleep);
      clearInterval(beat);
    }
    return settle({ result: resultOf(i, s.fail, s.cost === undefined ? 0 : s.cost), leftovers: [] });
  },
};

let env: TestWorkflowEnvironment, client: Client;
const workers: Worker[] = [], running: Promise<void>[] = [];
beforeAll(async () => {
  if (!fs.existsSync(SERVER)) throw new Error(`no cached test server at ${SERVER}; refusing to download one`);
  env = await TestWorkflowEnvironment.createTimeSkipping({ server: { executable: { type: "existing-path", path: SERVER } } });
  client = new Client({ connection: env.connection });
  const workflowBundle = await bundleWorkflowCode({ workflowsPath: path.join(__dirname, "task-run.test-workflows.ts") });
  for (const [taskQueue, activities] of [["fake", fake], ["real", real]] as const) {
    const w = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowBundle, activities });
    workers.push(w);
    running.push(w.run());
  }
}, 120_000);
afterAll(async () => {
  for (const w of workers) w.shutdown();
  await Promise.allSettled(running);
  await env?.teardown();
  await f.end();
}, 60_000);

// retry and timeoutSec set the fake's TaskSpec; the real queue reads them from DEF.
type Over = Partial<TaskRunInput> & Partial<TaskSpecLimits> & { taskInstanceId: string };
const runChild = async (queue: "fake" | "real", { retry, timeoutSec, ...over }: Over, steps?: Step[]) => {
  if (steps) script.set(over.taskInstanceId, steps);
  const input: TaskRunInput = {
    contractVersion: "1.0", runId: "r1", definitionRef: DEF, runConfigRef: CFG, taskId: over.taskInstanceId.replace(/\[.*\]$/, ""), reworkRound: 0, inputs: {},
    workspaceShas: { app: SHA }, reservationMicroUsd: 0, ...over,
  };
  linkRun(input.runId);
  if (queue === "fake") specs.set(input.taskId, { retry: retry ?? { maxAttempts: 3 }, timeoutSec: timeoutSec ?? 20 });
  // The parent's ID is run-<runId> (§3): the child signals it there.
  const r = await client.workflow.execute("testParent", { taskQueue: queue, workflowId: `run-${input.runId}`, args: [input] }) as { out: TaskRunResult; events: TaskEvent[] };
  expect(validateTaskResult(r.out.result)).toEqual([]);
  return { ...r, types: r.events.map((e) => `${e.type}:${e.task.attempt}`), seen: seen.get(over.taskInstanceId) ?? [] };
};

it("retries a retryable class and returns the accepted attempt", async () => {
  const r = await runChild("fake", { taskInstanceId: "retry-infra" }, [{ fail: "infrastructure" }, {}]);
  expect(r.out.result).toMatchObject({ status: "succeeded", attempt: 2 });
  expect(r.types).toEqual(["task_started:1", "task_retrying:1", "task_started:2", "task_succeeded:2"]);
  expect(r.events[1].payload).toEqual({ failure: { class: "infrastructure", message: "scripted infrastructure" } });
});

it("does not retry a class outside the default set", async () => {
  const r = await runChild("fake", { taskInstanceId: "no-retry" }, [{ fail: "tool_failed" }, {}]);
  expect(r.out.result).toMatchObject({ status: "failed", attempt: 1, failure: { class: "tool_failed", retryable: false } });
  expect(r.types).toEqual(["task_started:1", "task_failed:1"]);
  expect(r.seen).toHaveLength(1);
  // The attempt's failure is an ApplicationFailure of its class in the child's history (contract §5).
  const h = await client.workflow.getHandle(r.seen[0].workflowId).fetchHistory();
  const failed = h.events!.find((e) => e.activityTaskFailedEventAttributes)!.activityTaskFailedEventAttributes!;
  expect(failed.failure!.applicationFailureInfo).toMatchObject({ type: "tool_failed", nonRetryable: true });
});

it("lets retryOn replace the default set", async () => {
  const a = await runChild("fake", { taskInstanceId: "on-tool", retry: { maxAttempts: 3, retryOn: ["tool_failed"] } }, [{ fail: "tool_failed" }, {}]);
  expect(a.out.result).toMatchObject({ status: "succeeded", attempt: 2 });
  expect(a.seen.map((s) => s.input.retryOn)).toEqual([["tool_failed"], ["tool_failed"]]);
  const b = await runChild("fake", { taskInstanceId: "on-tool-infra", retry: { maxAttempts: 3, retryOn: ["tool_failed"] } }, [{ fail: "infrastructure" }, {}]);
  expect(b.out.result).toMatchObject({ status: "failed", attempt: 1, failure: { class: "infrastructure", retryable: false } });
});

it.each([[2, 2], [5, 3]])("stops at maxAttempts %i (capped at 3)", async (maxAttempts, last) => {
  const r = await runChild("fake", { taskInstanceId: `cap-${maxAttempts}`, retry: { maxAttempts } }, [{ fail: "infrastructure" }, { fail: "infrastructure" }, { fail: "infrastructure" }, {}]);
  expect(r.out.result).toMatchObject({ status: "failed", attempt: last, failure: { class: "infrastructure" } });
  expect(r.seen).toHaveLength(last);
  expect(r.types.at(-1)).toBe(`task_failed:${last}`);
});

it("fails an attempt that runs past timeoutSec with timeout, and does not retry it", async () => {
  const r = await runChild("fake", { taskInstanceId: "slow", timeoutSec: 2 }, [{ sleep: 5000 }, {}]);
  expect(r.out.result).toMatchObject({ status: "failed", attempt: 1, failure: { class: "timeout", retryable: false }, usage: { costMicroUsd: null } });
  expect(r.types).toEqual(["task_started:1", "task_failed:1"]);
  expect(r.seen).toHaveLength(1); // the server does not run the activity again on its own
});

it("retries an attempt whose worker stopped heartbeating as infrastructure", async () => {
  // timeoutSec 10: heartbeat every 1 s, heartbeatTimeout 2 s.
  const r = await runChild("fake", { taskInstanceId: "lost", timeoutSec: 10 }, [{ hang: 4000 }, {}]);
  expect(r.out.result).toMatchObject({ status: "succeeded", attempt: 2 });
  expect(r.events[1]).toMatchObject({ type: "task_retrying", payload: { failure: { class: "infrastructure" } } });
  expect(r.seen).toHaveLength(2);
});

it("passes reservation − spent to each attempt and fails budget_exceeded when nothing is left", async () => {
  const a = await runChild("fake", { taskInstanceId: "budget", reservationMicroUsd: 100 }, [{ fail: "infrastructure", cost: 60 }, { fail: "infrastructure", cost: 40 }, {}]);
  expect(a.seen.map((s) => s.input.remainingMicroUsd)).toEqual([100, 40]);
  expect(a.out).toMatchObject({ spentMicroUsd: 100, result: { status: "failed", attempt: 2, failure: { class: "budget_exceeded", retryable: false } } });
  expect(a.types).toEqual(["task_started:1", "task_retrying:1", "task_started:2", "task_failed:2"]);
  // No result (worker lost): the attempt settles at the full remaining reservation.
  const b = await runChild("fake", { taskInstanceId: "budget-lost", reservationMicroUsd: 100, timeoutSec: 10 }, [{ hang: 4000 }, {}]);
  expect(b.out).toMatchObject({ spentMicroUsd: 100, result: { status: "failed", attempt: 1, failure: { class: "budget_exceeded" } } });
  // No budget: reported cost settles, nothing is capped.
  const c = await runChild("fake", { taskInstanceId: "no-budget" }, [{ fail: "infrastructure", cost: 5 }, { cost: 7 }]);
  expect(c.out).toMatchObject({ spentMicroUsd: 12, result: { status: "succeeded", attempt: 2 } });
  expect(c.seen.map((s) => s.input.remainingMicroUsd)).toEqual([null, null]);
});

it("names the child and each attempt by the contract's ids", async () => {
  const r = await runChild("fake", { runId: "run-7", taskInstanceId: "translate[en.x]", reworkRound: 2, itemKey: "en.x" }, [{ fail: "infrastructure" }, {}]);
  expect(r.seen.map((s) => s.workflowId)).toEqual(["run-run-7:translate[en.x]:r2", "run-run-7:translate[en.x]:r2"]);
  expect(r.seen.map((s) => s.activityId)).toEqual(["run-7/translate[en.x]/r2/a1", "run-7/translate[en.x]/r2/a2"]);
  expect(r.events.map((e) => e.task)).toEqual([1, 1, 2, 2].map((attempt) => ({ taskInstanceId: "translate[en.x]", reworkRound: 2, attempt })));
  expect(r.out.result).toMatchObject({ itemKey: "en.x", reworkRound: 2, attempt: 2 });
});

it("runs the mock runtime and returns its validated TaskResult with the committed output", async () => {
  const r = await runChild("real", { runId: "e3m", taskInstanceId: "write" });
  expect(r.out.result).toMatchObject({ status: "succeeded", attempt: 1, enforcement: "none", usage: { costMicroUsd: 0, model: "mock", effort: "low" } });
  expect(JSON.parse(store.read(r.out.result.outputs.doc as never).toString("utf8"))).toEqual({ a: 1 });
  expect(r.types).toEqual(["task_started:1", "artifact_committed:1", "task_succeeded:1"]);
  expect(r.events[1].payload).toEqual({ outputs: { doc: r.out.result.outputs.doc } });
});

it("runs a dotted runId (§3) end to end, mapping it to a marker-safe id only below the activity", async () => {
  expect(markerRunId("site.v1-2026")).toMatch(/^r[0-9a-f]{40}$/);
  expect(markerRunId("a.b")).not.toBe(markerRunId("a_b"));
  const m = await runChild("real", { runId: "site.v1-2026", taskInstanceId: "write" });
  expect(m.out.result).toMatchObject({ status: "succeeded", runId: "site.v1-2026" });
  // The confined command builds an attempt marker from the run id: a raw dotted runId would be refused there.
  const r = await runChild("real", { runId: "site.v1-2026", taskInstanceId: "ok" });
  expect(r.out).toMatchObject({ leftovers: [], result: { status: "succeeded", runId: "site.v1-2026", enforcement: "os" } });
  expect(worktrees()).toBe(1);
});

it("gives each taskInstanceId its own marker-safe attemptId", () => {
  // Attempts of one run share the claims and the process scan, so two taskInstanceIds must never share an attemptId.
  expect(attemptIdOf("a.b", 0, 1)).not.toBe(attemptIdOf("a_b", 0, 1));
  expect(attemptIdOf("translate[en]", 0, 1)).not.toBe(attemptIdOf("translate_en_", 0, 1));
  expect(attemptIdOf("translate[en]", 2, 3)).toMatch(/^t[0-9a-f]{40}-r2-a3$/);
  const long = attemptIdOf("x".repeat(200), 99, 3);
  expect(() => attemptMarker({ runId: markerRunId("site.v1-2026"), attemptId: long })).not.toThrow();
});

it("fails a TaskResult that does not match the contract as internal, without a retry", async () => {
  // The role's empty effort lands in usage.effort, which the schema refuses.
  const r = await runChild("real", { runId: "e3v", taskInstanceId: "blank" });
  expect(r.out.result).toMatchObject({ status: "failed", attempt: 1, failure: { class: "internal", retryable: false } });
  expect(r.out.result.failure!.message).toMatch(/TaskResult does not match the contract/);
  expect(r.types).toEqual(["task_started:1", "task_failed:1"]);
});

it("fails a task the definition does not have as invalid_definition before any attempt", async () => {
  const r = await runChild("real", { runId: "e3x", taskInstanceId: "ghost", reservationMicroUsd: 50 });
  expect(r.out).toMatchObject({ spentMicroUsd: 0, leftovers: [], result: { status: "failed", attempt: 1, failure: { class: "invalid_definition", retryable: false }, usage: { costMicroUsd: null } } });
  expect(r.types).toEqual(["task_failed:1"]);
});

it("keeps the class of an attempt failure that carries no TaskResult", async () => {
  // The workspace's repo is not in the run config: prepareWorkspaces refuses with config_unavailable.
  const r = await runChild("real", { runId: "e3n", taskInstanceId: "norepo" });
  expect(r.out).toMatchObject({ leftovers: [], result: { status: "failed", attempt: 1, failure: { class: "config_unavailable", retryable: false }, usage: { costMicroUsd: null } } });
  expect(r.out.result.failure!.message).toMatch(/repo nope is not in the run config/);
  expect(r.types).toEqual(["task_started:1", "task_failed:1"]);
});

it("tears the workspaces down after every failed attempt", async () => {
  const r = await runChild("real", { runId: "e3t", taskInstanceId: "bad-argv" });
  expect(r.out).toMatchObject({ leftovers: [], result: { status: "failed", attempt: 2, failure: { class: "invalid_definition" } } });
  expect(r.types).toEqual(["task_started:1", "task_retrying:1", "task_started:2", "task_failed:2"]);
  expect(worktrees()).toBe(1);
  expect(fs.readdirSync(path.join(root, "app"))).toEqual([]);
});

it("keeps a confined command alive past heartbeatTimeout by heartbeating, then tears its worktree down", async () => {
  // timeoutSec 10: heartbeat every 1 s, heartbeatTimeout 2 s; the command sleeps 3 s, and only with E3_MARK passed through.
  const r = await runChild("real", { runId: "e3h", taskInstanceId: "sleep" });
  expect(r.out).toMatchObject({ leftovers: [], result: { status: "succeeded", attempt: 1, enforcement: "os" } });
  expect(worktrees()).toBe(1);
});

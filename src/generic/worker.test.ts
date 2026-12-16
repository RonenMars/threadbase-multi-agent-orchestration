import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@temporalio/activity";
import { Client, WorkflowFailedError } from "@temporalio/client";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { MockActivityEnvironment, TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ArtifactStore } from "./artifacts/store";
import { validateProgressEvent } from "./contract/validate";
import { createLoadDefinitionActivities } from "./activities/load-definition";
import { createTaskExecutionActivities } from "./activities/task-execution";
import { createProjectRunWorker } from "./worker";
import { PROJECT_RUNS_QUEUE, projectRunStartOptions } from "./workflows/project-run";

const FIXTURES = join(__dirname, "contract/fixtures");
const LANDING = JSON.parse(readFileSync(join(FIXTURES, "landing-page.v1.json"), "utf8"));
const RUN_CONFIG = JSON.parse(readFileSync(join(FIXTURES, "run-config.example.json"), "utf8"));
const RUN = "site.v1-2026"; // §3 allows dots in a runId

let env: TestWorkflowEnvironment;
let dir = "";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "e2-worker-"));
  env = await TestWorkflowEnvironment.createTimeSkipping({
    server: { executable: { type: "existing-path", path: join(tmpdir(), "temporal-test-server-sdk-typescript-1.27.0") } },
  });
}, 120_000);
afterAll(async () => {
  await env?.teardown();
  rmSync(dir, { recursive: true, force: true });
}, 60_000);

/** E3's task-execution deps for mock-runtime tasks only: no tool.command runs, so the probe is never called. */
function taskExecution(mockFixtures?: string) {
  const sub = (n: string) => { const d = join(dir, "exec", n); mkdirSync(d, { recursive: true }); return d; };
  return {
    runsDir: dir, mockFixtures, recordDir: sub("records"), claimDir: sub("claims"), attemptRoot: sub("attempts"),
    read: [], hostEnv: {}, probe: async () => { throw new Error("no tool.command task in these tests"); },
  };
}
/** The run's own store, where loadRun and the task activities read and write: `<runsDir>/<runId>/artifacts`. */
const storeOf = (runId: string) => new ArtifactStore(join(dir, runId, "artifacts"));
const commitTo = (runId: string, doc: unknown, type: string) =>
  storeOf(runId).commitBytes(Buffer.from(JSON.stringify(doc)), { idempotencyKey: type, outputName: type, type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [] }).ref;
// A mock-runtime agent task writing one `note`, and a definition of such tasks.
const agent = (id: string, inputs: object, retry = { maxAttempts: 2 }) => ({
  id, kind: "agent", role: "writer", dependsOn: [], inputs, outputs: { note: { type: "note", required: true } }, requires: [], resources: [], workspaces: [],
  permissionProfile: "model", retry, timeoutSec: 60, maxExecutions: 1, maxOutputBytes: 1 << 20, budgetMicroUsd: 0,
});
const definitionOf = (tasks: object[]) => ({
  ...LANDING, id: "site", roles: { writer: { ...LANDING.roles.copywriter, runtime: "mock", budgetMicroUsd: 0 } },
  artifactTypes: { ...LANDING.artifactTypes, note: { schema: { type: "object", required: ["by"] }, mediaType: "application/json" } },
  tasks,
});
/** Writes the mock fixtures: task id → the note it returns, `{by: <task id>}`. */
function mockFixtures(name: string, tasks: string[]) {
  const mock = join(dir, name);
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, "fixtures.json"), JSON.stringify(Object.fromEntries(tasks.map((t) => [t, { note: `${t}.json` }]))));
  for (const t of tasks) writeFileSync(join(mock, `${t}.json`), JSON.stringify({ by: t }));
  return join(mock, "fixtures.json");
}
const startInput = (runId: string, definition: object) =>
  ({ contractVersion: "1.0", runId, definition: commitTo(runId, definition, "tb.definition/v1"), params: { slug: "site", ref: "main" }, runConfig: commitTo(runId, RUN_CONFIG, "tb.run-config/v1") });
/** A plain client never unlocks time skipping, so concurrent waits run in real time and no run timeout is skipped to. */
const realTime = () => new Client({ connection: env.connection });
async function eventsOf(h: { query: <R, A extends any[]>(q: string, ...a: A) => Promise<R> }) {
  const events: any[] = [];
  for (let after = 0; ;) {
    const page = await h.query<any, [number]>("progress", after);
    if (!page.events.length) return events;
    events.push(...page.events);
    after = page.nextSeq;
  }
}

it("serves projectRunWorkflow from workflows/index.ts on queue project-runs with the load activities", async () => {
  const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir, taskExecution: taskExecution() });
  expect(worker.options.taskQueue).toBe("project-runs");
  const err = await worker.runUntil(
    env.client.workflow.execute("projectRunWorkflow", { ...projectRunStartOptions("w1"), args: [{ contractVersion: "1.0", runId: "w1" }] }).catch((e) => e),
  );
  expect(err).toBeInstanceOf(WorkflowFailedError);
  expect(err.cause).toMatchObject({ type: "invalid_definition" }); // raised by the loadRun activity, so it is registered
}, 120_000);

it("runs a 2-task DAG end to end through the real taskRunWorkflow on the mock runtime", async () => {
  // draft → review, both mock-runtime agents; review binds draft's output.
  const definition = definitionOf([agent("draft", {}), agent("review", { draft: { from: "draft.note" } })]);
  const deps = taskExecution(mockFixtures("mock", ["draft", "review"]));
  const input = startInput(RUN, definition);

  const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir, taskExecution: deps });
  const { result, events, children } = await worker.runUntil(async () => {
    const h = await env.client.workflow.start("projectRunWorkflow", { ...projectRunStartOptions(RUN), args: [input] });
    const result = await h.result();
    const events = await eventsOf(h);
    const children = await Promise.all(["draft", "review"].map(async (t) => (await env.client.workflow.getHandle(`run-${RUN}:${t}:r0`).describe()).status.name));
    return { result, events, children };
  });

  expect(result).toMatchObject({ runId: RUN, status: "succeeded", tasks: { draft: "succeeded", review: "succeeded" }, leftovers: [] });
  expect(children).toEqual(["COMPLETED", "COMPLETED"]); // started by the contract child ID, dotted runId kept
  for (const e of events) expect(validateProgressEvent(e)).toEqual([]);
  const of = (t: string) => events.filter((e) => e.task?.taskInstanceId === t).map((e) => e.type);
  for (const t of ["draft", "review"]) expect(of(t)).toEqual(["task_ready", "task_started", "artifact_committed", "task_succeeded"]); // the last three from the real child
  const committed = events.filter((e) => e.type === "artifact_committed");
  expect(JSON.parse(storeOf(RUN).read(committed[1].payload.outputs.note).toString())).toEqual({ by: "review" });
  expect(events.at(-1)).toMatchObject({ type: "run_succeeded", payload: { leftovers: [], cleanup: "complete" } });
}, 120_000);

it("serves two concurrent runs on one worker, each from its own store", async () => {
  // Each run's refs exist only in its own <runsDir>/<runId>/artifacts: a shared store would miss one run's definition.
  const deps = taskExecution(mockFixtures("mock2", ["alpha", "beta"]));
  const runs = { "two-a": definitionOf([agent("alpha", {})]), "two-b": definitionOf([agent("beta", {})]) };
  const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir, taskExecution: deps });
  const results = await worker.runUntil(async () => {
    const client = realTime();
    const handles = await Promise.all(Object.entries(runs).map(([runId, def]) =>
      client.workflow.start("projectRunWorkflow", { ...projectRunStartOptions(runId), args: [startInput(runId, def)] })));
    const done = await Promise.all(handles.map((h) => h.result()));
    const out = []; // one closed-run query at a time: each replays the run's history
    for (const [n, h] of handles.entries()) out.push({ result: done[n], note: (await eventsOf(h)).find((e) => e.type === "artifact_committed")!.payload.outputs.note });
    return out;
  });
  expect(results.map((r: any) => r.result.status)).toEqual(["succeeded", "succeeded"]);
  // The output each run committed is in its own store only.
  for (const [n, [runId, task, other]] of [["two-a", "alpha", "two-b"], ["two-b", "beta", "two-a"]].entries()) {
    expect(JSON.parse(storeOf(runId).read(results[n].note).toString())).toEqual({ by: task });
    expect(() => storeOf(other).read(results[n].note)).toThrow();
  }
}, 120_000);

it("acknowledges a cancelled attempt with what it left behind, after the attempt ends", async () => {
  // The real task-execution activity: cancelled while its attempt runs, it reports CancelledFailure with its leftovers.
  const runId = "cancel-real";
  const definition = definitionOf([agent("solo", {})]);
  const acts = createTaskExecutionActivities(taskExecution(mockFixtures("mock3", ["solo"])));
  const input = startInput(runId, definition);
  // "solo" ends with a result; "ghost" is not in the definition, so its attempt throws: both acknowledge the cancel.
  for (const taskId of ["solo", "ghost"]) {
    const mae = new MockActivityEnvironment();
    const p = mae.run(acts.executeTaskAttempt, {
      runId, definitionRef: input.definition, runConfigRef: input.runConfig, taskId, taskInstanceId: taskId, reworkRound: 0, attempt: 1,
      inputs: {}, workspaceShas: {}, timeoutSec: 60, heartbeatSec: 6, remainingMicroUsd: null,
    });
    mae.cancel();
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(CancelledFailure);
    expect(err.details).toEqual([{ leftovers: [] }]);
  }
});

it("carries every cancelled child's leftovers, earlier attempts' included, in run_cancelled", async () => {
  // Real parent and child; the attempt activity stands in for one that is mid-attempt when the run is cancelled:
  // "a" failed its first attempt retryably leaving L0 and hangs in its second; "b" and "c" hang in their first, c leaving nothing.
  const runId = "cancel-mid";
  const left = (id: string) => ({ kind: "worktree" as const, id, path: `/w/${id}` });
  const deps = taskExecution();
  let hanging = 0;
  const worker = await Worker.create({
    connection: env.nativeConnection, taskQueue: PROJECT_RUNS_QUEUE, workflowsPath: join(__dirname, "workflows"),
    activities: {
      ...createLoadDefinitionActivities({ runsDir: dir }),
      loadTaskSpec: createTaskExecutionActivities(deps).loadTaskSpec,
      async executeTaskAttempt(i: { taskInstanceId: string; attempt: number }) {
        if (i.taskInstanceId === "a" && i.attempt === 1)
          throw ApplicationFailure.create({ type: "infrastructure", message: "lost", nonRetryable: true, details: [{ leftovers: [left("L0")] }] });
        const ctx = Context.current();
        const beat = setInterval(() => ctx.heartbeat(), 200);
        hanging++;
        await ctx.cancelled.catch(() => undefined);
        clearInterval(beat);
        throw new CancelledFailure("the attempt was cancelled", [{ leftovers: i.taskInstanceId === "c" ? [] : [left(`L-${i.taskInstanceId}`)] }]);
      },
    },
  });
  const { err, events, status, children } = await worker.runUntil(async () => {
    const h = await realTime().workflow.start("projectRunWorkflow", { ...projectRunStartOptions(runId), args: [startInput(runId, definitionOf([agent("a", {}), agent("b", {}), agent("c", {})]))] });
    while (hanging < 3) await new Promise((r) => setTimeout(r, 50));
    await h.cancel();
    const err = await h.result().catch((e) => e);
    const children = await Promise.all(["a", "b", "c"].map(async (t) => (await env.client.workflow.getHandle(`run-${runId}:${t}:r0`).describe()).status.name));
    return { err, events: await eventsOf(h), status: await h.query<any>("status"), children };
  });
  expect(err).toBeInstanceOf(WorkflowFailedError);
  expect(children).toEqual(["CANCELLED", "CANCELLED", "CANCELLED"]);
  for (const e of events) expect(validateProgressEvent(e)).toEqual([]);
  const ids = (l: { id: string }[]) => l.map((x) => x.id).sort();
  const closing = events.at(-1);
  expect(closing).toMatchObject({ type: "run_cancelled", payload: { cleanup: "incomplete" } });
  expect(ids(closing.payload.leftovers)).toEqual(["L-a", "L-b", "L0"]);
  expect(ids(status.leftovers)).toEqual(["L-a", "L-b", "L0"]);
  // Each child closed its cancelled attempt with task_failed (class cancelled) carrying what it left.
  const failedOf = (t: string) => events.find((e) => e.type === "task_failed" && e.task.taskInstanceId === t);
  expect(failedOf("a")).toMatchObject({ task: { attempt: 2 }, payload: { failure: { class: "cancelled" }, cleanup: "incomplete" } });
  expect(ids(failedOf("a").payload.leftovers)).toEqual(["L-a", "L0"]);
  expect(ids(failedOf("b").payload.leftovers)).toEqual(["L-b"]);
  expect(failedOf("c").payload).toMatchObject({ failure: { class: "cancelled" }, leftovers: [], cleanup: "complete" });
}, 120_000);

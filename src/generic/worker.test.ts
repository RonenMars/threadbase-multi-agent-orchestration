import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowFailedError } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ArtifactStore } from "./artifacts/store";
import { validateProgressEvent } from "./contract/validate";
import { createProjectRunWorker } from "./worker";
import { projectRunStartOptions } from "./workflows/project-run";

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
function taskExecution(runId: string, mockFixtures?: string) {
  const sub = (n: string) => { const d = join(dir, "exec", n); mkdirSync(d, { recursive: true }); return d; };
  return {
    store: new ArtifactStore(join(dir, runId, "artifacts")), mockFixtures, recordDir: sub("records"), claimDir: sub("claims"), attemptRoot: sub("attempts"),
    read: [], hostEnv: {}, probe: async () => { throw new Error("no tool.command task in these tests"); },
  };
}

it("serves projectRunWorkflow from workflows/index.ts on queue project-runs with the load activities", async () => {
  const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir, taskExecution: taskExecution("w1") });
  expect(worker.options.taskQueue).toBe("project-runs");
  const err = await worker.runUntil(
    env.client.workflow.execute("projectRunWorkflow", { ...projectRunStartOptions("w1"), args: [{ contractVersion: "1.0", runId: "w1" }] }).catch((e) => e),
  );
  expect(err).toBeInstanceOf(WorkflowFailedError);
  expect(err.cause).toMatchObject({ type: "invalid_definition" }); // raised by the loadRun activity, so it is registered
}, 120_000);

it("runs a 2-task DAG end to end through the real taskRunWorkflow on the mock runtime", async () => {
  // draft → review, both mock-runtime agents; review binds draft's output.
  const agent = (id: string, inputs: object) => ({
    id, kind: "agent", role: "writer", dependsOn: [], inputs, outputs: { note: { type: "note", required: true } }, requires: [], resources: [], workspaces: [],
    permissionProfile: "model", retry: { maxAttempts: 2 }, timeoutSec: 60, maxExecutions: 1, maxOutputBytes: 1 << 20, budgetMicroUsd: 0,
  });
  const definition = {
    ...LANDING, id: "site", roles: { writer: { ...LANDING.roles.copywriter, runtime: "mock", budgetMicroUsd: 0 } },
    artifactTypes: { ...LANDING.artifactTypes, note: { schema: { type: "object", required: ["by"] }, mediaType: "application/json" } },
    tasks: [agent("draft", {}), agent("review", { draft: { from: "draft.note" } })],
  };
  const mock = join(dir, "mock");
  mkdirSync(mock, { recursive: true });
  writeFileSync(join(mock, "fixtures.json"), JSON.stringify({ draft: { note: "draft.json" }, review: { note: "review.json" } }));
  writeFileSync(join(mock, "draft.json"), JSON.stringify({ by: "draft" }));
  writeFileSync(join(mock, "review.json"), JSON.stringify({ by: "review" }));
  const deps = taskExecution(RUN, join(mock, "fixtures.json"));
  const commit = (doc: unknown, type: string) =>
    deps.store.commitBytes(Buffer.from(JSON.stringify(doc)), { idempotencyKey: type, outputName: type, type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [] }).ref;
  const input = { contractVersion: "1.0", runId: RUN, definition: commit(definition, "tb.definition/v1"), params: { slug: "site", ref: "main" }, runConfig: commit(RUN_CONFIG, "tb.run-config/v1") };

  const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir, taskExecution: deps });
  const { result, events, children } = await worker.runUntil(async () => {
    const h = await env.client.workflow.start("projectRunWorkflow", { ...projectRunStartOptions(RUN), args: [input] });
    const result = await h.result();
    const events: any[] = [];
    for (let after = 0; ;) {
      const page = await h.query<any, [number]>("progress", after);
      if (!page.events.length) break;
      events.push(...page.events);
      after = page.nextSeq;
    }
    const children = await Promise.all(["draft", "review"].map(async (t) => (await env.client.workflow.getHandle(`run-${RUN}:${t}:r0`).describe()).status.name));
    return { result, events, children };
  });

  expect(result).toMatchObject({ runId: RUN, status: "succeeded", tasks: { draft: "succeeded", review: "succeeded" }, leftovers: [] });
  expect(children).toEqual(["COMPLETED", "COMPLETED"]); // started by the contract child ID, dotted runId kept
  for (const e of events) expect(validateProgressEvent(e)).toEqual([]);
  const of = (t: string) => events.filter((e) => e.task?.taskInstanceId === t).map((e) => e.type);
  for (const t of ["draft", "review"]) expect(of(t)).toEqual(["task_ready", "task_started", "artifact_committed", "task_succeeded"]); // the last three from the real child
  const committed = events.filter((e) => e.type === "artifact_committed");
  expect(JSON.parse(deps.store.read(committed[1].payload.outputs.note).toString())).toEqual({ by: "review" });
  expect(events.at(-1)).toMatchObject({ type: "run_succeeded", payload: { leftovers: [], cleanup: "complete" } });
}, 120_000);

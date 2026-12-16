import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowExecutionAlreadyStartedError, WorkflowFailedError, type WorkflowHandle } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "../artifacts/store";
import { validateProgressEvent, validateWorkflowDefinition } from "../contract/validate";
import { createLoadDefinitionActivities } from "../activities/load-definition";
import { GIT, GIT_ENV } from "../git/engine-git";
import { PROJECT_RUNS_QUEUE, projectRunStartOptions } from "./project-run";

const STUB_TS = "2001-02-03T04:05:06.000Z"; // the ts the stub child puts on its signals (test-support/workflows.ts)

const FIXTURES = join(__dirname, "../contract/fixtures");
const LANDING = JSON.parse(readFileSync(join(FIXTURES, "landing-page.v1.json"), "utf8"));
const TEST_SERVER = join(tmpdir(), "temporal-test-server-sdk-typescript-1.27.0");

// ---- stub child activity: commits real artifacts, records inputs and observed parallelism per run ----
type Behave = { unrun?: boolean; exit?: number; fail?: string; bytes?: number; cost?: number | null; content?: string; spent?: number; leftovers?: object[] };
const runs: Record<string, { startInput?: any; def: any; behave: Record<string, Behave>; inputs: any[]; inFlight: number; maxInFlight: number }> = {};
let DIR = "";
let RUN_CONFIG: any; // its factory repo is a fixture repo whose branch main is at MAIN
let MAIN = "";

async function stubTask(input: any): Promise<any> {
  const r = runs[input.runId];
  r.inputs.push(input);
  r.maxInFlight = Math.max(r.maxInFlight, ++r.inFlight);
  await new Promise((res) => setTimeout(res, 150));
  r.inFlight--;
  const b = r.behave[input.taskInstanceId] ?? r.behave[input.taskId] ?? {};
  const usage = { costMicroUsd: "cost" in b ? b.cost : 0 };
  // TaskRunResult: what all attempts spent (a null cost settles at the reservation, as the real child does) and their leftovers
  const out = (result: object) => ({ result, spentMicroUsd: b.spent ?? usage.costMicroUsd ?? input.reservationMicroUsd, leftovers: b.leftovers ?? [] });
  if (b.fail) return out({ status: "failed", failure: { class: b.fail, message: "stub" }, outputs: {}, usage });
  const store = new ArtifactStore(join(DIR, input.runId, "artifacts"));
  const spec = r.def.tasks.find((t: any) => t.id === input.taskId);
  const outputs: Record<string, unknown> = {};
  for (const [name, o] of Object.entries<any>(spec.outputs)) {
    const body = b.content ?? JSON.stringify({ by: input.taskInstanceId, name }).padEnd(b.bytes ?? 0, " ");
    outputs[name] = store.commitBytes(Buffer.from(body), {
      idempotencyKey: `${input.taskInstanceId}/${name}`, outputName: name, type: o.type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [],
    }).ref;
  }
  // A verify child's engine-run checks: one passing execution each, so the §8 gate passes (E5).
  const executions = (spec.checks ?? []).map((k: any) => ({ checkId: k.id, exitCode: b.exit ?? 0 }));
  return out({ status: "succeeded", outputs, ...(b.unrun ? {} : { executions }), usage });
}

// ---- definitions ----
const base = () => ({ ...LANDING, id: "e2-test", tasks: [] as any[] });
const copyTask = LANDING.tasks.find((t: any) => t.id === "copy");
function task(id: string, deps: string[], extra: Record<string, unknown> = {}) {
  const inputs = Object.fromEntries(deps.map((d) => [`in-${d}`, { from: `${d}.out` }]));
  return { ...copyTask, id, dependsOn: deps, inputs, outputs: { out: { type: "manifest", required: true } }, budgetMicroUsd: 0, ...extra };
}
function def(tasks: any[], limits: Record<string, number> = {}) {
  const d = { ...base(), tasks, limits: { ...LANDING.limits, ...limits } };
  expect(validateWorkflowDefinition(d)).toEqual([]);
  return d;
}

let env: TestWorkflowEnvironment;
let worker: Worker;
let running: Promise<void>;

async function start(runId: string, definition: any, o: { params?: any; limits?: any; behave?: Record<string, Behave> } = {}) {
  runs[runId] = { def: definition, behave: o.behave ?? {}, inputs: [], inFlight: 0, maxInFlight: 0 };
  const store = new ArtifactStore(join(DIR, runId, "artifacts"));
  const commit = (doc: unknown, type: string) =>
    store.commitBytes(Buffer.from(JSON.stringify(doc)), { idempotencyKey: type, outputName: type, type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [] }).ref;
  const input = {
    contractVersion: "1.0", runId, definition: commit(definition, "tb.definition/v1"), params: o.params ?? { slug: "x", ref: "main" },
    runConfig: commit(RUN_CONFIG, "tb.run-config/v1"), ...(o.limits ? { limits: o.limits } : {}),
  };
  runs[runId].startInput = input;
  return env.client.workflow.start("projectRunWorkflow", { ...projectRunStartOptions(runId), args: [input] });
}

async function failureOf(h: WorkflowHandle): Promise<any> {
  const e = await h.result().then(() => undefined, (x) => x);
  expect(e).toBeInstanceOf(WorkflowFailedError);
  return (e as WorkflowFailedError).cause;
}
const status = (h: WorkflowHandle) => h.query<any>("status");
const progress = (h: WorkflowHandle, afterSeq: number) => h.query<any, [number]>("progress", afterSeq);
const startedIds = (runId: string) => runs[runId].inputs.map((i) => i.taskInstanceId);

beforeAll(async () => {
  DIR = mkdtempSync(join(tmpdir(), "e2-runs-"));
  const repo = join(DIR, "factory");
  const git = (...a: string[]) => {
    const r = spawnSync(GIT, ["-C", repo, ...a], { env: GIT_ENV, encoding: "utf8" });
    if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  mkdirSync(repo);
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "a");
  MAIN = git("rev-parse", "HEAD");
  RUN_CONFIG = { ...JSON.parse(readFileSync(join(FIXTURES, "run-config.example.json"), "utf8")), repos: { factory: repo } };
  env = await TestWorkflowEnvironment.createTimeSkipping({ server: { executable: { type: "existing-path", path: TEST_SERVER } } });
  worker = await Worker.create({
    connection: env.nativeConnection, taskQueue: PROJECT_RUNS_QUEUE, workflowsPath: join(__dirname, "test-support/workflows.ts"),
    activities: { ...createLoadDefinitionActivities({ runsDir: DIR }), stubTask },
  });
  running = worker.run();
}, 120_000);

afterAll(async () => {
  worker?.shutdown();
  await running;
  await env?.teardown();
  rmSync(DIR, { recursive: true, force: true });
}, 60_000);

describe("projectRunWorkflow", () => {
  it("runs a diamond DAG in topological order and binds each dependency's output", async () => {
    const h = await start("diamond", def([task("a", []), task("b", ["a"]), task("c", ["a"]), task("d", ["b", "c"])]));
    expect((await h.result()).status).toBe("succeeded");
    const ids = startedIds("diamond");
    expect(ids[0]).toBe("a");
    expect(ids[3]).toBe("d");
    expect(ids.slice(1, 3).sort()).toEqual(["b", "c"]);
    const byId = Object.fromEntries(runs.diamond.inputs.map((i) => [i.taskInstanceId, i]));
    const st = await status(h);
    expect(Object.values(st.tasks).map((t: any) => t.state)).toEqual(["succeeded", "succeeded", "succeeded", "succeeded"]);
    expect(byId.d.inputs["in-b"].artifactId).toMatch(/^sha256:/);
    expect(byId.d.inputs["in-b"]).not.toEqual(byId.d.inputs["in-c"]);
    expect(byId.b.inputs["in-a"]).toEqual(byId.c.inputs["in-a"]);
    expect(byId.d).toMatchObject({ contractVersion: "1.0", runId: "diamond", taskId: "d", reworkRound: 0 });
    expect(JSON.stringify(byId.d).length).toBeLessThanOrEqual(4096);
    for (const i of runs.diamond.inputs) expect(i.workspaceShas).toEqual({ factory: MAIN }); // pinned once at run start
  });

  it("honours maxConcurrency: 1 runs one child at a time, 2 runs two", async () => {
    const tasks = [task("a", []), task("b", []), task("c", []), task("d", [])];
    const h1 = await start("conc-1", def(tasks), { limits: { maxConcurrency: 1 } });
    const h2 = await start("conc-2", def(tasks), { limits: { maxConcurrency: 2 } });
    await Promise.all([h1.result(), h2.result()]);
    expect(runs["conc-1"].maxInFlight).toBe(1);
    expect(runs["conc-2"].maxInFlight).toBe(2);
    expect(startedIds("conc-1")).toEqual(["a", "b", "c", "d"]);
  });

  it("fans the landing-page definition out over forEach and fans in in item order", async () => {
    const h = await start("landing", LANDING, {
      params: { slug: "acme", ref: "main" }, behave: { intake: { content: JSON.stringify(["de", "fr", "es"]) } },
    });
    expect((await h.result()).status).toBe("succeeded");
    const ids = startedIds("landing");
    expect(ids).toHaveLength(11);
    for (const k of ["0", "1", "2"]) expect(ids).toContain(`translate[${k}]`);
    const byId = Object.fromEntries(runs.landing.inputs.map((i) => [i.taskInstanceId, i]));
    const store = new ArtifactStore(join(DIR, "landing", "artifacts"));
    expect(["0", "1", "2"].map((k) => JSON.parse(store.read(byId[`translate[${k}]`].inputs.lang).toString()))).toEqual(["de", "fr", "es"]);
    expect(byId["translate[1]"].itemKey).toBe("1");
    expect([byId.copy.reservationMicroUsd, byId["translate[0]"].reservationMicroUsd, byId.intake.reservationMicroUsd]).toEqual([1000000, 500000, 0]); // role budgets
    expect(byId.intake.inputs.slug).toBeDefined();
    expect(JSON.parse(store.read(byId.intake.inputs.slug).toString())).toBe("acme");
    // fan-in: compose gets translate[*].locale ordered by item index
    const locales = byId.compose.inputs.locales.map((r: any) => JSON.parse(store.read(r).toString()).by);
    expect(locales).toEqual(["translate[0]", "translate[1]", "translate[2]"]);
    // item-wise: check-translation[k] binds translate[k] only, and starts after it
    expect(JSON.parse(store.read(byId["check-translation[2]"].inputs.locale).toString()).by).toBe("translate[2]");
    expect(ids.indexOf("check-translation[0]")).toBeGreaterThan(ids.indexOf("translate[0]"));
    expect(ids.indexOf("compose")).toBeGreaterThan(Math.max(...["0", "1", "2"].map((k) => ids.indexOf(`check-translation[${k}]`))));
    // progress pages stay within 4 KB; the seq cursor walks the whole log
    const seen: any[] = [];
    for (let after = 0, page: any; (page = await progress(h, after)).events.length; after = page.nextSeq) {
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(4096);
      seen.push(...page.events);
    }
    expect(seen.length).toBeGreaterThan((await progress(h, 0)).events.length);
    expect(seen.map((e) => e.seq)).toEqual(seen.map((_, i) => i + 1));
    expect(seen.at(-1).type).toBe("run_succeeded");
  });

  it("fails one item's chain without touching the other items; the fan-in is skipped", async () => {
    const h = await start("item-fail", LANDING, {
      params: { slug: "acme", ref: "main" }, behave: { intake: { content: JSON.stringify(["de", "fr", "es"]) }, "translate[1]": { fail: "agent_error" } },
    });
    expect(await failureOf(h)).toMatchObject({ type: "agent_error" });
    expect((await status(h)).tasks).toMatchObject({
      "translate[1]": { state: "failed" }, "check-translation[1]": { state: "skipped", failureClass: "dependency_failed" },
      "check-translation[0]": { state: "succeeded" }, "check-translation[2]": { state: "succeeded" },
      compose: { state: "skipped", failureClass: "dependency_failed" },
    });
  });

  it("refuses a forEach over its maxItems cap and skips its dependants", async () => {
    const h = await start("over-cap", LANDING, {
      params: { slug: "acme", ref: "main" }, behave: { intake: { content: JSON.stringify(["de", "fr", "es", "it", "nl"]) } },
    });
    expect(await failureOf(h)).toMatchObject({ type: "limit_exceeded" });
    const st = await status(h);
    expect(st.tasks.translate).toMatchObject({ state: "failed", failureClass: "limit_exceeded" });
    expect(st.tasks["check-translation"]).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(st.tasks.compose).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(startedIds("over-cap")).not.toContain("translate[0]");
  });

  it("skips dependants of a failed task, runs independent branches, fails with the task's class", async () => {
    const h = await start("fail", def([task("a", []), task("b", ["a"]), task("c", ["b"]), task("d", [])]), { behave: { a: { fail: "tool_failed" } } });
    expect(await failureOf(h)).toMatchObject({ type: "tool_failed" });
    const st = await status(h);
    expect(st.state).toBe("failed");
    expect(st.failure.class).toBe("tool_failed");
    expect(st.tasks.a).toMatchObject({ state: "failed", failureClass: "tool_failed" });
    expect(st.tasks.b).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(st.tasks.c).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(st.tasks.d).toMatchObject({ state: "succeeded" });
    expect(startedIds("fail").sort()).toEqual(["a", "d"]);
  });

  it("fails verification_failed, without rework, when a verify child has no record of its checks (§8 fail-closed)", async () => {
    const checkCopy = LANDING.tasks.find((t: any) => t.id === "check-copy");
    const v = { ...checkCopy, id: "v", dependsOn: ["a"], inputs: { x: { from: "a.out" } }, targets: ["a"], onFail: { rework: ["a"], maxRework: 2 } };
    const h = await start("unrun", def([task("a", []), v, { ...task("z", []), dependsOn: ["v"] }]), { behave: { v: { unrun: true } } });
    expect(await failureOf(h)).toMatchObject({ type: "verification_failed" });
    const events = (await progress(h, 0)).events;
    expect(events.filter((e: any) => e.type === "verdict_recorded").map((e: any) => e.payload.overall)).toEqual(["not_executed"]);
    expect(events.some((e: any) => e.type === "rework_started")).toBe(false);
    expect(startedIds("unrun")).toEqual(["a", "v"]);
    expect((await status(h)).tasks.z).toMatchObject({ state: "cancelled" });
  });

  it("fails rework_exhausted at maxReworkRoundsTotal before a verify task's own maxRework", async () => {
    const checkCopy = LANDING.tasks.find((t: any) => t.id === "check-copy");
    const v = { ...checkCopy, id: "v", dependsOn: ["a"], inputs: { x: { from: "a.out" } }, targets: ["a"], onFail: { rework: ["a"], maxRework: 2 } };
    const h = await start("rounds", def([task("a", []), v]), { limits: { maxReworkRoundsTotal: 1 }, behave: { v: { exit: 1 } } });
    expect(await failureOf(h)).toMatchObject({ type: "rework_exhausted" });
    expect(startedIds("rounds")).toEqual(["a", "v", "a", "v"]);
    expect(runs.rounds.inputs.map((i) => i.reworkRound)).toEqual([0, 0, 1, 1]);
  });

  it("treats inputs.from and forEach.items as dependencies even without dependsOn", async () => {
    const d = def([
      task("a", []), task("u", []),
      { ...task("b", []), inputs: { x: { from: "a.out" } } },
      { ...task("f", []), forEach: { items: "u.out", as: "item", maxItems: 2 } },
    ]);
    const h = await start("implicit", d, { behave: { a: { fail: "tool_failed" }, u: { fail: "tool_failed" } } });
    expect(await failureOf(h)).toMatchObject({ type: "tool_failed" });
    const st = await status(h);
    expect(st.tasks.b).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(st.tasks.f).toMatchObject({ state: "skipped", failureClass: "dependency_failed" });
    expect(startedIds("implicit").sort()).toEqual(["a", "u"]);
  });

  it("fails limit_exceeded rather than start a child whose input passes 4 KB", async () => {
    const items = Array.from({ length: 30 }, (_, i) => `i${i}`);
    const d = def([task("u", []), { ...task("f", ["u"]), forEach: { items: "u.out", as: "item", maxItems: 30 } }, task("g", ["f"])], { maxTaskInstances: 50, maxConcurrency: 10 });
    const h = await start("big-input", d, { behave: { u: { content: JSON.stringify(items) } } });
    expect(await failureOf(h)).toMatchObject({ type: "limit_exceeded" });
    const st = await status(h);
    expect(st.tasks["f[29]"]).toMatchObject({ state: "succeeded" });
    expect(st.tasks.g).toMatchObject({ state: "failed", failureClass: "limit_exceeded" }); // 30 fan-in refs > 4 KB
    expect(startedIds("big-input")).toHaveLength(31);
    expect(startedIds("big-input")).not.toContain("g");
  });

  it("keeps the last 200 progress events; seq never repeats across eviction", async () => {
    // 18 instances x (ready, started, 10 artifact_committed, succeeded) + more: over 200 events.
    // `hang` keeps the run open, so the pages are read from the live workflow, not by replaying a closed one.
    const items = Array.from({ length: 18 }, (_, i) => `i${i}`);
    const outputs = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`o${i}`, { type: "manifest", required: true }]));
    const chatty = { ...task("chatty", ["u"]), forEach: { items: "u.out", as: "item", maxItems: 18 }, outputs };
    const h = await start("evict", def([task("u", []), chatty, task("hang", [])], { maxTaskInstances: 20, maxConcurrency: 6 }), {
      behave: { u: { content: JSON.stringify(items) } },
    });
    const chattyDone = async () => {
      const t = (await status(h)).tasks;
      return items.every((_, k) => t[`chatty[${String(k).padStart(2, "0")}]`]?.state === "succeeded");
    };
    // page while the run goes: the cursor only moves forward, even while old events are evicted
    const live: number[] = [];
    let after = 0;
    for (let finished = false; ; ) {
      const page = await progress(h, after);
      live.push(...page.events.map((e: any) => e.seq));
      after = page.nextSeq;
      if (!page.events.length && finished) break;
      if (!page.events.length) finished = await chattyDone();
      else await new Promise((r) => setTimeout(r, 100));
    }
    expect(live.every((s, i) => i === 0 || s > live[i - 1])).toBe(true);
    // exactly the last 200 remain, contiguous, and an evicted cursor resumes at the oldest kept event
    const kept: any[] = [];
    for (let a = 0, page: any; (page = await progress(h, a)).events.length; a = page.nextSeq) kept.push(...page.events);
    const last = kept.at(-1).seq;
    expect(last).toBeGreaterThan(200);
    expect(live.at(-1)).toBe(last);
    expect(kept.map((e) => e.seq)).toEqual(Array.from({ length: 200 }, (_, i) => last - 199 + i));
    expect((await progress(h, 5)).events[0].seq).toBe(last - 199);
    for (const e of kept) expect(validateProgressEvent(e)).toEqual([]);
    await h.cancel();
    expect((await failureOf(h)).name).toBe("CancelledFailure");
  });

  it("rejects a second start of the same run id (REJECT_DUPLICATE)", async () => {
    const d = def([task("a", [])]);
    const h = await start("dup", d);
    await h.result();
    await expect(start("dup", d)).rejects.toBeInstanceOf(WorkflowExecutionAlreadyStartedError);
    expect(projectRunStartOptions("dup")).toMatchObject({ workflowId: "run-dup", taskQueue: "project-runs", workflowIdReusePolicy: "REJECT_DUPLICATE" });
  });

  it("answers status and progress queries with a seq cursor and contract-valid events", async () => {
    const h = await start("queries", def([task("a", []), task("b", ["a"])], { budgetMicroUsd: 1000 }));
    await h.result();
    const st = await status(h);
    expect(st).toMatchObject({ state: "succeeded", budget: { ceilingMicroUsd: 1000, settledMicroUsd: 0, outstandingMicroUsd: 0 } });
    const all = await progress(h, 0);
    for (const e of all.events) expect(validateProgressEvent(e)).toEqual([]);
    const types = all.events.map((e: any) => e.type);
    expect(types[0]).toBe("run_started");
    expect(types.at(-1)).toBe("run_succeeded");
    expect(types).toContain("task_started"); // from the child's taskEvent signal
    expect(all.events.find((e: any) => e.type === "task_started").ts).toBe(STUB_TS); // the child's ts, not the parent's
    expect(all.events.at(-1).payload).toEqual({ leftovers: [], cleanup: "complete" });
    expect(all.events.map((e: any) => e.seq)).toEqual(all.events.map((_: any, i: number) => i + 1));
    expect(all.events[2].eventId).toBe(`queries:${all.events[2].seq}`);
    const tail = await progress(h, all.events.at(-3).seq);
    expect(tail.events.map((e: any) => e.seq)).toEqual(all.events.slice(-2).map((e: any) => e.seq));
    expect(tail.nextSeq).toBe(all.events.at(-1).seq);
  });

  it("cancels: cancels running children, emits run_cancelling then run_cancelled, ends Canceled", async () => {
    const left = { kind: "process", id: "a-1", detail: "still running" };
    const h = await start("cancel", def([task("a", []), task("hang", ["a"]), task("z", ["hang"])]), { behave: { a: { leftovers: [left] } } });
    for (let i = 0; i < 100 && (await status(h)).tasks.hang?.state !== "running"; i++) await new Promise((r) => setTimeout(r, 100));
    expect((await status(h)).tasks.hang.state).toBe("running");
    await h.signal("taskEvent", { type: "run_succeeded", payload: {} }); // not a child event type: ignored
    await h.signal("taskEvent", { type: "artifact_committed", task: { taskInstanceId: "a", reworkRound: 0, attempt: 1 }, payload: { pad: "x".repeat(5000) } }); // over 4 KB: ignored
    await h.cancel();
    const cause = await failureOf(h);
    expect(cause.name).toBe("CancelledFailure");
    expect((await h.describe()).status.name).toBe("CANCELLED");
    expect((await env.client.workflow.getHandle("run-cancel:hang:r0").describe()).status.name).toBe("CANCELLED");
    const st = await status(h);
    expect(st.state).toBe("cancelled");
    expect(st.tasks).toMatchObject({ a: { state: "succeeded" }, hang: { state: "cancelled" }, z: { state: "cancelled" } });
    const events = (await progress(h, 0)).events;
    const types = events.map((e: any) => e.type);
    expect(types.slice(-2)).toEqual(["run_cancelling", "run_cancelled"]);
    expect(events.at(-1).payload).toEqual({ leftovers: [left], cleanup: "incomplete" }); // a finished child's leftovers survive the cancel
    expect(types.filter((t: string) => t === "run_succeeded" || t === "artifact_committed")).toEqual([]);
  });

  it("refuses a run whose workflow id is not run-<runId>", async () => {
    const h = await start("guard", def([task("a", [])]));
    await h.result();
    const again = await env.client.workflow.start("projectRunWorkflow", {
      ...projectRunStartOptions("guard"), workflowId: "not-the-run-id", args: [runs.guard.startInput],
    });
    expect(await failureOf(again)).toMatchObject({ type: "invalid_definition" });
  });

  it("refuses start-input limits that raise the definition's", async () => {
    const h = await start("raise", def([task("a", [])]), { limits: { maxConcurrency: 5 } });
    expect(await failureOf(h)).toMatchObject({ type: "invalid_definition" });
    expect(runs.raise.inputs).toHaveLength(0);
  });

  it("fails limit_exceeded when bound outputs exceed maxArtifactBytes, leaving the output unbound", async () => {
    const h = await start("bytes", def([task("a", []), task("b", ["a"]), task("c", ["b"])], { maxArtifactBytes: 100 }), {
      behave: { a: { bytes: 60 }, b: { bytes: 60 } },
    });
    expect(await failureOf(h)).toMatchObject({ type: "limit_exceeded" });
    const st = await status(h);
    expect(st.tasks).toMatchObject({
      a: { state: "succeeded" }, b: { state: "failed", failureClass: "limit_exceeded" }, c: { state: "skipped", failureClass: "dependency_failed" },
    });
  });

  it("fails limit_exceeded before a child start that would exceed maxTaskInstances", async () => {
    const h = await start("instances", def([task("a", []), task("b", ["a"]), task("c", ["b"])]), { limits: { maxTaskInstances: 2 } });
    expect(await failureOf(h)).toMatchObject({ type: "limit_exceeded" });
    expect(startedIds("instances")).toEqual(["a", "b"]);
    expect((await status(h)).tasks.c.state).toBe("cancelled");
  });

  it("settles what the child spent and carries its leftovers into status, the result and the closing event", async () => {
    const left = { kind: "worktree", id: "factory", path: "/tmp/kept", detail: "kept for inspection" };
    const d = def([task("a", [], { budgetMicroUsd: 600 }), task("b", ["a"])], { budgetMicroUsd: 1000 });
    const h = await start("spend", d, { behave: { a: { cost: 5, spent: 400, leftovers: [left] } } });
    expect((await h.result()).leftovers).toEqual([left]);
    const st = await status(h);
    expect(st.budget).toEqual({ ceilingMicroUsd: 1000, settledMicroUsd: 400, outstandingMicroUsd: 0 }); // spentMicroUsd, not the last attempt's cost
    expect(st.leftovers).toEqual([left]);
    const last = (await progress(h, 0)).events.at(-1);
    expect(last).toMatchObject({ type: "run_succeeded", payload: { leftovers: [left], cleanup: "incomplete" } });
    expect(validateProgressEvent(last)).toEqual([]);
    const f = await start("spend-fail", d, { behave: { a: { fail: "tool_failed", leftovers: [left] } } });
    expect(await failureOf(f)).toMatchObject({ type: "tool_failed" });
    expect((await progress(f, 0)).events.at(-1)).toMatchObject({ type: "run_failed", payload: { leftovers: [left], cleanup: "incomplete" } });
  });

  it("reserves budget per child, waits while reservations are outstanding, warns at 80%, fails budget_exceeded", async () => {
    const tasks = [task("a", [], { budgetMicroUsd: 600 }), task("b", [], { budgetMicroUsd: 600 }), task("d", ["a", "b"]), task("c", ["a", "b"], { budgetMicroUsd: 600 })];
    const h = await start("budget", def(tasks, { budgetMicroUsd: 1000 }), {
      behave: { a: { cost: 250 }, b: { cost: null } },
    });
    expect(await failureOf(h)).toMatchObject({ type: "budget_exceeded" });
    expect(runs.budget.maxInFlight).toBe(1); // b waited for a's reservation to settle
    const st = await status(h);
    expect(st.budget).toEqual({ ceilingMicroUsd: 1000, settledMicroUsd: 850, outstandingMicroUsd: 0 }); // null cost settles at 600
    expect(st.tasks.c.state).toBe("cancelled");
    const types = (await progress(h, 0)).events.map((e: any) => e.type);
    expect(types.filter((t: string) => t === "budget_warning")).toHaveLength(1);
    expect(runs.budget.inputs.map((i) => [i.taskId, i.reservationMicroUsd])).toEqual([["a", 600], ["b", 600], ["d", 0]]);
  });
});

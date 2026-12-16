// §8 verify end to end: the real worker (projectRunWorkflow → taskRunWorkflow → task-execution) on the cached
// time-skipping test server, each check run confined through tool.command. The target's output depends only on
// whether `_rework` carries the engine's instructions, so a verdict can fail first and pass on the first rework.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { WorkflowFailedError } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ArtifactStore } from "../artifacts/store";
import { validateProgressEvent } from "../contract/validate";
import { GIT, GIT_ENV } from "../git/engine-git";
import { PROBE_CHILD, runProbe } from "../permissions/probe";
import { fixture } from "../resources/test-support";
import { createProjectRunWorker } from "../worker";
import { projectRunStartOptions } from "../workflows/project-run";

const SERVER = path.join(os.tmpdir(), "temporal-test-server-sdk-typescript-1.27.0");
const FIXTURES = path.join(__dirname, "../contract/fixtures");
const LANDING = JSON.parse(fs.readFileSync(path.join(FIXTURES, "landing-page.v1.json"), "utf8"));
const f = fixture();
const runsDir = f.sub("runs");

const repo = f.sub("repo");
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

const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const canary = path.join(f.sub("outside"), "canary");
fs.writeFileSync(canary, "x");
// The probe stages in HOME, the attempt's own writable dir: a check's cwd is a read-only export.
const deps = {
  recordDir: f.records, claimDir: f.claims, attemptRoot: f.sub("attempts"), workspaceRoot: f.sub("root"),
  read: [NODE, PROBE_CHILD, f.records], hostEnv: { PATH: "/usr/bin:/bin" },
  probe: (p: any) => runProbe({ ...p, engineDir: f.records, claimDir: f.claims, stagingDir: p.env.HOME, engineSet: [], outsideWrite: path.join(f.tmp, "outside", "w"), outsideRead: canary, connect: [{ host: "127.0.0.1", port: 9 }] }),
};

const sh = (script: string) => ["/bin/sh", "-c", script];
const common = { requires: ["tool.command"], resources: [], retry: { maxAttempts: 1 }, timeoutSec: 60, maxExecutions: 2, maxOutputBytes: 1 << 20 };
/** The target: writes `note.json` in its rw worktree. */
const make = (script: string, extra: object = {}) => ({
  ...common, id: "make", kind: "tool", dependsOn: [], inputs: {}, outputs: { note: { type: "note", required: true } },
  workspaces: [{ id: "app", mode: "rw" }], permissionProfile: "tool", adapter: "tool.command",
  args: { argv: sh(script), cwd: { workspace: "app" }, env: ["PATH"], expectExit: [0], outputs: { note: "note.json" } }, ...extra,
});
/** The verify task: one mandatory check reading the target's note as data (TB_INPUT_NOTE), from a worktree no target wrote. */
const check = (maxRework: number, extra: object = {}) => ({
  ...common, id: "check", kind: "verify", dependsOn: ["make"], inputs: { note: { from: "make.note" } }, outputs: {},
  workspaces: [{ id: "chk", mode: "ro" }], permissionProfile: "check", targets: ["make"],
  checks: [{ id: "ok", description: "The note says yes.", mandatory: true, command: { argv: sh('grep -q yes "$TB_INPUT_NOTE"'), cwd: { workspace: "chk" }, env: ["PATH"], expectExit: [0] } }],
  onFail: { rework: ["make"], maxRework }, ...extra,
});
const definitionOf = (tasks: object[]) => ({
  ...LANDING, id: "verify-e2e", roles: {},
  artifactTypes: {
    note: { schema: { type: "object", required: ["ok"] }, mediaType: "application/json" },
    items: { schema: { type: "array" }, mediaType: "application/json" },
  },
  workspaces: { app: { repo: "app", ref: { param: "ref" }, mode: "rw" }, chk: { repo: "app", ref: { param: "ref" }, mode: "ro" } },
  permissionProfiles: {
    tool: { fs: { read: [], write: ["app"] }, network: "none", tools: [], commands: [], secrets: [], env: ["PATH"] },
    check: { fs: { read: ["chk"], write: [] }, network: "none", tools: [], commands: [], secrets: [], env: ["PATH"] },
  },
  limits: { maxConcurrency: 2, maxTaskInstances: 12, budgetMicroUsd: 0, timeoutSec: 600, maxReworkRoundsTotal: 3, maxArtifactBytes: 1 << 20 },
  tasks,
});
const YES = `echo '{"ok":"yes"}' > note.json`, NO = `echo '{"ok":"no"}' > note.json`;
/** Says yes only when `_rework` holds the engine's instructions. */
const AFTER_REWORK = `if [ -n "$TB_INPUT__REWORK" ] && grep -q 'did not pass' "$TB_INPUT__REWORK"; then ${YES}; else ${NO}; fi`;

const commitTo = (runId: string, doc: unknown, type: string) =>
  new ArtifactStore(path.join(runsDir, runId, "artifacts")).commitBytes(Buffer.from(JSON.stringify(doc)), { idempotencyKey: type, outputName: type, type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [] }).ref;
const RUN_CONFIG = { contractVersion: "1.1", modelTiers: {}, repos: { app: repo } };

let env: TestWorkflowEnvironment;
let worker: Awaited<ReturnType<typeof createProjectRunWorker>>, running: Promise<void>;
beforeAll(async () => {
  if (!fs.existsSync(SERVER)) throw new Error(`no cached test server at ${SERVER}; refusing to download one`);
  env = await TestWorkflowEnvironment.createTimeSkipping({ server: { executable: { type: "existing-path", path: SERVER } } });
  worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir, taskExecution: deps });
  running = worker.run();
}, 120_000);
afterAll(async () => {
  worker?.shutdown();
  await running?.catch(() => undefined);
  await env?.teardown();
  await f.end();
}, 60_000);

async function runOf(runId: string, tasks: object[]) {
  const input = { contractVersion: "1.0", runId, definition: commitTo(runId, definitionOf(tasks), "tb.definition/v1"), params: { slug: "site", ref: SHA }, runConfig: commitTo(runId, RUN_CONFIG, "tb.run-config/v1") };
  const h = await env.client.workflow.start("projectRunWorkflow", { ...projectRunStartOptions(runId), args: [input] });
  const outcome = await h.result().then((r) => r, (e) => e);
  const events: any[] = [];
  for (let after = 0; ;) {
    const page = await h.query<any, [number]>("progress", after);
    if (!page.events.length) break;
    events.push(...page.events);
    after = page.nextSeq;
  }
  for (const e of events) expect(validateProgressEvent(e)).toEqual([]);
  const store = new ArtifactStore(path.join(runsDir, runId, "artifacts"));
  const verdicts = events.filter((e) => e.type === "verdict_recorded");
  return {
    outcome, events, verdicts,
    verdict: (n: number) => JSON.parse(store.read(verdicts[n].payload.verdict).toString()),
    /** Rounds each instance started, in order: `task_started` comes from the child, so this is what really ran. */
    rounds: (id: string) => events.filter((e) => e.type === "task_started" && e.task.taskInstanceId === id).map((e) => e.task.reworkRound),
  };
}

it("passes: the engine runs each check, records a pass verdict and reworks nothing; an advisory failure does not gate", async () => {
  const c = check(2);
  const advisory = { id: "lint", description: "Advisory.", mandatory: false, command: { ...c.checks[0].command, argv: sh("exit 3") } };
  const r = await runOf("v-pass", [make(YES), { ...c, inputs: { ...c.inputs, slug: { param: "slug" } }, checks: [...c.checks, advisory] }]);
  expect(r.outcome).toMatchObject({ status: "succeeded", tasks: { make: "succeeded", check: "succeeded" } });
  expect(r.verdicts.map((e) => e.payload.overall)).toEqual(["pass"]);
  expect(r.verdict(0)).toMatchObject({
    target: { taskInstanceId: "make" }, overall: "pass",
    checks: [{ id: "ok", mandatory: true, status: "pass", executedBy: "engine" }, { id: "lint", mandatory: false, status: "fail", reason: "exited 3" }],
  });
  expect(r.verdict(0).checks.map((k: any) => k.executionId.replace(/^.*-(c\d)\.command$/, "$1"))).toEqual(["c0", "c1"]); // each check its own attempt dir
  expect(r.verdict(0).target.artifacts.map((a: any) => a.type)).toEqual(["note"]); // the target's input only, not the slug param
  expect(r.events.some((e) => e.type === "rework_started")).toBe(false);
}, 120_000);

it("fails a mandatory check, reworks the target with the instructions as _rework, then passes", async () => {
  const r = await runOf("v-rework", [make(AFTER_REWORK), check(2)]);
  expect(r.outcome).toMatchObject({ status: "succeeded", tasks: { make: "succeeded", check: "succeeded" } });
  expect(r.verdicts.map((e) => [e.task.reworkRound, e.payload.overall])).toEqual([[0, "fail"], [1, "pass"]]);
  expect(r.verdict(0).reworkInstructions).toBeDefined();
  const started = r.events.find((e) => e.type === "rework_started");
  expect(started).toMatchObject({ task: { taskInstanceId: "check", reworkRound: 0 }, payload: { rework: ["make"], instances: 2 } });
  expect(r.rounds("make")).toEqual([0, 1]);
  expect(r.rounds("check")).toEqual([0, 1]);
}, 120_000);

it("fails the run rework_exhausted when the verdict still fails at maxRework", async () => {
  const r = await runOf("v-exhaust", [make(NO), check(1)]);
  expect(r.outcome).toBeInstanceOf(WorkflowFailedError);
  expect(r.outcome.cause).toMatchObject({ type: "rework_exhausted" });
  expect(r.verdicts.map((e) => [e.task.reworkRound, e.payload.overall])).toEqual([[0, "fail"], [1, "fail"]]);
  expect(r.rounds("make")).toEqual([0, 1]);
  expect(r.events.at(-1)).toMatchObject({ type: "run_failed", payload: { failureClass: "rework_exhausted" } });
}, 120_000);

it("fails verification_failed, without rework, when a mandatory check is blocked", async () => {
  // runCommand refuses stdin (config_unavailable): the check never starts, so it is blocked, not failed.
  const c = check(2);
  const r = await runOf("v-blocked", [make(YES), { ...c, checks: [{ ...c.checks[0], command: { ...c.checks[0].command, stdin: "note" } }] }]);
  expect(r.outcome).toBeInstanceOf(WorkflowFailedError);
  expect(r.outcome.cause).toMatchObject({ type: "verification_failed" });
  expect(r.verdict(0)).toMatchObject({ overall: "blocked", checks: [{ id: "ok", status: "blocked", reason: expect.stringMatching(/^config_unavailable: /) }] });
  expect(r.events.some((e) => e.type === "rework_started")).toBe(false);
  expect(r.rounds("make")).toEqual([0]);
}, 120_000);

it("item-wise verify reworks only the failing item", async () => {
  // Item 1 ("b") says no until reworked; item 0 ("a") says yes at once.
  const list = { ...make(`echo '["a","b"]' > items.json`), id: "list", outputs: { items: { type: "items", required: true } }, args: { ...make("").args, argv: sh(`echo '["a","b"]' > items.json`), outputs: { items: "items.json" } } };
  const each = { forEach: { items: "list.items", as: "lang", maxItems: 4 } };
  const item = make(`if grep -q b "$TB_INPUT_LANG" && [ -z "$TB_INPUT__REWORK" ]; then ${NO}; else ${YES}; fi`, { ...each, dependsOn: ["list"] });
  const r = await runOf("v-item", [list, item, check(2, each)]);
  expect(r.outcome).toMatchObject({ status: "succeeded", tasks: { "make[0]": "succeeded", "make[1]": "succeeded", "check[0]": "succeeded", "check[1]": "succeeded" } });
  expect(r.rounds("make[0]")).toEqual([0]);
  expect(r.rounds("check[0]")).toEqual([0]);
  expect(r.rounds("make[1]")).toEqual([0, 1]);
  expect(r.rounds("check[1]")).toEqual([0, 1]);
  expect(r.verdict(r.verdicts.findIndex((e) => e.payload.overall === "fail"))).toMatchObject({ target: { taskInstanceId: "make[1]" } });
  expect(r.rounds("list")).toEqual([0]);
}, 120_000);

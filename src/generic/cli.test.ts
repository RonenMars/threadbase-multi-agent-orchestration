// E13: the `project-run` CLI (contract §3a), driven as a separate process through its bin, like a consumer would.
// The end-to-end case runs the CLI and the `project-run worker` entry, each its own process, against the cached
// time-skipping test server: a mock-runtime run to completion, a sandboxed tool.command run cancelled mid-attempt.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "./artifacts/store";
import { GIT, GIT_ENV } from "./git/engine-git";
import { PROBE_CHILD } from "./permissions/probe";
import { fixture } from "./resources/test-support";

const ROOT = path.join(__dirname, "../..");
const BIN = path.join(ROOT, "bin/project-run.js");
const SERVER = path.join(os.tmpdir(), "temporal-test-server-sdk-typescript-1.27.0");
const LANDING = JSON.parse(fs.readFileSync(path.join(__dirname, "contract/fixtures/landing-page.v1.json"), "utf8"));
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const f = fixture();
const runsDir = f.sub("runs");
const files = f.sub("files");
const write = (name: string, doc: unknown) => {
  const p = path.join(files, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, typeof doc === "string" ? doc : JSON.stringify(doc));
  return p;
};

// A git repo for the tool.command workspace.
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

const common = { dependsOn: [], inputs: {}, requires: [], resources: [], retry: { maxAttempts: 1 }, timeoutSec: 120, maxExecutions: 1, maxOutputBytes: 1 << 20 };
const definitionOf = (tasks: object[], extra: object = {}) => ({
  ...LANDING, id: "cli-e2e",
  roles: { writer: { ...LANDING.roles.copywriter, runtime: "mock", budgetMicroUsd: 0, systemPrompt: { file: "prompts/writer.md" } } },
  artifactTypes: { note: { schema: { type: "object", required: ["by"] }, mediaType: "application/json" } },
  workspaces: { app: { repo: "app", ref: { param: "ref" }, mode: "rw" } },
  permissionProfiles: {
    model: { fs: { read: [], write: [] }, network: "none", tools: [], commands: [], secrets: [], env: [] },
    tool: { fs: { read: [], write: ["app"] }, network: "none", tools: [], commands: [], secrets: [], env: ["PATH"] },
  },
  limits: { maxConcurrency: 2, maxTaskInstances: 4, budgetMicroUsd: 0, timeoutSec: 600, maxReworkRoundsTotal: 0, maxArtifactBytes: 1 << 20 },
  tasks, ...extra,
});
/** A mock-runtime agent writing one note. */
const draft = { ...common, id: "draft", kind: "agent", role: "writer", outputs: { note: { type: "note", required: true } }, workspaces: [], permissionProfile: "model", budgetMicroUsd: 0 };
/** A confined tool.command that sleeps, so its run is still open when it is cancelled. */
const sleeper = {
  ...common, id: "sleeper", kind: "tool", outputs: {}, workspaces: [{ id: "app", mode: "rw" }], permissionProfile: "tool", adapter: "tool.command",
  args: { argv: ["/bin/sleep", "60"], cwd: { workspace: "app" }, env: ["PATH"], expectExit: [0] },
};

const PROMPT = "You write one note.\n";
write("defs/prompts/writer.md", PROMPT);
const DEF = write("defs/draft.json", definitionOf([draft]));
const DEF_EDITED = write("defs/draft-edited.json", { ...definitionOf([draft]), version: "9.9.9" });
const SLEEP_DEF = write("defs/sleep.json", definitionOf([sleeper]));
const NO_PROMPT_DEF = write("nop/def.json", definitionOf([draft]));
const BAD_DEF = write("defs/bad.json", { ...definitionOf([draft]), tasks: [{ ...draft, id: "Draft" }] });
const V2_DEF = write("defs/v2.json", { ...definitionOf([draft]), contractVersion: "2.0" });
const PARAMS = write("params.json", { slug: "site", ref: SHA });
const BAD_PARAMS = write("bad-params.json", { slug: "Not A Slug", ref: SHA });
const RC = write("rc.json", { contractVersion: "1.0", modelTiers: { strong: "m" }, repos: { app: repo } });
const RC11 = write("rc11.json", { contractVersion: "1.1", modelTiers: { strong: "m" }, repos: { app: repo }, toolchains: { app: { node_modules: f.sub("toolchain") } } });
const RC11_MISSING = write("rc11m.json", { contractVersion: "1.1", modelTiers: { strong: "m" }, repos: { app: repo }, toolchains: { app: { node_modules: path.join(f.tmp, "no-such-toolchain") } } });
const RC10_TOOLCHAINS = write("rc10t.json", { contractVersion: "1.0", modelTiers: { strong: "m" }, repos: { app: repo }, toolchains: { app: { node_modules: "/x" } } });
// The mock fixture: draft returns {by: "draft"}.
write("mock/draft.json", { by: "draft" });
const MOCK = write("mock/fixtures.json", { draft: { note: "draft.json" } });
// The worker's operator config: mock fixtures, and the sandbox and probe wiring verify.e2e uses.
const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const canary = path.join(f.sub("outside"), "canary");
fs.writeFileSync(canary, "x");
const WORKER_CONFIG = write("worker.json", {
  mockFixtures: MOCK, recordDir: f.records, claimDir: f.claims, attemptRoot: f.sub("attempts"), workspaceRoot: f.sub("root"),
  read: [NODE, PROBE_CHILD, f.records], hostEnv: { PATH: "/usr/bin:/bin" },
  probe: { outsideWrite: path.join(f.tmp, "outside", "w"), outsideRead: canary, connect: [{ host: "127.0.0.1", port: 9 }], engineSet: [] },
});

const baseEnv = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? f.tmp, TMPDIR: os.tmpdir() };
let temporal: Record<string, string> = {};
/** Runs `project-run <args>` as its own process; `out` is its stdout parsed as JSON (the raw text when it is not JSON). */
function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: any; stderr: string }> {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { ...baseEnv, TB_RUNS_DIR: runsDir, ...temporal, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("close", (code) => {
      let out: any = stdout;
      try { out = JSON.parse(stdout); } catch { /* keep the text */ }
      resolve({ code, out, stderr });
    });
  });
}
const until = async <T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 90_000): Promise<T> => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v) || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 300));
  }
};
const storeOf = (runId: string) => new ArtifactStore(path.join(runsDir, runId, "artifacts"));

afterAll(() => f.undo.forEach((u) => u()));

describe("without Temporal", () => {
  it("contract-version prints the versions this engine accepts", async () => {
    const r = await cli(["contract-version"]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual({ ok: true, major: 1, accepts: { definition: ["1.0"], startInput: ["1.0"], runConfig: ["1.0", "1.1"] } });
  });

  it("validate accepts a definition whose prompt files exist, with a run config of either MINOR", async () => {
    const r = await cli(["validate", DEF]);
    expect(r.code).toBe(0);
    expect(r.out).toEqual({ ok: true, contractVersion: "1.0", id: "cli-e2e", version: LANDING.version, files: ["prompts/writer.md"] });
    for (const rc of [RC, RC11]) {
      const v = await cli(["validate", DEF, "--params", PARAMS, "--run-config", rc]);
      expect(v.code, v.stderr).toBe(0);
      expect(v.out.ok).toBe(true);
    }
  });

  it("validate refuses an invalid definition with its contract errors", async () => {
    const r = await cli(["validate", BAD_DEF]);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ ok: false, failureClass: "invalid_definition" });
    expect(r.out.errors.map((e: any) => e.path)).toContain("$.tasks[0].id");
    const v2 = await cli(["validate", V2_DEF]);
    expect(v2.code).toBe(1);
    expect(v2.out).toMatchObject({ ok: false, failureClass: "contract_version_unsupported" });
  });

  it("validate refuses a definition whose prompt file is missing", async () => {
    const r = await cli(["validate", NO_PROMPT_DEF]);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ ok: false, failureClass: "invalid_definition", errors: [{ path: "$.roles.writer.systemPrompt.file" }] });
  });

  it("start refuses a 1.0 run config that carries toolchains, and writes nothing", async () => {
    const r = await cli(["start", DEF, "--params", PARAMS, "--run-config", RC10_TOOLCHAINS, "--run-id", "tc10"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ ok: false, failureClass: "config_unavailable" });
    expect(r.out.errors.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(runsDir, "tc10"))).toBe(false);
  });

  it("start refuses params outside paramsSchema, and writes nothing", async () => {
    const r = await cli(["start", DEF, "--params", BAD_PARAMS, "--run-config", RC, "--run-id", "badp"]);
    expect(r.code).toBe(1);
    expect(r.out).toMatchObject({ ok: false, failureClass: "invalid_definition" });
    expect(fs.existsSync(path.join(runsDir, "badp"))).toBe(false);
  });

  it("start refuses a run id outside the §3 rule before touching the runs dir", async () => {
    for (const id of ["../escape", "-lead", "a:b", "x".repeat(65)]) {
      const r = await cli(["start", DEF, "--params", PARAMS, "--run-config", RC, "--run-id", id]);
      expect(r.code, id).toBe(1);
      expect(r.out).toMatchObject({ ok: false, failureClass: "invalid_definition" });
    }
    expect(fs.readdirSync(runsDir)).toEqual([]);
    expect(fs.existsSync(path.join(runsDir, "..", "escape"))).toBe(false);
  });

  it("a start retried after a failure commits what it is given now, not what the failed start committed", async () => {
    const down = { TEMPORAL_ADDRESS: "127.0.0.1:1" };
    for (const def of [DEF, DEF_EDITED]) {
      const r = await cli(["start", def, "--params", PARAMS, "--run-config", RC, "--run-id", "retry"], down);
      expect(r.code).toBe(1);
      expect(r.out.ok).toBe(false);
    }
    const defs = storeOf("retry").list().filter((e) => e.ref.type === "tb.definition/v1");
    expect(defs.map((e) => JSON.parse(storeOf("retry").read(e.ref).toString()).version).sort()).toEqual([LANDING.version, "9.9.9"].sort());
  }, 60_000);

  it("result prints a written run manifest, and exits by its status", async () => {
    for (const [runId, status, code] of [["m-ok", "succeeded", 0], ["m-bad", "failed", 1]] as const) {
      const manifest = { contractVersion: "1.0", runId, status };
      fs.mkdirSync(path.join(runsDir, runId), { recursive: true });
      fs.writeFileSync(path.join(runsDir, runId, "manifest.json"), JSON.stringify(manifest));
      const r = await cli(["result", runId], { TEMPORAL_ADDRESS: "127.0.0.1:1" });
      expect(r.code, runId).toBe(code);
      expect(r.out).toEqual({ ok: code === 0, runId, manifest });
      fs.rmSync(path.join(runsDir, runId), { recursive: true });
    }
  });

  it("an unknown command or a missing argument is a usage error", async () => {
    for (const args of [[], ["launch"], ["validate"], ["start", DEF], ["status"], ["start", DEF, "--params"], ["validate", DEF, "--bogus", "x"]]) {
      const r = await cli(args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.out).toMatchObject({ ok: false, error: expect.stringMatching(/usage/) });
    }
  });

  it("the worker config maps 1:1 onto the task-execution deps; what it leaves out stays unset", async () => {
    const { taskExecutionFromConfig } = await import("./worker") as any;
    expect(taskExecutionFromConfig({})).toEqual({ read: [], hostEnv: {} });
    const d = taskExecutionFromConfig({ mockFixtures: "/m.json", recordDir: "/r", claimDir: "/c", attemptRoot: "/a", workspaceRoot: "/w", read: ["/n"], hostEnv: { PATH: "/bin" }, secrets: ["s"] });
    expect(d).toEqual({ mockFixtures: "/m.json", recordDir: "/r", claimDir: "/c", attemptRoot: "/a", workspaceRoot: "/w", read: ["/n"], hostEnv: { PATH: "/bin" }, secrets: ["s"] });
    expect(d.probe).toBeUndefined();
    expect(typeof taskExecutionFromConfig({ recordDir: "/r", claimDir: "/c", probe: { outsideWrite: "/o/w", outsideRead: "/o/r", connect: [{ host: "127.0.0.1", port: 9 }] } }).probe).toBe("function");
    expect(() => taskExecutionFromConfig({ recrdDir: "/r" })).toThrow(/recrdDir/);
  });
});

describe("against the time-skipping test server", () => {
  let env: TestWorkflowEnvironment;
  let worker: ChildProcess | undefined;
  let workerLog = "";
  beforeAll(async () => {
    env = await TestWorkflowEnvironment.createTimeSkipping({ server: { executable: { type: "existing-path", path: SERVER } } });
    temporal = { TEMPORAL_ADDRESS: env.address };
  }, 120_000);
  afterAll(async () => {
    if (worker && worker.exitCode === null) {
      const gone = new Promise((r) => worker!.once("exit", r));
      worker.kill("SIGTERM");
      await Promise.race([gone, new Promise((r) => setTimeout(r, 20_000))]);
      if (worker.exitCode === null) worker.kill("SIGKILL");
    }
    await env?.teardown();
  }, 60_000);

  it("start → result (open) → worker → status → result, and cancel of a run mid-attempt", async () => {
    // start commits the definition, the run config and the prompt file to the run's store, then starts run-<runId>.
    const a = await cli(["start", DEF, "--params", PARAMS, "--run-config", RC, "--run-id", "cli.a"]);
    expect(a.code, a.stderr).toBe(0);
    expect(a.out).toMatchObject({ ok: true, runId: "cli.a", workflowId: "run-cli.a" });
    const entries = storeOf("cli.a").list();
    const byType = (t: string) => entries.filter((e) => e.ref.type === t);
    expect(byType("tb.definition/v1").map((e) => e.ref)).toEqual([a.out.definition]);
    expect(byType("tb.run-config/v1").map((e) => e.ref)).toEqual([a.out.runConfig]);
    expect(a.out.files["prompts/writer.md"]).toMatchObject({ type: "tb.payload/v1", mediaType: "text/plain" });
    expect(storeOf("cli.a").read(a.out.files["prompts/writer.md"]).toString()).toBe(PROMPT);
    // The stored definition carries the prompt by ref, so no task reads a path outside the store.
    const stored = JSON.parse(storeOf("cli.a").read(a.out.definition).toString());
    expect(stored.roles.writer.systemPrompt).toEqual(a.out.files["prompts/writer.md"]);
    expect(JSON.parse(storeOf("cli.a").read(a.out.runConfig).toString())).toEqual(JSON.parse(fs.readFileSync(RC, "utf8")));
    for (const e of entries) expect(e.ref.producedBy).toBeUndefined(); // §7: absent on what start commits

    // A second start on the same run id is refused (REJECT_DUPLICATE).
    const dup = await cli(["start", DEF, "--params", PARAMS, "--run-config", RC, "--run-id", "cli.a"]);
    expect(dup.code).toBe(1);
    expect(dup.out.ok).toBe(false);

    // No worker yet: the run is open, so result is a clear non-success.
    const open = await cli(["result", "cli.a"]);
    expect(open.code).toBe(1);
    expect(open.out).toEqual({ ok: false, runId: "cli.a", state: "open", temporalStatus: "RUNNING" });
    // §13: the server timeout is the run's timeoutSec + 360.
    const timeoutOf = async (id: string) => Number((await env.client.workflow.getHandle(id).describe()).raw.executionConfig?.workflowExecutionTimeout?.seconds);
    expect(await timeoutOf("run-cli.a")).toBe(600 + 360);

    // §13: with no worker polling, the server timeout closes a run; result says so and exits non-zero. The time-skipping
    // server does not skip time past a pending workflow task, so this run gets a 2 s timeout on a queue nobody polls.
    await env.client.workflow.start("projectRunWorkflow", { workflowId: "run-cli.t", taskQueue: "nobody-polls", workflowExecutionTimeout: "2s", args: [{}] });
    const timedOut = await until(() => cli(["result", "cli.t"]), (r) => r.out?.state !== "open", 30_000);
    expect(timedOut.code).toBe(1);
    expect(timedOut.out).toEqual({
      ok: false, runId: "cli.t", status: "failed", temporalStatus: "TIMED_OUT", manifest: null, cleanup: "not_done",
      failure: { class: "timeout", message: "closed by the server timeout; cleanup not done" },
    });

    // The worker entry, its own process, from operator config only.
    worker = spawn(process.execPath, [BIN, "worker", "--config", WORKER_CONFIG], {
      env: { ...baseEnv, TB_RUNS_DIR: runsDir, ...temporal }, stdio: ["ignore", "pipe", "pipe"],
    });
    worker.stdout!.on("data", (d) => (workerLog += d));
    worker.stderr!.on("data", (d) => (workerLog += d));

    const done = await until(() => cli(["result", "cli.a"]), (r) => r.out?.state !== "open");
    expect(done.code, workerLog.slice(-3000)).toBe(0);
    expect(done.out).toMatchObject({ ok: true, runId: "cli.a", status: "succeeded", manifest: null, result: { status: "succeeded", tasks: { draft: "succeeded" } } });
    const st = await cli(["status", "cli.a"]);
    expect(st.code).toBe(0);
    expect(st.out).toMatchObject({ ok: true, runId: "cli.a", temporalStatus: "COMPLETED", status: { runId: "cli.a", state: "succeeded", tasks: { draft: { state: "succeeded" } } } });

    // A generated run id follows the §3 rule; the run is cancelled while its confined command runs.
    const b = await cli(["start", SLEEP_DEF, "--params", PARAMS, "--run-config", RC11]);
    expect(b.code, b.stderr).toBe(0);
    const runB = b.out.runId;
    expect(runB).toMatch(RUN_ID);
    const running = await until(() => cli(["status", runB]), (r) => r.out?.status?.tasks?.sleeper?.state === "running");
    expect(running.out.status.tasks.sleeper.state, workerLog.slice(-3000)).toBe("running");
    const c = await cli(["cancel", runB]);
    expect(c.code).toBe(0);
    expect(c.out).toEqual({ ok: true, runId: runB, workflowId: `run-${runB}`, cancelRequested: true });
    const cancelled = await until(() => cli(["result", runB]), (r) => r.out?.state !== "open");
    expect(cancelled.code).toBe(1);
    expect(cancelled.out).toMatchObject({ ok: false, runId: runB, status: "cancelled", temporalStatus: "CANCELLED" });

    // A failed run: result carries the failure class the workflow failed with.
    // A second generated run id is a new one.
    const failed = await cli(["start", SLEEP_DEF, "--params", PARAMS, "--run-config", RC11_MISSING]);
    expect(failed.code, failed.stderr).toBe(0);
    const runF = failed.out.runId;
    expect(runF).toMatch(RUN_ID);
    expect(runF).not.toBe(runB);
    const fr = await until(() => cli(["result", runF]), (r) => r.out?.state !== "open");
    expect(fr.code).toBe(1);
    expect(fr.out).toMatchObject({ ok: false, runId: runF, status: "failed", temporalStatus: "FAILED", failure: { class: "config_unavailable" } });

    // Unknown runs are failures.
    for (const cmd of ["status", "result", "cancel"]) {
      const r = await cli([cmd, "no-such-run"]);
      expect(r.code, cmd).toBe(1);
      expect(r.out.ok).toBe(false);
    }
  }, 240_000);
});

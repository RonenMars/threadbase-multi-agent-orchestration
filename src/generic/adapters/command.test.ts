import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { ArtifactStore } from "../artifacts/store";
import { validateTaskResult } from "../contract/validate";
import { PROBE_CHILD, runProbe } from "../permissions/probe";
import { recordPath } from "../resources/process-tree";
import { fixture } from "../resources/test-support";
import { runCommand, type CommandArgs, type CommandRun } from "./command";
import { ctx, input } from "./test-support";

const f = fixture();
afterAll(() => f.end());
const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const store = new ArtifactStore(f.sub("store"));
const canary = path.join(f.sub("outside"), "canary");
fs.writeFileSync(canary, "x");
const JSON_OUT = { type: "doc", mediaType: "application/json", required: true };

let launched: CommandRun["ids"] | undefined;
const run = async (args: Partial<CommandArgs>, over: Parameters<typeof ctx>[1] = {}, more: Partial<CommandRun> = {}) => {
  const a = f.attempt();
  launched = a.ids;
  const { result } = await runCommand(ctx(store, { taskInstanceId: "build", ...over }), {
    args: { argv: ["/usr/bin/true"], cwd: { workspace: "site" }, env: ["PATH"], ...args } as CommandArgs,
    worktree: f.work, read: [NODE, PROBE_CHILD, f.records], write: [f.work], profileEnv: ["PATH", "KEPT"],
    hostEnv: { PATH: "/usr/bin:/bin", KEPT: "k", NOT_LISTED: "n", DROPPED: "d" },
    ids: a.ids, recordDir: f.records, claimDir: f.claims, attemptDir: path.join(f.tmp, `in-${a.ids.attemptId}`), timeoutMs: 20_000,
    probe: (p) => runProbe({ ...p, engineDir: f.records, claimDir: f.claims, stagingDir: f.work, engineSet: [], outsideWrite: path.join(f.tmp, "outside", "w"), outsideRead: canary, connect: [{ host: "127.0.0.1", port: 9 }] }),
    ...more,
  });
  expect(validateTaskResult(result)).toEqual([]);
  return result;
};
const log = (r: Awaited<ReturnType<typeof run>>, i = 0) => store.read(r.executions[0].evidence[i]).toString("utf8");
const notLaunched = () => expect(fs.existsSync(recordPath(f.records, launched!))).toBe(false);

it("runs the argv confined after a passed probe, with only allowlisted env, HOME and TB_INPUT_*, and logs stdout and stderr", async () => {
  const r = await run({ argv: ["/usr/bin/env"], env: ["PATH", "KEPT", "DROPPED"] }, { inputs: { "brief-text": input(store, "brief", "{}") } });
  expect(r).toMatchObject({ status: "succeeded", enforcement: "os", parts: [{ kind: "external-command", enforcement: "os", probe: { passed: true } }] });
  expect(r.executions[0]).toMatchObject({ adapter: "tool.command", exitCode: 0 });
  expect(r.executions[0].evidence.map((e) => e.type)).toEqual(["tb.execution-log/v1", "tb.execution-log/v1"]);
  const names = log(r).trim().split("\n").map((l) => l.split("=")[0]).sort();
  expect(names).toEqual(["HOME", "KEPT", "PATH", "TB_INPUT_BRIEF_TEXT"]);
  expect(fs.existsSync(path.join(f.tmp, `in-${launched!.attemptId}`))).toBe(false);
});

it.each([["a shell string", "echo hi"], ["a command line in one element", ["echo hi"]], ["an empty argv", []]])("refuses %s before anything starts", async (_, argv) => {
  const r = await run({ argv: argv as string[] });
  expect(r.failure).toMatchObject({ class: "invalid_definition" });
  notLaunched();
});

it.each([
  ["an output above the worktree", { outputs: { out: "../escape.json" } }],
  ["an absolute output", { outputs: { out: "/tmp/escape.json" } }],
  ["a cwd above the worktree", { cwd: { workspace: "site", path: "../.." } }],
])("refuses %s before anything starts", async (_, args) => {
  const r = await run(args, { outputs: { out: JSON_OUT } });
  expect(r.failure).toMatchObject({ class: "invalid_definition" });
  notLaunched();
});

it("refuses a cwd that resolves outside the worktree through a symlink", async () => {
  fs.symlinkSync(f.tmp, path.join(f.work, "up"));
  const r = await run({ cwd: { workspace: "site", path: "up" } });
  expect(r.failure).toMatchObject({ class: "permission_denied" });
  notLaunched();
});

it.each([["a directory", "mkdir d1", "d1"], ["a symlink", "ln -s /etc/hosts l1", "l1"]])("refuses an output that is %s", async (_, sh, out) => {
  const r = await run({ argv: ["/bin/sh", "-c", sh], outputs: { out } }, { outputs: { out: JSON_OUT } });
  expect(r.failure).toMatchObject({ class: "output_invalid" });
});

it("writes inputs to files the command reads and cannot write, a fan-in as one JSON array in order, and commits the output file", async () => {
  const pages = [input(store, "p1", '{"p":1}'), input(store, "p2", '{"p":2}')];
  const sh = 'cat "$TB_INPUT_PAGES" > out.json; : > "$TB_INPUT_BRIEF" && echo WROTE; touch "${TB_INPUT_BRIEF%/*}/new" && echo MADE; cat "$TB_INPUT_BRIEF"';
  const r = await run({ argv: ["/bin/sh", "-c", sh], outputs: { out: "out.json" } }, { inputs: { pages, brief: input(store, "b", '"keep"') }, outputs: { out: JSON_OUT } });
  expect(r.status).toBe("succeeded");
  expect(JSON.parse(store.read(r.outputs.out).toString("utf8"))).toEqual([{ p: 1 }, { p: 2 }]);
  expect(log(r).trim()).toBe('"keep"');
  expect(log(r, 1)).toMatch(/Operation not permitted/);
});

it("fails a fan-in above maxArtifactBytes limit_exceeded before anything starts", async () => {
  const r = await run({}, { inputs: { pages: [input(store, "p1", '{"p":1}'), input(store, "p2", '{"p":2}')] }, maxArtifactBytes: 10 });
  expect(r.failure).toMatchObject({ class: "limit_exceeded" });
  notLaunched();
});

it("maps the exit code through expectExit and caps the logs at maxOutputBytes", async () => {
  const failed = await run({ argv: ["/usr/bin/false"] });
  expect(failed).toMatchObject({ status: "failed", failure: { class: "tool_failed", retryable: false }, executions: [{ exitCode: 1 }] });
  expect((await run({ argv: ["/usr/bin/false"], expectExit: [1] })).status).toBe("succeeded");
  const capped = await run({ argv: ["/bin/sh", "-c", "yes | head -c 1000"] }, { maxOutputBytes: 64 });
  expect(capped.executions[0].evidence[0].bytes).toBe(64);
});

it("fails permission_unenforceable without launching when the probe fails", async () => {
  const r = await run({}, {}, { probe: async () => ({ passed: false, checks: [{ id: "write-outside", passed: false, detail: "allowed" }] }) });
  expect(r).toMatchObject({ enforcement: "none", failure: { class: "permission_unenforceable" }, parts: [{ kind: "external-command", enforcement: "none", probe: { passed: false } }] });
  notLaunched();
});

it("stops a command that runs past its timeout and fails it timeout", async () => {
  const r = await run({ argv: ["/bin/sleep", "30"] }, {}, { timeoutMs: 300 });
  expect(r).toMatchObject({ failure: { class: "timeout" }, executions: [{ exitCode: null }] });
});

it("refuses stdin, which the launcher cannot feed yet", async () => {
  const r = await run({ stdin: "brief" });
  expect(r.failure).toMatchObject({ class: "config_unavailable" });
  notLaunched();
});

it("leaves an attempt directory it did not create alone", async () => {
  const dir = path.join(f.tmp, "taken");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "keep"), "x");
  await expect(run({}, {}, { attemptDir: dir })).rejects.toMatchObject({ code: "EEXIST" });
  expect(fs.existsSync(path.join(dir, "keep"))).toBe(true);
});

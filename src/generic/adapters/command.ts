// The `tool.command` adapter (contract §4 L54-55, §6 L76, §10 L105-125): an argv, never a shell string, run confined
// under a profile generated for the attempt, after the probe passed with that same profile, env and cwd. Inputs reach
// the command only as TB_INPUT_<NAME> files in a per-attempt directory it can read and not write.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ArtifactRef } from "../artifacts/store";
import { generateProfile } from "../permissions/profile";
import { attemptMarker, cleanupTree, launchConfined, type AttemptIds, type CleanupResult } from "../resources/process-tree";
import { AdapterFailure, commitMeta, inputBytes, result, type AttemptContext, type Execution, type Part, type Probe, type TaskResult } from "./attempt";

export interface CommandArgs { argv: string[]; cwd: { workspace: string; path?: string }; env?: string[]; stdin?: string; outputs?: Record<string, string>; expectExit?: number[] }
export interface CommandRun {
  args: CommandArgs;
  /** The directory of args.cwd.workspace. */
  worktree: string;
  /** Readable by the tree: the profile's fs.read and the toolchain paths. */
  read: string[];
  /** Writable by the tree: the profile's fs.write. */
  write: string[];
  /** The permission profile's env[]; an args.env name outside it is dropped. */
  profileEnv: string[];
  /** Where the allowlisted values come from. */
  hostEnv: Record<string, string | undefined>;
  ids: AttemptIds; recordDir: string; claimDir: string;
  /** Created here, outside every workspace: the profile, the input files and HOME. Removed at the end. */
  attemptDir: string;
  timeoutMs: number;
  /** Probe (a)-(d) (permissions/probe.ts runProbe) under exactly this profile, env and cwd, before the launch. */
  probe(p: { ids: AttemptIds; profilePath: string; env: Record<string, string>; envAllow: string[]; cwd: string }): Promise<Probe>;
  /** Set when this command is a verify check (§8): its execution record carries the check id. */
  checkId?: string;
}

const escapes = (p: string) => path.isAbsolute(p) || p.split(/[\\/]/).includes("..");
const head = (file: string, max: number) => {
  const fd = fs.openSync(file, "r");
  try { const b = Buffer.alloc(Math.min(max, fs.fstatSync(fd).size)); return b.subarray(0, fs.readSync(fd, b, 0, b.length, 0)); } finally { fs.closeSync(fd); }
};

/** Runs one tool.command attempt. `cleanup` is the tree's cleanup after the launch; its leftovers belong in the manifest (§14). */
export async function runCommand(c: AttemptContext, o: CommandRun): Promise<{ result: TaskResult; cleanup?: CleanupResult }> {
  const start = Date.now(), executionId = `${o.ids.attemptId}.command`, outputs: Record<string, ArtifactRef> = {};
  const parts: Part[] = [], executions: Execution[] = [];
  let error: unknown, cleanup: CleanupResult | undefined, made = false;
  try {
    const { argv, outputs: paths = {} } = o.args, sub = o.args.cwd.path ?? "";
    if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string") || /\s/.test(argv[0]))
      throw new AdapterFailure("invalid_definition", "argv must be a non-empty array of strings, never a shell string");
    for (const p of [sub, ...Object.values(paths)]) if (escapes(p)) throw new AdapterFailure("invalid_definition", `path ${JSON.stringify(p)} leaves the worktree`);
    if (o.args.stdin !== undefined) throw new AdapterFailure("config_unavailable", "stdin is not supported: the launcher gives the command no stdin");
    const cwd = path.join(o.worktree, sub);
    if (!`${fs.realpathSync(cwd)}/`.startsWith(`${fs.realpathSync(o.worktree)}/`)) throw new AdapterFailure("permission_denied", "cwd resolves outside the worktree");

    fs.mkdirSync(o.attemptDir, { mode: 0o700 });
    made = true;
    const inputDir = path.join(o.attemptDir, "inputs"), home = path.join(o.attemptDir, "home");
    fs.mkdirSync(inputDir);
    fs.mkdirSync(home);
    const allow = (o.args.env ?? []).filter((n) => o.profileEnv.includes(n) && o.hostEnv[n] !== undefined);
    const env: Record<string, string> = { ...Object.fromEntries(allow.map((n) => [n, o.hostEnv[n]!])), HOME: home };
    for (const [name, v] of Object.entries(c.inputs)) {
      const key = `TB_INPUT_${name.toUpperCase().replace(/-/g, "_")}`;
      fs.writeFileSync(path.join(inputDir, key), inputBytes(c, v), { mode: 0o400 });
      env[key] = path.join(inputDir, key);
    }
    // The input directory is readable and not writable by the tree; HOME is writable.
    const profilePath = path.join(o.attemptDir, "profile.sb");
    fs.writeFileSync(profilePath, generateProfile({ read: [...o.read, inputDir], write: [...o.write, home], loopbackPorts: [], marker: attemptMarker(o.ids) }));
    const probe = await o.probe({ ids: o.ids, profilePath, env, envAllow: allow, cwd });
    parts.push({ partId: executionId, kind: "external-command", enforcement: probe.passed ? "os" : "none", executionId, probe });
    if (!probe.passed) throw new AdapterFailure("permission_unenforceable", `probe failed: ${probe.checks.filter((k) => !k.passed).map((k) => k.id).join(", ")}`);

    const startedAt = new Date().toISOString();
    const launched = await launchConfined({ ids: o.ids, recordDir: o.recordDir, claimDir: o.claimDir, profilePath, argv, env, cwd });
    let timer: NodeJS.Timeout | undefined;
    const timedOut = await Promise.race([launched.exit.then(() => false), new Promise<boolean>((r) => { timer = setTimeout(r, o.timeoutMs, true); })]);
    clearTimeout(timer);
    cleanup = await cleanupTree(o.ids, o.recordDir);
    const exit = cleanup.complete ? await launched.exit : { code: null, signal: null };
    const log = (file: string, stream: string) =>
      c.store.commitBytes(head(file, c.maxOutputBytes), commitMeta(c, `_log/${executionId}/${stream}`, { type: "tb.execution-log/v1", mediaType: "text/plain" })).ref;
    executions.push({
      executionId, ...(o.checkId ? { checkId: o.checkId } : {}), adapter: "tool.command", argvHash: `sha256:${createHash("sha256").update(JSON.stringify(argv)).digest("hex")}`,
      exitCode: exit.code, startedAt, endedAt: new Date().toISOString(), evidence: [log(launched.stdout, "stdout"), log(launched.stderr, "stderr")],
    });
    if (timedOut) throw new AdapterFailure("timeout", `the command ran past ${o.timeoutMs} ms`);
    if (exit.code === null || !(o.args.expectExit ?? [0]).includes(exit.code)) throw new AdapterFailure("tool_failed", `the command exited ${exit.code ?? exit.signal}`);
    for (const [name, spec] of Object.entries(c.outputs)) if (paths[name] !== undefined)
      outputs[name] = c.store.commitFile(path.join(cwd, paths[name]), o.worktree, commitMeta(c, name, spec)).ref;
  } catch (e) {
    error = e;
  } finally {
    if (made && (!cleanup || cleanup.complete)) fs.rmSync(o.attemptDir, { recursive: true, force: true });
  }
  return {
    result: result(c, { outputs, error, executions, parts, usage: { costMicroUsd: 0, inputTokens: null, outputTokens: null, durationMs: Date.now() - start, model: "unknown", effort: "unknown" } }),
    cleanup,
  };
}

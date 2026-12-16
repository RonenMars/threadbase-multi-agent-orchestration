import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { CLI_CHILD_NAMES, credentialHits, environmentProblems, PROBE_CHILD, type CredentialCheck } from "../../permissions/probe";
import { PROTECTED_HOME } from "../../permissions/profile";
import { attemptMarker, type AttemptIds } from "../../resources/process-tree";

/** The container's PID 1: the tunnel's far end, the /proc scans and the task. It needs PROBE_CHILD beside it, at the same path. */
export const INIT = path.join(__dirname, "init.js");
type Frame = { t?: string; c?: number; problem?: string; scan?: string; exit?: Exit };
const { channel } = require("./init.js") as {
  channel(key: Buffer, mine: string, theirs: string, r: NodeJS.ReadableStream, w: NodeJS.WritableStream, limits: typeof CHANNEL,
    on: { open?: () => net.Socket; frame: (f: Frame) => void; bad: () => void }): { close(): void };
};
/** The stdio channel's bounds: a frame's line, a data frame's bytes, open connections, and bytes queued for a peer not reading. */
const CHANNEL = { maxLine: 1 << 20, chunk: 1 << 16, maxConns: 16, maxBuffered: 1 << 22 };
export const DOCKER = "/usr/local/bin/docker";
// The docker CLI's own environment. `docker run` passes no variable on: the run has no -e, --env or --env-file.
const CLI_ENV = { PATH: "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", HOME: os.homedir() };

/** launchConfined's shape, with read and write paths in place of the Seatbelt profile. */
export interface ContainerRun {
  ids: AttemptIds; recordDir: string; claimDir: string; lockDirs?: string[];
  argv: string[]; env: Record<string, string>; cwd: string;
  /** Host paths mounted at the same path in the container: read read-only, write read-write. */
  read: string[]; write: string[];
  /** `name@sha256:<digest>`, never pulled here (`--pull never`). `node` is the image's node binary, which runs INIT. */
  image: string; node: string;
  /** The task's `uid:gid`, never 0; this process's own by default. INIT alone starts as root, to spawn the task as this user. */
  user?: string;
  limits: { pids: number; memory: string; cpus: string };
  envAllow: string[]; engineSet: string[]; credential: CredentialCheck;
  /** The credential proxy's loopback port, hostPort, served to the task at 127.0.0.1:port through the container's stdio. */
  forward?: { port: number; host: "127.0.0.1"; hostPort: number };
  timeoutMs: number; scanMs?: number;
  /** The docker binary; a test gives its fake. `home` is the host home whose protected paths are refused. */
  docker?: string; home?: string;
}
export interface Teardown { cleanup: "complete" | "incomplete"; leftovers: string[] }
export interface ScanMember { pid: number; names?: string[]; credentialIn?: string[]; unreadable?: boolean }
export interface ScanReport { scan: "before" | "during" | "after"; self: number; root: number | null; members: ScanMember[] }
type Exit = { code: number | null; signal: string | null };
export interface ContainerResult {
  /** The task's, as INIT reported it; null when it never reported. `docker` is the docker CLI's own. */
  exit: Exit | null; docker: Exit; timedOut: boolean;
  /** From the scans and the output; empty means clean. */
  problems: string[];
  teardown: Teardown; stdout: string; stderr: string;
}

export const containerName = (ids: AttemptIds) => attemptMarker(ids);
export const containerLabels = (ids: AttemptIds): Record<string, string> => ({ "tb.run": ids.runId, "tb.attempt": ids.attemptId, "tb.marker": attemptMarker(ids) });
const userOf = (o: ContainerRun) => o.user ?? `${process.getuid!()}:${process.getgid!()}`;

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const realOr = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
// A refused path as written, through its folder's symlinks, and fully resolved (/var/run/docker.sock links elsewhere).
const forms = (p: string) => [p, path.join(realOr(path.dirname(p)), path.basename(p)), realOr(p)];

function mountProblems(o: ContainerRun): string[] {
  const home = o.home ?? os.homedir();
  const refused = [...PROTECTED_HOME, ".claude", ".claude.json", ".docker"].map((n) => path.join(home, n))
    .concat("/var/run/docker.sock", "/run/docker.sock", o.claimDir, o.recordDir, ...(o.lockDirs ?? [])).flatMap(forms);
  return [...o.read, ...o.write].flatMap((m) => {
    if (!path.isAbsolute(m) || /[,"\0-\x1f]/.test(m)) return [`mount ${JSON.stringify(m)} is not a plain absolute path`];
    // Docker would create a missing source as root, and the target is the path as given.
    if (!fs.existsSync(m) || fs.realpathSync(m) !== m) return [`mount ${m} is missing or not its own real path`];
    const hit = refused.find((r) => inside(m, r) || inside(r, m));
    if (hit) return [`mount ${m} overlaps ${hit}`];
    if (path.relative(realOr(home), m).split(path.sep)[0].startsWith(".claude")) return [`mount ${m} is a protected home path`];
    return [];
  });
}

/** Everything that refuses the run, checked before anything starts. Contract §10 strict: nothing is stripped to pass. */
export function policyProblems(o: ContainerRun): string[] {
  const p: string[] = [];
  const [ref, digest] = o.image.split("@sha256:");
  if (!/^[a-z0-9][a-z0-9._/:-]*$/.test(ref) || !/^[0-9a-f]{64}$/.test(digest ?? "")) p.push(`image ${o.image} is not pinned by digest`);
  if (ref.endsWith(":latest")) p.push(`image ${o.image} names latest`);
  if (!path.isAbsolute(o.node)) p.push(`node ${o.node} is not an absolute path in the image`);
  const user = userOf(o);
  if (!/^\d+:\d+$/.test(user) || Number(user.split(":")[0]) === 0) p.push(`user ${user} is root or not uid:gid`);
  const { pids, memory, cpus } = o.limits;
  if (!(Number.isInteger(pids) && pids > 0) || !/^[1-9]\d*[kmg]?$/i.test(memory) || !(/^\d+(\.\d+)?$/.test(cpus) && Number(cpus) > 0)) p.push(`limits ${JSON.stringify(o.limits)} are not all set`);
  if (!o.argv.length) p.push("no argv");
  p.push(...environmentProblems(Object.keys(o.env), credentialHits(Object.entries(o.env), o.credential), o.envAllow, o.engineSet).map((s) => `env: ${s}`));
  p.push(...mountProblems(o));
  const port = (n: number) => Number.isInteger(n) && n > 0 && n < 65536;
  if (o.forward && !(o.forward.host === "127.0.0.1" && port(o.forward.port) && port(o.forward.hostPort))) p.push(`forward ${JSON.stringify(o.forward)} is not 127.0.0.1 with valid ports`);
  if (![...o.read, ...o.write].some((d) => inside(o.cwd, d))) p.push(`cwd ${o.cwd} is not under a mounted path`);
  return p;
}

/**
 * `docker run` for the attempt. `io` is the attempt's own folder: INIT's config and the task's output files. INIT starts as
 * root with only SETUID and SETGID, enough to spawn the task as the run's user and nothing else; the task gets no capability,
 * and with a uid of its own it cannot open INIT's /proc files (its memory, fds and environment hold the channel key).
 */
export function runArgv(o: ContainerRun, io: string): string[] {
  const mount = (p: string, ro: boolean) => ["--mount", `type=bind,source=${p},target=${p}${ro ? ",readonly" : ""}`];
  return [
    "run", "--rm", "--pull", "never", "--name", containerName(o.ids),
    ...Object.entries(containerLabels(o.ids)).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--cap-add", "SETUID", "--cap-add", "SETGID",
    "--security-opt", "no-new-privileges", "--user", "0:0",
    "--pids-limit", String(o.limits.pids), "--memory", o.limits.memory, "--cpus", o.limits.cpus, "--interactive",
    ...[INIT, PROBE_CHILD, ...o.read].flatMap((p) => mount(p, true)),
    ...[...o.write, io].flatMap((p) => mount(p, false)),
    "--workdir", o.cwd, "--entrypoint", o.node, o.image, INIT, path.join(io, "config.json"), userOf(o),
  ];
}

/**
 * Contract §10's whole-tree rule over INIT's scans: INIT itself may hold no credential; the task's root has the strict
 * names; below it only reviewed provider names; nothing runs before the task; INIT must see itself, or the scan saw another tree.
 */
export function scanProblems(reports: ScanReport[], o: { envAllow: string[]; engineSet: string[] }): string[] {
  const below = new Set([...o.engineSet, ...CLI_CHILD_NAMES]);
  const problems: string[] = [];
  for (const r of reports) {
    if (!r.members.some((m) => m.pid === r.self)) problems.push(`${r.scan}: the scan does not see init itself`);
    for (const m of r.members) {
      const names = m.names ?? [], hits = (m.credentialIn ?? []).map((h) => `provider credential in ${h}`);
      const found = m.unreadable ? ["environment unreadable"]
        : m.pid === r.self ? hits
        : m.pid === r.root ? environmentProblems(names, m.credentialIn ?? [], o.envAllow, o.engineSet)
        : r.scan === "before" ? ["a process before the task", ...hits]
        : [...names.filter((n) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(n) && !below.has(n)).map((n) => `provider-prefixed name ${n}`), ...hits];
      problems.push(...found.map((s) => `${r.scan} ${m.pid}: ${s}`));
    }
  }
  // A finding repeats on every periodic scan: it is reported once.
  return [...new Set(problems), ...["before", "after"].filter((s) => !reports.some((r) => r.scan === s)).map((s) => `no ${s} scan`)];
}

const cli = (docker: string, args: string[]) => new Promise<{ code: number; out: string }>((resolve) =>
  execFile(docker, args, { env: CLI_ENV, timeout: 30_000 }, (e, out) => resolve({ code: e ? (typeof e.code === "number" ? e.code : 1) : 0, out })));

/** The attempt's containers, running or not, found by label; null when docker cannot tell. */
export async function listContainers(ids: AttemptIds, docker = DOCKER): Promise<string[] | null> {
  const r = await cli(docker, ["ps", "-a", "-q", "--no-trunc", "--filter", `label=tb.marker=${attemptMarker(ids)}`]);
  return r.code === 0 ? r.out.split("\n").filter(Boolean) : null;
}

/** `docker rm -f` by name, then the label listing decides: complete only when docker shows nothing of the attempt. */
export async function teardownContainer(ids: AttemptIds, docker = DOCKER): Promise<Teardown> {
  await cli(docker, ["rm", "-f", containerName(ids)]);
  const leftovers = (await listContainers(ids, docker)) ?? ["docker ps failed: the attempt's containers are unknown"];
  return { cleanup: leftovers.length ? "incomplete" : "complete", leftovers };
}

/** assertNoProcess for containers: throws EEXIST while a launch holds the ids' claim or docker shows, or cannot rule out, a container. */
export async function assertNoContainer(ids: AttemptIds, claimDir: string, docker = DOCKER): Promise<void> {
  const name = containerName(ids);
  if (fs.existsSync(path.join(claimDir, `${name}.launching`))) throw Object.assign(new Error(`a launch of ${name} is under way or was cut off`), { code: "EEXIST" });
  if ((await listContainers(ids, docker))?.length !== 0) throw Object.assign(new Error(`attempt ${name} has a container, or docker cannot tell`), { code: "EEXIST" });
}

/**
 * Runs argv in a disposable container and tears it down by name on every path once docker was started. Ids are single use:
 * EEXIST means nothing was started and the caller must not clean up. The claim in claimDir is kept when the teardown is
 * incomplete (fail closed); an operator removes it.
 */
export async function runContainer(o: ContainerRun): Promise<ContainerResult> {
  const refused = policyProblems(o);
  if (refused.length) throw Object.assign(new Error(`the container run is refused: ${refused.join("; ")}`), { code: "EPOLICY" });
  const name = containerName(o.ids), docker = o.docker ?? DOCKER, claim = path.join(o.claimDir, `${name}.launching`);
  const io = path.join(o.recordDir, `${name}.io`), out = path.join(o.recordDir, `${name}.container.out`);
  fs.closeSync(fs.openSync(claim, "wx", 0o600));
  try {
    if ((await listContainers(o.ids, docker))?.length !== 0) throw Object.assign(new Error(`attempt ${name} has a container, or docker cannot tell`), { code: "EEXIST" });
    fs.mkdirSync(io, { mode: 0o700 }); // EEXIST when these ids were ever used here
  } catch (e) { fs.unlinkSync(claim); throw e; }
  const [stdout, stderr] = ["stdout", "stderr"].map((s) => path.join(io, s));
  let timedOut = false, unexpected = false, ended: Exit = { code: null, signal: null }, teardown: Teardown;
  const reports: Frame[] = [];
  try {
    fs.writeFileSync(path.join(io, "config.json"), JSON.stringify({ argv: o.argv, env: o.env, cwd: o.cwd, credential: o.credential, scanMs: o.scanMs ?? 1000, forward: o.forward, channel: CHANNEL, out: { stdout, stderr } }), { mode: 0o600, flag: "wx" });
    const fds = [out, path.join(o.recordDir, `${name}.container.err`)].map((f) => fs.openSync(f, "ax", 0o600));
    const child = spawn(docker, runArgv(o, io), { cwd: "/", env: CLI_ENV, stdio: ["pipe", "pipe", fds[1]] });
    for (const fd of fds) fs.closeSync(fd);
    // The key goes in on stdin, never in a file or the environment the task can read. EPIPE once the container is gone.
    const key = randomBytes(32);
    child.stdin!.on("error", () => {}).write(`${key.toString("hex")}\n`);
    // The record keeps the reports only: tunnelled bytes carry the proxy's token.
    const ch = channel(key, "h", "i", child.stdout!, child.stdin!, CHANNEL, {
      open: o.forward && (() => net.connect(o.forward!.hostPort, "127.0.0.1")),
      frame: (f) => { reports.push(f); fs.appendFileSync(out, `${JSON.stringify(f)}\n`); },
      bad: () => { unexpected = true; },
    });
    // Stopping the client does not stop the container (the teardown's rm -f does); its stdout is let go, or a container
    // process still holding it would keep the run open.
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); child.stdout!.destroy(); }, o.timeoutMs);
    ended = await new Promise<Exit>((resolve) => child.once("close", (code, signal) => resolve({ code, signal })).once("error", () => resolve({ code: null, signal: null })));
    clearTimeout(timer);
    ch.close();
  } finally {
    teardown = await teardownContainer(o.ids, docker);
    if (teardown.cleanup === "complete") fs.unlinkSync(claim);
  }
  const exit = reports.find((r) => r.exit)?.exit ?? null;
  const problems = [
    ...(unexpected ? ["unexpected output from the container"] : []),
    ...reports.flatMap((r) => (r.problem ? [r.problem] : [])),
    ...scanProblems(reports.filter((r) => r.scan) as unknown as ScanReport[], o),
    ...(exit ? [] : ["no exit report"]),
  ];
  return { exit, docker: ended, timedOut, problems, teardown, stdout, stderr };
}

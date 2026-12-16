import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_CHILD_NAMES, credentialHits, environmentProblems, PROBE_CHILD, type CredentialCheck } from "../../permissions/probe";
import { PROTECTED_HOME } from "../../permissions/profile";
import { attemptMarker, type AttemptIds } from "../../resources/process-tree";

/** The container's PID 1: the forwarder, the /proc scans and the task. It needs PROBE_CHILD beside it, at the same path. */
export const INIT = path.join(__dirname, "init.js");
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
  /** `uid:gid`, never 0; this process's own by default. */
  user?: string;
  limits: { pids: number; memory: string; cpus: string };
  envAllow: string[]; engineSet: string[]; credential: CredentialCheck;
  /** The credential proxy's unix socket, served to the task at 127.0.0.1:port. Its folder is mounted read-only. */
  forward?: { port: number; socket: string };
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
const socketDirs = (o: ContainerRun) => (o.forward ? [path.dirname(o.forward.socket)] : []);

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
const realOr = (p: string) => { try { return fs.realpathSync(p); } catch { return p; } };
// A refused path as written, through its folder's symlinks, and fully resolved (/var/run/docker.sock links elsewhere).
const forms = (p: string) => [p, path.join(realOr(path.dirname(p)), path.basename(p)), realOr(p)];

function mountProblems(o: ContainerRun): string[] {
  const home = o.home ?? os.homedir();
  const refused = [...PROTECTED_HOME, ".claude", ".claude.json", ".docker"].map((n) => path.join(home, n))
    .concat("/var/run/docker.sock", "/run/docker.sock", o.claimDir, o.recordDir, ...(o.lockDirs ?? [])).flatMap(forms);
  return [...o.read, ...o.write, ...socketDirs(o)].flatMap((m) => {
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
  if (![...o.read, ...o.write].some((d) => inside(o.cwd, d))) p.push(`cwd ${o.cwd} is not under a mounted path`);
  return p;
}

/** `docker run` for the attempt. `io` is the attempt's own folder: INIT's config and the task's output files. */
export function runArgv(o: ContainerRun, io: string): string[] {
  const mount = (p: string, ro: boolean) => ["--mount", `type=bind,source=${p},target=${p}${ro ? ",readonly" : ""}`];
  return [
    "run", "--rm", "--pull", "never", "--name", containerName(o.ids),
    ...Object.entries(containerLabels(o.ids)).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
    "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", userOf(o),
    "--pids-limit", String(o.limits.pids), "--memory", o.limits.memory, "--cpus", o.limits.cpus,
    ...[INIT, PROBE_CHILD, ...o.read, ...socketDirs(o)].flatMap((p) => mount(p, true)),
    ...[...o.write, io].flatMap((p) => mount(p, false)),
    "--workdir", o.cwd, "--entrypoint", o.node, o.image, INIT, path.join(io, "config.json"),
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
  return [...problems, ...["before", "after"].filter((s) => !reports.some((r) => r.scan === s)).map((s) => `no ${s} scan`)];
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
  let timedOut = false, ended: Exit = { code: null, signal: null }, teardown: Teardown;
  try {
    fs.writeFileSync(path.join(io, "config.json"), JSON.stringify({ argv: o.argv, env: o.env, cwd: o.cwd, credential: o.credential, scanMs: o.scanMs ?? 1000, forward: o.forward, out: { stdout, stderr } }), { mode: 0o600, flag: "wx" });
    const fds = [out, path.join(o.recordDir, `${name}.container.err`)].map((f) => fs.openSync(f, "ax", 0o600));
    const child = spawn(docker, runArgv(o, io), { cwd: "/", env: CLI_ENV, stdio: ["ignore", ...fds] });
    for (const fd of fds) fs.closeSync(fd);
    // Stopping the client does not stop the container: the teardown's rm -f does.
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, o.timeoutMs);
    ended = await new Promise<Exit>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })).once("error", () => resolve({ code: null, signal: null })));
    clearTimeout(timer);
  } finally {
    teardown = await teardownContainer(o.ids, docker);
    if (teardown.cleanup === "complete") fs.unlinkSync(claim);
  }
  const lines = fs.readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const exit: Exit | null = lines.find((l) => l?.exit)?.exit ?? null;
  const problems = [
    ...(lines.includes(null) ? ["unexpected output from the container"] : []),
    ...scanProblems(lines.filter((l) => l?.scan), o),
    ...(exit ? [] : ["no exit report"]),
  ];
  return { exit, docker: ended, timedOut, problems, teardown, stdout, stderr };
}

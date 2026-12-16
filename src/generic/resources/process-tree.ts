import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Writable } from "node:stream";

export interface ProcInfo { pid: number; ppid: number; pgid: number; startUs: number; comm: string }
export interface AttemptIds { runId: string; attemptId: string }
/** What a restarted worker reads back. It names the leader but proves nothing: ownership is sandbox membership. */
export interface TreeRecord extends AttemptIds { marker: string; leader?: { pid: number; pgid: number; startUs: number } }
export interface CleanupResult {
  signalled: { pid: number; startUs: number; signal: string }[];
  /** Processes that are, or may be, the attempt's and were not confirmed dead. Never report these as terminated. */
  leftovers: { pid?: number; reason: string }[];
  /** True only when three process listings in a row showed no member and nothing was left in doubt. */
  complete: boolean;
}

/** Computed from ids the caller already knows, never read from a record. */
export function attemptMarker({ runId, attemptId }: AttemptIds): string {
  for (const id of [runId, attemptId]) if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error("run and attempt ids must be plain names");
  return `tb.attempt.${runId}.${attemptId}`;
}

function helper<T>(request: object): Promise<T> {
  return new Promise((resolve, reject) => {
    const p = spawn("/usr/bin/python3", ["-I", path.join(__dirname, "proc-helper.py")], { env: { PATH: "/usr/bin:/bin" } });
    let out = "", err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(JSON.parse(out) as T) : reject(new Error(`process helper exited ${code}: ${err.slice(-400)}`))));
    p.stdin.end(JSON.stringify(request));
  });
}

export const processInfo = (pid: number) => helper<ProcInfo | null>({ cmd: "info", pid });
export const scanTree = (marker: string) => helper<ProcInfo[]>({ cmd: "scan", marker });
/** Values stay in memory; never log them. */
export const processArgs = (pid: number) => helper<{ args?: string[]; env?: string[]; errno?: number }>({ cmd: "procargs", pid });

/**
 * Throws while any process is, or may be, the attempt's, also while a launch of it holds its claim in claimDir, the
 * host's claim folder: under way in any process, or cut off and kept until an operator removes it. The code is EEXIST.
 */
export async function assertNoProcess(ids: AttemptIds, claimDir: string): Promise<void> {
  const marker = attemptMarker(ids), claim = `${marker}.launching`;
  assertNotLaunching(marker);
  // Before the process check: a launch that has no claim by now has ended, as a member the check sees or as nothing.
  if (fs.readdirSync(claimDir).includes(claim)) throw Object.assign(new Error(`a launch of ${marker} is under way or was cut off: ${path.join(claimDir, claim)} exists. When no process launches it and cleanupTree reports it complete, an operator removes that file.`), { code: "EEXIST" });
  return assertNoMember(ids);
}

// Markers whose launch in this process is past its first check and not yet a confirmed member (or never will be): a check
// for processes cannot see such a launch, so assertNoProcess refuses for it. Another process sees the claim file instead.
const launching = new Set<string>();
function assertNotLaunching(marker: string): void {
  if (launching.has(marker)) throw Object.assign(new Error(`attempt ${marker} is being launched`), { code: "EEXIST" });
}

async function assertNoMember(ids: AttemptIds): Promise<void> {
  const { members, doubtful } = await helper<{ members: ProcInfo[]; doubtful: { pid: number }[] }>({ cmd: "presence", marker: attemptMarker(ids) });
  if (members.length + doubtful.length === 0) return;
  throw Object.assign(new Error(`attempt ${ids.runId}/${ids.attemptId} still has ${members.length} live and ${doubtful.length} doubtful processes`), { code: "EEXIST" });
}

/** The contract's probe and the task share one attempt and its ids: two launches, one after the other, one record each. */
export type Launch = "probe" | "task";
const fileFor = (dir: string, ids: AttemptIds, launch: Launch, what: string) => path.join(dir, `${attemptMarker(ids)}.${launch}.${what}`);
export const recordPath = (dir: string, ids: AttemptIds, launch: Launch = "task") => fileFor(dir, ids, launch, "json");

/** Complete or absent, never torn. The first write fails with EEXIST when these ids were ever used here. */
function writeRecord(file: string, record: TreeRecord, first: boolean): void {
  const tmp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  fs.writeSync(fd, JSON.stringify(record));
  fs.fsyncSync(fd);
  fs.closeSync(fd);
  if (!first) return fs.renameSync(tmp, file);
  try { fs.linkSync(tmp, file); } finally { fs.unlinkSync(tmp); }
}

// Waits for one line on fd 3, then becomes the command. If the worker dies first the pipe closes and nothing runs.
// perl, because a shell would add PWD or _ to the environment the task sees.
const GATE = 'open(my $f,"<&=",3) or exit 125; defined(<$f>) or exit 125; close $f; exec {$ARGV[0]} @ARGV; exit 126';

export interface Launched {
  child: ChildProcess;
  /** Settles when the leader has ended, also when that was before launchConfined returned. */
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Files with everything the tree wrote from its first byte on. Whole once the tree is gone, not just its leader. */
  stdout: string; stderr: string;
}

/**
 * Starts argv under the profile in its own process group, with the record on disk before any task code runs.
 * Returns once the kernel reports the leader as a member of the attempt, or it has already exited.
 * Ids are single use. EEXIST means they belong to another launch: nothing was started, and the caller must not clean up.
 * recordDir must not be writable by the tree. claimDir is the host's one claim folder, the one its host lock names, shared
 * by every launch, probe and task alike; without it the claim goes in recordDir and excludes only launches that share it.
 */
export async function launchConfined(o: {
  ids: AttemptIds; recordDir: string; claimDir?: string; launch?: Launch; profilePath: string;
  argv: string[]; env: Record<string, string>; cwd: string;
}): Promise<Launched> {
  const marker = attemptMarker(o.ids), launch = o.launch ?? "task", file = recordPath(o.recordDir, o.ids, launch);
  if (!fs.readFileSync(o.profilePath, "utf8").includes(`(allow mach-lookup (global-name "${marker}"))`)) throw new Error("the profile does not carry this attempt's marker");
  const record: TreeRecord = { runId: o.ids.runId, attemptId: o.ids.attemptId, marker };
  // One launch per ids at a time, probe and task alike: the claim is taken before the presence check and kept while in doubt.
  assertNotLaunching(marker);
  const claim = path.join(o.claimDir ?? o.recordDir, `${marker}.launching`);
  fs.closeSync(fs.openSync(claim, "wx", 0o600));
  launching.add(marker);
  let inDoubt = false;
  try {
  await assertNoMember(o.ids);
  writeRecord(file, record, true);
  // Files, not pipes: nothing depends on who reads in time, on memory, or on this process staying alive.
  const [stdout, stderr] = ["stdout", "stderr"].map((s) => fileFor(o.recordDir, o.ids, launch, s));
  const fds = [stdout, stderr].map((f) => fs.openSync(f, "ax", 0o600));
  inDoubt = true;
  const child = spawn("/usr/bin/perl", ["-e", GATE, "/usr/bin/sandbox-exec", "-f", o.profilePath, ...o.argv], { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", ...fds, "pipe"] });
  for (const fd of fds) fs.closeSync(fd);
  const exit = new Promise<Awaited<Launched["exit"]>>((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  await new Promise<void>((resolve, reject) => child.once("spawn", resolve).once("error", reject));
  const gate = child.stdio[3] as Writable;
  gate.on("error", () => {});
  const info = await processInfo(child.pid!);
  if (!info) throw new Error("the launch gate exited before it was recorded");
  writeRecord(file, { ...record, leader: { pid: info.pid, pgid: info.pgid, startUs: info.startUs } }, false);
  gate.end("go\n");
  const state = await helper<string>({ cmd: "waitMember", pid: info.pid, startUs: info.startUs, marker, ms: 5000 });
  if (state === "not a member") throw new Error(`process ${info.pid} never entered the attempt's sandbox; it was not signalled and is a leftover`);
  inDoubt = false; // a member from here on, or gone: the presence check sees it
  return { child, exit, stdout, stderr };
  } finally {
    // A launch that may still start keeps the claim and stays refused (fail closed); an operator removes the claim.
    if (!inDoubt) { launching.delete(marker); fs.unlinkSync(claim); }
  }
}

/**
 * Stops everything that belongs to the attempt `ids`, found by the marker. The ids come from the caller; a missing record
 * only means that no leader is known. A record that disagrees with the ids, or any check that cannot be completed, means
 * no signal and a leftover.
 */
export async function cleanupTree(ids: AttemptIds, recordDir: string, graceMs = 5000, killMs = 5000, launch: Launch = "task"): Promise<CleanupResult> {
  const marker = attemptMarker(ids);
  let leader: TreeRecord["leader"];
  try {
    let text: string | undefined;
    try { text = fs.readFileSync(recordPath(recordDir, ids, launch), "utf8"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; }
    const r: TreeRecord = text === undefined ? { ...ids, marker } : JSON.parse(text);
    leader = r.leader;
    if (r.runId !== ids.runId || r.attemptId !== ids.attemptId || r.marker !== marker) throw new Error("the record belongs to another attempt");
    if (leader && !(Number.isInteger(leader.pid) && leader.pid > 1 && Number.isInteger(leader.startUs))) throw new Error("the recorded leader is malformed");
    return await helper<CleanupResult>({ cmd: "cleanup", marker, leader, graceMs, killMs });
  } catch (e) {
    // The helper may have failed after some signals; what it sent is unknown, so nothing is claimed as terminated.
    return { signalled: [], leftovers: [{ pid: leader?.pid, reason: `cleanup could not be completed: ${(e as Error).message}` }], complete: false };
  }
}

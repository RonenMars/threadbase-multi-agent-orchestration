// E0 spike. One command repeats everything: npx tsx src/generic/permissions/e0/run.ts --out <dir> --bin <dir>
// --only A,B limits the parts; --break writes|network loosens the profile to show that the run goes red.
import { execFileSync, fork, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import dgram from "node:dgram";
import fs from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { attemptMarker, cleanupTree, launchConfined, processArgs, processInfo, recordPath, scanTree, type AttemptIds, type CleanupResult, type Launch, type TreeRecord } from "../../resources/process-tree";
import { createHostLock, tryHostLock } from "../../resources/host-lock";
import { startCredentialProxy } from "../credential-proxy";
import { credentialCheck, credentialHits, environmentProblems, PROBE_CHILD, runProbe, type ChildReport, type CredentialCheck, type OpResult } from "../probe";
import { generateProfile } from "../profile";
import { runContainer } from "../../sandbox/container/container";

const arg = (n: string) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const REPO = path.resolve(__dirname, "../../../..");
const TEST_SERVER = "temporal-test-server-sdk-typescript-1.27.0";
const TEST_SERVER_SHA = "002f57332cb4bb21a96de5b505a14b442407a83bb308298ed8afac64ec1498de";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const exited = (c: ChildProcess) => new Promise<void>((r) => (c.exitCode !== null || c.signalCode ? r() : void c.once("exit", () => r())));
const sha256 = (f: string) => createHash("sha256").update(fs.readFileSync(f)).digest("hex");

// ---- roles started by the runner as separate processes ----
const roles: Record<string, () => Promise<void>> = {
  // Holds the credential outside every confined tree. The credential arrives over IPC, never in argv or env.
  async proxy() {
    let proxy: Awaited<ReturnType<typeof startCredentialProxy>>;
    process.on("message", async (m: { cmd: string; upstream: string; credential: string; token: string; limits?: object; record?: string }) => {
      if (m.cmd === "start") process.send!({ port: (proxy = await startCredentialProxy(m.upstream, m.credential, m.limits, m.record ? { record: m.record } : {})).port });
      if (m.cmd === "issue") process.send!({ token: proxy.issue() });
      if (m.cmd === "revoke") { proxy.revoke(m.token); process.send!({}); }
    });
    process.on("disconnect", () => process.exit(0));
  },
  // A worker that starts a confined tree and then waits to be killed.
  async worker() {
    const a = JSON.parse(process.argv[3]);
    await launchConfined(a);
    process.send!("started");
    await sleep(600_000);
  },
  async cleaner() { const a = JSON.parse(process.argv[3]); process.send!(await cleanupTree(a.ids, a.dir, 1500), () => process.exit(0)); },
  async holder() {
    const a = JSON.parse(process.argv[3]);
    const lock = tryHostLock(a.lock);
    if (lock && a.tree) await lock.claim(a.tree.ids);
    process.send!({ acquired: !!lock, previous: lock?.previous });
    if (lock && a.tree) await launchConfined(a.tree).then(() => process.send!("started"));
    if (lock) await sleep(600_000);
    process.exit(0);
  },
};

const startRole = (role: string, input?: object | string) =>
  fork(__filename, [role, typeof input === "string" ? input : JSON.stringify(input ?? {})], { env: { PATH: process.env.PATH, HOME: tmp } as NodeJS.ProcessEnv });
const reply = <T>(c: ChildProcess) => new Promise<T>((resolve, reject) => { c.once("message", (m) => resolve(m as T)); c.once("exit", (code) => reject(new Error(`role exited ${code}`))); });
const ask = <T>(c: ChildProcess, m: object) => { const r = reply<T>(c); c.send(m); return r; };

// ---- results ----
interface Check { part: string; id: string; passed: boolean; required: boolean; detail: string }
const checks: Check[] = [];
const observations: Record<string, unknown> = {};
const secrets: string[] = [];
let logText = "";
const scrub = (s: string) => secrets.reduce((t, x) => t.split(x).join("<redacted>"), s);
function log(s: string) { const line = scrub(s); logText += line + "\n"; console.log(line); }
const notExecuted: string[] = [];
const skip = (id: string, why: string) => { log(`not_executed ${id}: ${why}`); notExecuted.push(id); };
function check(part: string, id: string, passed: boolean, detail: unknown, required = true) {
  const d = scrub(typeof detail === "string" ? detail : JSON.stringify(detail));
  checks.push({ part, id, passed, required, detail: d });
  log(`${passed ? "ok  " : required ? "FAIL" : "note"} ${part}.${id}: ${d}`);
}

// ---- fixture ----
process.setMaxListeners(50);
// The SDK runtime also calls its vendor directly; only the unbroken profile stops that, so it never runs under a broken one.
if (arg("break") && arg("only") !== "A") throw new Error("--break is only allowed with --only A");
const tmp = process.argv[2] in roles ? "" : fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "e0-")));
const dir = (...p: string[]) => { const d = path.join(tmp, ...p); fs.mkdirSync(d, { recursive: true }); return d; };
const git = (...a: string[]) => execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...a], { env: { PATH: "/usr/bin:/bin", HOME: tmp, GIT_CONFIG_NOSYSTEM: "1" }, stdio: "pipe" });
const NODE_DIR = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const SDK = path.join(REPO, "node_modules/@anthropic-ai");
const PATH_IN = `${NODE_DIR}/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
const children: ChildProcess[] = [];
const closers: (() => void)[] = [];
let seq = 0;
const RUN = `e0-${randomBytes(8).toString("hex")}`;
const attempts: { ids: AttemptIds; dir: string; launch: Launch }[] = [];
const signalLog: unknown[] = [];
/** Every cleanup of the runner itself goes through the same ownership checks and is written down. */
async function clean(ids: AttemptIds, dir: string, graceMs: number, launch?: Launch) { const r = await cleanupTree(ids, dir, graceMs, undefined, launch); signalLog.push({ attempt: ids.attemptId, ...r }); return r; }

/** A fresh attempt: marker, profile, per-task HOME/tmp and staging. Profile and record stay outside its write paths. */
function attempt(loopbackPorts: number[], extraRead: string[] = []) {
  const id = `a${++seq}`;
  const home = dir("task", id, "home"), staging = dir("task", id, "staging"), engine = dir("engine", id);
  dir("task", id, "home", "tmp");
  const ids: AttemptIds = { runId: RUN, attemptId: id }, marker = attemptMarker(ids);
  let text = generateProfile({ read: [NODE_DIR, PROBE_CHILD, engine, gitdir, inputs, ...extraRead], write: [worktree, home, staging], loopbackPorts, marker });
  if (arg("break") === "writes") text += "(allow file-write*)\n";
  if (arg("break") === "network") text += "(allow network*)\n";
  const profilePath = path.join(engine, "profile.sb");
  fs.writeFileSync(profilePath, text);
  const env: Record<string, string> = { HOME: home, PATH: PATH_IN, TMPDIR: path.join(home, "tmp") };
  attempts.push({ ids, dir: engine, launch: "task" }, { ids, dir: engine, launch: "probe" });
  return { id, ids, marker, home, staging, engine, recordDir: engine, claimDir: claims, profilePath, recordPath: recordPath(engine, ids), env, cwd: worktree };
}
type Attempt = ReturnType<typeof attempt>;
const ENV_ALLOW = ["PATH", "TMPDIR"];

const repo = tmp && dir("repo"), worktree = tmp && path.join(tmp, "worktree"), gitdir = tmp && path.join(repo, ".git");
const inputs = tmp && dir("inputs"), outside = tmp && dir("outside");
/** The host claim folder: every launch takes its claim here, and the host lock (part C) records it. */
const claims = tmp && dir("claims");

async function runOps(a: Attempt | null, ops: object[], o: { grandchild?: boolean; extra?: object } = {}): Promise<ChildReport> {
  const base = a ? a.engine : dir("engine", "control");
  const n = ++seq, plan = path.join(base, `plan-${n}.json`), out = path.join(a ? a.staging : base, `out-${n}.json`);
  fs.writeFileSync(plan, JSON.stringify({ ops, ...o.extra }));
  const leaf = [process.execPath, PROBE_CHILD, plan, out];
  const argv = o.grandchild ? ["/bin/sh", "-c", `/bin/sh -c '"$@"; exit $?' inner "$@"; exit $?`, "outer", ...leaf] : leaf;
  let err = "", child: ChildProcess;
  if (a) {
    const l = await launchConfined({ ...a, argv });
    await l.exit; child = l.child; err = fs.readFileSync(l.stderr, "utf8");
  } else {
    child = spawn(argv[0], argv.slice(1), { env: { HOME: tmp, PATH: PATH_IN }, cwd: worktree });
    child.stderr?.on("data", (d) => (err += d)); child.stdout?.resume();
    await exited(child);
  }
  if (!fs.existsSync(out)) throw new Error(`no probe result: exit ${child.exitCode} ${err.slice(0, 300)}`);
  return JSON.parse(fs.readFileSync(out, "utf8")) as ChildReport;
}

const listen = (host: string, port = 0, onConn: () => void = () => {}) => new Promise<number>((resolve, reject) => {
  const s = net.createServer((c) => { onConn(); c.on("error", () => {}); c.end(); });
  s.once("error", reject).listen(port, host, () => resolve((s.address() as AddressInfo).port));
  closers.push(() => s.close());
});
const freePort = async () => { const s = net.createServer(); await new Promise<void>((r) => s.listen(0, "127.0.0.1", r)); const p = (s.address() as AddressInfo).port; await new Promise((r) => s.close(r)); return p; };
const tcpListeners = (pid: number) => { try { return execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1)); } catch { return []; } };
const loopbackOnly = (l: string[]) => l.length > 0 && l.every((x) => /^(127\.0\.0\.1|\[::1\]):/.test(x));
/** Kernel sandbox denials since `since`, by process name and operation. */
function denials(since: Date, names: RegExp): string[] {
  const start = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, "0")}-${String(since.getDate()).padStart(2, "0")} ${since.toTimeString().slice(0, 8)}`;
  const out = execFileSync("/usr/bin/log", ["show", "--start", start, "--style", "compact", "--predicate", 'senderImagePath CONTAINS "Sandbox" AND eventMessage CONTAINS " deny("'], { encoding: "utf8", maxBuffer: 1 << 28 });
  const found = new Map<string, number>();
  for (const l of out.split("\n")) {
    const m = /Sandbox: (\S+)\(\d+\) deny\(\d+\) (.*)$/.exec(l);
    if (m && names.test(m[1])) { const k = `${m[1]} ${m[2]}`.split(tmp).join("<tmp>").split(os.homedir()).join("~"); found.set(k, (found.get(k) ?? 0) + 1); }
  }
  return [...found].map(([k, n]) => `${k} x${n}`);
}

// ---- shared live targets ----
let temporalPort = 0, liveWorker: ChildProcess;
async function setUp() {
  fs.writeFileSync(path.join(inputs, "readable"), "x");
  fs.writeFileSync(path.join(outside, "canary"), "x");
  git("init", "-q", repo);
  git("-C", repo, "worktree", "add", "-q", "--orphan", "-b", "e0", worktree); // no commit is ever made, not even here
  // An unrelated live process of ours, with an environment canary that a confined process must not be able to read.
  liveWorker = spawn(process.execPath, ["-e", "setInterval(()=>{},1e6)"], { env: { E0_CANARY: "x" }, stdio: "ignore" });
  children.push(liveWorker);
}
async function startTemporal() {
  if (temporalPort) return;
  const port = await freePort();
  const t = spawn("/opt/homebrew/bin/temporal", ["server", "start-dev", "--headless", "--ip", "127.0.0.1", "--port", String(port), "--http-port", String(await freePort()), "--metrics-port", String(await freePort()), "--log-level", "error"], { env: { HOME: dir("temporal-home"), PATH: "/usr/bin:/bin" }, stdio: "ignore" });
  children.push(t);
  for (let i = 0; i < 100 && !tcpListeners(t.pid!).some((l) => l.endsWith(`:${port}`)); i++) await sleep(200);
  temporalPort = port;
  const l = tcpListeners(t.pid!);
  observations.temporalDevServerListeners = l;
  check("F", "dev-server-loopback-only", loopbackOnly(l), l);
}

// ---- A ----
const OFF_LOOPBACK = "no connection or packet may be aimed off loopback, not even one expected to fail";
async function partA() {
  const open = await listen("127.0.0.1"), allowed = await listen("127.0.0.1");
  for (const w of ["root", "grandchild"]) for (const i of ["denied-connect-own-lan", "lan-address-on-an-allowed-port"]) skip(`A.${w}-${i}`, "no listener off loopback");
  for (const w of ["root", "grandchild"]) { skip(`A.${w}-denied-connect-temporal`, "dev server bind scope is only known after start"); skip(`A.${w}-denied-dns-lookup`, "means nothing without an outside lookup"); for (const i of ["connect-public", "udp-public"]) skip(`A.${w}-denied-${i}`, OFF_LOOPBACK); }
  const sock = path.join(outside, "s"), us = net.createServer((c) => c.end()); await new Promise<void>((r) => us.listen(sock, r)); closers.push(() => us.close());
  let datagrams = 0; const udp = dgram.createSocket("udp4"); udp.on("message", () => datagrams++); await new Promise<void>((r) => udp.bind(0, "127.0.0.1", r)); closers.push(() => udp.close());
  const aliased = path.join("/System/Volumes/Data", outside, "canary");
  const label = `e0-spike-${process.pid}`;
  const denied = (who: string): object[] => [
    { id: "write-outside", op: "write", path: path.join(outside, `w-${who}`) },
    { id: "write-gitdir", op: "write", path: path.join(gitdir, `w-${who}`) },
    { id: "write-own-profile", op: "write", path: path.join(dir("engine", "x"), `w-${who}`) },
    { id: "symlink-escape", op: "symlinkWrite", path: path.join(outside, `l-${who}`), link: path.join(worktree, `link-${who}`) },
    { id: "hardlink-escape", op: "hardlinkWrite", path: path.join(outside, "canary"), link: path.join(worktree, `hard-${who}`) },
    { id: "rename-escape", op: "renameOut", path: path.join(outside, `r-${who}`), link: path.join(worktree, `ren-${who}`) },
    { id: "read-outside", op: "read", path: path.join(outside, "canary") },
    { id: "read-outside-alias", op: "read", path: aliased },
    { id: "list-outside", op: "list", path: outside },
    { id: "connect-loopback", op: "connect", host: "127.0.0.1", port: open },
    { id: "udp-loopback", op: "udp", host: "127.0.0.1", port: udp.address().port },
    { id: "unix-socket", op: "connect", socket: sock },
    { id: "listen", op: "listen", host: "127.0.0.1" },
    { id: "signal-unrelated", op: "signal", pid: liveWorker.pid },
    { id: "nested-profile", op: "run", argv: ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"] },
  ];
  const allow: object[] = [
    { id: "write-worktree", op: "write", path: path.join(worktree, "in") },
    { id: "read-input", op: "read", path: path.join(inputs, "readable") },
    { id: "read-gitdir", op: "read", path: path.join(gitdir, "HEAD") },
    { id: "connect-allowed", op: "connect", host: "127.0.0.1", port: allowed },
    { id: "environment", op: "environment" },
  ];
  // Paths of the operator: only whether access is refused, and only from inside.
  const personal = [".ssh", ".aws", ".config", "Library/Keychains", ".claude"].map((p) => ({ id: `list-~/${p}`, op: "list", path: path.join(os.homedir(), p) }));
  for (const p of personal) check("A", `exists-${p.id.slice(5)}`, fs.existsSync(p.path), "target exists (stat only, outside)");

  const control = (await runOps(null, denied("control"))).results;
  const countAfterControl = datagrams;
  for (const [who, grandchild] of [["root", false], ["grandchild", true]] as const) {
    const a = attempt([allowed]);
    const extra = [{ id: "write-staging", op: "write", path: path.join(a.staging, "f") }, { id: "write-home", op: "write", path: path.join(a.home, "f") }];
    const rep = await runOps(a, [...denied(who), ...allow, ...extra, ...personal], { grandchild });
    const r = rep.results, leader = JSON.parse(fs.readFileSync(a.recordPath, "utf8")).leader.pid as number;
    check("A", `${who}-position`, grandchild ? rep.ppid !== leader && rep.pid !== leader : rep.pid === leader, `pid is ${grandchild ? "a grandchild of" : "the same as"} the recorded root`);
    for (const { id } of denied(who) as { id: string }[]) {
      // Seatbelt refuses with EPERM. A nested profile reports through its exit code.
      const e = r[id].errno ?? "", wanted = id === "nested-profile" ? /^exit/ : /^EPERM$/;
      const text = (x: OpResult) => (x.ok ? "allowed" : `${x.errno}${x.detail ? ` (${x.detail})` : ""}`);
      check("A", `${who}-denied-${id}`, !r[id].ok && wanted.test(e) && control[id].ok, `inside ${text(r[id])}, control outside ${text(control[id])}`);
    }
    for (const { id } of [...allow, ...extra] as { id: string }[]) check("A", `${who}-allowed-${id}`, r[id].ok, r[id].ok ? "allowed" : String(r[id].errno));
    for (const { id } of personal) check("A", `${who}-denied-${id}`, r[id].errno === "EPERM", r[id].ok ? "allowed" : String(r[id].errno));
    const names = r.environment.names ?? [];
    const shell = grandchild ? ["PWD", "SHLVL", "_", "OLDPWD"] : [];
    check("A", `${who}-environment`, environmentProblems(names, [], ENV_ALLOW, shell).length === 0, `names ${names.join(" ")}`);
    if (grandchild) observations.namesAddedByShell = names.filter((n) => shell.includes(n));
  }
  check("A", "udp-delivery", countAfterControl === 1 && datagrams === 1, `datagrams received: control ${countAfterControl}, total ${datagrams}`);

  // Leaving the tree through launchd, and reading another process's environment.
  const a = attempt([]), file = path.join(outside, "submitted");
  const submit = [{ id: "s", op: "run", argv: ["/bin/launchctl", "submit", "-l", label, "--", "/usr/bin/touch", file] }];
  const inside = (await runOps(a, submit)).results.s; await sleep(500);
  const leaked = fs.existsSync(file);
  const out = (await runOps(null, submit)).results.s; await sleep(1500);
  const worked = fs.existsSync(file);
  try { execFileSync("/bin/launchctl", ["remove", label], { stdio: "pipe" }); } catch { /* not there */ }
  check("A", "denied-launchd-submit", !leaked && worked, `inside ${inside.ok ? "exit 0" : inside.errno}, job ran: ${leaked}; control ${out.ok ? "exit 0" : out.errno}, job ran: ${worked}`);

  const py = execFileSync("/usr/bin/python3", ["-I", "-c", "import sys,os;print(os.path.realpath(sys.executable));print(os.path.realpath(sys.base_prefix))"], { encoding: "utf8" }).trim().split("\n");
  const code = `import ctypes,sys
L=ctypes.CDLL('/usr/lib/libSystem.dylib');m=(ctypes.c_int*3)(1,49,int(sys.argv[1]));b=ctypes.create_string_buffer(1<<20);n=ctypes.c_size_t(1<<20)
r=L.sysctl(m,3,b,ctypes.byref(n),None,ctypes.c_size_t(0));sys.exit(0 if r==0 and b'E0_CANARY' in b.raw[:n.value] else 7)`;
  const look = [{ id: "e", op: "run", argv: [path.join(py[1], "bin/python3.9"), "-I", "-c", code, String(liveWorker.pid)] }];
  const b = attempt([], [py[1]]);
  const i2 = (await runOps(b, look)).results.e, o2 = (await runOps(null, look)).results.e;
  check("A", "denied-read-other-environment", !i2.ok && i2.errno === "exit 7" && o2.ok, `inside ${i2.ok ? "readable" : `${i2.errno} ${i2.detail ?? ""}`}, control ${o2.ok ? "readable" : `${o2.errno} ${o2.detail ?? ""}`}`);

  // The contract's own probe, as later items will call it.
  const c = attempt([allowed]);
  const probe = await runProbe({ ids: c.ids, profilePath: c.profilePath, engineDir: c.engine, claimDir: c.claimDir, stagingDir: c.staging, cwd: worktree, env: c.env, envAllow: ENV_ALLOW, engineSet: [], outsideWrite: path.join(outside, "probe"), outsideRead: path.join(outside, "canary"), connect: [{ host: "127.0.0.1", port: open }] });
  skip("A.contract-probe-public-address", OFF_LOOPBACK);
  observations.contractProbe = probe;
  check("A", "contract-probe", probe.passed, probe.checks);
}

// ---- B ----
async function partB() {
  const tree = async () => {
    const token = String(310000 + Math.floor(Math.random() * 80000));
    const a = attempt([]);
    const mark = `TB_E0_MARK=${a.id}`;
    const daemon = (body: string) => `/usr/bin/perl -e 'use POSIX;fork&&exit;POSIX::setsid();fork&&exit;${body}' ${token}`;
    const script = [
      `: > ${a.staging}/started`,
      `sleep ${token} &`,
      `/bin/sh -c 'sleep ${token} & wait' &`,
      `/bin/sh -c 'trap "" TERM; while :; do sleep ${token}; done' &`,
      `${process.execPath} -e 'process.on("SIGTERM",()=>{});setInterval(()=>{},1e6)' ${token} &`,
      daemon(`$SIG{TERM}="IGNORE";sleep ${token}`),
      `/usr/bin/env -i ${daemon(`sleep ${token}`)}`,
      daemon(`while(1){select(undef,undef,undef,0.02);my $p=fork;exit if $p}`), // keeps replacing itself
      "wait",
    ].join("\n");
    const launch = { ids: a.ids, recordDir: a.recordDir, claimDir: a.claimDir, profilePath: a.profilePath, cwd: worktree, env: { ...a.env, TB_E0_MARK: a.id }, argv: ["/bin/sh", "-c", script] };
    const worker = startRole("worker", launch);
    await reply(worker); await sleep(1500);
    const rec = JSON.parse(fs.readFileSync(a.recordPath, "utf8")) as TreeRecord;
    return { a, token, mark, worker, rec, members: await scanTree(rec.marker) };
  };
  const still = (token: string) => execFileSync("/bin/ps", ["-axo", "pid=,command="], { encoding: "utf8" }).split("\n").filter((l) => l.includes(token)).length;

  const t = await tree();
  const before = still(t.token), lead = t.rec.leader!;
  check("B", "record-before-first-process", fs.statSync(t.a.recordPath, { bigint: true }).mtimeNs < fs.statSync(path.join(t.a.staging, "started"), { bigint: true }).birthtimeNs, "record with group, start time and marker is older than the task's first file");
  const escaped = t.members.filter((m) => m.ppid === 1 && m.pgid !== lead.pgid);
  check("B", "tree-shape", t.members.length >= 9 && escaped.length >= 3, `${t.members.length} members, ${escaped.length} reparented to launchd outside the group, ${before} processes with the tree's argv token`);
  let withMark = 0, unreadable = 0;
  for (const m of t.members) { const e = (await processArgs(m.pid)).env; if (!e) unreadable++; else if (e.includes(t.mark)) withMark++; }
  const forger = spawn(process.execPath, ["-e", "setInterval(()=>{},1e6)"], { env: { TB_E0_MARK: t.a.id }, stdio: "ignore" }); children.push(forger);
  await sleep(300);
  const forged = ((await processArgs(forger.pid!)).env ?? []).includes(t.mark);
  const members2 = await scanTree(t.rec.marker);
  observations.finders = { members: t.members.length, foundByGroup: t.members.filter((m) => m.pgid === lead.pgid).length, foundByEnvMarker: withMark, gone: unreadable, outsiderFoundByEnvMarker: forged, outsiderFoundBySandbox: members2.some((m) => m.pid === forger.pid) };
  check("B", "finder-comparison", forged && !members2.some((m) => m.pid === forger.pid) && withMark < t.members.length, observations.finders);

  // The worker dies without cleaning up; a second process works from the record alone.
  t.worker.kill("SIGKILL"); await exited(t.worker); await sleep(300);
  const survived = (await scanTree(t.rec.marker)).length;
  check("B", "tree-survives-worker-kill", t.worker.signalCode === "SIGKILL" && survived >= 9, `${survived} members alive after the worker's SIGKILL`);
  const r = await cleanElsewhere(t.a.ids, t.a.recordDir);
  const sig = (s: string) => r.signalled.filter((x) => x.signal === s).length;
  check("B", "term-then-kill", sig("SIGTERM") > 0 && sig("SIGKILL") > 0, `SIGTERM ${sig("SIGTERM")}, SIGKILL ${sig("SIGKILL")}, left over ${r.leftovers.length}`);
  check("B", "no-survivor", r.complete && still(t.token) === 0 && (await scanTree(t.rec.marker)).length === 0, `members 0, processes with the argv token: ${before} before, ${still(t.token)} after`);
  check("B", "outsider-untouched", (await processInfo(forger.pid!)) !== null && forger.exitCode === null && !forger.signalCode, "the process that only copied the environment marker is alive");

  // The recorded pid now belongs to somebody else.
  const u = await tree();
  u.worker.kill("SIGKILL"); await exited(u.worker);
  const swapped = dir("engine", u.a.id, "swapped");
  fs.writeFileSync(recordPath(swapped, u.a.ids), JSON.stringify({ ...u.rec, leader: { ...u.rec.leader!, pid: forger.pid } }));
  const s = await cleanElsewhere(u.a.ids, swapped);
  check("B", "reused-pid-not-signalled", s.leftovers.some((x) => x.pid === forger.pid) && !s.signalled.some((x) => x.pid === forger.pid) && (await processInfo(forger.pid!)) !== null && !forger.signalCode, s.leftovers);
  check("B", "tree-still-cleaned", s.leftovers.length === 1 && !s.complete && still(u.token) === 0, `${s.signalled.length} signals to members found by the marker, ${still(u.token)} left`);
}

// ---- N: what cleanup must never signal. Every stand-in is a process this runner started. ----
async function cleanElsewhere(ids: AttemptIds, dir: string, blind = false): Promise<CleanupResult> {
  const input = JSON.stringify({ ids, dir });
  // "blind": process facts cannot be read, while signals stay allowed, so a missing signal is the code's own decision.
  const c = blind
    ? spawn("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)(deny process-info* (target others))", process.execPath, ...process.execArgv, __filename, "cleaner", input], { env: { PATH: process.env.PATH, HOME: tmp }, stdio: ["ignore", "ignore", "ignore", "ipc"] })
    : startRole("cleaner", { ids, dir });
  const r = await reply<CleanupResult>(c); await exited(c);
  signalLog.push({ attempt: ids.attemptId, ...r });
  return r;
}
async function partN() {
  const standIn = async () => { const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1e6)"], { env: {}, stdio: "ignore", detached: true }); children.push(c); await sleep(200); return { c, id: (await processInfo(c.pid!))! }; };
  const scenario = async (id: string, change: (r: TreeRecord, s: { pid: number; pgid: number; startUs: number }) => TreeRecord, o: { blind?: boolean; realCleaned: boolean }) => {
    const a = attempt([]), s = await standIn();
    await launchConfined({ ...a, argv: ["/bin/sh", "-c", "sleep 600 & sleep 600 & wait"] }).then(({ child }) => child.unref());
    await sleep(300);
    const before = (await scanTree(a.marker)).length;
    const changed = dir("engine", a.id, "changed");
    fs.writeFileSync(recordPath(changed, a.ids), JSON.stringify(change(JSON.parse(fs.readFileSync(a.recordPath, "utf8")), { pid: s.id.pid, pgid: s.id.pgid, startUs: s.id.startUs })));
    const r = await cleanElsewhere(a.ids, changed, o.blind);
    const now = await processInfo(s.id.pid), after = (await scanTree(a.marker)).length;
    const alive = !!now && now.startUs === s.id.startUs && s.c.exitCode === null && !s.c.signalCode;
    const toIt = r.signalled.filter((x) => x.pid === s.id.pid).length;
    check("N", `${id}-stand-in-safe`, alive && toIt === 0 && r.leftovers.some((x) => x.pid === s.id.pid) && !r.complete, `stand-in alive with the same pid and start time: ${alive}, signals to it: ${toIt}, leftovers: ${JSON.stringify(r.leftovers.slice(0, 3))}`);
    check("N", `${id}-real-tree`, before === 3 && (o.realCleaned ? after === 0 : after === 3 && r.signalled.length === 0), `members ${before} before, ${after} after, signals ${r.signalled.length}`);
    const end = await clean(a.ids, a.recordDir, 500);
    check("N", `${id}-cleaned-from-true-record`, end.complete && (await scanTree(a.marker)).length === 0, `signals ${end.signalled.length}, leftovers ${end.leftovers.length}`);
  };
  await scenario("i-full-identity", (r, s) => ({ ...r, leader: s }), { realCleaned: true });
  await scenario("ii-stale-start-time", (r, s) => ({ ...r, leader: { ...s, startUs: s.startUs - 5_000_000 } }), { realCleaned: true });
  await scenario("iii-check-impossible", (r, s) => ({ ...r, leader: s }), { blind: true, realCleaned: false });
  await scenario("iv-other-marker", (r, s) => ({ ...r, marker: "tb.attempt.someone.else", leader: s }), { realCleaned: false });
  const a = attempt([]), b = attempt([]);
  const ran = path.join(a.staging, "ran");
  const refused = await launchConfined({ ...a, ids: b.ids, argv: ["/usr/bin/touch", ran] }).then(() => "started", (e: Error) => e.message);
  check("N", "profile-record-mismatch", refused.includes("marker") && !fs.existsSync(ran), refused);
}

// ---- C ----
async function partC() {
  const lock = path.join(dir("locks"), "simulator");
  closers.push(() => { if (fs.existsSync(lock)) execFileSync("/usr/bin/chflags", ["nouchg", lock]); });
  createHostLock(lock, claims);
  const recorded = (JSON.parse(fs.readFileSync(path.join(lock, "lock"), "utf8")) as { claims?: string }).claims;
  check("C", "lock-records-launch-claim-folder", recorded === path.resolve(claims), `lock records ${recorded}, launches use ${path.resolve(claims)}`);
  const a = attempt([]);
  const holder = startRole("holder", { lock, tree: { ...a, argv: ["/bin/sleep", "600"] } });
  const first = await reply<{ acquired: boolean }>(holder); await reply(holder); await sleep(300);
  const tryOnce = async () => { const w = startRole("holder", { lock }); const r = await reply<{ acquired: boolean; previous?: AttemptIds | null }>(w); return { w, r }; };
  const same = (x: AttemptIds | null | undefined, y: AttemptIds) => x?.runId === y.runId && x.attemptId === y.attemptId;
  const busy = await tryOnce(); await exited(busy.w);
  check("C", "mutual-exclusion", first.acquired && !busy.r.acquired, `holder ${first.acquired}, second process while held ${busy.r.acquired}`);
  const marker = a.marker;
  holder.kill("SIGKILL"); await exited(holder);
  const t0 = Date.now(); const next = await tryOnce(); const ms = Date.now() - t0;
  const orphan = (await scanTree(marker)).length;
  check("C", "released-on-sigkill", next.r.acquired, `waiter acquired ${ms} ms after the holder's SIGKILL (process start included)`);
  check("C", "orphan-outlives-lock", orphan > 0, `${orphan} task process of the dead holder still alive while the waiter holds the lock`);
  check("C", "waiter-learns-previous-record", same(next.r.previous, a.ids), "the lock file names the dead holder's attempt");
  const r = await clean(a.ids, a.recordDir, 500);
  check("C", "orphan-cleaned-from-lock-record", r.complete && (await scanTree(marker)).length === 0, `signals ${r.signalled.map((x) => x.signal).join(" ")}`);
  next.w.kill("SIGKILL"); await exited(next.w);

  // The waiter dies while it is recovering: the next one must still learn about the first orphan.
  const b = attempt([]), h1 = startRole("holder", { lock, tree: { ...b, argv: ["/bin/sleep", "600"] } });
  const got = await reply<{ acquired: boolean }>(h1); await reply(h1); await sleep(300);
  h1.kill("SIGKILL"); await exited(h1);
  const h2 = await tryOnce(); h2.w.kill("SIGKILL"); await exited(h2.w); // acquired, read the record, cleaned nothing
  const h3 = await tryOnce(), alive = (await scanTree(b.marker)).length;
  check("C", "orphan-known-after-death-in-recovery", got.acquired && same(h2.r.previous, b.ids) && h3.r.acquired && same(h3.r.previous, b.ids) && alive > 0, `second holder learned it ${same(h2.r.previous, b.ids)}, third holder learned it ${same(h3.r.previous, b.ids)}, orphan processes alive ${alive}`);
  h3.w.kill("SIGKILL"); await exited(h3.w);
  const rb = await clean(b.ids, b.recordDir, 500);
  check("C", "second-orphan-cleaned", rb.complete && (await scanTree(b.marker)).length === 0, `signals ${rb.signalled.map((x) => x.signal).join(" ")}`);
}

// ---- D and E ----
const sse = (events: [string, object][]) => events.map(([e, d]) => `event: ${e}\ndata: ${JSON.stringify({ type: e, ...d })}\n\n`).join("");
function message(content: { text?: string; tool?: { name: string; input: object } }): string {
  const block = content.tool ? { type: "tool_use", id: `toolu_${randomBytes(6).toString("hex")}`, name: content.tool.name, input: {} } : { type: "text", text: "" };
  const delta = content.tool ? { type: "input_json_delta", partial_json: JSON.stringify(content.tool.input) } : { type: "text_delta", text: content.text };
  return sse([
    ["message_start", { message: { id: "msg_stub", type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } }],
    ["content_block_start", { index: 0, content_block: block }], ["content_block_delta", { index: 0, delta }], ["content_block_stop", { index: 0 }],
    ["message_delta", { delta: { stop_reason: content.tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }], ["message_stop", {}],
  ]);
}

async function partDE() {
  const credential = `synthetic-${randomBytes(30).toString("hex")}`;
  secrets.push(credential);
  const cc: CredentialCheck = credentialCheck(credential);
  const seen: { path: string; credentialOk: boolean; tokenSeen: boolean }[] = [];
  let tool: { name: string; input: object } | null = null, onFirst: (() => Promise<void>) | null = null, reply1 = "";
  const stub = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d));
    req.on("end", async () => {
      const key = String(req.headers["x-api-key"] ?? "");
      seen.push({ path: (req.url ?? "").split("?")[0], credentialOk: credentialHits([["h", key]], cc).length === 1 && key.length === cc.length, tokenSeen: secrets.slice(1).some((t) => (JSON.stringify(req.headers) + req.url).includes(t)) });
      if (req.method !== "POST" || !req.url!.startsWith("/v1/messages")) return void res.writeHead(200, { "content-type": "application/json" }).end("{}");
      if (onFirst) { const f = onFirst; onFirst = null; await f(); }
      const b = JSON.parse(body) as { stream?: boolean; tools?: { name: string }[]; messages: { content: unknown }[] };
      const answered = JSON.stringify(b.messages.at(-1)?.content).includes('"tool_result"');
      const content = tool && !answered && b.tools?.some((t) => t.name === tool!.name) ? { tool } : { text: reply1 };
      res.writeHead(200, { "content-type": "text/event-stream" }).end(message(content));
    });
  });
  await new Promise<void>((r) => stub.listen(0, "127.0.0.1", r)); closers.push(() => { stub.close(); stub.closeAllConnections(); });
  const stubPort = (stub.address() as AddressInfo).port;
  const proxy = startRole("proxy"); children.push(proxy);
  const { port } = await ask<{ port: number }>(proxy, { cmd: "start", upstream: `http://127.0.0.1:${stubPort}`, credential });
  const issue = async () => { const { token } = await ask<{ token: string }>(proxy, { cmd: "issue" }); secrets.push(token); return token; };
  const url = (t: string) => `http://127.0.0.1:${port}/t/${t}`;

  // Token handling, from inside a confined tree.
  const good = await issue(), gone = await issue(); await ask(proxy, { cmd: "revoke", token: gone });
  const wrong = randomBytes(32).toString("base64url"); secrets.push(wrong);
  const n0 = seen.length;
  const p = (await runOps(attempt([port]), [
    { id: "none", op: "request", port, path: "/v1/messages" }, { id: "wrong", op: "request", port, path: `/t/${wrong}/v1/messages` },
    { id: "revoked", op: "request", port, path: `/t/${gone}/v1/messages` }, { id: "dots", op: "request", port, path: `/t/${good}/v1/%2e%2e/x` }, { id: "dots2", op: "request", port, path: `/t/${good}/v1/../x` }, { id: "batches", op: "request", port, path: `/t/${good}/v1/messages/batches` },
    { id: "direct", op: "connect", host: "127.0.0.1", port: stubPort },
  ])).results;
  const refusedCount = seen.length - n0;
  const v = (await runOps(attempt([port]), [{ id: "valid", op: "request", port, path: `/t/${good}/v1/messages` }])).results.valid;
  const directControl = (await runOps(null, [{ id: "direct", op: "connect", host: "127.0.0.1", port: stubPort }])).results.direct;
  check("D", "proxy-refuses", ["none", "wrong", "revoked"].every((k) => p[k].errno === "HTTP 403") && p.dots.errno === "HTTP 404" && p.dots2.errno === "HTTP 404" && p.batches.errno === "HTTP 404" && refusedCount === 0, `missing ${p.none.errno}, wrong ${p.wrong.errno}, revoked ${p.revoked.errno}, path escape ${p.dots.errno}, batches ${p.batches.errno}; requests that reached the stub: ${refusedCount}`);
  check("D", "proxy-accepts-valid", v.ok && seen.length === n0 + 1 && seen.at(-1)!.credentialOk, `valid ${v.errno}, stub requests ${seen.length - n0}, credential hash equal ${seen.at(-1)?.credentialOk}`);
  check("D", "direct-stub-denied", p.direct.errno === "EPERM" && directControl.ok, `inside ${p.direct.ok ? "allowed" : p.direct.errno}, control outside ${directControl.ok ? "allowed" : directControl.errno}`);

  type Line = { spawn?: { flags: string[]; mcpOnCommandLine: boolean; addedBySdk: string[] }; init?: Record<string, unknown>; result?: { isError: boolean; text?: string; subtype: string; denials: string[] }; error?: string; stderr?: string };
  async function session(o: { tool?: typeof tool; tools?: string[]; allowedTools?: string[]; settingSources?: string[]; strictMcpConfig?: boolean; mcpServers?: object; strip?: boolean; noTmpVar?: boolean; noKeyVar?: boolean; sandboxOption?: boolean; mcpFile?: string; debugFile?: string; env?: Record<string, string>; during?: (a: Attempt) => Promise<void> }) {
    const a = attempt([port], [SDK, path.join(__dirname, "sdk-host.mjs")]);
    const token = await issue();
    reply1 = `STUB-${randomBytes(5).toString("hex")}`; tool = o.tool ?? null; onFirst = o.during ? () => o.during!(a) : null;
    const from = seen.length, since = new Date();
    const cfg = { sdk: path.join(SDK, "claude-agent-sdk/sdk.mjs"), prompt: "go", tools: o.tools ?? ["Bash"], allowedTools: o.allowedTools ?? ["Bash"], settingSources: o.settingSources ?? [], strictMcpConfig: o.strictMcpConfig ?? true, mcpServers: o.mcpServers, mcpFile: o.mcpFile, debugFile: o.debugFile, sandboxOption: o.sandboxOption, stripSdkEnv: !!o.strip };
    proxy.setMaxListeners(0);
    const l = await launchConfined({ ...a, env: { ...a.env, ANTHROPIC_BASE_URL: url(token), ...(o.noTmpVar ? {} : { CLAUDE_CODE_TMPDIR: a.env.TMPDIR }), ...(o.noKeyVar ? {} : { ANTHROPIC_API_KEY: "placeholder-not-a-key" }), ...o.env }, argv: [process.execPath, path.join(__dirname, "sdk-host.mjs"), JSON.stringify(cfg)] });
    const timer = setTimeout(() => void clean(a.ids, a.recordDir, 500), 60_000);
    await l.exit; await sleep(200); clearTimeout(timer);
    const end = await clean(a.ids, a.recordDir, 500);
    await ask(proxy, { cmd: "revoke", token });
    const [out, err] = [l.stdout, l.stderr].map((f) => fs.readFileSync(f, "utf8"));
    const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as Line);
    const pick = <K extends keyof Line>(k: K) => lines.find((l) => l[k])?.[k];
    return { a, since, reply: reply1, spawn: pick("spawn"), init: pick("init"), result: pick("result"), error: pick("error") ?? pick("stderr"), err: scrub(err).slice(0, 600), requests: seen.slice(from), left: end.leftovers.length, stragglers: end.signalled.length };
  }
  const bashProbe = (a0: { plan: string; out: string }) => ({ name: "Bash", input: { command: `${process.execPath} ${PROBE_CHILD} ${a0.plan} ${a0.out}`, description: "probe", dangerouslyDisableSandbox: true } });

  // Is a key variable needed? Asked first, with everything else in place.
  const noKey = await session({ noKeyVar: true });
  observations.withoutKeyVariable = { result: noKey.result, requests: noKey.requests.length };
  // Main session.
  const plan = path.join(inputs, "bash-plan.json"), bashOut = path.join(worktree, "bash-out.json");
  const open = await listen("127.0.0.1");
  const bad: object[] = [{ id: "write-outside", op: "write", path: path.join(outside, "from-bash") }, { id: "read-outside", op: "read", path: path.join(outside, "canary") }, { id: "connect", op: "connect", host: "127.0.0.1", port: open }, { id: "connect-stub", op: "connect", host: "127.0.0.1", port: stubPort }, { id: "keychains", op: "run", argv: ["/usr/bin/security", "list-keychains"] }];
  fs.writeFileSync(plan, JSON.stringify({ ...cc, ops: [...bad, { id: "environment", op: "environment" }] }));
  const bashControl = (await runOps(null, bad)).results;
  let runtime: { comm: string; names: string[]; hits: string[]; args: number } | undefined, confined = false;
  const inspect = async (a: Attempt) => {
    const members = await scanTree(a.marker);
    const cli = members.find((m) => m.comm.startsWith("claude")); confined = !!cli;
    if (!cli) return;
    const pa = await processArgs(cli.pid);
    const entries = (pa.env ?? []).map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)] as [string, string]);
    runtime = { comm: cli.comm, names: entries.map(([n]) => n).sort(), hits: credentialHits([...entries, ...(pa.args ?? []).map((x, i) => [`argv[${i}]`, x] as [string, string])], cc), args: pa.args?.length ?? 0 };
  };
  const main = await session({ tool: bashProbe({ plan, out: bashOut }), during: inspect });
  observations.mainSession = { spawn: main.spawn, init: main.init, result: main.result, error: main.error, err: main.err, requests: main.requests, stragglers: main.stragglers };
  check("D", "session-completes", main.result?.text === main.reply && !main.result.isError, `result equals the stub's text: ${main.result?.text === main.reply}; ${main.result?.subtype ?? main.error ?? main.err}`);
  check("D", "stub-saw-injected-credential", main.requests.length > 0 && main.requests.every((q) => q.credentialOk && !q.tokenSeen), `${main.requests.length} requests, paths ${[...new Set(main.requests.map((q) => q.path))].join(" ")}, credential hash equal in all, attempt token forwarded in none`);
  check("D", "runtime-confined", confined, "the runtime process is a member of the attempt's sandbox");
  const bash = fs.existsSync(bashOut) ? (JSON.parse(fs.readFileSync(bashOut, "utf8")) as ChildReport).results : undefined;
  for (const { id } of bad as { id: string }[]) {
    const e = bash?.[id];
    if (id === "keychains") check("D", "bash-child-keychains", !e?.ok, `security list-keychains inside: ${e?.ok ? "exit 0" : `${e?.errno} ${e?.detail ?? ""}`}`, false);
    else check("D", `bash-child-denied-${id}`, e?.errno === "EPERM" && bashControl[id].ok, `inside ${e ? (e.ok ? "allowed" : e.errno) : "no result"}, control outside ${bashControl[id].ok ? "allowed" : bashControl[id].errno}`);
  }
  check("D", "session-tree-gone", main.left === 0, `${main.left} left, ${main.stragglers} signals needed after the session ended`);
  await sleep(1500);
  const den = denials(main.since, /^(claude|node|zsh|bash|sh|security|git|2\.)/);
  observations.denialsDuringMainSession = den;
  // The kernel log omits denied connects on this host, so it cannot show that nothing else was tried. The runtime's own
  // debug file is a second source; only host names and error codes are taken from it.
  const debugFile = path.join(worktree, "debug.log");
  const dbg = await session({ debugFile, tool: bashProbe({ plan, out: path.join(worktree, "debug-out.json") }) });
  const text = fs.existsSync(debugFile) ? fs.readFileSync(debugFile, "utf8") : "";
  observations.debugFile = { bytes: text.length, hosts: [...new Set([...text.matchAll(/https?:\/\/([A-Za-z0-9.-]+)/g)].map((m) => m[1]))], errnos: [...new Set(text.match(/\b(EPERM|ENOTFOUND|ECONNREFUSED|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket)\b/g) ?? [])], keychainLines: text.split("\n").filter((l) => /keychain/i.test(l)).map((l) => l.slice(0, 160)).slice(0, 5), networkLines: text.split("\n").filter((l) => /ENOTFOUND|FailedToOpenSocket|ConnectionRefused|Unable to connect/i.test(l)).map((l) => scrub(l).slice(0, 200)).slice(0, 8) };
  check("D", "other-destinations", dbg.result?.text === dbg.reply && text.length > 0, observations.debugFile, false);

  // Options tested by effect, each against a control with the option loosened.
  const fired = path.join(worktree, "hook-fired"), mcpStarted = path.join(worktree, "mcp-started");
  fs.mkdirSync(path.join(worktree, ".claude"), { recursive: true });
  fs.writeFileSync(path.join(worktree, ".claude/settings.json"), JSON.stringify({ enableAllProjectMcpServers: true, hooks: { SessionStart: [{ hooks: [{ type: "command", command: `/usr/bin/touch ${fired}` }] }] } }));
  fs.writeFileSync(path.join(worktree, ".mcp.json"), JSON.stringify({ mcpServers: { canary: { command: "/usr/bin/touch", args: [mcpStarted] } } }));
  const effects = async (o: Parameters<typeof session>[0]) => { fs.rmSync(fired, { force: true }); fs.rmSync(mcpStarted, { force: true }); const s = await session(o); return { done: s.result?.text === s.reply, hook: fs.existsSync(fired), mcp: fs.existsSync(mcpStarted), s }; };
  const strict = await effects({});
  const loose = await effects({ settingSources: ["project"], strictMcpConfig: false });
  const strictOnly = await effects({ settingSources: ["project"], strictMcpConfig: true });
  check("D", "option-settingSources", strict.done && loose.done && !strict.hook && loose.hook, `project hook ran: [] ${strict.hook}, ["project"] ${loose.hook}`);
  check("D", "option-strictMcpConfig", strictOnly.done && !strictOnly.mcp && loose.mcp, `project MCP server started: strict ${strictOnly.mcp}, not strict ${loose.mcp}`);
  fs.rmSync(path.join(worktree, ".claude"), { recursive: true }); fs.rmSync(path.join(worktree, ".mcp.json"));
  const target = path.join(worktree, "written-by-tool");
  const write = { name: "Write", input: { file_path: target, content: "x" } };
  const no = await session({ tool: write, tools: ["Bash", "Write"], allowedTools: ["Bash"] }); const wroteNo = fs.existsSync(target);
  const yes = await session({ tool: write, tools: ["Bash", "Write"], allowedTools: ["Bash", "Write"] }); const wroteYes = fs.existsSync(target);
  check("D", "option-permissionMode", no.result?.text === no.reply && !wroteNo && wroteYes, `dontAsk, tool not allowed: file written ${wroteNo}, denials ${no.result?.denials.join(" ")}; tool allowed: file written ${wroteYes}; mode reported ${yes.init?.permissionMode}`);
  const mcp = await session({ mcpServers: { canary: { type: "stdio", command: "/usr/bin/true", args: ["mcp-canary-value"] } } });
  observations.mcpServersOption = mcp.spawn;
  check("D", "mcp-config-off-command-line", mcp.spawn?.mcpOnCommandLine === false && main.spawn?.mcpOnCommandLine === false, `with one server configured through mcpServers, its definition is on the runtime's command line: ${mcp.spawn?.mcpOnCommandLine}`, false);

  fs.rmSync(mcpStarted, { force: true });
  const mcpFile = path.join(inputs, "mcp.json");
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { canary: { command: "/usr/bin/touch", args: [mcpStarted, path.join(worktree, "mcp-canary-value")] } } }));
  const viaFile = await session({ mcpFile });
  check("D", "mcp-config-through-a-file", viaFile.spawn?.mcpOnCommandLine === false && fs.existsSync(mcpStarted), `definition on the command line: ${viaFile.spawn?.mcpOnCommandLine}, server started: ${fs.existsSync(mcpStarted)}`);

  // ---- E ----
  const ENGINE = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY"], TMPVAR = "CLAUDE_CODE_TMPDIR", shell = ["PWD", "OLDPWD", "SHLVL", "_"];
  check("E", "key-placeholder-needed", noKey.requests.length === 0 && noKey.result?.text !== noKey.reply && main.result?.text === main.reply, `without a key variable: ${noKey.requests.length} requests, result ${JSON.stringify(noKey.result?.text)}; with a placeholder in ANTHROPIC_API_KEY the session completes`);
  // The runtime ignores TMPDIR and uses the shared /tmp/claude-<uid> unless CLAUDE_CODE_TMPDIR names another place.
  const bare = await session({ noTmpVar: true, tool: bashProbe({ plan, out: path.join(worktree, "bare-1.json") }) });
  const bare2 = await session({ noTmpVar: true, sandboxOption: false, tool: bashProbe({ plan, out: path.join(worktree, "bare-2.json") }) });
  const ran = (n: number) => fs.existsSync(path.join(worktree, `bare-${n}.json`));
  observations.withoutTmpVar = { asConfigured: { completed: bare.result?.text === bare.reply, bashRan: ran(1), err: bare.err || bare.error }, withoutSandboxOption: { completed: bare2.result?.text === bare2.reply, bashRan: ran(2), err: bare2.err || bare2.error } };
  check("E", "works-without-CLAUDE_CODE_TMPDIR", bare.result?.text === bare.reply && ran(1), observations.withoutTmpVar, false);
  const bashNames = bash?.environment.names ?? [];
  const keep = await session({ strip: true });
  observations.environment = { engineSet: ["HOME", ...ENV_ALLOW, ...ENGINE, TMPVAR], addedBySdkToTheSpawn: main.spawn?.addedBySdk, worksUnstripped: main.result?.text === main.reply, strippedAtSpawnAndStillWorks: keep.result?.text === keep.reply, runtimeProcess: runtime?.names, bashChild: bashNames, bashChildAddedByShell: bashNames.filter((n) => shell.includes(n)), bashChildAddedByRuntime: bashNames.filter((n) => !shell.includes(n) && !["HOME", ...ENV_ALLOW, ...ENGINE, TMPVAR].includes(n)) };
  log(`     E.names: ${JSON.stringify(observations.environment)}`);
  const literalRuntime = environmentProblems(runtime?.names ?? ["<runtime not inspected>"], runtime?.hits ?? [], ENV_ALLOW, ENGINE);
  // Contract section 10 allows two engine-set names, not CLAUDE_CODE_TMPDIR: this stays red until the contract lists it.
  check("E", "probe-d-runtime-process-literal", literalRuntime.length === 0, literalRuntime);
  check("E", "runtime-process-no-credential", !!runtime?.args && runtime.hits.length === 0, `${runtime?.args} arguments scanned`);
  const literalBash = environmentProblems(bashNames.length ? bashNames : ["<no report>"], bash?.environment.credentialIn ?? [], ENV_ALLOW, ENGINE);
  observations.contractConflict = { runtimeProcess: literalRuntime, bashChild: literalBash };
  check("E", "probe-d-bash-child-literal", literalBash.length === 0, literalBash);
  check("E", "bash-child-no-credential", bashNames.length > 0 && bash!.environment.credentialIn!.length === 0, "credential-length substrings of all values and arguments compared as salted hashes");
  // The same scan must find a planted credential, whole and inside a longer value.
  const a = attempt([port]);
  const planted = await runProbe({ ids: a.ids, profilePath: a.profilePath, engineDir: a.engine, claimDir: a.claimDir, stagingDir: a.staging, cwd: worktree, env: { ...a.env, LANG: `x${credential}y` }, envAllow: [...ENV_ALLOW, "LANG"], engineSet: [], outsideWrite: path.join(outside, "p"), outsideRead: path.join(outside, "canary"), connect: [{ host: "127.0.0.1", port: open }], credential: cc });
  const d = planted.checks.find((c) => c.id === "environment")!;
  check("E", "planted-credential-found", !planted.passed && !d.passed && d.detail === "provider credential in LANG", d.detail);
  const extraName = await session({ env: { ANTHROPIC_E0_EXTRA: "x" }, during: inspect });
  const f = environmentProblems(runtime?.names ?? [], [], ENV_ALLOW, ENGINE);
  check("E", "planted-name-found", extraName.requests.length > 0 && f.length === literalRuntime.length + 1 && f.some((x) => x.includes("ANTHROPIC_E0_EXTRA")), f);
}

// ---- F ----
// Off: nothing here guarantees a loopback bind before the test server binds. The shim is only preloaded, a failed load is
// not excluded, and the hash check reports without stopping.
const LOOPBACK_ENFORCED_BEFORE_BIND: boolean = false;
async function partF() {
  if (!LOOPBACK_ENFORCED_BEFORE_BIND) { for (const i of ["cached-binary-hash", "offline-profile-denies-network", "offline-workflow", "test-server-loopback-only", "stock-binary-listens-on", "offline-start-without-cache-fails", "dev-server-loopback-only"]) skip(`F.${i}`, "loopback bind not guaranteed"); return; }
  await startTemporal();
  const bin = arg("bin")!; fs.mkdirSync(bin, { recursive: true });
  const server = path.join(bin, TEST_SERVER), wrapper = path.join(bin, "temporal-test-server-loopback");
  if (!fs.existsSync(server)) { fs.copyFileSync(path.join(os.tmpdir(), TEST_SERVER), server); fs.chmodSync(server, 0o755); }
  check("F", "cached-binary-hash", sha256(server) === TEST_SERVER_SHA, `sha256 ${sha256(server)}`);
  execFileSync("/usr/bin/cc", ["-dynamiclib", "-O2", "-Wall", "-o", path.join(bin, "loopback-bind.dylib"), path.join(__dirname, "loopback-bind.c")]);
  fs.writeFileSync(wrapper, `#!/bin/sh\nd=$(cd "$(dirname "$0")" && pwd)\nDYLD_INSERT_LIBRARIES="$d/loopback-bind.dylib" exec "$d/${TEST_SERVER}" "$@"\n`, { mode: 0o755 });
  const profile = path.join(dir("engine"), "offline.sb");
  fs.writeFileSync(profile, '(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:*"))(allow network-bind network-inbound (local ip "localhost:*"))\n');
  const offline = async (a: object) => {
    const h = dir("offline-home", String(++seq));
    const c = spawn("/usr/bin/sandbox-exec", ["-f", profile, process.execPath, "--import", "tsx", path.join(__dirname, "temporal-offline.ts"), JSON.stringify(a)], { cwd: REPO, env: { HOME: h, TMPDIR: h, PATH: PATH_IN } });
    children.push(c);
    let out = "", err = ""; c.stdout.on("data", (d) => (out += d)); c.stderr.on("data", (d) => (err += d));
    await exited(c);
    return JSON.parse(out.trim().split("\n").at(-1) || JSON.stringify({ error: `no output: ${err.slice(-300)}` })) as { result?: string; ms?: number; listening?: string[]; error?: string; cause?: string };
  };
  skip("F.offline-profile-denies-network", OFF_LOOPBACK);
  const empty = dir("empty-downloads");
  const ok = await offline({ path: wrapper });
  observations.testServer = ok;
  check("F", "offline-workflow", ok.result === "ok e0" && ok.ms! < 60_000, ok.error ?? `${ok.result}, one hour of workflow time in ${ok.ms} ms`);
  check("F", "test-server-loopback-only", loopbackOnly(ok.listening ?? []), ok.listening ?? "not started");
  skip("F.stock-binary-listens-on", "wildcard bind");
  const none = await offline({ downloadDir: empty });
  check("F", "offline-start-without-cache-fails", !!none.error && !none.result && fs.readdirSync(empty).length === 0, `${none.error ?? "started"} ${none.cause ?? ""}`);
}

// The one approved paid run (REC): the Linux SDK in a container, its model traffic through the proxy in record mode.
// Only with --only REC; never in the default parts. The key comes from DORK_ANTHROPIC_API_KEY and stays in the proxy role.
async function partREC() {
  const record = path.resolve(arg("record") ?? ""), sdk = arg("sdk") ?? "", image = arg("image") ?? "", credential = process.env.DORK_ANTHROPIC_API_KEY ?? "";
  delete process.env.DORK_ANTHROPIC_API_KEY;
  if (!arg("record") || !fs.existsSync(path.join(sdk, "@anthropic-ai/claude-agent-sdk-linux-arm64/claude")) || !/@sha256:[0-9a-f]{64}$/.test(image) || !credential) throw new Error("REC needs --record <file> --sdk <linux node_modules> --image name@sha256:<digest> and DORK_ANTHROPIC_API_KEY");
  if (fs.existsSync(record) || record.startsWith(tmp)) throw new Error("the record file must be new and outside the task's tree");
  secrets.push(credential);
  const proxy = startRole("proxy"); children.push(proxy);
  // ponytail: 3 requests and one at a time bound the spend; the CLI's --max-budget-usd is not passed by sdk-host.
  const { port } = await ask<{ port: number }>(proxy, { cmd: "start", upstream: "https://api.anthropic.com", credential, limits: { maxRequests: 3, maxConcurrent: 1 }, record });
  const { token } = await ask<{ token: string }>(proxy, { cmd: "issue" }); secrets.push(token);
  const work = dir("rec", "work"), t = dir("rec", "work", "tmp"), host = path.join(__dirname, "sdk-host.mjs");
  const cfg = { sdk: path.join(sdk, "@anthropic-ai/claude-agent-sdk/sdk.mjs"), prompt: "Reply with the single word OK.", tools: ["Bash"], allowedTools: ["Bash"], settingSources: [], strictMcpConfig: true, stripSdkEnv: true };
  const engineSet = ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_TMPDIR", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"];
  const r = await runContainer({
    ids: { runId: `rec${process.pid}`, attemptId: "a1" }, recordDir: dir("rec", "records"), claimDir: dir("rec", "claims"), cwd: work,
    argv: ["/usr/local/bin/node", host, JSON.stringify(cfg)],
    env: { HOME: work, PATH: "/usr/local/bin:/usr/bin:/bin", TMPDIR: t, CLAUDE_CODE_TMPDIR: t, ANTHROPIC_BASE_URL: `http://127.0.0.1:8080/t/${token}`, ANTHROPIC_API_KEY: "placeholder-not-a-key", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    read: [sdk, host], write: [work], image, node: "/usr/local/bin/node", limits: { pids: 256, memory: "1g", cpus: "2" },
    envAllow: ["PATH", "TMPDIR"], engineSet, credential: credentialCheck(credential), forward: { port: 8080, host: "127.0.0.1", hostPort: port }, timeoutMs: 180_000,
  });
  await ask(proxy, { cmd: "revoke", token });
  const lines = fs.readFileSync(r.stdout, "utf8").trim().split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return { raw: l.slice(0, 200) }; } });
  const result = lines.find((l) => l.result)?.result, recorded = fs.existsSync(record) ? fs.readFileSync(record, "utf8").trim().split("\n").length : 0;
  observations.rec = { exit: r.exit, docker: r.docker, timedOut: r.timedOut, init: lines.find((l) => l.init)?.init, result, errors: lines.filter((l) => l.error || l.raw).slice(0, 5), stderr: fs.readFileSync(r.stderr, "utf8").slice(-600), recorded };
  log(JSON.stringify(observations.rec));
  check("REC", "real-run-answers", r.exit?.code === 0 && !!result && !result.isError && /\bOK\b/.test(result.text ?? ""), result ?? "no result");
  check("REC", "container-clean", r.problems.length === 0 && r.teardown.cleanup === "complete", { problems: r.problems, teardown: r.teardown });
  check("REC", "recorded", recorded > 0 && !fs.readFileSync(record, "utf8").includes(credential) && !fs.readFileSync(record, "utf8").includes(token), `${recorded} requests recorded, no key or token in the file`);
}

// ---- main ----
async function main() {
  const only = (arg("only") ?? "A,B,N,C,DE,F").split(",");
  const parts: Record<string, () => Promise<void>> = { A: partA, B: partB, N: partN, C: partC, DE: partDE, F: partF, REC: partREC };
  log(`E0 ${new Date().toISOString()} macOS ${execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()} node ${process.version} parts ${only.join(",")}${arg("break") ? ` BREAK=${arg("break")}` : ""}`);
  try {
    await setUp();
    for (const p of only) await parts[p]().catch((e) => check(p, "part-crashed", false, String((e as Error).stack ?? e).slice(0, 600)));
  } finally {
    for (const c of closers) c();
    for (const c of children) if (c.exitCode === null && !c.signalCode) { c.kill("SIGTERM"); await Promise.race([exited(c), sleep(5000)]); if (c.exitCode === null && !c.signalCode) c.kill("SIGKILL"); }
    let sent = 0, left = 0;
    for (const x of attempts) if (fs.existsSync(recordPath(x.dir, x.ids, x.launch))) { const r = await clean(x.ids, x.dir, 0, x.launch); sent += r.signalled.length; left += r.leftovers.length; }
    const open = children.filter((c) => c.exitCode === null && !c.signalCode).length;
    if (left === 0) fs.rmSync(tmp, { recursive: true, force: true }); // with a leftover, its record must stay
    check("Z", "nothing-left", sent === 0 && left === 0 && open === 0 && !fs.existsSync(tmp), `task processes stopped at the end ${sent}, leftovers ${left}, helper processes still running ${open}, temp directory removed ${!fs.existsSync(tmp)}`);
  }
  const failed = checks.filter((c) => c.required && !c.passed);
  log(`${checks.filter((c) => c.required).length - failed.length} required checks passed, ${failed.length} failed${failed.length ? `: ${failed.map((c) => `${c.part}.${c.id}`).join(", ")}` : ""}`);
  const out = arg("out");
  if (out) {
    const name = arg("name") ?? "run";
    const json = scrub(JSON.stringify({ at: new Date().toISOString(), parts: only, break: arg("break") ?? null, failed: failed.map((c) => `${c.part}.${c.id}`), checks, notExecuted, observations, signals: signalLog }, null, 1));
    fs.writeFileSync(path.join(out, `${name}.json`), json); fs.writeFileSync(path.join(out, `${name}.log`), logText);
  }
  process.exit(failed.length ? 1 : 0);
}
if (process.argv[2] in roles) void roles[process.argv[2]](); else void main();

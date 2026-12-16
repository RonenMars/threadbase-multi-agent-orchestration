import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Duplex, PassThrough, Writable } from "node:stream";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { credentialCheck, PROBE_CHILD } from "../../permissions/probe";
import {
  assertNoContainer, containerLabels, containerName, INIT, policyProblems, runArgv, runContainer, scanProblems, teardownContainer,
  type ContainerRun, type ScanReport,
} from "./container";

const { scanProc, seal, unseal, channel } = require("./init.js") as {
  scanProc(procRoot: string, c: ReturnType<typeof credentialCheck>, own?: (read: () => string) => string): unknown[];
  seal(key: Buffer, dir: string, seq: number, o: object): string;
  unseal(key: Buffer, dir: string, seq: number, line: string): Record<string, unknown> | null;
  channel(key: Buffer, mine: string, theirs: string, r: NodeJS.ReadableStream, w: NodeJS.WritableStream, limits: object,
    on: { open?: () => Duplex; frame: (f: object) => void; bad: () => void }): { send(f: object): void; add(c: number, s: Duplex): void; close(): void };
};

// No docker anywhere: every test drives fake-docker.js. Everything here lives in one mkdtemp dir, removed by its exact path.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-ctr-")));
const SECRET = "sk-fake-planted-0123456789abcdef";
const IMAGE = `example/node-sdk@sha256:${"a".repeat(64)}`;
const runId = `t${process.pid}`;
let n = 0;
const fakes: string[] = [];
afterAll(() => {
  for (const d of fakes) for (const pid of read(d, "pids.log").split("\n").filter(Boolean)) try { process.kill(-Number(pid), "SIGKILL"); } catch {}
  fs.rmSync(root, { recursive: true, force: true });
});
const read = (d: string, f: string) => { try { return fs.readFileSync(path.join(d, f), "utf8"); } catch { return ""; } };
const node = (js: string) => [process.execPath, "-e", js];

function setup(mode: object = {}) {
  const dir = path.join(root, `s${++n}`);
  const sub = (s: string) => { const d = path.join(dir, s); fs.mkdirSync(d, { recursive: true }); return d; };
  const home = sub("home");
  for (const p of [".ssh", ".aws", ".config", "Library/Keychains", ".claude", ".claude-work", ".docker/run"]) fs.mkdirSync(path.join(home, p), { recursive: true });
  const fake = sub("fake");
  fakes.push(fake);
  fs.writeFileSync(path.join(fake, "mode.json"), JSON.stringify(mode));
  const docker = path.join(fake, "docker");
  fs.writeFileSync(docker, `#!/bin/sh\nFAKE_DIR='${fake}' exec '${process.execPath}' '${path.join(__dirname, "fake-docker.js")}' "$@"\n`, { mode: 0o755 });
  const work = sub("work");
  const o: ContainerRun = {
    ids: { runId, attemptId: `a${n}` }, recordDir: sub("records"), claimDir: sub("claims"), lockDirs: [sub("lock")],
    argv: node("process.exit(0)"), env: { HOME: work, PATH: "/usr/bin:/bin" }, cwd: work, read: [sub("input")], write: [work],
    image: IMAGE, node: process.execPath, limits: { pids: 256, memory: "2g", cpus: "1.5" },
    envAllow: ["PATH"], engineSet: [], credential: credentialCheck(SECRET), timeoutMs: 15_000, scanMs: 50, docker, home,
  };
  const calls = () => read(fake, "calls.log").split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  return { o, dir, sub, home, fake, calls };
}
const pairs = (argv: string[], flag: string) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

it("names the container after the attempt and labels it with the ids", () => {
  const ids = { runId: "run-1", attemptId: "build_2" };
  expect(containerName(ids)).toBe("tb.attempt.run-1.build_2");
  expect(containerLabels(ids)).toEqual({ "tb.run": "run-1", "tb.attempt": "build_2", "tb.marker": "tb.attempt.run-1.build_2" });
  const { o } = setup();
  const argv = runArgv(o, "/io");
  expect(pairs(argv, "--name")).toEqual([containerName(o.ids)]);
  expect(pairs(argv, "--label")).toEqual(Object.entries(containerLabels(o.ids)).map(([k, v]) => `${k}=${v}`));
  expect(() => containerName({ runId: "a.b", attemptId: "c" })).toThrow();
});

it("runs disposable and locked down, with only the declared mounts at their own paths", () => {
  const { o } = setup();
  o.forward = { port: 8080, host: "127.0.0.1", hostPort: 9 };
  const argv = runArgv(o, "/rec/io");
  expect(argv[0]).toBe("run");
  for (const f of ["--rm", "--read-only"]) expect(argv).toContain(f);
  expect(pairs(argv, "--pull")).toEqual(["never"]);
  expect(pairs(argv, "--network")).toEqual(["none"]);
  expect(pairs(argv, "--cap-drop")).toEqual(["ALL"]);
  expect(pairs(argv, "--cap-add")).toEqual(["SETUID", "SETGID"]);
  expect(pairs(argv, "--security-opt")).toEqual(["no-new-privileges"]);
  expect(pairs(argv, "--user")).toEqual(["0:0"]); // init only: the task runs as the run's user
  expect(pairs(argv, "--pids-limit")).toEqual(["256"]);
  expect(pairs(argv, "--memory")).toEqual(["2g"]);
  expect(pairs(argv, "--cpus")).toEqual(["1.5"]);
  expect(pairs(argv, "--workdir")).toEqual([o.cwd]);
  expect(pairs(argv, "--entrypoint")).toEqual([o.node]);
  expect(argv.slice(-4)).toEqual([IMAGE, INIT, "/rec/io/config.json", `${process.getuid!()}:${process.getgid!()}`]);
  expect(runArgv({ ...o, user: "501:20" }, "/rec/io").at(-1)).toBe("501:20");
  const b = (p: string, ro: boolean) => `type=bind,source=${p},target=${p}${ro ? ",readonly" : ""}`;
  expect(pairs(argv, "--mount").sort()).toEqual([b(INIT, true), b(PROBE_CHILD, true), b(o.read[0], true), b(o.write[0], false), b("/rec/io", false)].sort());
  for (const f of ["-p", "--publish", "-P", "--publish-all", "--privileged", "-e", "--env", "--env-file", "-v", "--volume", "--network=host", "--ipc", "--pid"])
    expect(argv).not.toContain(f);
  expect(argv.filter((a) => a.startsWith("-"))).toEqual([
    "--rm", "--pull", "--name", "--label", "--label", "--label", "--network", "--read-only", "--cap-drop", "--cap-add", "--cap-add", "--security-opt", "--user",
    "--pids-limit", "--memory", "--cpus", "--interactive", ...Array(5).fill("--mount"), "--workdir", "--entrypoint",
  ]);
});

it("refuses images not pinned by digest, a root or odd user, bad limits and a relative node", () => {
  const { o } = setup();
  expect(policyProblems(o)).toEqual([]);
  const bad = (over: Partial<ContainerRun>) => policyProblems({ ...o, ...over });
  for (const image of ["example/node-sdk", "example/node-sdk:24", "example/node-sdk:latest", `example/node-sdk:latest@sha256:${"a".repeat(64)}`, `example/node-sdk@sha256:${"a".repeat(63)}`, `Example/x@sha256:${"a".repeat(64)}`])
    expect(bad({ image }).join()).toMatch(/image/);
  for (const user of ["0:0", "00:20", "root", "501", "501:20:1"]) expect(bad({ user }).join()).toMatch(/user/);
  expect(bad({ user: "501:20" })).toEqual([]);
  for (const limits of [{ pids: 0, memory: "2g", cpus: "1" }, { pids: 1.5, memory: "2g", cpus: "1" }, { pids: 9, memory: "", cpus: "1" }, { pids: 9, memory: "0", cpus: "1" }, { pids: 9, memory: "2g", cpus: "0" }, { pids: 9, memory: "2g", cpus: "x" }])
    expect(bad({ limits }).join()).toMatch(/limit/);
  expect(bad({ node: "node" }).join()).toMatch(/node/);
  expect(bad({ argv: [] }).join()).toMatch(/argv/);
});

it("refuses mounts of protected home paths, the docker socket, the claim, lock and record dirs, and odd paths", () => {
  const { o, home, sub } = setup();
  const mount = (p: string) => policyProblems({ ...o, read: [p] }).join();
  for (const p of [".ssh", ".aws", ".config", "Library/Keychains", ".claude", ".claude-work", ".docker", ".docker/run", ".ssh/../.aws"].map((s) => path.join(home, s)))
    expect(mount(p)).toMatch(/mount/);
  expect(mount(home)).toMatch(/overlaps/);
  expect(mount(path.dirname(home))).toMatch(/overlaps/);
  expect(mount("/")).toMatch(/overlaps/);
  expect(mount(fs.realpathSync("/var/run"))).toMatch(/docker\.sock/);
  for (const p of [o.claimDir, o.lockDirs![0], o.recordDir, path.join(o.claimDir, "x")]) { fs.mkdirSync(p, { recursive: true }); expect(mount(p)).toMatch(/overlaps/); }
  const link = path.join(sub("l"), "ln");
  fs.symlinkSync(sub("t"), link);
  for (const p of ["relative/dir", path.join(sub("c"), "a,b"), link, path.join(home, "missing")]) expect(mount(p)).toMatch(/mount/);
  fs.mkdirSync(path.join(sub("c"), "a,b"));
  expect(mount(path.join(sub("c"), "a,b"))).toMatch(/plain absolute/);
  expect(policyProblems({ ...o, write: [path.join(home, ".ssh")] }).join()).toMatch(/mount/);
  for (const forward of [{ port: 1, host: "0.0.0.0", hostPort: 2 }, { port: 0, host: "127.0.0.1", hostPort: 2 }, { port: 1, host: "127.0.0.1", hostPort: 65536 }, { port: 1.5, host: "127.0.0.1", hostPort: 2 }])
    expect(policyProblems({ ...o, forward: forward as ContainerRun["forward"] }).join()).toMatch(/forward/);
  expect(policyProblems({ ...o, forward: { port: 8080, host: "127.0.0.1", hostPort: 65535 } })).toEqual([]);
  expect(policyProblems({ ...o, cwd: sub("elsewhere") }).join()).toMatch(/cwd/);
  expect(mount(sub("fine"))).toBe("");
  fs.mkdirSync(`${o.claimDir}-sibling`);
  expect(mount(`${o.claimDir}-sibling`)).toBe("");
});

it("refuses env names outside the allowed set and the credential in any value, before docker runs", async () => {
  const { o, calls } = setup();
  const env = (e: Record<string, string>, engineSet: string[] = []) => policyProblems({ ...o, env: { ...o.env, ...e }, engineSet }).join();
  expect(env({ TB_INPUT_X: "1", TMPDIR: "/t", CLAUDE_CODE_TMPDIR: "/t" })).toBe("");
  expect(env({ HOSTNAME: "x" })).toMatch(/name outside env\[\] HOSTNAME/);
  expect(env({ ANTHROPIC_API_KEY: "placeholder" })).toMatch(/provider-prefixed name ANTHROPIC_API_KEY/);
  expect(env({ ANTHROPIC_BASE_URL: "http://127.0.0.1:1/t/x" }, ["ANTHROPIC_BASE_URL"])).toBe("");
  expect(env({ PATH: `/bin:${SECRET}` })).toMatch(/provider credential in PATH/);
  expect(env({ PATH: `/bin:${SECRET}` })).not.toContain(SECRET);
  await expect(runContainer({ ...o, env: { ...o.env, HOSTNAME: "x" } })).rejects.toMatchObject({ code: "EPOLICY" });
  expect(calls()).toEqual([]);
  expect(fs.readdirSync(o.claimDir)).toEqual([]);
});

it("passes the task exactly its env: nothing from docker, the image or init", async () => {
  const { o, fake } = setup();
  // init runs with the fake's FAKE_DIR and the CLI's HOME; the task must see neither. macOS's own node adds
  // __CF_USER_TEXT_ENCODING to itself at startup, even from `env -i` (checked); Linux has no such name.
  const r = await runContainer({ ...o, env: { ...o.env, TB_INPUT_X: "1" }, argv: node("process.stdout.write(Object.keys(process.env).filter((n) => n !== '__CF_USER_TEXT_ENCODING').sort().join() + ' ' + process.env.HOME)") });
  expect(fs.readFileSync(r.stdout, "utf8")).toBe(`HOME,PATH,TB_INPUT_X ${o.env.HOME}`);
  expect(r.exit).toEqual({ code: 0, signal: null });
  expect(r.problems).toEqual([]);
  // Each docker CLI call gets PATH and HOME, nothing of this process's environment (the fake's /bin/sh wrapper adds the rest).
  for (const c of ["run", "rm", "ps"]) expect(read(fake, `env-${c}.log`).trim()).toBe("FAKE_DIR,HOME,PATH,PWD,SHLVL");
  fs.writeFileSync(path.join(fake, "mode.json"), JSON.stringify({ noise: true }));
  expect((await runContainer({ ...o, ids: { runId, attemptId: `noise${n}` } })).problems).toEqual(["unexpected output from the container"]);
  // A line past the frame bound is dropped, and every frame after it is out of sequence: fail closed, nothing believed.
  fs.writeFileSync(path.join(fake, "mode.json"), JSON.stringify({ noise: "long" }));
  const long = await runContainer({ ...o, ids: { runId, attemptId: `long${n}` } });
  expect(long).toMatchObject({ exit: null, teardown: { cleanup: "complete" } });
  expect(long.problems).toEqual(expect.arrayContaining(["unexpected output from the container", "no exit report"]));
});

it("scans a /proc tree: finds a planted secret in env and argv, passes a clean tree, fails closed on what it cannot read", () => {
  const proc = path.join(root, `proc${++n}`);
  const make = (pid: string, files: Record<string, string>) => {
    fs.mkdirSync(path.join(proc, pid), { recursive: true });
    for (const [f, s] of Object.entries(files)) fs.writeFileSync(path.join(proc, pid, f), s);
  };
  make("1", { stat: "1 (node) S 0", environ: "PATH=/usr/bin\0HOME=/w\0", cmdline: "node\0/init.js\0" });
  make("self", { stat: "1 (node) S 0", environ: `X=${SECRET}\0`, cmdline: "node\0" });
  const c = credentialCheck(SECRET);
  expect(scanProc(proc, c)).toEqual([{ pid: 1, names: ["PATH", "HOME"], credentialIn: [] }]);
  make("42", { stat: "42 (sh) S 1", environ: `A=1\0LEAK=x${SECRET}y\0`, cmdline: "sh\0" });
  make("43", { stat: "43 (cat) S 1", environ: "A=1\0", cmdline: `cat\0--key=${SECRET}\0` });
  make("50", { stat: "50 (a) Z) S 1", environ: "", cmdline: "" });
  make("51", { stat: "51 (zz) Z 1", environ: "", cmdline: "" });
  make("60", {});
  make("70", { stat: "70 (x) S 1", environ: "A=1\0", cmdline: "x\0" });
  fs.chmodSync(path.join(proc, "70", "environ"), 0);
  const out = JSON.stringify(scanProc(proc, c));
  expect(JSON.parse(out)).toEqual([
    { pid: 1, names: ["PATH", "HOME"], credentialIn: [] },
    { pid: 42, names: ["A", "LEAK"], credentialIn: ["LEAK"] },
    { pid: 43, names: ["A"], credentialIn: ["argv[1]"] },
    { pid: 50, unreadable: true },
    { pid: 70, unreadable: true },
  ]);
  expect(out).not.toContain(SECRET);
  // Its own entry, and only that, is read through own (as root in the container: init's /proc files are root's).
  const own: string[] = [];
  make(String(process.pid), { stat: `${process.pid} (node) S 0`, environ: "PATH=/usr/bin\0", cmdline: "node\0" });
  expect(scanProc(proc, c, (r: () => string) => { own.push(r()); return own.at(-1)!; })).toContainEqual({ pid: process.pid, names: ["PATH"], credentialIn: [] });
  expect(own).toEqual([`${process.pid} (node) S 0`, "PATH=/usr/bin\0", "node\0"]);
});

it("judges the scans: strict root, reviewed names below, the credential nowhere, nothing before the task", () => {
  const o = { envAllow: ["PATH"], engineSet: ["ANTHROPIC_BASE_URL"] };
  const clean: ScanReport[] = [
    { scan: "before", self: 1, root: null, members: [{ pid: 1, names: ["PATH", "HOSTNAME", "NODE_VERSION"], credentialIn: [] }] },
    { scan: "during", self: 1, root: 7, members: [{ pid: 1, names: [], credentialIn: [] }, { pid: 7, names: ["HOME", "PATH", "ANTHROPIC_BASE_URL", "TB_INPUT_A"], credentialIn: [] }, { pid: 9, names: ["CLAUDE_CODE_SESSION_ID", "ANTHROPIC_BASE_URL", "PWD"], credentialIn: [] }] },
    { scan: "after", self: 1, root: 7, members: [{ pid: 1, names: [], credentialIn: [] }] },
  ];
  expect(scanProblems(clean, o)).toEqual([]);
  const bad: ScanReport[] = [
    { scan: "before", self: 1, root: null, members: [{ pid: 1, names: [], credentialIn: ["argv[2]"] }, { pid: 5, names: ["PATH"], credentialIn: [] }] },
    { scan: "during", self: 1, root: 7, members: [{ pid: 1, names: [], credentialIn: [] }, { pid: 7, names: ["HOME", "PWD"], credentialIn: ["HOME"] }, { pid: 9, names: ["ANTHROPIC_API_KEY", "PWD"], credentialIn: [] }, { pid: 10, unreadable: true }] },
  ];
  expect(scanProblems(bad, o)).toEqual([
    "before 1: provider credential in argv[2]",
    "before 5: a process before the task",
    "during 7: name outside env[] PWD",
    "during 7: provider credential in HOME",
    "during 9: provider-prefixed name ANTHROPIC_API_KEY",
    "during 10: environment unreadable",
    "no after scan",
  ]);
  // The same finding on every periodic scan is reported once.
  const again = { ...bad[1], members: [{ pid: 1, names: [] }, { pid: 9, names: ["ANTHROPIC_API_KEY"] }] };
  expect(scanProblems([bad[0], bad[1], bad[1], again], o).filter((p) => p.startsWith("during 9"))).toEqual(["during 9: provider-prefixed name ANTHROPIC_API_KEY"]);
  expect(scanProblems([{ scan: "before", self: 1, root: null, members: [] }, { scan: "after", self: 1, root: 7, members: [] }], o)).toEqual(["before: the scan does not see init itself", "after: the scan does not see init itself"]);
});

it("reports the planted secret found by the in-container scan", async () => {
  const { o } = setup({ plant: SECRET });
  const r = await runContainer({ ...o, argv: node("setTimeout(() => {}, 400)") });
  expect(r.problems).toEqual(expect.arrayContaining(["before 4242: provider credential in LEAK", "before 4242: a process before the task", "during 4242: provider credential in LEAK", "after 4242: provider credential in LEAK"]));
  expect(JSON.stringify(r)).not.toContain(SECRET);
  expect(fs.readFileSync(path.join(o.recordDir, `${containerName(o.ids)}.container.out`), "utf8")).not.toContain(SECRET);
});

it("tears down by name on success, releases the claim, and refuses the ids again", async () => {
  const { o, calls } = setup();
  const name = containerName(o.ids);
  const r = await runContainer({ ...o, argv: node("process.stdout.write('ok'); process.stderr.write('e')") });
  expect(r).toMatchObject({ exit: { code: 0, signal: null }, docker: { code: 0 }, timedOut: false, problems: [], teardown: { cleanup: "complete", leftovers: [] } });
  expect([fs.readFileSync(r.stdout, "utf8"), fs.readFileSync(r.stderr, "utf8")]).toEqual(["ok", "e"]);
  expect(calls().map((c) => c.slice(0, 3))).toEqual([["ps", "-a", "-q"], ["run", "--rm", "--pull"], ["rm", "-f", name], ["ps", "-a", "-q"]]);
  expect(calls()[3]).toContain(`label=tb.marker=${name}`);
  expect(fs.readdirSync(o.claimDir)).toEqual([]);
  await assertNoContainer(o.ids, o.claimDir, o.docker);
  await expect(runContainer(o)).rejects.toMatchObject({ code: "EEXIST" });
  expect(fs.readdirSync(o.claimDir)).toEqual([]);
  expect(calls().length).toBe(6); // run 4, assertNoContainer 1, and the refused rerun only listed containers
  const ids = { runId, attemptId: `held${n}` }, claim = path.join(o.claimDir, `${containerName(ids)}.launching`);
  fs.writeFileSync(claim, "");
  await expect(assertNoContainer(ids, o.claimDir, o.docker)).rejects.toMatchObject({ code: "EEXIST" });
  await expect(runContainer({ ...o, ids })).rejects.toMatchObject({ code: "EEXIST" });
  expect(calls().length).toBe(6);
  expect(fs.existsSync(claim)).toBe(true);
});

it("tears down on a failing task and on a failing docker run", async () => {
  const a = setup();
  const r = await runContainer({ ...a.o, argv: node("process.exit(3)") });
  expect(r).toMatchObject({ exit: { code: 3 }, docker: { code: 3 }, teardown: { cleanup: "complete" } });
  expect(a.calls().map((c) => c[0])).toEqual(["ps", "run", "rm", "ps"]);
  const b = setup({ run: "fail" });
  const s = await runContainer(b.o);
  expect(s).toMatchObject({ exit: null, docker: { code: 125 }, teardown: { cleanup: "complete" } });
  expect(s.problems).toContain("no exit report");
  expect(read(b.o.recordDir, `${containerName(b.o.ids)}.container.err`)).toContain("fake failure");
  expect(b.calls().map((c) => c[0])).toEqual(["ps", "run", "rm", "ps"]);
  expect(fs.readdirSync(b.o.claimDir)).toEqual([]);
});

it("init runs the task as the run's uid:gid, never its own, and the task's files are that uid's", async () => {
  const { o } = setup();
  const [uid, gid] = [process.getuid!(), process.getgid!()];
  const made = path.join(o.write[0], "made");
  const argv = node(`require("fs").writeFileSync(${JSON.stringify(made)}, "x"); process.stdout.write(process.cwd())`);
  const r = await runContainer({ ...o, argv });
  expect([r.exit, r.problems, fs.readFileSync(r.stdout, "utf8")]).toEqual([{ code: 0, signal: null }, [], o.cwd]);
  for (const f of [made, r.stdout]) expect(fs.statSync(f).uid).toBe(uid);
  // Not root here, so init cannot become another uid: it refuses before opening anything, and the task never runs.
  fs.rmSync(made);
  const u = await runContainer({ ...o, ids: { runId, attemptId: `uid${n}` }, user: `${uid + 1}:${gid}`, argv });
  expect([u.exit, fs.existsSync(u.stdout), fs.existsSync(made)]).toEqual([null, false, false]);
  expect(read(o.recordDir, `${containerName({ runId, attemptId: `uid${n}` })}.container.err`)).toContain('{"error":"EPERM"}');
  // Its own uid with another gid: init gets as far as the task's spawn, which cannot take that gid.
  const g = await runContainer({ ...o, ids: { runId, attemptId: `gid${n}` }, user: `${uid}:${gid + 1}`, argv });
  expect([g.exit, fs.existsSync(g.stdout), fs.existsSync(made)]).toEqual([null, true, false]);
  expect(read(o.recordDir, `${containerName({ runId, attemptId: `gid${n}` })}.container.err`)).toContain('{"error":"EPERM"}');
});

it("tears down on a timeout: the client is stopped and rm -f ends the container's processes", async () => {
  const { o, fake, calls } = setup();
  const t = Date.now();
  const r = await runContainer({ ...o, argv: ["/bin/sleep", "30"], timeoutMs: 1500, scanMs: 60_000 }); // no scan writes: only the kill ends the client
  expect(Date.now() - t).toBeLessThan(10_000);
  expect(r).toMatchObject({ timedOut: true, exit: null, teardown: { cleanup: "complete" } });
  expect(calls().map((c) => c[0])).toEqual(["ps", "run", "rm", "ps"]);
  const pid = Number(read(fake, "pids.log").trim());
  await new Promise((res) => setTimeout(res, 200));
  expect(alive(pid)).toBe(false);
});

it("reports an incomplete teardown with its leftovers and keeps the claim", async () => {
  for (const [ps, left] of [["stuck", "deadbeef"], ["fail", "docker ps failed"]]) {
    const { o } = setup({ ps });
    expect(await teardownContainer(o.ids, o.docker)).toEqual({ cleanup: "incomplete", leftovers: [expect.stringContaining(left)] });
    await expect(assertNoContainer(o.ids, o.claimDir, o.docker)).rejects.toMatchObject({ code: "EEXIST" });
  }
  const { o } = setup({ ps: "stuck" });
  const r = await runContainer(o);
  expect(r.teardown).toEqual({ cleanup: "incomplete", leftovers: ["deadbeef"] });
  expect(fs.readdirSync(o.claimDir)).toEqual([`${containerName(o.ids)}.launching`]);
  await expect(assertNoContainer(o.ids, o.claimDir, o.docker)).rejects.toMatchObject({ code: "EEXIST" });
});

const freePort = async () => {
  const f = net.createServer();
  const port = await new Promise<number>((r) => f.listen(0, "127.0.0.1", () => r((f.address() as net.AddressInfo).port)));
  await new Promise((r) => f.close(r));
  return port;
};
async function loopback(onSocket: (s: net.Socket) => void) {
  const open = new Set<net.Socket>(), server = net.createServer((s) => { open.add(s); onSocket(s); });
  const hostPort = await new Promise<number>((r) => server.listen(0, "127.0.0.1", () => r((server.address() as net.AddressInfo).port)));
  return { hostPort, close: () => new Promise((r) => { for (const s of open) s.destroy(); server.close(r); }) };
}

it("seals the channel: a frame opens only with its key, direction and position", () => {
  const key = randomBytes(32), line = seal(key, "i", 3, { exit: { code: 0 } }).trimEnd();
  expect(line).toMatch(/^[0-9a-f]{64} \{/);
  expect(unseal(key, "i", 3, line)).toEqual({ exit: { code: 0 } });
  const wrong: [Buffer, string, number, string][] = [
    [randomBytes(32), "i", 3, line], [key, "h", 3, line], [key, "i", 4, line], [key, "i", 2, line],
    [key, "i", 3, line.replace("0}}", "1}}")], [key, "i", 3, ` ${line}`], [key, "i", 3, line.replace(" ", "\t")], [key, "i", 3, "x"], [key, "i", 3, `${"0".repeat(64)} {}`], [key, "i", 3, `${"z".repeat(64)} {}`],
  ];
  for (const [k, d, q, l] of wrong) expect(unseal(k, d, q, l)).toBeNull();
});

it("tunnels 127.0.0.1:<port> in the container to the host's loopback port over the container's stdio", async () => {
  const { o, fake } = setup();
  const seen: string[] = [];
  const p = await loopback((s) => s.on("data", (d) => { seen.push(String(d)); s.end(`pong:${d}`); }));
  const port = await freePort();
  try {
    const r = await runContainer({ ...o, forward: { port, host: "127.0.0.1", hostPort: p.hostPort }, argv: node(`const s = require("net").connect(${port}, "127.0.0.1", () => s.write("ping")); s.on("data", (d) => process.stdout.write(String(d)));`) });
    expect(fs.readFileSync(r.stdout, "utf8")).toBe("pong:ping");
    expect(seen).toEqual(["ping"]);
    expect(r.problems).toEqual([]);
    expect(read(fake, "calls.log")).toContain('"--interactive"');
    // The record holds the reports only, no tunnelled byte: a request carries the proxy token.
    const record = read(o.recordDir, `${containerName(o.ids)}.container.out`);
    expect(record).toContain('"exit"');
    expect(record).not.toMatch(/"t":|cGluZw|ping/);
  } finally { await p.close(); }
});

it("carries a payload larger than a frame both ways, and refuses connections past the bound", async () => {
  const { o } = setup();
  const p = await loopback((s) => s.on("data", (d) => s.write(d)));
  const port = await freePort();
  const js = `const net = require("net"), big = Buffer.alloc(1 << 20, 7);
let got = 0; const s = net.connect(${port}, "127.0.0.1", () => s.write(big));
s.on("data", (d) => { got += d.length; if (got === big.length) many(); });
function many() {
  let replied = 0, refused = 0;
  for (let i = 0; i < 17; i++) { const c = net.connect(${port}, "127.0.0.1", () => c.write("x")); c.on("data", () => replied++).on("close", () => { if (!c.bytesRead) refused++; }).on("error", () => {}); }
  setTimeout(() => { process.stdout.write(JSON.stringify({ got, replied, refused })); process.exit(0); }, 1500);
}`;
  try {
    const r = await runContainer({ ...o, forward: { port, host: "127.0.0.1", hostPort: p.hostPort }, argv: node(js) });
    // The big connection stays open, so 15 more fit under the bound of 16; the other 2 are closed unanswered.
    expect(JSON.parse(fs.readFileSync(r.stdout, "utf8"))).toEqual({ got: 1 << 20, replied: 15, refused: 2 });
    expect(r.problems).toEqual([]);
  } finally { await p.close(); }
});

it("closes every tunnelled connection on a timeout", async () => {
  const { o } = setup();
  const closed: string[] = [];
  const p = await loopback((s) => { s.write("hi"); s.on("close", () => closed.push("closed")); });
  const port = await freePort();
  try {
    const r = await runContainer({ ...o, timeoutMs: 1500, forward: { port, host: "127.0.0.1", hostPort: p.hostPort }, argv: node(`require("net").connect(${port}, "127.0.0.1").on("data", (d) => process.stdout.write(String(d))); setTimeout(() => {}, 30000);`) });
    expect(r).toMatchObject({ timedOut: true, teardown: { cleanup: "complete" } });
    expect(fs.readFileSync(r.stdout, "utf8")).toBe("hi");
    await new Promise((res) => setTimeout(res, 100));
    expect(closed).toEqual(["closed"]);
  } finally { await p.close(); }
});

it("init refuses input that is not the host's next frame and says so in a sealed frame", async () => {
  const dir = path.join(root, `init${++n}`), proc = path.join(dir, "proc");
  fs.mkdirSync(proc, { recursive: true });
  const config = path.join(dir, "config.json");
  fs.writeFileSync(config, JSON.stringify({
    argv: node("setTimeout(() => {}, 300)"), env: { PATH: "/usr/bin" }, cwd: dir, credential: credentialCheck(SECRET), scanMs: 1000,
    channel: { maxLine: 1 << 20, chunk: 1 << 16, maxConns: 16, maxBuffered: 1 << 22 }, out: { stdout: path.join(dir, "o"), stderr: path.join(dir, "e") },
  }));
  const key = randomBytes(32), child = spawn(process.execPath, [INIT, config, `${process.getuid!()}:${process.getgid!()}`, proc], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (d) => (out += d));
  child.stdin.write(`${key.toString("hex")}\n`);
  child.stdin.write(seal(key, "h", 5, { t: "c", c: 0 })); // sealed, but for another position: a replay
  await new Promise((r) => child.once("close", r));
  const frames = out.trimEnd().split("\n").map((l, i) => unseal(key, "i", i, l));
  expect(frames.every(Boolean)).toBe(true);
  expect(frames).toContainEqual({ problem: "init: input that is not the host's" });
  expect(frames.at(-1)).toEqual({ exit: { code: 0, signal: null } });
  const { o } = setup({ inject: true }); // the same, through runContainer: the fake docker adds a line after the key
  const r = await runContainer(o);
  expect(r.exit).toEqual({ code: 0, signal: null });
  expect(r.problems).toEqual(["init: input that is not the host's"]);
});

const tick = () => new Promise((r) => setImmediate(r));
// A socket that takes bytes and never finishes writing them: a peer that stopped reading.
const stuck = () => new Duplex({ read() {}, write() {} });

it("channel: frames data by the chunk, bounds the connections and a peer's backlog, and stops at an over-long line", async () => {
  const key = randomBytes(32), r = new PassThrough(), w = new PassThrough(), limits = { maxLine: 1000, chunk: 300, maxConns: 2, maxBuffered: 500 };
  let bad = 0;
  const frames = () => String(w.read() ?? "").split("\n").filter(Boolean);
  let seq = 0;
  const sent = () => frames().map((l) => unseal(key, "h", seq++, l));
  const ch = channel(key, "h", "i", r, w, limits, { open: stuck, frame: () => {}, bad: () => bad++ });
  r.write(seal(key, "i", 0, { t: "o", c: 7 }) + seal(key, "i", 1, { t: "o", c: 8 }) + seal(key, "i", 2, { t: "o", c: 9 }));
  await tick();
  expect(sent()).toEqual([{ t: "c", c: 9 }]); // the third open is past maxConns
  r.write(seal(key, "i", 3, { t: "d", c: 7, d: Buffer.alloc(400).toString("base64") }));
  await tick();
  expect(sent()).toEqual([]);
  r.write(seal(key, "i", 4, { t: "d", c: 7, d: Buffer.alloc(200).toString("base64") })); // 600 queued: past maxBuffered
  await tick();
  expect(sent()).toEqual([{ t: "c", c: 7 }]);
  const s = stuck();
  ch.add(5, s);
  s.push(Buffer.alloc(700, 1));
  await tick();
  expect(sent().map((f) => Buffer.from(String(f!.d), "base64").length)).toEqual([300, 300, 100]);
  const e = stuck();
  ch.add(6, e);
  e.destroy(new Error("reset")); // a reset connection is closed, not thrown
  await tick();
  expect(sent()).toEqual([{ t: "c", c: 6 }]);
  r.write("x".repeat(1001));
  r.write(`${seal(key, "i", 5, { t: "c", c: 8 })}y\n`);
  await tick();
  expect(bad).toBe(1); // the reading stopped at the long line: nothing after it is read
  ch.close();
  expect(s.destroyed).toBe(true);
});

it("channel: pauses its connections while the channel's writer is full", async () => {
  const done: (() => void)[] = [], w = new Writable({ highWaterMark: 1, write(_c, _e, cb) { done.push(cb); } });
  const ch = channel(randomBytes(32), "i", "h", new PassThrough(), w, { maxLine: 1000, chunk: 300, maxConns: 2, maxBuffered: 500 }, { frame: () => {}, bad: () => {} });
  const s = stuck();
  ch.add(0, s);
  expect(s.isPaused()).toBe(false);
  ch.send({ scan: "during" });
  expect(s.isPaused()).toBe(true);
  done.shift()!();
  await tick();
  expect(s.isPaused()).toBe(false);
});

it("closes the task's connection when the host's port refuses it", async () => {
  const { o } = setup();
  const [port, hostPort] = [await freePort(), await freePort()];
  const r = await runContainer({ ...o, forward: { port, host: "127.0.0.1", hostPort }, argv: node(`require("net").connect(${port}, "127.0.0.1").on("close", () => process.stdout.write("closed"));`) });
  expect(fs.readFileSync(r.stdout, "utf8")).toBe("closed");
  expect(r.problems).toEqual([]);
});

it("init exits without starting the task when stdin does not open with a key line", async () => {
  const dir = path.join(root, `nokey${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ argv: node(`require("fs").writeFileSync(${JSON.stringify(path.join(dir, "ran"))}, "")`), env: {}, cwd: dir, credential: credentialCheck(SECRET), scanMs: 1000, channel: {}, out: { stdout: path.join(dir, "o"), stderr: path.join(dir, "e") } }));
  const child = spawn(process.execPath, [INIT, path.join(dir, "config.json"), `${process.getuid!()}:${process.getgid!()}`, dir], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.stdin.write("z".repeat(100)); // no newline, and stdin stays open: the read is bounded
  const code = await new Promise((r) => child.once("exit", r));
  child.stdin.destroy();
  expect([code, out, err, fs.existsSync(path.join(dir, "ran"))]).toEqual([125, "", '{"error":"ENOKEY"}\n', false]);
});

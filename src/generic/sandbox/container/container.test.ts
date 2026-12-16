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

const { scanProc } = require("./init.js") as { scanProc(procRoot: string, c: ReturnType<typeof credentialCheck>): unknown[] };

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
  const { o, sub } = setup();
  o.forward = { port: 8080, socket: path.join(sub("sock"), "proxy.sock") };
  const argv = runArgv(o, "/rec/io");
  expect(argv[0]).toBe("run");
  for (const f of ["--rm", "--read-only"]) expect(argv).toContain(f);
  expect(pairs(argv, "--pull")).toEqual(["never"]);
  expect(pairs(argv, "--network")).toEqual(["none"]);
  expect(pairs(argv, "--cap-drop")).toEqual(["ALL"]);
  expect(pairs(argv, "--security-opt")).toEqual(["no-new-privileges"]);
  expect(pairs(argv, "--user")).toEqual([`${process.getuid!()}:${process.getgid!()}`]);
  expect(pairs(argv, "--pids-limit")).toEqual(["256"]);
  expect(pairs(argv, "--memory")).toEqual(["2g"]);
  expect(pairs(argv, "--cpus")).toEqual(["1.5"]);
  expect(pairs(argv, "--workdir")).toEqual([o.cwd]);
  expect(pairs(argv, "--entrypoint")).toEqual([o.node]);
  expect(argv.slice(-3)).toEqual([IMAGE, INIT, "/rec/io/config.json"]);
  const b = (p: string, ro: boolean) => `type=bind,source=${p},target=${p}${ro ? ",readonly" : ""}`;
  expect(pairs(argv, "--mount").sort()).toEqual([b(INIT, true), b(PROBE_CHILD, true), b(o.read[0], true), b(path.dirname(o.forward.socket), true), b(o.write[0], false), b("/rec/io", false)].sort());
  for (const f of ["-p", "--publish", "-P", "--publish-all", "--privileged", "-e", "--env", "--env-file", "-v", "--volume", "--cap-add", "--network=host", "--ipc", "--pid"])
    expect(argv).not.toContain(f);
  expect(argv.filter((a) => a.startsWith("-"))).toEqual([
    "--rm", "--pull", "--name", "--label", "--label", "--label", "--network", "--read-only", "--cap-drop", "--security-opt", "--user",
    "--pids-limit", "--memory", "--cpus", ...Array(6).fill("--mount"), "--workdir", "--entrypoint",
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
  expect(policyProblems({ ...o, forward: { port: 1, socket: path.join(o.claimDir, "p.sock") } }).join()).toMatch(/overlaps/);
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
  expect(b.calls().map((c) => c[0])).toEqual(["ps", "run", "rm", "ps"]);
  expect(fs.readdirSync(b.o.claimDir)).toEqual([]);
});

it("tears down on a timeout: the client is stopped and rm -f ends the container's processes", async () => {
  const { o, fake, calls } = setup();
  const t = Date.now();
  const r = await runContainer({ ...o, argv: ["/bin/sleep", "30"], timeoutMs: 1500 });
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

it("forwards 127.0.0.1:<port> in the container to the proxy's unix socket", async () => {
  const { o, sub } = setup();
  const socket = path.join(sub("sock"), "proxy.sock");
  const seen: string[] = [];
  const server = net.createServer((s) => s.on("data", (d) => { seen.push(String(d)); s.end(`pong:${d}`); }));
  await new Promise<void>((r) => server.listen(socket, r));
  const free = net.createServer();
  const port = await new Promise<number>((r) => free.listen(0, "127.0.0.1", () => r((free.address() as net.AddressInfo).port)));
  await new Promise((r) => free.close(r));
  try {
    const r = await runContainer({ ...o, forward: { port, socket }, argv: node(`const s = require("net").connect(${port}, "127.0.0.1", () => s.write("ping")); s.on("data", (d) => process.stdout.write(String(d)));`) });
    expect(fs.readFileSync(r.stdout, "utf8")).toBe("pong:ping");
    expect(seen).toEqual(["ping"]);
    expect(r.problems).toEqual([]);
  } finally { server.close(); }
});

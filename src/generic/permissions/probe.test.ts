import { afterAll, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { attemptMarker, cleanupTree, launchConfined, recordPath, scanTree, type AttemptIds } from "../resources/process-tree";
import { fixture } from "../resources/test-support";
import { generateProfile } from "./profile";
import { CLI_CHILD_NAMES, credentialCheck, environmentProblems, listenerProblems, loopbackProblems, prelaunchNetwork, PROBE_CHILD, runProbe, scanTreeEnvironment, treeEnvironmentProblems } from "./probe";

const f = fixture();
afterAll(() => f.end());
const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const probe = (ids: AttemptIds, profilePath: string, connect: { host: string; port: number }[]) => runProbe({
  ids, profilePath, engineDir: f.records, claimDir: f.claims, stagingDir: f.work, cwd: f.work, env: { PATH: "/usr/bin:/bin" }, envAllow: ["PATH"], engineSet: [],
  outsideWrite: path.join(f.sub("outside"), "w"), outsideRead: profilePath, connect,
});

// The profile does not exist, so nothing is started (and nothing connected) whatever the code under test does.
it.each([["127.0.0.1", 0], ["127.0.0.1", 65536], ["localhost", 80], ["192.0.2.1", 443]])("refuses to probe %s:%i", async (host, port) => {
  await expect(probe(f.attempt().ids, path.join(f.tmp, "none.sb"), [{ host, port }])).rejects.toThrow(/127\.0\.0\.1/);
});

it("shares ids with the task as two launches, each single use", async () => {
  const a = f.attempt();
  fs.writeFileSync(a.profilePath, generateProfile({ read: [NODE, PROBE_CHILD, f.records], write: [f.work], loopbackPorts: [], marker: attemptMarker(a.ids) }));
  const r = await probe(a.ids, a.profilePath, [{ host: "127.0.0.1", port: 9 }]);
  expect(r.checks.filter((c) => !c.passed)).toEqual([]);
  await expect(probe(a.ids, a.profilePath, [{ host: "127.0.0.1", port: 9 }])).rejects.toMatchObject({ code: "EEXIST" });
  fs.writeFileSync(recordPath(f.records, a.ids, "probe"), "torn");
  expect((await cleanupTree(a.ids, f.records, 0, 5000, "probe")).complete).toBe(false);
  expect((await cleanupTree(a.ids, f.records, 0)).complete).toBe(true);
  await f.launch(a, "/bin/sleep", "600");
  await expect(f.launch(a, "/bin/sleep", "600")).rejects.toMatchObject({ code: "EEXIST" });
});

it("takes its launch claim in the host claim folder: refused while a launch of the ids holds it there", async () => {
  const a = f.attempt();
  fs.writeFileSync(a.profilePath, generateProfile({ read: [NODE, PROBE_CHILD, f.records], write: [f.work], loopbackPorts: [], marker: a.marker }));
  fs.writeFileSync(a.claimFile, "");
  try {
    await expect(probe(a.ids, a.profilePath, [{ host: "127.0.0.1", port: 9 }])).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.existsSync(recordPath(f.records, a.ids, "probe"))).toBe(false);
  } finally { fs.rmSync(a.claimFile); }
});

// Decision 2 and contract 1.1: TMPDIR and CLAUDE_CODE_TMPDIR are engine-set for every part, TB_INPUT_* names are allowed.
it("probe (d) accepts the engine-set temp names and TB_INPUT_* and nothing else new", () => {
  expect(environmentProblems(["HOME", "PATH", "TMPDIR", "CLAUDE_CODE_TMPDIR", "TB_INPUT_BRIEF"], [], ["PATH"], [])).toEqual([]);
  expect(environmentProblems(["TB_INPUTX", "CLAUDE_CODE_OTHER", "TMP"], [], ["PATH"], [])).toEqual(["name outside env[] TB_INPUTX", "provider-prefixed name CLAUDE_CODE_OTHER", "name outside env[] TMP"]);
});

// Decision 3 on a fake tree (part DE, the real SDK tree, stays not_executed): strict names at the root the engine starts,
// only the reviewed CLI names with a provider prefix below it, and the credential value nowhere in the tree.
it("checks the whole tree: strict root names, reviewed provider names below, the credential nowhere", async () => {
  const secret = `sk-fake-${randomBytes(12).toString("hex")}`, half = secret.length >> 1;
  const a = f.attempt();
  fs.writeFileSync(a.profilePath, generateProfile({ read: [path.dirname(path.dirname(fs.realpathSync(process.execPath))), f.records], write: [f.work], loopbackPorts: [], marker: a.marker }));
  // node children (readable from outside) with planted names and a split-then-joined credential; /bin/sleep is an Apple binary whose environment macOS hides.
  const tree = `const { spawn } = require("node:child_process"), e = process.env, w = ["-e", "setTimeout(() => {}, 600000)"];
for (const x of [{ CLAUDE_CODE_SESSION_ID: "s" }, { ANTHROPIC_AUTH_TOKEN: "x" }, { NOTE: "a" + e.P1 + e.P2 + "b" }]) spawn(process.execPath, w, { env: { ...e, ...x }, stdio: "ignore" });
spawn("/bin/sleep", ["600"], { stdio: "ignore" }); setTimeout(() => {}, 600000);`;
  const l = await launchConfined({ ...a, env: { PATH: "/usr/bin:/bin", P1: secret.slice(0, half), P2: secret.slice(half) }, argv: [process.execPath, "-e", tree] });
  for (let i = 0; i < 100 && (await scanTree(a.marker)).length < 5; i++) await new Promise((r) => setTimeout(r, 50));
  const sleep = (await scanTree(a.marker)).find((m) => m.comm === "sleep")!.pid;
  const o = { envAllow: ["PATH", "P1", "P2"], engineSet: [], credential: credentialCheck(secret) };
  const strip = (p: string[]) => p.map((x) => x.replace(/^\d+: /, "")).sort();
  const below = ["environment unreadable", "provider credential in NOTE", "provider-prefixed name ANTHROPIC_AUTH_TOKEN"];
  const found = await scanTreeEnvironment(a.ids, l.child.pid!, o);
  expect(strip(found)).toEqual(below);
  expect(found).toContain(`${sleep}: environment unreadable`);
  expect(strip(await scanTreeEnvironment(a.ids, l.child.pid!, { ...o, envAllow: ["PATH"] }))).toEqual([...below, "name outside env[] P1", "name outside env[] P2"].sort());
  expect((await cleanupTree(a.ids, f.records, 0)).complete).toBe(true);
});

it("refuses SDK-added names below the root and fails closed on what it cannot read", () => {
  const o = { envAllow: ["PATH"], engineSet: ["ANTHROPIC_BASE_URL"], credential: credentialCheck("sk-fake-0123456789") };
  const root = { pid: 1, env: ["PATH=/bin"], args: ["sh"] };
  expect(treeEnvironmentProblems([root, { pid: 2, env: ["ANTHROPIC_BASE_URL=u", "CLAUDE_CODE_EXECPATH=/x", "CLAUDE_CODE_ENTRYPOINT=sdk-ts"], args: ["x", "--k=sk-fake-0123456789"] }], 1, o))
    .toEqual(["2: provider-prefixed name CLAUDE_CODE_ENTRYPOINT", "2: provider credential in argv[1]"]);
  expect(treeEnvironmentProblems([root, { pid: 2, env: ["PATH=/bin"] }, { pid: 3, args: [] }, { pid: 4, env: [], args: ["sleep"] }], 1, o)).toEqual(["2: environment unreadable", "3: environment unreadable", "4: environment unreadable"]);
  expect(treeEnvironmentProblems([{ ...root, pid: 2 }], 1, o)).toEqual(["the root 1 is not in the tree"]);
});

it("keeps the reviewed CLI list to CLAUDE_CODE_ names that do not name a credential", () => {
  expect(CLI_CHILD_NAMES.length).toBeGreaterThan(0);
  expect(CLI_CHILD_NAMES.filter((n) => !n.startsWith("CLAUDE_CODE_") || /KEY|TOKEN|AUTH|SECRET|PASSWORD/.test(n))).toEqual([]);
});

// Decision 4: before a launch, the only loopback port is the proxy's, held by the proxy alone at 127.0.0.1, and it refuses a request without its token.
async function fakeProxy(mode: "auth" | "open" | "drop" = "auth") {
  const token = randomBytes(32).toString("base64url");
  const server = http.createServer((q, s) => { if (mode === "drop") return q.socket.destroy(); s.statusCode = mode === "open" || q.url!.startsWith(`/t/${token}/`) ? 200 : 403; s.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { port, token, baseUrl: `http://127.0.0.1:${port}/t/${token}`, close: () => new Promise((r) => server.close(r)) };
}

it("passes the engine's own proxy and refuses every other prelaunch state", async () => {
  const p = await fakeProxy(), ok = { loopbackPorts: [p.port], proxyPid: process.pid, baseUrl: p.baseUrl };
  try {
    expect(await prelaunchNetwork(ok)).toEqual([]);
    for (const baseUrl of [`http://localhost:${p.port}/t/${p.token}`, `http://127.0.0.1:${p.port}/t/short`, `http://127.0.0.1:${p.port}`, "", `http://127.0.0.1:${p.port}/t/${p.token}/x`])
      expect(await prelaunchNetwork({ ...ok, baseUrl })).toEqual(["the base URL is not the credential proxy's"]);
    expect(await prelaunchNetwork({ ...ok, loopbackPorts: [p.port, p.port + 1] })).toHaveLength(1);
    expect(await prelaunchNetwork({ ...ok, loopbackPorts: [] })).toHaveLength(1);
    expect(await prelaunchNetwork({ ...ok, proxyPid: process.ppid })).toEqual([`listeners on port ${p.port}: ${process.pid} 127.0.0.1:${p.port}, not the proxy ${process.ppid} at 127.0.0.1 alone`]);
  } finally { await p.close(); }
  expect(await prelaunchNetwork(ok)).toEqual([`cannot list the listeners on port ${p.port}`]);
});

it("refuses a proxy that serves without its token", async () => {
  const p = await fakeProxy("open");
  try {
    expect(await prelaunchNetwork({ loopbackPorts: [p.port], proxyPid: process.pid, baseUrl: p.baseUrl })).toEqual(["the proxy answered 200 without its token", "the proxy answered 200 to a wrong token"]);
  } finally { await p.close(); }
  const d = await fakeProxy("drop");
  try {
    expect(await prelaunchNetwork({ loopbackPorts: [d.port], proxyPid: process.pid, baseUrl: d.baseUrl })).toEqual(["the proxy answered nothing without its token", "the proxy answered nothing to a wrong token"]);
  } finally { await d.close(); }
});

it("refuses a launch while the loopback interface carries another IPv4 address", async () => {
  const p = await fakeProxy(), spy = vi.spyOn(os, "networkInterfaces").mockReturnValue({ lo0: [{ address: "127.0.0.2", family: "IPv4", internal: true }] } as never);
  try {
    expect(await prelaunchNetwork({ loopbackPorts: [p.port], proxyPid: process.pid, baseUrl: p.baseUrl })).toEqual(["loopback IPv4 addresses are 127.0.0.2, not 127.0.0.1 alone"]);
  } finally { spy.mockRestore(); await p.close(); }
});

it("reads lsof and the loopback interface strictly", () => {
  expect(listenerProblems("p7\nf20\nn127.0.0.1:9\n", 9, 7)).toEqual([]);
  for (const lsof of ["", "p7\nf20\nn*:9\n", "p7\nf20\nn[::1]:9\n", "p7\nf20\nn127.0.0.1:9\nf21\nn[::1]:9\n", "p7\nf20\nn127.0.0.1:9\np8\nf3\nn127.0.0.1:9\n", "p8\nf20\nn127.0.0.1:9\n", "p7\nf20\nn127.0.0.1:90\n"])
    expect(listenerProblems(lsof, 9, 7)).toHaveLength(1);
  const lo = (...address: string[]) => ({ lo0: address.map((a) => ({ address: a, family: a.includes(":") ? "IPv6" : "IPv4", internal: true })) }) as never;
  expect(loopbackProblems(lo("127.0.0.1", "::1", "fe80::1"))).toEqual([]);
  expect(loopbackProblems(lo("127.0.0.1", "127.0.0.2"))).toHaveLength(1);
  expect(loopbackProblems(lo())).toHaveLength(1);
});

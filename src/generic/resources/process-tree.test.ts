import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { assertNoProcess, cleanupTree, launchConfined, processInfo, recordPath, scanTree } from "./process-tree";
import { fixture } from "./test-support";

const f = fixture();
afterAll(() => f.end());
const read = (p: string) => fs.readFileSync(p, "utf8");

describe("output and exit (M2)", () => {
  it("keeps the output and exit of 20 commands that end at once", async () => {
    const got: string[] = [];
    for (let i = 0; i < 20; i++) {
      const r = await f.launch(f.attempt(), "/bin/echo", `evidence ${i}`);
      const { code } = await r.exit;
      got.push(`${code} ${read(r.stdout)}`);
    }
    expect(got).toEqual(got.map((_, i) => `0 evidence ${i}\n`));
  }, 120_000);
  it("keeps stderr apart and reports the exit code", async () => {
    const r = await f.launch(f.attempt(), "/bin/sh", "-c", "echo out; echo err >&2; exit 7");
    expect(await r.exit).toEqual({ code: 7, signal: null });
    expect([read(r.stdout), read(r.stderr)]).toEqual(["out\n", "err\n"]);
  });
  it("keeps more than 1 MB byte for byte", async () => {
    const r = await f.launch(f.attempt(), "/usr/bin/perl", "-e", 'binmode STDOUT; print pack("N", $_) for 0..799999; print STDERR "e" x 1500000');
    await r.exit;
    const want = Buffer.alloc(3_200_000);
    for (let i = 0; i < 800_000; i++) want.writeUInt32BE(i, i * 4);
    expect(fs.readFileSync(r.stdout).equals(want)).toBe(true);
    expect(read(r.stderr) === "e".repeat(1_500_000)).toBe(true);
  });
});

describe("cleanup without a usable record (M3)", () => {
  it("is complete when the holder died before the first record", async () => {
    const a = f.attempt();
    expect(await cleanupTree(a.ids, f.records, 0)).toEqual({ signalled: [], leftovers: [], complete: true });
  });
  it("finds and stops a live member whose record is gone", async () => {
    const a = f.attempt(), { child } = await f.launch(a, "/bin/sleep", "600");
    fs.rmSync(recordPath(f.records, a.ids));
    const r = await cleanupTree(a.ids, f.records, 500);
    expect(r.complete).toBe(true);
    expect(r.signalled.map((s) => s.pid)).toContain(child.pid);
    expect(await f.alive(child.pid!)).toBe(false);
  });
  it("stays fail closed when the record cannot be read", async () => {
    const a = f.attempt(), { child } = await f.launch(a, "/bin/sleep", "600"), file = recordPath(f.records, a.ids);
    fs.chmodSync(file, 0);
    expect(await cleanupTree(a.ids, f.records, 0)).toMatchObject({ signalled: [], complete: false });
    expect(await f.alive(child.pid!)).toBe(true);
  });
  it.each([["torn", () => '{"runId":'], ["of other ids", (t: string) => t.replace(/"attemptId":"[^"]*"/, '"attemptId":"other"')]])("stays fail closed when the record is %s", async (_, change) => {
    const a = f.attempt(), { child } = await f.launch(a, "/bin/sleep", "600"), file = recordPath(f.records, a.ids);
    fs.writeFileSync(file, change(read(file)));
    const r = await cleanupTree(a.ids, f.records, 0);
    expect(r).toMatchObject({ signalled: [], complete: false });
    expect(r.leftovers).toHaveLength(1);
    expect(await f.alive(child.pid!)).toBe(true);
  });
});

describe("single use of ids (M5)", () => {
  const ran = (n: string) => path.join(f.work, n);
  it("refuses a second launch after the first has ended, and leaves its record and output alone", async () => {
    const a = f.attempt(), r = await f.launch(a, "/bin/echo", "first");
    await r.exit;
    const before = read(recordPath(f.records, a.ids));
    await expect(f.launch(a, "/usr/bin/touch", ran("again"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.existsSync(ran("again"))).toBe(false);
    expect([read(recordPath(f.records, a.ids)), read(r.stdout)]).toEqual([before, "first\n"]);
  });
  it("refuses while a live member exists, even when its record is gone", async () => {
    const a = f.attempt(), { child } = await f.launch(a, "/bin/sleep", "600");
    for (const n of fs.readdirSync(f.records)) if (n.startsWith(`${a.marker}.`)) fs.rmSync(path.join(f.records, n)); // its output files would refuse too
    await expect(f.launch(a, "/usr/bin/touch", ran("live"))).rejects.toMatchObject({ code: "EEXIST", message: expect.stringContaining("1 live") });
    expect(fs.existsSync(ran("live"))).toBe(false);
    expect(await f.alive(child.pid!)).toBe(true);
  });
  it("refuses while a process may be a member", async () => {
    const a = f.attempt(), c = await f.doubtful(a.marker);
    await expect(f.launch(a, "/usr/bin/touch", ran("doubt"))).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.existsSync(ran("doubt"))).toBe(false);
    expect(fs.existsSync(a.claimFile)).toBe(false); // refused before spawn: nothing in doubt, the claim is dropped
    expect(await f.alive(c.pid!)).toBe(true);
  });
  it("lets exactly one of several concurrent launches win; the losers signal nothing", async () => {
    const a = f.attempt();
    const all = await Promise.allSettled(Array.from({ length: 4 }, () => f.launch(a, "/bin/sleep", "600")));
    const won = all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(won).toHaveLength(1);
    for (const r of all) if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "EEXIST" });
    expect((await scanTree(a.marker)).map((m) => m.pid)).toEqual([won[0].child.pid]);
    expect(JSON.parse(read(recordPath(f.records, a.ids))).leader.pid).toBe(won[0].child.pid);
    expect(fs.readdirSync(f.records).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });
  it("cleans one attempt without touching another", async () => {
    const a = f.attempt("same"), b = f.attempt("same-2");
    const ra = await f.launch(a, "/bin/sleep", "600"), rb = await f.launch(b, "/bin/sleep", "600");
    expect((await cleanupTree(a.ids, f.records, 500)).complete).toBe(true);
    expect([await f.alive(ra.child.pid!), await f.alive(rb.child.pid!)]).toEqual([false, true]);
  });
});

describe("probe and task under one id (J3)", () => {
  it("starts exactly one of a concurrent probe and task, 20 rounds", async () => {
    const won: number[] = [];
    for (let i = 0; i < 20; i++) {
      const a = f.attempt(), argv = ["/bin/sleep", "30"];
      const r = await Promise.allSettled([launchConfined({ ...a, argv, launch: "probe" }), launchConfined({ ...a, argv })]);
      won.push(r.filter((x) => x.status === "fulfilled").length);
      for (const x of r) if (x.status === "rejected") expect((x.reason as NodeJS.ErrnoException).code).toBe("EEXIST");
      for (const l of ["probe", "task"] as const) expect((await cleanupTree(a.ids, a.recordDir, 0, 5000, l)).complete).toBe(true);
    }
    expect(won).toEqual(Array(20).fill(1));
  }, 120_000);
});

describe("one launch per ids at a time (J3)", () => {
  it("refuses while another process holds the claim, and starts nothing", async () => {
    const a = f.attempt();
    fs.writeFileSync(a.claimFile, "");
    await expect(f.launch(a, "/bin/sleep", "30")).rejects.toMatchObject({ code: "EEXIST" });
    expect(fs.existsSync(recordPath(a.recordDir, a.ids))).toBe(false);
  });
  it("refuses a second launch of the same ids from another record folder", async () => {
    const a = f.attempt(), b = { ...a, recordDir: f.sub("records-2") }, argv = ["/bin/sleep", "30"];
    const r = await Promise.allSettled([launchConfined({ ...a, argv }), launchConfined({ ...b, argv })]);
    expect(r.filter((x) => x.status === "fulfilled").length).toBe(1);
    expect((await cleanupTree(a.ids, a.recordDir, 0)).complete).toBe(true);
  });
});

describe("one launch per ids across processes (J3)", () => {
  it("starts exactly one of two processes launching the same ids from two record folders, probe or task, 20 rounds", async () => {
    const p = f.role("launcher"), q = f.role("launcher"), won: number[] = [];
    for (let i = 0; i < 20; i++) {
      const a = f.attempt(), b = { ...a, recordDir: f.sub(`records-x${i}`), launch: i % 2 ? "probe" : "task" }, argv = ["/bin/sleep", "30"];
      p.send({ ...a, argv });
      q.send({ ...b, argv });
      const r = [await p.line(), await q.line()];
      won.push(r.filter((x) => x === "won").length);
      for (const x of r) if (x !== "won") expect(x).toMatch(/EEXIST|still has 1 live/);
      expect((await cleanupTree(a.ids, a.recordDir, 0)).complete).toBe(true);
      expect((await cleanupTree(a.ids, b.recordDir, 0, 5000, b.launch as "probe" | "task")).complete).toBe(true);
    }
    expect(won).toEqual(Array(20).fill(1));
  }, 120_000);
});

describe("a launch that fails after spawn (J2)", () => {
  it("keeps the claim and refuses the ids, since its leader may still start", async () => {
    const a = f.attempt();
    // Every mach-lookup denied: the leader runs but never becomes a member. The comment satisfies the marker check.
    fs.writeFileSync(a.profilePath, `(version 1)(allow default)(deny mach-lookup)\n; (allow mach-lookup (global-name "${a.marker}"))\n`);
    await expect(f.launch(a, "/bin/sleep", "600")).rejects.toThrow(/never entered/);
    const { leader } = JSON.parse(read(recordPath(a.recordDir, a.ids)));
    try {
      expect(fs.existsSync(a.claimFile)).toBe(true);
      await expect(assertNoProcess(a.ids, a.claimDir)).rejects.toMatchObject({ code: "EEXIST" });
      await expect(f.launch(a, "/usr/bin/touch", path.join(f.work, "relaunched"))).rejects.toMatchObject({ code: "EEXIST" });
      expect(fs.existsSync(path.join(f.work, "relaunched"))).toBe(false);
    } finally {
      // Not a member, so cleanup by marker cannot see it: stop the leader this test started, by pid and start time.
      if ((await processInfo(leader.pid))?.startUs === leader.startUs) process.kill(leader.pid, "SIGKILL");
    }
  }, 30_000);
});

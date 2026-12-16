import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { createHostLock, tryHostLock } from "./host-lock";
import { cleanupTree, recordPath } from "./process-tree";
import { fixture } from "./test-support";

const f = fixture();
let n = 0;
const newLock = () => { const dir = path.join(f.tmp, `lock-${++n}`); f.undo.push(() => f.unlock(dir)); createHostLock(dir); return dir; };
const attemptOf = (x: () => unknown) => { try { x(); } catch { /* refused */ } };
afterAll(() => f.end());

it("has one holder at a time and starts clean", async () => {
  const dir = newLock(), l = tryHostLock(dir)!;
  expect(l.previous).toBeNull();
  expect(tryHostLock(dir)).toBeNull();
  await l.release();
  const next = tryHostLock(dir)!;
  expect(next.previous).toBeNull();
  await next.release();
});

it("does not give a second holder when the lock file is deleted or replaced", () => {
  const dir = newLock();
  tryHostLock(dir);
  for (const name of fs.readdirSync(dir)) {
    attemptOf(() => fs.rmSync(path.join(dir, name)));
    attemptOf(() => fs.renameSync(path.join(dir, name), path.join(f.tmp, "moved")));
    attemptOf(() => fs.writeFileSync(path.join(dir, name), "null", { flag: "wx" }));
  }
  attemptOf(() => fs.rmSync(dir, { recursive: true }));
  attemptOf(() => fs.renameSync(dir, `${dir}-moved`));
  expect(tryHostLock(dir)).toBeNull();
});

it("fails closed when the lock is gone, unprotected or created twice", () => {
  const dir = newLock();
  expect(() => createHostLock(dir)).toThrow(/EEXIST/);
  f.unlock(dir);
  expect(() => tryHostLock(dir)).toThrow(/protect/);
  fs.rmSync(dir, { recursive: true });
  expect(() => tryHostLock(dir)).toThrow(/ENOENT/);
});

it("refuses when the opened file is no longer the one at the path", () => {
  const dir = newLock(), file = path.join(dir, fs.readdirSync(dir)[0]), open = fs.openSync;
  const spy = vi.spyOn(fs, "openSync").mockImplementationOnce((...a) => {
    const fd = open(...a);
    f.unlock(dir);
    fs.rmSync(file);
    execFileSync("/bin/sh", ["-c", 'printf null > "$1"', "sh", file]);
    execFileSync("/usr/bin/chflags", ["uchg", dir]);
    return fd;
  });
  try { expect(() => tryHostLock(dir)).toThrow(/replaced/); } finally { spy.mockRestore(); }
});

it.each(["", '{"runId":"a"', "{}", "0"])("does not read the holder record %j as a clean release", (text) => {
  const dir = newLock();
  fs.writeFileSync(path.join(dir, fs.readdirSync(dir)[0]), text);
  for (const _ of [1, 2]) expect(() => tryHostLock(dir)).toThrow(/holder record/); // and the failed try holds no lock
});

it("refuses to release or claim again while the holder's task lives, and keeps lock and record", async () => {
  const dir = newLock(), a = f.attempt(), l = tryHostLock(dir)!;
  await l.claim(a.ids);
  await f.launch(a, "/bin/sleep", "600");
  await expect(l.release()).rejects.toThrow(/still/);
  await expect(l.claim(f.attempt().ids)).rejects.toThrow(/still/);
  expect(tryHostLock(dir)).toBeNull();
  expect(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8")).toContain(a.ids.attemptId);
  expect((await cleanupTree(a.ids, f.records, 500)).complete).toBe(true);
  await l.release();
  const next = tryHostLock(dir)!;
  expect(next.previous).toBeNull();
  await next.release();
});

it("refuses to release while a process may belong to the holder", async () => {
  const dir = newLock(), a = f.attempt(), l = tryHostLock(dir)!;
  await l.claim(a.ids);
  const c = await f.doubtful(a.marker);
  await expect(l.release()).rejects.toThrow(/still/);
  expect(tryHostLock(dir)).toBeNull();
  c.kill("SIGKILL");
  await new Promise((r) => c.once("exit", r));
  await l.release();
});

it("does not let release() wipe a claim that is under way", async () => {
  const dir = newLock(), l = tryHostLock(dir)!, b = f.attempt().ids;
  await l.claim(f.attempt().ids); // an attempt without processes, so that both calls below have something to check
  const [claimed, released] = await Promise.allSettled([l.claim(b), l.release()]);
  expect([claimed.status, released.status]).toEqual(["fulfilled", "rejected"]);
  expect(tryHostLock(dir)).toBeNull();
  expect(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), "utf8"))).toEqual(b);
  await l.release();
});

it("throws after release and never touches a reused descriptor", async () => {
  const l = tryHostLock(newLock())!;
  await l.release();
  const files = Array.from({ length: 20 }, (_, i) => { const p = path.join(f.tmp, `other-${i}`); fs.writeFileSync(p, "unrelated"); return { p, fd: fs.openSync(p, "r+") }; });
  await expect(l.claim(f.attempt().ids)).rejects.toThrow(/released/);
  await expect(l.release()).rejects.toThrow(/released/);
  for (const { p, fd } of files) { expect(fs.readFileSync(p, "utf8")).toBe("unrelated"); fs.closeSync(fd); }
});

it("refuses release and claim while a launch is between record and gate (J2)", async () => {
  const dir = newLock(), l = tryHostLock(dir)!, a = f.attempt();
  await l.claim(a.ids);
  const p = f.launch(a, "/bin/sleep", "30");
  while (!fs.existsSync(recordPath(a.recordDir, a.ids))) await new Promise((r) => setTimeout(r, 1));
  await expect(l.release()).rejects.toThrow();
  await expect(l.claim(f.attempt().ids)).rejects.toThrow();
  await p;
  expect(tryHostLock(dir)).toBeNull();
  expect((await cleanupTree(a.ids, a.recordDir, 0)).complete).toBe(true);
  await l.release();
  const next = tryHostLock(dir)!;
  expect(next.previous).toBeNull();
  await next.release();
});

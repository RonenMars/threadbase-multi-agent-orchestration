import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { generateProfile } from "../permissions/profile";
import { tryHostLock } from "./host-lock";
import { attemptMarker, cleanupTree, launchConfined, processInfo, type AttemptIds } from "./process-tree";

/** Temp directory, attempts and cleanup for the tests. Everything it stops or deletes was made by it. */
export function fixture() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-generic-")));
  const sub = (n: string) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const records = sub("records"), work = sub("work"), claims = sub("claims");
  const runId = `t-${randomBytes(6).toString("hex")}`;
  const used: AttemptIds[] = [], undo: (() => void)[] = [];
  let n = 0;
  const attempt = (attemptId = `a${++n}`) => {
    const ids = { runId, attemptId }, marker = attemptMarker(ids), profilePath = path.join(tmp, `${attemptId}.sb`);
    fs.writeFileSync(profilePath, generateProfile({ read: [], write: [work], loopbackPorts: [], marker }));
    used.push(ids);
    return { ids, marker, recordDir: records, claimDir: claims, claimFile: path.join(claims, `${marker}.launching`), profilePath, env: { PATH: "/usr/bin:/bin" }, cwd: work };
  };
  return {
    tmp, records, work, claims, attempt, sub, undo,
    launch: (a: ReturnType<typeof attempt>, ...argv: string[]) => launchConfined({ ...a, argv }),
    alive: async (pid: number) => (await processInfo(pid)) !== null,
    /** A process for which the kernel's answer about `marker` is neither member nor outsider. */
    doubtful: async (marker: string) => {
      const c = spawn("/usr/bin/sandbox-exec", ["-p", `(version 1)(allow default)(deny mach-lookup (global-name "${marker}"))`, "/bin/sleep", "600"], { stdio: "ignore" });
      undo.push(() => void c.kill("SIGKILL"));
      for (let i = 0; i < 100 && (await processInfo(c.pid!))?.comm !== "sleep"; i++) await new Promise((r) => setTimeout(r, 20));
      return c;
    },
    /** Another process running `role` below; each line it prints is one answer. */
    role: (...args: string[]) => {
      // The loader, not the tsx command, which would run the file in a grandchild that a signal to `c` never reaches.
      const c = spawn(process.execPath, ["--import", "tsx", __filename, ...args], { cwd: __dirname, stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH } });
      undo.push(() => void c.kill("SIGKILL"));
      const lines: string[] = [], waiting: ((s: string) => void)[] = [];
      readline.createInterface({ input: c.stdout! }).on("line", (s) => (waiting.length ? waiting.shift()!(s) : lines.push(s)));
      return {
        child: c,
        exited: new Promise((r) => c.once("exit", r)),
        send: (o: object) => c.stdin!.write(`${JSON.stringify(o)}\n`),
        line: () => (lines.length ? Promise.resolve(lines.shift()!) : new Promise<string>((r) => waiting.push(r))),
      };
    },
    unlock: (dir: string) => { if (fs.existsSync(dir)) execFileSync("/usr/bin/chflags", ["nouchg", dir]); },
    async end() {
      for (const f of undo) f();
      const empty = sub("no-records"); // by marker alone, whatever a test did to the records
      const left = [];
      for (const ids of used) { const r = await cleanupTree(ids, empty, 0); if (!r.complete) left.push(r); }
      fs.rmSync(tmp, { recursive: true, force: true });
      if (left.length) throw new Error(`the tests left processes: ${JSON.stringify(left)}`);
    },
  };
}

// The second process of the cross-process tests. `launcher`: launches each JSON line of stdin and prints "won" or
// "lost <message>". `holder <lock dir> <launch JSON>`: takes the lock, claims the launch's ids and launches.
if (require.main === module) {
  const say = (s: string) => process.stdout.write(`${s}\n`);
  const go = (o: Parameters<typeof launchConfined>[0]) => launchConfined(o).then(() => say("won"), (e: Error) => say(`lost ${e.message}`));
  const [role, lock, launch] = process.argv.slice(2);
  if (role === "launcher") readline.createInterface({ input: process.stdin }).on("line", (s) => void go(JSON.parse(s)));
  if (role === "holder") { const o = JSON.parse(launch); void tryHostLock(lock)!.claim(o.ids).then(() => go(o)); setInterval(() => {}, 60_000); }
}

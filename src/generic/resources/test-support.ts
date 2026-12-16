import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateProfile } from "../permissions/profile";
import { attemptMarker, cleanupTree, launchConfined, processInfo, type AttemptIds } from "./process-tree";

/** Temp directory, attempts and cleanup for the tests. Everything it stops or deletes was made by it. */
export function fixture() {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-generic-")));
  const sub = (n: string) => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };
  const records = sub("records"), work = sub("work");
  const runId = `t-${randomBytes(6).toString("hex")}`;
  const used: AttemptIds[] = [], undo: (() => void)[] = [];
  let n = 0;
  const attempt = (attemptId = `a${++n}`) => {
    const ids = { runId, attemptId }, marker = attemptMarker(ids), profilePath = path.join(tmp, `${attemptId}.sb`);
    fs.writeFileSync(profilePath, generateProfile({ read: [], write: [work], loopbackPorts: [], marker }));
    used.push(ids);
    return { ids, marker, recordDir: records, profilePath, env: { PATH: "/usr/bin:/bin" }, cwd: work };
  };
  return {
    tmp, records, work, attempt, sub, undo,
    launch: (a: ReturnType<typeof attempt>, ...argv: string[]) => launchConfined({ ...a, argv }),
    alive: async (pid: number) => (await processInfo(pid)) !== null,
    /** A process for which the kernel's answer about `marker` is neither member nor outsider. */
    doubtful: async (marker: string) => {
      const c = spawn("/usr/bin/sandbox-exec", ["-p", `(version 1)(allow default)(deny mach-lookup (global-name "${marker}"))`, "/bin/sleep", "600"], { stdio: "ignore" });
      undo.push(() => void c.kill("SIGKILL"));
      for (let i = 0; i < 100 && (await processInfo(c.pid!))?.comm !== "sleep"; i++) await new Promise((r) => setTimeout(r, 20));
      return c;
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

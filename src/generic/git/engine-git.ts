import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { generateProfile } from "../permissions/profile";

/** A task worktree as the engine sees it. `commonDir` is the main repository's .git, `name` its worktrees/<name> entry. */
export interface TaskWorktree {
  worktree: string;
  commonDir: string;
  name: string;
}

export class GitRefused extends Error {}

const DEV = execFileSync("/usr/bin/xcode-select", ["-p"], { encoding: "utf8" }).trim();
/** The real git binary, called directly: the /usr/bin/git shim (xcrun) needs a writable cache. */
export const GIT = path.join(DEV, "usr/bin/git");
const gitdirOf = (t: TaskWorktree) => path.join(t.commonDir, "worktrees", t.name);
// Config that makes git run a program or read another file. Sections and keys compare case-insensitively.
const UNSAFE_CONFIG = /^\s*\[\s*(filter|include|includeif)\b|^\s*(textconv|external|driver)\s*=/im;

/** Throws GitRefused when the worktree holds anything that could make engine git run task-controlled code. */
export function checkWorktree(t: TaskWorktree): void {
  const refuse = (why: string): never => { throw new GitRefused(`refused ${t.worktree}: ${why}`); };
  if (!fs.lstatSync(t.worktree).isDirectory()) refuse("root is not a directory");
  const dotgit = path.join(t.worktree, ".git");
  const st = fs.lstatSync(dotgit, { throwIfNoEntry: false });
  if (!st || !st.isFile()) refuse(".git is not a regular file");
  if (st!.nlink !== 1) refuse(".git has another hard link");
  if (fs.readFileSync(dotgit, "utf8") !== `gitdir: ${gitdirOf(t)}\n`) refuse(".git points elsewhere");
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.name.toLowerCase() === ".git") { if (p !== dotgit) refuse(`nested git metadata at ${p}`); continue; }
      if (e.isDirectory()) walk(p);
    }
  };
  walk(t.worktree);
  for (const c of [path.join(t.commonDir, "config"), path.join(t.commonDir, "config.worktree"), path.join(gitdirOf(t), "config.worktree")])
    if (fs.existsSync(c) && UNSAFE_CONFIG.test(fs.readFileSync(c, "utf8"))) refuse(`unsafe git config in ${c}`);
}

const FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "protocol.allow=never"];
const IGNORES = new Set(["status", "diff", "diff-files", "diff-index"]);

/** Runs git in the explicit form inside a Seatbelt profile: no network, writes only to the worktree, its gitdir and objects. */
export function confinedGit(t: TaskWorktree, args: string[]) {
  const profile = generateProfile({ read: [t.commonDir, DEV], write: [t.worktree, gitdirOf(t), path.join(t.commonDir, "objects")], loopbackPorts: [], marker: "tb-engine-git" }) + "(deny network*)\n";
  const sub = IGNORES.has(args[0]) ? [args[0], "--ignore-submodules=all", ...args.slice(1)] : args;
  return spawnSync("/usr/bin/sandbox-exec", ["-p", profile, GIT, ...FLAGS, `--git-dir=${gitdirOf(t)}`, `--work-tree=${t.worktree}`, ...sub], {
    cwd: t.worktree, encoding: "utf8", timeout: 60_000,
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LANG: "C" },
  });
}

/** The one entry point for engine git on a task worktree. Call it only after the task's process tree is gone. */
export function engineGit(t: TaskWorktree, args: string[], o: { treeGone: boolean }) {
  if (o.treeGone !== true) throw new GitRefused("the task's process tree is still running");
  checkWorktree(t);
  return confinedGit(t, args);
}

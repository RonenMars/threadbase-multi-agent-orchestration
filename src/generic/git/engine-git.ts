import fs from "node:fs";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { generateProfile } from "../permissions/profile";
import { assertNoProcess, type AttemptIds } from "../resources/process-tree";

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
/** The whole environment of every engine git run. */
export const GIT_ENV = { PATH: "/usr/bin:/bin", HOME: "/var/empty", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0", LANG: "C" };
const gitdirOf = (t: TaskWorktree) => path.join(t.commonDir, "worktrees", t.name);

// Config that makes git run a program or read another file, by section or by variable name (git lowercases both).
const UNSAFE_SECTIONS = new Set(["filter", "include", "includeif", "alias", "pager", "gpg", "difftool", "mergetool"]);
const UNSAFE_VARS = new Set(["textconv", "command", "cmd", "external", "driver", "helper", "editor", "pager", "sshcommand", "askpass",
  "gitproxy", "fsmonitor", "hookspath", "attributesfile", "uploadpack", "receivepack", "packobjectshook", "alternaterefscommand", "difffilter", "update", "vcs"]);

/** The first unsafe key of a config file as git itself parses it, or "unreadable" when git cannot parse it. */
function unsafeKey(file: string): string | undefined {
  const r = spawnSync(GIT, ["config", "--file", file, "--list", "--null", "--no-includes"], { cwd: "/", env: GIT_ENV, encoding: "utf8" });
  if (r.status !== 0) return `unreadable (${r.stderr.trim()})`;
  for (const entry of r.stdout.split("\0")) {
    const key = entry.split("\n", 1)[0];
    if (UNSAFE_SECTIONS.has(key.slice(0, key.indexOf("."))) || UNSAFE_VARS.has(key.slice(key.lastIndexOf(".") + 1))) return key;
  }
}

/** Throws GitRefused when the worktree holds anything that could make engine git run task-controlled code. */
export function checkWorktree(t: TaskWorktree): void {
  const refuse = (why: string): never => { throw new GitRefused(`refused ${t.worktree}: ${why}`); };
  // a git pointer file: regular, no other hard link, exactly the expected content
  const pointer = (p: string, want: string) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st || !st.isFile()) refuse(`${p} is not a regular file`);
    if (st!.nlink !== 1) refuse(`${p} has another hard link`);
    if (fs.readFileSync(p, "utf8") !== want) refuse(`${p} points elsewhere`);
  };
  const gd = gitdirOf(t);
  if (!fs.lstatSync(t.worktree).isDirectory()) refuse("root is not a directory");
  const dotgit = path.join(t.worktree, ".git");
  pointer(dotgit, `gitdir: ${gd}\n`);
  if (!fs.lstatSync(gd).isDirectory()) refuse(`the worktree gitdir ${gd} is not a directory`);
  pointer(path.join(gd, "commondir"), "../..\n");
  pointer(path.join(gd, "gitdir"), `${dotgit}\n`);
  const walk = (dir: string): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.name.toLowerCase() === ".git") { if (p !== dotgit) refuse(`nested git metadata at ${p}`); continue; }
      if (e.isDirectory()) walk(p);
    }
  };
  walk(t.worktree);
  for (const c of [path.join(t.commonDir, "config"), path.join(t.commonDir, "config.worktree"), path.join(gd, "config.worktree")]) {
    const key = fs.existsSync(c) ? unsafeKey(c) : undefined;
    if (key) refuse(`unsafe git config in ${c}: ${key}`);
  }
}

const FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "-c", "protocol.allow=never"];
const IGNORES = new Set(["status", "diff", "diff-files", "diff-index"]);

/** The Seatbelt profile of engine git: no network, writes only to the worktree, its gitdir (not the files that locate the repository) and objects (not objects/info). */
export function engineProfile(t: TaskWorktree): string {
  const gd = fs.realpathSync(gitdirOf(t)), objects = path.join(fs.realpathSync(t.commonDir), "objects");
  const lit = (p: string) => `(literal ${JSON.stringify(p)})`;
  return generateProfile({ read: [t.commonDir, DEV], write: [t.worktree, gd, objects], loopbackPorts: [], marker: "tb-engine-git" })
    + "(deny network*)\n"
    + `(deny file-write* ${lit(gd)} ${lit(path.join(gd, "commondir"))} ${lit(path.join(gd, "gitdir"))} (subpath ${JSON.stringify(path.join(objects, "info"))}))\n`;
}

/** git's arguments in the explicit form with the engine's overrides. */
export function gitCommand(t: TaskWorktree, args: string[]): string[] {
  const sub = IGNORES.has(args[0]) ? [args[0], "--ignore-submodules=all", ...args.slice(1)] : args;
  return [...FLAGS, `--git-dir=${gitdirOf(t)}`, `--work-tree=${t.worktree}`, ...sub];
}

/**
 * The one entry point for engine git on a task worktree. Runs only when no process of the attempt `ids` is alive (checked,
 * not trusted), no launch of it holds its claim in claimDir (the host claim folder), the worktree passes checkWorktree,
 * and then inside the engine profile.
 */
export async function engineGit(t: TaskWorktree, args: string[], ids: AttemptIds, claimDir: string) {
  try { await assertNoProcess(ids, claimDir); } catch (e) { throw new GitRefused(`refused ${t.worktree}: the task's process tree may still be running (${(e as Error).message})`); }
  checkWorktree(t);
  return spawnSync("/usr/bin/sandbox-exec", ["-p", engineProfile(t), GIT, ...gitCommand(t, args)], { cwd: t.worktree, encoding: "utf8", timeout: 60_000, env: GIT_ENV });
}

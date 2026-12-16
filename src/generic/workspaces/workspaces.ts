// Workspaces of a task attempt (contract §3a toolchains, §4 workspaces, §10 rw/ro and unenforcedTasks, §14 leftovers).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { GIT, GIT_ENV, GitRefused, engineGit, type TaskWorktree } from "../git/engine-git";
import { PROTECTED_HOME } from "../permissions/profile";
import { validateRunConfig } from "../contract/validate";
import { assertNoProcess, attemptMarker, type AttemptIds } from "../resources/process-tree";

export type WorkspaceFailure = "config_unavailable" | "permission_unenforceable" | "invalid_definition";
export class WorkspaceError extends Error {
  constructor(readonly failureClass: WorkspaceFailure, message: string) { super(message); }
}
/** One workspace the task mounts: its definition id, repo id, effective mode and the SHA its ref resolved to at run start. */
export interface Mount { id: string; repo: string; mode: "rw" | "ro"; sha: string }
export interface PrepareInput {
  runConfig: unknown; taskId: string; ids: AttemptIds;
  /** The host claim folder; teardown removes nothing while a launch of `ids` may run. */
  claimDir: string;
  mounts: Mount[];
  /** Where worktrees go, `<root>/<repo>/<slug>` (contract §10). */
  root?: string;
  /** Other paths the attempt's profile makes writable (HOME, TMPDIR): no toolchain may overlap them. */
  taskWritable?: string[];
}
export interface Leftover { kind: "worktree"; id: string; path: string; detail: string }
export interface Teardown { cleanup: "complete" | "incomplete"; leftovers: Leftover[] }
export interface AttemptWorkspaces {
  worktree: string | null; gitdir: string | null;
  /** For engineGit on the worktree. */
  git: TaskWorktree | null;
  exports: { id: string; path: string }[];
  /** For the profile: the common gitdir, the exports and the toolchain sources. */
  read: string[];
  write: string[];
  /** Idempotent; call it on every exit path. Removes only what prepareWorkspaces made, and nothing while the attempt may run. */
  teardown(): Promise<Teardown>;
}
interface RunConfig {
  contractVersion: string; repos: Record<string, string>; toolchains?: Record<string, Record<string, string>>;
  unenforcedTasks?: { taskId: string; commits?: Record<string, string> }[];
}

const FLAGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const within = (p: string, dir: string) => p === dir || p.startsWith(dir + path.sep);
const overlap = (a: string, b: string) => within(a, b) || within(b, a);
const lstat = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });

function git(args: string[], env: Record<string, string> = {}): string {
  const r = spawnSync(GIT, [...FLAGS, ...args], { cwd: "/", env: { ...GIT_ENV, ...env }, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** The resolved source of a toolchain, or a config_unavailable refusal. */
function checkToolchain(src: string, avoid: string[]): string {
  const fail = (why: string): never => { throw new WorkspaceError("config_unavailable", `toolchain ${src}: ${why}`); };
  if (path.normalize(src) !== src) fail("not a normalized absolute path");
  const st = lstat(src);
  if (!st) fail("missing");
  if (st!.isSymbolicLink()) fail("is a symbolic link");
  const real = fs.realpathSync(src), home = fs.realpathSync(os.homedir());
  for (const p of PROTECTED_HOME.map((p) => path.join(home, p))) if (overlap(real, p)) fail(`overlaps the protected ${p}`);
  if (real.startsWith(path.join(home, ".claude"))) fail("overlaps the protected ~/.claude*");
  for (const w of avoid) if (overlap(real, w)) fail(`overlaps ${w}, which a task can write`);
  return real;
}

function link(tree: string, links: [string, string][]): void {
  for (const [rel, real] of links) {
    let dir = tree;
    for (const part of rel.split("/").slice(0, -1)) {
      dir = path.join(dir, part);
      const st = lstat(dir);
      if (!st) fs.mkdirSync(dir);
      else if (!st.isDirectory()) throw new WorkspaceError("config_unavailable", `toolchain link ${rel}: ${dir} is not a directory in the tree`);
    }
    if (lstat(path.join(tree, rel))) throw new WorkspaceError("config_unavailable", `toolchain link ${rel}: the tree already holds that path`);
    fs.symlinkSync(real, path.join(tree, rel));
  }
}

export async function prepareWorkspaces(i: PrepareInput): Promise<AttemptWorkspaces> {
  const errors = validateRunConfig(i.runConfig);
  if (errors.length) throw new WorkspaceError("config_unavailable", `run config: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  const cfg = i.runConfig as RunConfig;
  // Contract §10 (integration-contract.md:116): an unenforced task's entry names in `commits` the SHA of every workspace
  // the task mounts; a mount not in `commits`, or resolving elsewhere, is refused at admission with permission_unenforceable.
  const entry = cfg.unenforcedTasks?.find((e) => e.taskId === i.taskId);
  if (entry) for (const m of i.mounts) {
    if (entry.commits?.[m.id] !== m.sha) throw new WorkspaceError("permission_unenforceable", `unenforced task ${i.taskId}: workspace ${m.id} at ${m.sha} is not pinned by commits`);
  }
  if (i.mounts.filter((m) => m.mode === "rw").length > 1) throw new WorkspaceError("invalid_definition", `task ${i.taskId} mounts more than one rw workspace`);
  const rootIn = i.root ?? path.join(os.homedir(), "dev/worktrees");
  fs.mkdirSync(rootIn, { recursive: true });
  const root = fs.realpathSync(rootIn);
  const avoid = [root, ...(i.taskWritable ?? []).map((p) => fs.realpathSync(p))];
  const slug = `${attemptMarker(i.ids).slice("tb.attempt.".length)}.${i.taskId}`;
  // Everything is checked before anything is made.
  const plan = i.mounts.map((m) => {
    const repo = cfg.repos[m.repo];
    if (!repo) throw new WorkspaceError("config_unavailable", `workspace ${m.id}: repo ${m.repo} is not in the run config`);
    const links = Object.entries(cfg.toolchains?.[m.repo] ?? {}).map(([rel, src]): [string, string] => {
      if (rel.split("/").some((s) => s.toLowerCase() === ".git")) throw new WorkspaceError("config_unavailable", `toolchain link ${rel}: names .git`);
      return [rel, checkToolchain(src, avoid)];
    });
    let common: string;
    try {
      common = fs.realpathSync(git(["-C", repo, "rev-parse", "--path-format=absolute", "--git-common-dir"]));
      if (git([`--git-dir=${common}`, "rev-parse", "--verify", "--quiet", `${m.sha}^{commit}`]) !== m.sha) throw new Error("not a full commit SHA");
    } catch (e) { throw new WorkspaceError("config_unavailable", `workspace ${m.id}: ${m.sha} in ${repo}: ${(e as Error).message}`); }
    return { ...m, common, links };
  });

  let wt: (TaskWorktree & { ino: number }) | null = null, wtDone = false, baseMade = false;
  const exportBase = path.join(root, ".tb-exports", slug);
  const exports: { id: string; path: string; ino: number; done: boolean }[] = [];
  const teardown = async (): Promise<Teardown> => {
    const leftovers: Leftover[] = [];
    const keep = (id: string, p: string, detail: string) => leftovers.push({ kind: "worktree", id, path: p, detail });
    const rwId = i.mounts.find((m) => m.mode === "rw")?.id ?? "";
    try { await assertNoProcess(i.ids, i.claimDir); } catch (e) {
      const detail = `processes of the attempt may still be running: ${(e as Error).message}`;
      if (wt && !wtDone) keep(rwId, wt.worktree, detail);
      for (const x of exports) if (!x.done) keep(x.id, x.path, detail);
      return { cleanup: "incomplete", leftovers };
    }
    if (wt && !wtDone) {
      try {
        if (lstat(wt.worktree)?.ino !== wt.ino) throw new Error("the worktree root was replaced");
        // --force: no status run in the task's tree, dirty or not; git removes links, never their targets.
        git([`--git-dir=${wt.commonDir}`, "worktree", "remove", "--force", wt.worktree]);
        wtDone = true;
      } catch (e) { keep(rwId, wt.worktree, (e as Error).message); }
    }
    for (const x of exports) if (!x.done) {
      const st = lstat(x.path);
      if (st && (!st.isDirectory() || st.ino !== x.ino)) { keep(x.id, x.path, "the export was replaced"); continue; }
      fs.rmSync(x.path, { recursive: true, force: true });
      x.done = true;
    }
    if (baseMade && exports.every((x) => x.done)) {
      try { fs.rmdirSync(exportBase); baseMade = false; } catch (e) { keep("", exportBase, (e as Error).message); }
    }
    return { cleanup: leftovers.length ? "incomplete" : "complete", leftovers };
  };

  try {
    for (const m of plan) {
      if (m.mode === "rw") {
        const dir = path.join(root, m.repo, slug);
        if (lstat(dir)) throw new Error(`${dir} exists: attempt ids are single use`);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        // No checkout here: files are written by engine git, after checkWorktree has refused unsafe repository config.
        git([`--git-dir=${m.common}`, "worktree", "add", "--detach", "--no-checkout", dir, m.sha]);
        const gd = fs.readFileSync(path.join(dir, ".git"), "utf8").replace(/^gitdir: /, "").trimEnd();
        wt = { worktree: dir, commonDir: m.common, name: path.basename(gd), ino: lstat(dir)!.ino };
        const r = await engineGit(wt, ["reset", "--hard", "--quiet", m.sha], i.ids, i.claimDir).catch((e) => {
          throw e instanceof GitRefused ? new WorkspaceError("permission_unenforceable", e.message) : e;
        });
        if (r.status !== 0) throw new Error(`checkout of ${m.sha}: ${r.stderr}`);
        link(dir, m.links);
      } else {
        const dir = path.join(exportBase, m.id), index = path.join(exportBase, `${m.id}.index`);
        if (!baseMade) { fs.mkdirSync(path.dirname(exportBase), { recursive: true }); fs.mkdirSync(exportBase); baseMade = true; }
        fs.mkdirSync(dir);
        exports.push({ id: m.id, path: dir, ino: lstat(dir)!.ino, done: false });
        // A raw export: attributes from the empty tree, so no filter, eol or export rule runs, then no .git and a private index.
        try {
          git([`--git-dir=${m.common}`, "read-tree", m.sha], { GIT_INDEX_FILE: index });
          git([`--git-dir=${m.common}`, `--work-tree=${dir}`, "checkout-index", "-a"], { GIT_INDEX_FILE: index, GIT_ATTR_SOURCE: EMPTY_TREE });
        } finally { fs.rmSync(index, { force: true }); }
        link(dir, m.links);
      }
    }
  } catch (e) {
    throw Object.assign(e as Error, { cleanup: await teardown() });
  }
  const w = wt as (TaskWorktree & { ino: number }) | null;
  const git_ = w && { worktree: w.worktree, commonDir: w.commonDir, name: w.name };
  const read = [...new Set([...(w ? [w.commonDir] : []), ...exports.map((x) => x.path), ...plan.flatMap((m) => m.links.map(([, real]) => real))])];
  return {
    worktree: w?.worktree ?? null, gitdir: w ? path.join(w.commonDir, "worktrees", w.name) : null, git: git_,
    exports: exports.map(({ id, path }) => ({ id, path })), read, write: w ? [w.worktree] : [], teardown,
  };
}

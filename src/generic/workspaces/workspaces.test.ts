import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { GIT, GIT_ENV, checkWorktree, engineGit } from "../git/engine-git";
import { generateProfile } from "../permissions/profile";
import { attemptMarker, cleanupTree, launchConfined } from "../resources/process-tree";
import { prepareWorkspaces, WorkspaceError, type Mount, type PrepareInput } from "./workspaces";

const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const COMMIT = ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-qm"];

function fixture() {
  const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "e8-")));
  made.push(T);
  const d = (...p: string[]) => { const x = path.join(T, ...p); fs.mkdirSync(x, { recursive: true }); return x; };
  const repo = d("repo"), root = d("root"), claims = d("claims"), home = d("home"), records = d("records"), outside = d("outside");
  const tc = d("tc", "node_modules");
  fs.writeFileSync(path.join(tc, "existing.js"), "tool\n");
  const g = (...a: string[]) => {
    const r = spawnSync(GIT, a, { cwd: repo, env: GIT_ENV, encoding: "utf8" });
    if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
    return r.stdout.trim();
  };
  g("init", "-q", ".");
  fs.writeFileSync(path.join(repo, "README"), "one\n");
  g("add", "."); g(...COMMIT, "a");
  const shaA = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "README"), "two\n");
  fs.mkdirSync(path.join(repo, "src")); fs.writeFileSync(path.join(repo, "src/app.js"), "app\n");
  g("add", "."); g(...COMMIT, "b");
  const shaB = g("rev-parse", "HEAD");
  const common = path.join(repo, ".git");
  const config = (extra: object = {}) => ({ contractVersion: "1.1", modelTiers: {}, repos: { app: repo }, toolchains: { app: { node_modules: tc } }, ...extra });
  const ids = { runId: "e8run", attemptId: randomUUID() };
  const input = (over: Partial<PrepareInput> = {}): PrepareInput => ({
    runConfig: config(), taskId: "build", ids, claimDir: claims, root, taskWritable: [home],
    mounts: [{ id: "app", repo: "app", mode: "rw", sha: shaB }], ...over,
  });
  const worktrees = () => g("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
  return { T, repo, root, claims, home, records, outside, tc, g, shaA, shaB, common, config, ids, input, worktrees };
}
type F = ReturnType<typeof fixture>;

async function refused(p: Promise<unknown>, cls: string, msg?: RegExp) {
  const e = await p.then(() => undefined, (x) => x);
  expect(e, "expected a refusal").toBeInstanceOf(WorkspaceError);
  expect((e as WorkspaceError).failureClass).toBe(cls);
  if (msg) expect((e as Error).message).toMatch(msg);
}
/** Nothing of this attempt exists: no worktree beside the checkout's own, nothing under the root. */
function nothingLeft(f: F) {
  expect(f.worktrees()).toBe(1);
  const under = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? [path.join(d, e.name), ...under(path.join(d, e.name))] : [path.join(d, e.name)]);
  expect(under(f.root).filter((p) => p.includes(f.ids.attemptId))).toEqual([]);
}
const sandboxed = (profile: string, cwd: string, script: string, env: Record<string, string> = {}) =>
  spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", script], { cwd, encoding: "utf8", env: { PATH: "/usr/bin:/bin", ...env } });

describe("rw: a per-task worktree", () => {
  it("is created at the pinned commit under <root>/<repo>/<slug>, accepted by checkWorktree, and engine git runs in it", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input());
    expect(path.dirname(ws.worktree!)).toBe(path.join(f.root, "app"));
    expect(path.basename(ws.worktree!)).toContain(f.ids.attemptId);
    expect(fs.readFileSync(path.join(ws.worktree!, "README"), "utf8")).toBe("two\n");
    expect(ws.gitdir).toBe(path.join(f.common, "worktrees", ws.git!.name));
    expect(ws.git).toEqual({ worktree: ws.worktree, commonDir: f.common, name: ws.git!.name });
    expect(() => checkWorktree(ws.git!)).not.toThrow();
    const r = await engineGit(ws.git!, ["rev-parse", "HEAD"], f.ids, f.claims);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(f.shaB);
    expect(ws.write).toEqual([ws.worktree]);
    expect(ws.read).toEqual(expect.arrayContaining([f.common, f.tc]));
    expect((await ws.teardown()).cleanup).toBe("complete");
  });

  it("pins the given commit, not the checkout's HEAD", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: [{ id: "app", repo: "app", mode: "rw", sha: f.shaA }] }));
    expect(fs.readFileSync(path.join(ws.worktree!, "README"), "utf8")).toBe("one\n");
    expect(fs.existsSync(path.join(ws.worktree!, "src"))).toBe(false);
    await ws.teardown();
  });

  it("is one per attempt: the same ids again are refused, another attempt gets its own", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input());
    await expect(prepareWorkspaces(f.input())).rejects.toThrow(/exists/);
    expect(fs.readFileSync(path.join(ws.worktree!, "README"), "utf8")).toBe("two\n");
    const other = await prepareWorkspaces(f.input({ ids: { runId: "e8run", attemptId: randomUUID() } }));
    expect(other.worktree).not.toBe(ws.worktree);
    expect(f.worktrees()).toBe(3);
    await ws.teardown(); await other.teardown();
    expect(f.worktrees()).toBe(1);
  });

  it("a path already at the slug, or an export of the same ids, is refused and left as it was", async () => {
    const f = fixture();
    const slug = path.join(f.root, "app", `${f.ids.runId}.${f.ids.attemptId}.build`);
    fs.mkdirSync(slug, { recursive: true });
    await expect(prepareWorkspaces(f.input())).rejects.toThrow(/exists/);
    expect(fs.existsSync(slug)).toBe(true);
    const ro = f.input({ ids: { runId: "e8run", attemptId: randomUUID() }, mounts: [{ id: "lib", repo: "app", mode: "ro", sha: f.shaA }] });
    const ws = await prepareWorkspaces(ro);
    const dup = await prepareWorkspaces(ro).catch((x) => x);
    expect(dup.message).toMatch(/exists/);
    expect(dup.cleanup).toEqual({ cleanup: "complete", leftovers: [] });
    expect(fs.readFileSync(path.join(ws.exports[0].path, "README"), "utf8")).toBe("one\n");
    await ws.teardown();
  });

  it("an unmapped repo fails config_unavailable, an unknown commit too, and a second rw mount invalid_definition", async () => {
    const f = fixture();
    await refused(prepareWorkspaces(f.input({ mounts: [{ id: "x", repo: "nope", mode: "rw", sha: f.shaB }] })), "config_unavailable", /nope/);
    await refused(prepareWorkspaces(f.input({ mounts: [{ id: "x", repo: "app", mode: "rw", sha: "1".repeat(40) }] })), "config_unavailable");
    await refused(prepareWorkspaces(f.input({ mounts: [{ id: "x", repo: "app", mode: "rw", sha: f.shaB.slice(0, 12) }] })), "config_unavailable", /full commit/);
    await refused(prepareWorkspaces(f.input({ mounts: [{ id: "x", repo: "app", mode: "rw", sha: f.shaB }, { id: "y", repo: "app", mode: "rw", sha: f.shaB }] })), "invalid_definition");
    await refused(prepareWorkspaces(f.input({ runConfig: { contractVersion: "1.1" } })), "config_unavailable", /run config/);
    nothingLeft(f);
  });

  it("a repository whose config defines a filter is refused permission_unenforceable (engine git, ADR-013), and nothing is left", async () => {
    const f = fixture();
    const marker = path.join(f.outside, "MARKER");
    fs.writeFileSync(path.join(f.repo, ".gitattributes"), "README filter=x\n");
    f.g("add", "."); f.g(...COMMIT, "c");
    fs.appendFileSync(path.join(f.common, "config"), `[filter "x"]\n\tsmudge = touch ${marker}; cat\n`);
    await refused(prepareWorkspaces(f.input({ mounts: [{ id: "app", repo: "app", mode: "rw", sha: f.g("rev-parse", "HEAD") }] })), "permission_unenforceable", /filter/);
    expect(fs.existsSync(marker)).toBe(false);
    nothingLeft(f);
  });
});

describe("rw: a checkout that fails", () => {
  it("a commit whose blob is missing fails, and nothing is left", async () => {
    const f = fixture();
    const blob = f.g("rev-parse", `${f.shaB}:src/app.js`);
    fs.rmSync(path.join(f.common, "objects", blob.slice(0, 2), blob.slice(2)));
    await expect(prepareWorkspaces(f.input())).rejects.toThrow(/checkout of/);
    nothingLeft(f);
  });
});

describe("ro: a pinned export", () => {
  it("holds the tree at the SHA with no .git, is read and never write, and gets the toolchain link", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: [{ id: "lib", repo: "app", mode: "ro", sha: f.shaA }] }));
    expect(ws.worktree).toBeNull();
    expect(ws.gitdir).toBeNull();
    const [ex] = ws.exports;
    expect(ex.id).toBe("lib");
    expect(fs.readdirSync(ex.path).sort()).toEqual(["README", "node_modules"]);
    expect(fs.readFileSync(path.join(ex.path, "README"), "utf8")).toBe("one\n");
    expect(fs.readlinkSync(path.join(ex.path, "node_modules"))).toBe(f.tc);
    expect(ws.read).toEqual(expect.arrayContaining([ex.path, f.tc]));
    expect(ws.write).toEqual([]);
    expect(f.worktrees()).toBe(1);
    await ws.teardown();
  });

  it("never runs a filter the repository config defines, and holds the stored bytes", async () => {
    const f = fixture();
    const marker = path.join(f.outside, "MARKER");
    fs.writeFileSync(path.join(f.repo, ".gitattributes"), "README filter=x\n");
    f.g("add", "."); f.g(...COMMIT, "c");
    fs.appendFileSync(path.join(f.common, "config"), `[filter "x"]\n\tsmudge = touch ${marker}; echo changed\n`);
    const ws = await prepareWorkspaces(f.input({ mounts: [{ id: "lib", repo: "app", mode: "ro", sha: f.g("rev-parse", "HEAD") }] }));
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(ws.exports[0].path, "README"), "utf8")).toBe("two\n");
    await ws.teardown();
  });
});

describe("toolchains (1.1)", () => {
  it("are linked into the worktree at the run-config key, to the resolved source", async () => {
    const f = fixture();
    const nested = path.join(f.T, "tc2"); fs.mkdirSync(nested);
    const ws = await prepareWorkspaces(f.input({ runConfig: f.config({ toolchains: { app: { node_modules: f.tc, "tools/bin": nested } } }) }));
    expect(fs.readlinkSync(path.join(ws.worktree!, "node_modules"))).toBe(f.tc);
    expect(fs.readlinkSync(path.join(ws.worktree!, "tools/bin"))).toBe(nested);
    expect(ws.read).toEqual(expect.arrayContaining([f.tc, nested]));
    expect(() => checkWorktree(ws.git!)).not.toThrow();
    await ws.teardown();
  });

  const home = os.homedir();
  const bad: [string, (f: F) => Record<string, string>, RegExp][] = [
    ["relative", () => ({ node_modules: "tc/node_modules" }), /run config/],
    ["not normalized", (f) => ({ node_modules: path.join(f.T, "tc") + "/../tc/node_modules" }), /normalized/],
    ["missing", (f) => ({ node_modules: path.join(f.T, "nope") }), /missing/],
    ["a symlink out", (f) => { const l = path.join(f.T, "link"); fs.symlinkSync(f.outside, l); return { node_modules: l }; }, /symbolic link/],
    ["under ~/.ssh", () => ({ node_modules: path.join(home, ".ssh") }), /protected/],
    ["under ~/.claude", () => ({ node_modules: path.join(home, ".claude") }), /protected/],
    ["around a protected path (home)", () => ({ node_modules: home }), /protected/],
    ["task-writable (the task HOME)", (f) => ({ node_modules: f.home }), /a task can write/],
    ["task-writable (inside the worktree root)", (f) => { const x = path.join(f.root, "x"); fs.mkdirSync(x); return { node_modules: x }; }, /a task can write/],
    ["linked at .git", (f) => ({ "sub/.GIT": f.tc }), /\.git/],
  ];
  for (const [name, tcs, msg] of bad) {
    it(`a toolchain ${name} is refused config_unavailable before anything is created`, async () => {
      const f = fixture();
      await refused(prepareWorkspaces(f.input({ runConfig: f.config({ toolchains: { app: tcs(f) } }) })), "config_unavailable", msg);
      nothingLeft(f);
    });
  }

  it("a link under a path the tree holds as a file is refused config_unavailable, and nothing is left", async () => {
    const f = fixture();
    await refused(prepareWorkspaces(f.input({ runConfig: f.config({ toolchains: { app: { "README/bin": f.tc } } }) })), "config_unavailable", /not a directory/);
    nothingLeft(f);
  });

  it("a link path that the tree already holds is refused, and what was made before is removed (the throw exit path)", async () => {
    const f = fixture();
    const mounts: Mount[] = [{ id: "lib", repo: "app", mode: "ro", sha: f.shaA }, { id: "app", repo: "app", mode: "rw", sha: f.shaB }];
    const e = await prepareWorkspaces(f.input({ mounts, runConfig: f.config({ toolchains: { app: { "src/app.js": f.tc } } }) })).catch((x) => x);
    expect(e).toBeInstanceOf(WorkspaceError);
    expect(e.failureClass).toBe("config_unavailable");
    expect(e.message).toMatch(/src\/app\.js/);
    expect(e.cleanup).toEqual({ cleanup: "complete", leftovers: [] });
    nothingLeft(f);
  });

  it("cannot be written through the link by a confined task, and the export cannot be written at all", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: [{ id: "app", repo: "app", mode: "rw", sha: f.shaB }, { id: "lib", repo: "app", mode: "ro", sha: f.shaA }] }));
    const profile = generateProfile({ read: ws.read, write: [...ws.write, f.home], loopbackPorts: [], marker: "e8task" });
    const r = sandboxed(profile, ws.worktree!, [
      "cat node_modules/existing.js >/dev/null; echo read=$?",
      "echo x > node_modules/new.js; echo new=$?",
      "echo x >> node_modules/existing.js; echo append=$?",
      "rm node_modules/existing.js; echo rm=$?",
      "echo x > $EXP/node_modules/new.js; echo exportlink=$?",
      "echo x > $EXP/README; echo export=$?",
      "echo x > own.txt; echo own=$?",
    ].join("\n"), { HOME: f.home, EXP: ws.exports[0].path });
    console.log(`[confined] ${r.stdout.replace(/\n/g, " ")}`);
    expect(r.stdout).toMatch(/read=0\n/);
    expect(r.stdout).toMatch(/own=0\n/);
    for (const k of ["new", "append", "rm", "exportlink", "export"]) expect(r.stdout).toMatch(new RegExp(`${k}=[1-9]`));
    expect(fs.readdirSync(f.tc)).toEqual(["existing.js"]);
    expect(fs.readFileSync(path.join(f.tc, "existing.js"), "utf8")).toBe("tool\n");
    expect(fs.readFileSync(path.join(ws.exports[0].path, "README"), "utf8")).toBe("one\n");
    await ws.teardown();
  });
});

describe("unenforcedTasks[].commits (contract §10, 1.1)", () => {
  const entry = (commits?: Record<string, string>) => ({ unenforcedTasks: [{ taskId: "build", approvalRef: "x", commands: [["/bin/true"]], ...(commits ? { commits } : {}) }] });
  it("a mounted workspace missing from commits is refused permission_unenforceable before anything starts", async () => {
    const f = fixture();
    await refused(prepareWorkspaces(f.input({ runConfig: f.config(entry({ other: f.shaB })) })), "permission_unenforceable", /app/);
    nothingLeft(f);
  });
  it("a workspace that resolves elsewhere than its commit is refused", async () => {
    const f = fixture();
    await refused(prepareWorkspaces(f.input({ runConfig: f.config(entry({ app: f.shaA })) })), "permission_unenforceable", /app/);
    nothingLeft(f);
  });
  it("a 1.0 entry binds no commit, so a task of it that mounts a workspace is refused", async () => {
    const f = fixture();
    await refused(prepareWorkspaces(f.input({ runConfig: { contractVersion: "1.0", modelTiers: {}, repos: { app: f.repo }, ...entry() } })), "permission_unenforceable");
    nothingLeft(f);
  });
  it("every mount pinned by its SHA is admitted, and another task's entry does not apply", async () => {
    const f = fixture();
    const mounts: Mount[] = [{ id: "app", repo: "app", mode: "rw", sha: f.shaB }, { id: "lib", repo: "app", mode: "ro", sha: f.shaA }];
    const ws = await prepareWorkspaces(f.input({ mounts, runConfig: f.config(entry({ app: f.shaB, lib: f.shaA })) }));
    await ws.teardown();
    const other = await prepareWorkspaces(f.input({ taskId: "other", runConfig: f.config(entry({})) }));
    await other.teardown();
  });
});

describe("teardown on every exit path", () => {
  const both = (f: F): Mount[] => [{ id: "app", repo: "app", mode: "rw", sha: f.shaB }, { id: "lib", repo: "app", mode: "ro", sha: f.shaA }];

  it("success: removes the worktree, its gitdir and the export, only those, and again is a no-op", async () => {
    const f = fixture();
    const sibling = path.join(f.root, "app", "someone-else"); fs.mkdirSync(sibling, { recursive: true });
    const head = f.g("rev-parse", "HEAD");
    const ws = await prepareWorkspaces(f.input({ mounts: both(f) }));
    expect(await ws.teardown()).toEqual({ cleanup: "complete", leftovers: [] });
    for (const p of [ws.worktree!, ws.gitdir!, ws.exports[0].path]) expect(fs.existsSync(p)).toBe(false);
    nothingLeft(f);
    expect(fs.existsSync(sibling)).toBe(true);
    expect(fs.readFileSync(path.join(f.tc, "existing.js"), "utf8")).toBe("tool\n");
    expect(f.g("status", "--porcelain")).toBe("");
    expect(f.g("rev-parse", "HEAD")).toBe(head);
    expect(await ws.teardown()).toEqual({ cleanup: "complete", leftovers: [] });
  });

  it("failure: a worktree the task dirtied, with nested git metadata, is still removed by git", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: both(f) }));
    const profile = generateProfile({ read: ws.read, write: [...ws.write, f.home], loopbackPorts: [], marker: "e8task" });
    const r = sandboxed(profile, ws.worktree!, `echo dirty > README && echo new > untracked && mkdir -p d/.git && echo x > d/.git/HEAD && mkdir -p sub/.GIT`, { HOME: f.home });
    expect(r.status, r.stderr).toBe(0);
    expect(await ws.teardown()).toEqual({ cleanup: "complete", leftovers: [] });
    nothingLeft(f);
  });

  it("a worktree whose .git pointer was replaced, or an export replaced by a link, is kept and reported, never deleted by path", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: both(f) }));
    fs.writeFileSync(path.join(ws.worktree!, ".git"), `gitdir: ${f.outside}\n`);
    const ex = ws.exports[0].path;
    fs.renameSync(ex, path.join(f.outside, "moved"));
    fs.symlinkSync(f.outside, ex);
    const t = await ws.teardown();
    expect(t.cleanup).toBe("incomplete");
    expect(t.leftovers.map((l) => [l.kind, l.id, l.path])).toEqual([["worktree", "app", ws.worktree], ["worktree", "lib", ex]]);
    expect(fs.existsSync(path.join(ws.worktree!, "README"))).toBe(true);
    expect(fs.readdirSync(f.outside).sort()).toEqual(["moved"]);
    expect(fs.existsSync(path.join(f.outside, "moved", "README"))).toBe(true);
  });

  it("a worktree root replaced by a link is kept and reported; the link target is untouched", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input());
    fs.renameSync(ws.worktree!, path.join(f.outside, "moved"));
    fs.symlinkSync(path.join(f.outside, "moved"), ws.worktree!);
    const t = await ws.teardown();
    expect(t.cleanup).toBe("incomplete");
    expect(t.leftovers.map((l) => [l.id, l.path])).toEqual([["app", ws.worktree]]);
    expect(fs.existsSync(path.join(f.outside, "moved", "README"))).toBe(true);
    expect(fs.existsSync(ws.gitdir!)).toBe(true);
  });

  it("cancel: while a process of the attempt may run nothing is removed; once it is gone, teardown completes", async () => {
    const f = fixture();
    const ws = await prepareWorkspaces(f.input({ mounts: both(f) }));
    const profilePath = path.join(f.T, "task.sb");
    fs.writeFileSync(profilePath, generateProfile({ read: ws.read, write: ws.write, loopbackPorts: [], marker: attemptMarker(f.ids) }));
    try {
      await launchConfined({ ids: f.ids, recordDir: f.records, claimDir: f.claims, profilePath, argv: ["/bin/sleep", "600"], env: { PATH: "/usr/bin:/bin" }, cwd: ws.worktree! });
      const t = await ws.teardown();
      expect(t.cleanup).toBe("incomplete");
      expect(t.leftovers.map((l) => [l.id, l.path])).toEqual([["app", ws.worktree], ["lib", ws.exports[0].path]]);
      expect(t.leftovers[0].detail).toMatch(/may still be running/);
      expect(fs.existsSync(path.join(ws.worktree!, "README"))).toBe(true);
      expect(fs.existsSync(path.join(ws.exports[0].path, "README"))).toBe(true);
    } finally {
      expect((await cleanupTree(f.ids, f.records, 0)).complete).toBe(true);
    }
    expect(await ws.teardown()).toEqual({ cleanup: "complete", leftovers: [] });
    nothingLeft(f);
  });
});

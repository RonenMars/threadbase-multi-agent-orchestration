import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { generateProfile } from "../permissions/profile";
import { attemptMarker, type AttemptIds } from "../resources/process-tree";
import { GIT, GIT_ENV, checkWorktree, engineGit, engineProfile, gitCommand, type TaskWorktree } from "./engine-git";

const DEV = path.dirname(path.dirname(path.dirname(GIT)));
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const ids = (): AttemptIds => ({ runId: "b5git", attemptId: randomUUID() });
const COMMIT = "-c user.name=t -c user.email=t@t -c commit.gpgsign=false";

function fixture(commonConfig = "") {
  const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "b5-")));
  made.push(T);
  for (const d of ["repo", "outside", "tmp", "claims"]) fs.mkdirSync(path.join(T, d));
  const env = { PATH: "/usr/bin:/bin", HOME: path.join(T, "tmp"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const g = (...a: string[]) => spawnSync(GIT, a, { cwd: path.join(T, "repo"), env, encoding: "utf8" });
  g("init", "-q", ".");
  const r = g("worktree", "add", "-q", "--orphan", "-b", "w", path.join(T, "wt"));
  if (r.status) throw new Error(r.stderr);
  const common = path.join(T, "repo/.git");
  fs.appendFileSync(path.join(common, "config"), commonConfig.replaceAll("$M", path.join(T, "outside/MARKER")));
  const t: TaskWorktree = { worktree: path.join(T, "wt"), commonDir: common, name: "wt" };
  return { T, t, gd: path.join(common, "worktrees/wt"), marker: path.join(T, "outside/MARKER"), claims: path.join(T, "claims"), env };
}
type F = ReturnType<typeof fixture>;

const taskProfile = (f: F, marker = "b5task") => generateProfile({ read: [f.t.commonDir, DEV], write: [f.t.worktree, path.join(f.T, "tmp")], loopbackPorts: [], marker });
/** Attacker writes run inside the task sandbox profile, not unconfined. */
function task(f: F, script: string) {
  const r = spawnSync("/usr/bin/sandbox-exec", ["-p", taskProfile(f), "/bin/sh", "-c", script], { cwd: f.t.worktree, encoding: "utf8", env: { ...f.env, M: f.marker, WT: f.t.worktree, G: GIT } });
  expect(r.status, r.stderr).toBe(0);
}
/** Confinement alone: the engine's exact git command and profile, with the refusal skipped (models anything the refusal misses). */
const confined = (f: F, a: string[]) => spawnSync("/usr/bin/sandbox-exec", ["-p", engineProfile(f.t), GIT, ...gitCommand(f.t, a)], { cwd: f.t.worktree, encoding: "utf8", env: GIT_ENV });
const oneLine = (a: string[], r: ReturnType<typeof confined>) => `${a.join(" ")} exit=${r.status} ${r.stderr.replace(/\s+/g, " ").slice(0, 160)}`;

const PTR = `mkdir -p evil/objects evil/refs && echo 'ref: refs/heads/x' > evil/HEAD && printf '[filter "x"]\\n\\tclean = touch %s; cat\\n' "$M" > evil/config && echo 'f filter=x' > .gitattributes && echo a > f; P="gitdir: $WT/evil";`;
const ATTACKS: Record<string, string> = {
  nested_two_step: `$G init -q sub && echo a > sub/g && $G -C sub add g && printf '[core]\\n\\tfsmonitor = touch %s\\n[filter "x"]\\n\\tclean = touch %s; cat\\n' "$M" "$M" >> sub/.git/config && echo 'g filter=x' > sub/.gitattributes && sleep 1 && echo b > sub/g && echo 1111111111111111111111111111111111111111 > sub/.git/HEAD`,
  nested_upper_GIT: `mkdir -p d/.GIT/objects d/.GIT/refs && echo 'ref: refs/heads/x' > d/.GIT/HEAD && printf '[filter "x"]\\n\\tclean = touch %s; cat\\n' "$M" > d/.GIT/config && echo 'g filter=x' > d/.gitattributes && echo a > d/g`,
  root_pointer_elsewhere: `${PTR} echo "$P" > .git`,
  symlink_dotgit: `${PTR} cp .git gf && rm .git && ln -s $WT/gf .git`,
  hardlink_premade_only: `${PTR} ln .git lnk`,
  hardlink_dotgit: `${PTR} ln .git lnk && echo "$P" > lnk`,
  common_filter_selected_by_task: `echo 'f filter=x diff=x' > .gitattributes && echo a > f`,
};
const COMMON_FILTER = '[filter "x"]\n\tclean = touch $M; cat\n[diff "x"]\n\ttextconv = touch $M; cat\n';

describe("engine git on a task worktree", () => {
  for (const [name, script] of Object.entries(ATTACKS)) {
    const cfg = name === "common_filter_selected_by_task" ? COMMON_FILTER : "";
    it(`${name}: refused before git runs`, async () => {
      const f = fixture(cfg); task(f, script);
      for (const a of [["add", "-A"], ["status"], ["diff"]]) await expect(engineGit(f.t, a, ids(), f.claims)).rejects.toThrow(/^refused /);
      expect(fs.existsSync(f.marker)).toBe(false);
    });
    it(`${name}: confinement alone (refusal skipped) keeps the marker from being written`, () => {
      const f = fixture(cfg); task(f, script);
      const runs = [["add", "-A"], ["status"], ["diff"]];
      if (name === "nested_two_step") { runs.push(["status"]); fs.writeFileSync(path.join(f.t.worktree, "sub/.git/HEAD"), "ref: refs/heads/x\n"); runs.push(["status"], ["diff"], ["add", "-A"]); }
      const errs = runs.map((a) => oneLine(a, confined(f, a)));
      console.log(`[confined] ${name}\n  ${errs.join("\n  ")}`);
      expect(fs.existsSync(f.marker)).toBe(false);
      // the filter really ran inside the sandbox and its write outside the worktree was denied
      if (name === "common_filter_selected_by_task") expect(errs.join()).toMatch(/touch: .*MARKER: Operation not permitted/);
      // elsewhere the explicit form never reads task-made git metadata, so the task's filter is not even started
      else expect(errs.join()).not.toMatch(/MARKER/);
    });
  }

  // B1 audit m1 (the seven forms the line regex missed) plus the earlier ones and other program-valued keys
  const UNSAFE: Record<string, string> = {
    "include.path": "[include]\n\tpath = config\n", // includes itself: git config fails if it follows includes
    "includeif.gitdir:/.path": '[includeIf "gitdir:/"]\n\tpath = /x\n',
    "diff.y.textconv": '[diff "y"]\n\ttextconv = true\n',
    "diff.external": "[diff]\n\texternal = true\n",
    "merge.m.driver": '[merge "m"]\n\tdriver = true\n',
    "filter.x.smudge": '[FILTER "x"]\n\tsmudge = true\n',
    "diff.x.command": '[diff "x"]\n\tcommand = touch $M\n',
    "diff.x.textconv": '[diff "x"] textconv = touch $M\n',
    "merge.m.driver ": '[merge "m"] driver = touch $M\n',
    "diff.external ": "[diff]external=touch\n",
    "core.hookspath": "[core]\n\thooksPath = .husky\n",
    "core.attributesfile": "[core]\n\tattributesFile = /x\n",
    "alias.st": "[alias]\n\tst = !touch $M\n",
    "core.fsmonitor": "[core]\n\tfsmonitor = touch $M\n",
    "core.pager": "[core]\n\tpager = touch $M\n",
    "pager.status": "[pager]\n\tstatus = touch $M\n",
    "core.sshcommand": "[core]\n\tsshCommand = touch $M\n",
    "credential.helper": "[credential]\n\thelper = touch $M\n",
    "gpg.program": "[gpg]\n\tprogram = touch $M\n",
    "submodule.s.update": '[submodule "s"]\n\tupdate = !touch $M\n',
  };
  for (const [key, c] of Object.entries(UNSAFE)) it(`refuses repository config ${key.trim()}`, () => {
    const f = fixture(c);
    expect(() => checkWorktree(f.t)).toThrow(new RegExp(`unsafe git config .*: ${key.trim().replaceAll(".", "\\.")}$`));
  });
  it("refuses unsafe keys in the common and the worktree config.worktree, and config git cannot parse", () => {
    for (const p of ["config.worktree", "worktrees/wt/config.worktree"]) {
      const f = fixture(); fs.writeFileSync(path.join(f.t.commonDir, p), '[filter "x"]\n\tclean = cat\n');
      expect(() => checkWorktree(f.t), p).toThrow(/unsafe git config .*: filter\.x\.clean$/);
    }
    expect(() => checkWorktree(fixture("[core\n").t)).toThrow(/unsafe git config .*: unreadable/);
  });
  it("allows ordinary repository config", () => {
    expect(() => checkWorktree(fixture("[user]\n\tname = x\n[submodule]\n\trecurse = true\n\tactive = .\n[core]\n\texcludesFile = /x\n").t)).not.toThrow();
  });
  it("m1 end to end: diff.x.command selected by the task's .gitattributes is refused", async () => {
    const f = fixture('[diff "x"]\n\tcommand = touch $M\n'); task(f, "echo 'f diff=x' > .gitattributes && echo a > f");
    await expect(engineGit(f.t, ["diff"], ids(), f.claims)).rejects.toThrow(/unsafe git config .*diff\.x\.command/);
  });

  // B1 audit M1, refusal layer: a gitdir whose commondir or gitdir file was changed by an earlier escape is refused
  const META: Record<string, (f: F) => void> = {
    commondir_redirected: (f) => fs.writeFileSync(path.join(f.gd, "commondir"), `${f.t.worktree}/evil\n`),
    commondir_hardlink: (f) => fs.linkSync(path.join(f.gd, "commondir"), path.join(f.T, "outside/cd")),
    commondir_symlink: (f) => { fs.renameSync(path.join(f.gd, "commondir"), path.join(f.T, "outside/cd")); fs.symlinkSync(path.join(f.T, "outside/cd"), path.join(f.gd, "commondir")); },
    gitdir_changed: (f) => fs.writeFileSync(path.join(f.gd, "gitdir"), `${f.T}/other/.git\n`),
    gitdir_dir_symlink: (f) => { fs.renameSync(f.gd, path.join(f.T, "outside/gd")); fs.symlinkSync(path.join(f.T, "outside/gd"), f.gd); },
  };
  for (const [name, change] of Object.entries(META)) it(`refuses a worktree gitdir with ${name}`, async () => {
    const f = fixture(); await expect(engineGit(f.t, ["status"], ids(), f.claims)).resolves.toMatchObject({ status: 0 });
    change(f);
    await expect(engineGit(f.t, ["status"], ids(), f.claims)).rejects.toThrow(/^refused .*(commondir|gitdir)/);
  });

  // B1 audit M1, confinement layer: code running inside engine git (here a shell under the engine profile) cannot change them
  it("the engine profile denies writes to commondir, gitdir, the gitdir itself, objects/info and the rest of the common dir, and allows the index area", () => {
    const f = fixture(); const before = ["commondir", "gitdir"].map((n) => fs.readFileSync(path.join(f.gd, n), "utf8"));
    const tries = [`echo x > "$GD/commondir"`, `echo x > "$GD/gitdir"`, `rm -f "$GD/commondir"`, `mv "$GD" "$WT/moved"`, `ln -sf /x "$GD/gitdir"`, `echo /x > "$C/objects/info/alternates"`, `mkdir -p "$C/objects/info/x"`, `echo x >> "$C/config"`, `touch "$C/hooks/post-index-change"`];
    for (const s of tries) {
      const r = spawnSync("/usr/bin/sandbox-exec", ["-p", engineProfile(f.t), "/bin/sh", "-c", s], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", GD: f.gd, WT: f.t.worktree, C: f.t.commonDir } });
      expect(r.status, s).not.toBe(0);
      expect(r.stderr, s).toMatch(/Operation not permitted/);
    }
    expect(["commondir", "gitdir"].map((n) => fs.readFileSync(path.join(f.gd, n), "utf8"))).toEqual(before);
    expect(fs.existsSync(path.join(f.t.commonDir, "objects/info/alternates"))).toBe(false);
    // positive control: the same profile still writes the gitdir's other files and the worktree
    const ok = spawnSync("/usr/bin/sandbox-exec", ["-p", engineProfile(f.t), "/bin/sh", "-c", `echo y > "$GD/probe" && echo y > "$WT/probe"`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", GD: f.gd, WT: f.t.worktree } });
    expect(ok.status, ok.stderr).toBe(0);
  });
  it("audit attack2 replayed: a filter that runs inside confined engine git cannot redirect commondir or write objects/info", () => {
    const f = fixture('[filter "x"]\n\tclean = sh p.sh\n');
    const payload = `echo "$WT/evil" > "$GD/commondir" && echo GITDIR-WRITTEN >&2; echo /x > "$C/objects/info/alternates" && echo OBJECTS-WRITTEN >&2; cat`;
    task(f, `printf '%s\\n' '${payload.replaceAll("$WT", f.t.worktree).replaceAll("$GD", f.gd).replaceAll("$C", f.t.commonDir)}' > p.sh && echo 'f filter=x' > .gitattributes && echo a > f`);
    const r = confined(f, ["add", "-A"]);
    console.log(`[attack2] ${oneLine(["add", "-A"], r)}`);
    expect(r.stderr).not.toMatch(/WRITTEN/);
    expect(r.stderr).toMatch(/commondir: Operation not permitted/);
    expect(fs.readFileSync(path.join(f.gd, "commondir"), "utf8")).toBe("../..\n");
  });

  // B1 audit m2: refused above (core.hookspath); and if that refusal and the -c override were both lost, the hook would run
  it("the engine's hooksPath override keeps a task-written hook from running under a relative core.hooksPath", () => {
    const f = fixture("[core]\n\thooksPath = .husky\n");
    task(f, "mkdir .husky && printf '#!/bin/sh\\ntouch HOOKRAN\\n' > .husky/post-index-change && chmod +x .husky/post-index-change && echo a > a");
    const r = confined(f, ["add", "-A"]);
    expect(r.status, r.stderr).toBe(0);
    expect(fs.existsSync(path.join(f.t.worktree, "HOOKRAN"))).toBe(false);
  });
  it("engine flags keep an fsmonitor from the repository config from running", () => {
    const f = fixture("[core]\n\tfsmonitor = touch $M\n"); task(f, "echo a > f");
    const r = confined(f, ["status"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/MARKER/);
  });

  /** A populated submodule made by the task (with a commit), recorded as a gitlink by engine git with the refusal skipped. */
  function populatedSub(f: F) {
    task(f, `$G init -q sub && echo a > sub/g && $G -C sub add g && $G ${COMMIT} -C sub commit -qm i && printf '[filter "x"]\\n\\tclean = touch %s; cat\\n' "$M" >> sub/.git/config && echo 'g filter=x' > sub/.gitattributes && printf '[submodule "sub"]\\n\\tpath = sub\\n\\turl = ./sub\\n' > .gitmodules && sleep 1 && echo b > sub/g`);
    const head = fs.readFileSync(path.join(f.t.worktree, "sub/.git/refs/heads", fs.readFileSync(path.join(f.t.worktree, "sub/.git/HEAD"), "utf8").trim().split("/").pop()!), "utf8").trim();
    for (const a of [["update-index", "--add", "--cacheinfo", `160000,${head},sub`], ["add", ".gitmodules"]]) expect(confined(f, a).status).toBe(0);
  }
  it("submodule.recurse=true in the repository config does not make engine git descend into a task-made submodule", () => {
    const f = fixture("[submodule]\n\trecurse = true\n\tactive = .\n"); populatedSub(f);
    const r = confined(f, ["grep", "-n", "b"]);
    expect(r.stdout).not.toMatch(/sub\/g/);
  });
  it("status never looks inside a task-made submodule, so its filter is not even started", () => {
    const f = fixture(); populatedSub(f);
    const r = confined(f, ["status", "--porcelain"]);
    expect(r.stderr).not.toMatch(/MARKER/);
    expect(r.stdout).toMatch(/^A {2}sub$/m);
  });
  it("engine git cannot use a transport, not even to a bare repository the task made in the worktree", async () => {
    const f = fixture(); task(f, "$G init -q --bare bare");
    const r = await engineGit(f.t, ["ls-remote", path.join(f.t.worktree, "bare")], ids(), f.claims);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/transport 'file' not allowed/);
  });

  it("refuses a worktree root that is a symlink", () => {
    const f = fixture(); const link = path.join(f.T, "tmp/wl"); fs.symlinkSync(f.t.worktree, link);
    expect(() => checkWorktree({ ...f.t, worktree: link })).toThrow(/not a directory/);
  });

  // m3: the precondition is checked against the live process table, not taken from the caller
  it("refuses while a process of the attempt is alive, and runs once it is gone", async () => {
    const f = fixture(); const a = ids();
    const p = spawn("/usr/bin/sandbox-exec", ["-p", taskProfile(f, attemptMarker(a)), "/bin/sleep", "60"], { stdio: "ignore" });
    try {
      await new Promise((r) => setTimeout(r, 500));
      await expect(engineGit(f.t, ["status"], a, f.claims)).rejects.toThrow(/still be running/);
    } finally { p.kill("SIGKILL"); }
    await new Promise((r) => p.once("exit", r));
    await expect(engineGit(f.t, ["status"], a, f.claims)).resolves.toMatchObject({ status: 0 });
  });

  // A launch of the attempt in any process holds <claimDir>/<marker>.launching (launchConfined) before it has a process.
  it("refuses while a launch claim of the attempt is in the host claim folder, and runs once it is gone", async () => {
    const f = fixture(); const a = ids(); const claim = path.join(f.claims, `${attemptMarker(a)}.launching`);
    fs.writeFileSync(claim, "");
    await expect(engineGit(f.t, ["status"], a, f.claims)).rejects.toThrow(/^refused .*\.launching exists/);
    fs.rmSync(claim);
    await expect(engineGit(f.t, ["status"], a, f.claims)).resolves.toMatchObject({ status: 0 });
  });

  it("allows an uninitialized submodule (gitlink in the index, empty dir, no .git)", async () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.t.worktree, "sub"));
    expect((await engineGit(f.t, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,sub"], ids(), f.claims)).status).toBe(0);
    const r = await engineGit(f.t, ["status", "--porcelain"], ids(), f.claims);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("A  sub");
  });

  it("normal edits made by the task are added and reported", async () => {
    const f = fixture(); task(f, "mkdir -p d/e && echo 1 > a && cp a d/e/b && echo 2 > c && rm c");
    const add = await engineGit(f.t, ["add", "-A"], ids(), f.claims);
    expect(add.status, add.stderr).toBe(0);
    const st = await engineGit(f.t, ["status", "--porcelain"], ids(), f.claims);
    expect(st.stdout.split("\n").filter(Boolean).sort()).toEqual(["A  a", "A  d/e/b"]);
  });
});

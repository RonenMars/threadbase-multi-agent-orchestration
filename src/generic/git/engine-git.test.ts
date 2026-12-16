import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { generateProfile } from "../permissions/profile";
import { GIT, GitRefused, checkWorktree, confinedGit, engineGit, type TaskWorktree } from "./engine-git";

const DEV = path.dirname(path.dirname(path.dirname(GIT)));
const made: string[] = [];
afterEach(() => { for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function fixture(commonConfig = "") {
  const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "b1-")));
  made.push(T);
  for (const d of ["repo", "outside", "tmp"]) fs.mkdirSync(path.join(T, d));
  const env = { PATH: "/usr/bin:/bin", HOME: path.join(T, "tmp"), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const g = (...a: string[]) => spawnSync(GIT, a, { cwd: path.join(T, "repo"), env, encoding: "utf8" });
  g("init", "-q", ".");
  // --orphan: an unborn branch, so no commit object is ever written
  const r = g("worktree", "add", "-q", "--orphan", "-b", "w", path.join(T, "wt"));
  if (r.status) throw new Error(r.stderr);
  const common = path.join(T, "repo/.git");
  fs.appendFileSync(path.join(common, "config"), commonConfig.replaceAll("$M", path.join(T, "outside/MARKER")));
  const t: TaskWorktree = { worktree: path.join(T, "wt"), commonDir: common, name: "wt" };
  return { T, t, marker: path.join(T, "outside/MARKER"), env };
}
type F = ReturnType<typeof fixture>;

/** Attacker writes run inside the task sandbox profile, not unconfined. */
function task(f: F, script: string) {
  const p = generateProfile({ read: [f.t.commonDir, DEV], write: [f.t.worktree, path.join(f.T, "tmp")], loopbackPorts: [], marker: "b1task" });
  const r = spawnSync("/usr/bin/sandbox-exec", ["-p", p, "/bin/sh", "-c", script], { cwd: f.t.worktree, encoding: "utf8", env: { ...f.env, M: path.join(f.T, "outside/MARKER"), WT: f.t.worktree, G: GIT } });
  expect(r.status, r.stderr).toBe(0);
}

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
    it(`${name}: refused before git runs`, () => {
      const f = fixture(cfg); task(f, script);
      for (const a of [["add", "-A"], ["status"], ["diff"]]) expect(() => engineGit(f.t, a, { treeGone: true })).toThrow(GitRefused);
      expect(fs.existsSync(f.marker)).toBe(false);
    });
    it(`${name}: confinement alone (refusal skipped) keeps the marker from being written`, () => {
      const f = fixture(cfg); task(f, script);
      const runs = [["add", "-A"], ["status"], ["diff"]];
      if (name === "nested_two_step") { runs.push(["status"]); fs.writeFileSync(path.join(f.t.worktree, "sub/.git/HEAD"), "ref: refs/heads/x\n"); runs.push(["status"], ["diff"], ["add", "-A"]); }
      const errs = runs.map((a) => [a, confinedGit(f.t, a)] as const).map(([a, r]) => `${a.join(" ")} exit=${r.status} ${r.stderr.replace(/\s+/g, " ").slice(0, 160)}`);
      console.log(`[confined] ${name}\n  ${errs.join("\n  ")}`);
      expect(fs.existsSync(f.marker)).toBe(false);
      // the filter really ran inside the sandbox and its write outside the worktree was denied
      if (name === "common_filter_selected_by_task") expect(errs.join()).toMatch(/touch: .*MARKER: Operation not permitted/);
      // elsewhere the explicit form never reads task-made git metadata, so the task's filter is not even started
      else expect(errs.join()).not.toMatch(/MARKER/);
    });
  }

  it("refuses config that runs programs or includes files", () => {
    for (const c of ['[include]\n\tpath = /x\n', '[includeIf "gitdir:/"]\n\tpath = /x\n', '[diff "y"]\n\ttextconv = true\n', '[diff]\n\texternal = true\n', '[merge "m"]\n\tdriver = true\n', '[FILTER "x"]\n\tsmudge = true\n']) {
      const f = fixture(c);
      expect(() => checkWorktree(f.t), c).toThrow(/unsafe git config/);
    }
  });

  it("engine flags keep an fsmonitor from the repository config from running", () => {
    const f = fixture("[core]\n\tfsmonitor = touch $M\n"); task(f, "echo a > f");
    const r = engineGit(f.t, ["status"], { treeGone: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toMatch(/MARKER/);
  });

  it("refuses a worktree root that is a symlink", () => {
    const f = fixture(); const link = path.join(f.T, "tmp/wl"); fs.symlinkSync(f.t.worktree, link);
    expect(() => checkWorktree({ ...f.t, worktree: link })).toThrow(/not a directory/);
  });

  it("refuses while the task's process tree is still running", () => {
    const f = fixture();
    expect(() => engineGit(f.t, ["status"], { treeGone: false })).toThrow(/still running/);
  });

  it("allows an uninitialized submodule (gitlink in the index, empty dir, no .git)", () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.t.worktree, "sub"));
    expect(engineGit(f.t, ["update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,sub"], { treeGone: true }).status).toBe(0);
    const r = engineGit(f.t, ["status", "--porcelain"], { treeGone: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("A  sub");
  });

  it("normal edits made by the task are added and reported", () => {
    const f = fixture(); task(f, "mkdir -p d/e && echo 1 > a && cp a d/e/b && echo 2 > c && rm c");
    const add = engineGit(f.t, ["add", "-A"], { treeGone: true });
    expect(add.status, add.stderr).toBe(0);
    const st = engineGit(f.t, ["status", "--porcelain"], { treeGone: true });
    expect(st.stdout.split("\n").filter(Boolean).sort()).toEqual(["A  a", "A  d/e/b"]);
  });
});

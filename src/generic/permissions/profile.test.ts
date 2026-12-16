import { afterAll, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { privateTmpEnv, removePrivateTmp } from "./profile";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-generic-")));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const mk = (n: string, mode = 0o700) => { const d = path.join(root, n); fs.mkdirSync(d, { recursive: true }); fs.chmodSync(d, mode); return d; };
const worktree = mk("worktree"), gitdir = mk("repo/.git"), apart = [worktree, gitdir];

// Decision 2: the engine alone sets both names, to a checked private folder outside git.
it("sets TMPDIR and CLAUDE_CODE_TMPDIR to the private folder over what the task supplied", () => {
  const tmp = mk("tmp-ok");
  expect(privateTmpEnv({ PATH: "/usr/bin", TMPDIR: "/tmp", CLAUDE_CODE_TMPDIR: "/tmp/x" }, tmp, apart)).toEqual({ PATH: "/usr/bin", TMPDIR: tmp, CLAUDE_CODE_TMPDIR: tmp });
});

it.each<[string, () => string]>([
  ["a symlink", () => { const l = path.join(root, "link"); fs.symlinkSync(mk("target"), l); return l; }],
  ["under a symlinked parent", () => { mk("real/tmp"); const l = path.join(root, "parent-link"); fs.symlinkSync(path.join(root, "real"), l); return path.join(l, "tmp"); }],
  ["a file", () => { const f = path.join(root, "file"); fs.writeFileSync(f, ""); fs.chmodSync(f, 0o700); return f; }],
  ["open to the group or others", () => mk("open", 0o750)],
  ["owned by another user", () => "/private/var/audit"],
  ["missing", () => path.join(root, "missing")],
  ["inside the worktree", () => mk("worktree/tmp")],
  ["inside the gitdir", () => mk("repo/.git/tmp")],
  ["around the worktree", () => root],
  ["the worktree itself", () => worktree],
])("refuses a temp folder that is %s", (_, make) => {
  expect(() => privateTmpEnv({}, make(), apart)).toThrow();
});

it("removes the folder only once every launch of the attempt is confirmed gone", () => {
  const tmp = mk("tmp-rm");
  fs.writeFileSync(path.join(tmp, "f"), "x");
  expect(() => removePrivateTmp(tmp, apart, [])).toThrow(/gone/);
  expect(() => removePrivateTmp(tmp, apart, [{ complete: true }, { complete: false }])).toThrow(/gone/);
  expect(fs.existsSync(path.join(tmp, "f"))).toBe(true);
  removePrivateTmp(tmp, apart, [{ complete: true }, { complete: true }]);
  expect(fs.existsSync(tmp)).toBe(false);
});

it("refuses to remove a folder that was swapped for a symlink", () => {
  const tmp = mk("tmp-swap"), victim = mk("victim");
  fs.writeFileSync(path.join(victim, "keep"), "x");
  fs.rmSync(tmp, { recursive: true });
  fs.symlinkSync(victim, tmp);
  expect(() => removePrivateTmp(tmp, apart, [{ complete: true }])).toThrow();
  expect(fs.existsSync(path.join(victim, "keep"))).toBe(true);
});

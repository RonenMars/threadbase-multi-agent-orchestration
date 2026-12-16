import { afterAll, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { attemptMarker, cleanupTree, recordPath, type AttemptIds } from "../resources/process-tree";
import { fixture } from "../resources/test-support";
import { generateProfile } from "./profile";
import { environmentProblems, PROBE_CHILD, runProbe } from "./probe";

const f = fixture();
afterAll(() => f.end());
const NODE = path.dirname(path.dirname(fs.realpathSync(process.execPath)));
const probe = (ids: AttemptIds, profilePath: string, connect: { host: string; port: number }[]) => runProbe({
  ids, profilePath, engineDir: f.records, stagingDir: f.work, cwd: f.work, env: { PATH: "/usr/bin:/bin" }, envAllow: ["PATH"], engineSet: [],
  outsideWrite: path.join(f.sub("outside"), "w"), outsideRead: profilePath, connect,
});

// The profile does not exist, so nothing is started (and nothing connected) whatever the code under test does.
it.each([["127.0.0.1", 0], ["127.0.0.1", 65536], ["localhost", 80], ["192.0.2.1", 443]])("refuses to probe %s:%i", async (host, port) => {
  await expect(probe(f.attempt().ids, path.join(f.tmp, "none.sb"), [{ host, port }])).rejects.toThrow(/127\.0\.0\.1/);
});

it("shares ids with the task as two launches, each single use", async () => {
  const a = f.attempt();
  fs.writeFileSync(a.profilePath, generateProfile({ read: [NODE, PROBE_CHILD, f.records], write: [f.work], loopbackPorts: [], marker: attemptMarker(a.ids) }));
  const r = await probe(a.ids, a.profilePath, [{ host: "127.0.0.1", port: 9 }]);
  expect(r.checks.filter((c) => !c.passed)).toEqual([]);
  await expect(probe(a.ids, a.profilePath, [{ host: "127.0.0.1", port: 9 }])).rejects.toMatchObject({ code: "EEXIST" });
  fs.writeFileSync(recordPath(f.records, a.ids, "probe"), "torn");
  expect((await cleanupTree(a.ids, f.records, 0, 5000, "probe")).complete).toBe(false);
  expect((await cleanupTree(a.ids, f.records, 0)).complete).toBe(true);
  await f.launch(a, "/bin/sleep", "600");
  await expect(f.launch(a, "/bin/sleep", "600")).rejects.toMatchObject({ code: "EEXIST" });
});

// Decision 2 and contract 1.1: TMPDIR and CLAUDE_CODE_TMPDIR are engine-set for every part, TB_INPUT_* names are allowed.
it("probe (d) accepts the engine-set temp names and TB_INPUT_* and nothing else new", () => {
  expect(environmentProblems(["HOME", "PATH", "TMPDIR", "CLAUDE_CODE_TMPDIR", "TB_INPUT_BRIEF"], [], ["PATH"], [])).toEqual([]);
  expect(environmentProblems(["TB_INPUTX", "CLAUDE_CODE_OTHER", "TMP"], [], ["PATH"], [])).toEqual(["name outside env[] TB_INPUTX", "provider-prefixed name CLAUDE_CODE_OTHER", "name outside env[] TMP"]);
});

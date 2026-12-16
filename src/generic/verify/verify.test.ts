// The pure parts of verify (contract §8, ADR-009): check status from the engine's execution record, the overall rule,
// the verdict document, the rework instructions text, the rework decision and the instance closure that re-runs.
import { describe, expect, it } from "vitest";
import type { Execution } from "../adapters/attempt";
import { validateVerdict } from "../contract/validate";
import { overallOf, planRework, reworkClosure, type CheckStatus } from "./rework";
import { buildVerdict, checkStatus, reworkText } from "./verdict";

const exec = (exitCode: number | null, id = "x"): Execution => ({
  executionId: `a.${id}`, checkId: id, adapter: "tool.command", argvHash: `sha256:${"0".repeat(64)}`, exitCode,
  startedAt: "2026-12-16T00:00:00Z", endedAt: "2026-12-16T00:00:01Z", evidence: [],
});
const m = (status: CheckStatus, mandatory = true) => ({ mandatory, status });

describe("checkStatus: from the engine's own execution record only", () => {
  it("passes an exit code in expectExit (default [0])", () => {
    expect(checkStatus(undefined, exec(0)).status).toBe("pass");
    expect(checkStatus([0, 3], exec(3)).status).toBe("pass");
  });
  it("fails any other exit, and a killed process (exitCode null)", () => {
    expect(checkStatus(undefined, exec(1))).toEqual({ status: "fail", reason: "exited 1" });
    expect(checkStatus([3], exec(0)).status).toBe("fail");
    expect(checkStatus(undefined, exec(null), { class: "timeout", message: "ran past 5 ms" })).toEqual({ status: "fail", reason: "killed: timeout: ran past 5 ms" });
  });
  it("is fail, not pass, when a record exists whatever the failure says", () => {
    expect(checkStatus(undefined, exec(1), { class: "tool_unavailable", message: "x" }).status).toBe("fail");
  });
  it("is blocked when it never ran because the tool, sandbox, config or resource was unavailable", () => {
    for (const cls of ["tool_unavailable", "permission_unenforceable", "config_unavailable", "resource_timeout"])
      expect(checkStatus(undefined, undefined, { class: cls, message: "m" })).toEqual({ status: "blocked", reason: `${cls}: m` });
  });
  it("is not_executed when it never ran for any other reason, or with no record at all", () => {
    expect(checkStatus(undefined, undefined, { class: "internal", message: "m" })).toEqual({ status: "not_executed", reason: "internal: m" });
    expect(checkStatus(undefined, undefined)).toEqual({ status: "not_executed" });
  });
});

describe("overallOf (§8)", () => {
  it("is pass only when every mandatory check passed; optional checks never gate", () => {
    expect(overallOf([m("pass"), m("fail", false), m("blocked", false)])).toBe("pass");
    expect(overallOf([m("pass"), m("not_executed")])).toBe("not_executed");
  });
  it("prefers fail, then blocked, then not_executed", () => {
    expect(overallOf([m("not_executed"), m("blocked"), m("fail")])).toBe("fail");
    expect(overallOf([m("not_executed"), m("blocked"), m("pass")])).toBe("blocked");
    expect(overallOf([m("not_executed"), m("pass")])).toBe("not_executed");
  });
  it("a verify task with no mandatory check can never gate", () => {
    expect(overallOf([])).toBe("pass");
    expect(overallOf([m("fail", false)])).toBe("pass");
  });
});

describe("buildVerdict", () => {
  const target = { taskInstanceId: "translate[de]", artifacts: [] };
  it("writes a schema-valid tb.verdict/v1 with executedBy engine, execution ids and the overall rule", () => {
    const v = buildVerdict(target, [
      { id: "shape", mandatory: true, execution: exec(0, "shape") },
      { id: "links", mandatory: true, expectExit: [0], execution: exec(2, "links") },
      { id: "lint", mandatory: false, failure: { class: "tool_unavailable", message: "no linter" } },
    ]);
    expect(validateVerdict(v)).toEqual([]);
    expect(v).toEqual({
      contractVersion: "1.0", target, advisory: [], overall: "fail",
      checks: [
        { id: "shape", mandatory: true, status: "pass", executionId: "a.shape", executedBy: "engine" },
        { id: "links", mandatory: true, status: "fail", reason: "exited 2", executionId: "a.links", executedBy: "engine" },
        { id: "lint", mandatory: false, status: "blocked", reason: "tool_unavailable: no linter", executedBy: "engine" },
      ],
    });
  });
  it("is blocked when a mandatory check is blocked and none failed", () => {
    expect(buildVerdict(target, [{ id: "a", mandatory: true, failure: { class: "permission_unenforceable", message: "probe" } }, { id: "b", mandatory: true, execution: exec(0, "b") }]).overall).toBe("blocked");
  });
});

describe("reworkText", () => {
  it("lists each check that did not pass, its description, status and the tail of its own logs, and nothing about passing ones", () => {
    const v = buildVerdict({ taskInstanceId: "copy", artifacts: [] }, [
      { id: "ok", mandatory: true, execution: exec(0, "ok") },
      { id: "locale", mandatory: true, execution: exec(1, "locale") },
      { id: "style", mandatory: false, failure: { class: "tool_unavailable", message: "gone" } },
    ]);
    const text = reworkText(v, { ok: "fine", locale: "keys match the manifest", style: "house style" }, (id) => `log of ${id}`);
    expect(text).toContain("copy");
    expect(text).toContain("locale (keys match the manifest): fail, exited 1");
    expect(text).toContain("log of a.locale");
    expect(text).toContain("style (house style): blocked, tool_unavailable: gone");
    expect(text).not.toContain("fine");
    expect(text).not.toContain("log of a.ok");
  });
});

describe("planRework (§8 bounds)", () => {
  const onFail = { rework: ["copy"], maxRework: 2 };
  const base = { onFail, reworksDone: 0, roundsDone: 0, maxReworkRoundsTotal: 3 };
  it("passes a pass verdict", () => expect(planRework({ ...base, overall: "pass" })).toEqual({ action: "pass" }));
  it("reworks the listed tasks on fail inside both bounds", () => {
    expect(planRework({ ...base, overall: "fail" })).toEqual({ action: "rework", tasks: ["copy"] });
    expect(planRework({ ...base, overall: "fail", reworksDone: 1, roundsDone: 2 })).toEqual({ action: "rework", tasks: ["copy"] });
  });
  it("fails rework_exhausted at the task's maxRework or the run's maxReworkRoundsTotal", () => {
    const ex = { action: "fail", failureClass: "rework_exhausted" };
    expect(planRework({ ...base, overall: "fail", reworksDone: 2 })).toEqual(ex);
    expect(planRework({ ...base, overall: "fail", roundsDone: 3 })).toEqual(ex);
    expect(planRework({ ...base, overall: "fail", onFail: { rework: ["copy"], maxRework: 0 } })).toEqual(ex);
    expect(planRework({ ...base, overall: "fail", maxReworkRoundsTotal: 0 })).toEqual(ex);
  });
  it("fails verification_failed on fail with no onFail, and on blocked or not_executed even with onFail", () => {
    const vf = { action: "fail", failureClass: "verification_failed" };
    expect(planRework({ ...base, onFail: undefined, overall: "fail" })).toEqual(vf);
    expect(planRework({ ...base, overall: "blocked" })).toEqual(vf);
    expect(planRework({ ...base, overall: "not_executed" })).toEqual(vf);
  });
});

describe("reworkClosure", () => {
  it("is the seeds and everything that waits on them, transitively, and nothing else", () => {
    // intake → copy → check-copy → translate[de|fr] → check-translation[de|fr] → compose (fan-in) → check-site
    const deps = new Map<string, string[]>([
      ["intake", []], ["copy", ["intake"]], ["check-copy", ["copy"]],
      ["translate[de]", ["check-copy"]], ["translate[fr]", ["check-copy"]],
      ["check-translation[de]", ["translate[de]"]], ["check-translation[fr]", ["translate[fr]"]],
      ["compose", ["check-translation[de]", "check-translation[fr]"]], ["check-site", ["compose"]],
    ]);
    expect([...reworkClosure(["translate[de]"], deps)].sort()).toEqual(["check-site", "check-translation[de]", "compose", "translate[de]"]);
    expect([...reworkClosure(["copy"], deps)].sort()).toEqual([...deps.keys()].filter((k) => k !== "intake").sort());
    expect([...reworkClosure([], deps)]).toEqual([]);
    // Map order must not matter: dependants listed before what they wait on are still reached.
    expect([...reworkClosure(["translate[de]"], new Map([...deps].reverse()))].sort()).toEqual(["check-site", "check-translation[de]", "compose", "translate[de]"]);
  });
});

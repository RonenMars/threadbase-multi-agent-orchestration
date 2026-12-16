// The rework decision of contract §8: pure, so the parent workflow can call it deterministically.
export type CheckStatus = "pass" | "fail" | "blocked" | "not_executed";
export type ReworkPlan = { action: "pass" } | { action: "rework"; tasks: string[] } | { action: "fail"; failureClass: "verification_failed" | "rework_exhausted" };

/** §8: pass only if every mandatory check passed; else fail, blocked, not_executed in that order. No mandatory check never gates. */
export function overallOf(checks: { mandatory: boolean; status: CheckStatus }[]): CheckStatus {
  const m = checks.filter((c) => c.mandatory).map((c) => c.status);
  for (const s of ["fail", "blocked", "not_executed"] as const) if (m.includes(s)) return s;
  return "pass";
}

/** §8: rework only a `fail` with onFail, inside the task's maxRework and the run's maxReworkRoundsTotal. */
export function planRework(o: { overall: CheckStatus; onFail?: { rework: string[]; maxRework: number }; reworksDone: number; roundsDone: number; maxReworkRoundsTotal: number }): ReworkPlan {
  if (o.overall === "pass") return { action: "pass" };
  if (o.overall !== "fail" || !o.onFail) return { action: "fail", failureClass: "verification_failed" };
  if (o.reworksDone >= o.onFail.maxRework || o.roundsDone >= o.maxReworkRoundsTotal) return { action: "fail", failureClass: "rework_exhausted" };
  return { action: "rework", tasks: o.onFail.rework };
}

/** The instances that re-run: the seeds and every instance that waits on one of them, transitively. */
export function reworkClosure(seeds: string[], deps: Map<string, string[]>): Set<string> {
  const out = new Set(seeds);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [id, ds] of deps) if (!out.has(id) && ds.some((x) => out.has(x))) (out.add(id), (grew = true));
  }
  return out;
}

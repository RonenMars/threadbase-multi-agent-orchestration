// The verdict of contract §8, built only from the engine's own execution records for this verify attempt.
import type { Execution } from "../adapters/attempt";
import type { ArtifactRef } from "../artifacts/store";
import { overallOf, type CheckStatus } from "./rework";

export interface CheckRun { id: string; mandatory: boolean; expectExit?: number[]; execution?: Execution; failure?: { class: string; message: string } }
export interface VerdictCheck { id: string; mandatory: boolean; status: CheckStatus; reason?: string; executionId?: string; executedBy: "engine" }
export interface Verdict { contractVersion: "1.0"; target: { taskInstanceId: string; artifacts: ArtifactRef[] }; checks: VerdictCheck[]; advisory: never[]; reworkInstructions?: ArtifactRef; overall: CheckStatus }

// A check that never started because its tool, sandbox, config or resource was not there.
const BLOCKED = new Set(["tool_unavailable", "permission_unenforceable", "config_unavailable", "resource_timeout"]);

/** pass/fail only from an execution record; blocked/not_executed when none exists. */
export function checkStatus(expectExit: number[] | undefined, x: Execution | undefined, f?: { class: string; message: string }): { status: CheckStatus; reason?: string } {
  if (x) {
    if ((expectExit ?? [0]).includes(x.exitCode as number)) return { status: "pass" }; // null (killed) is in no expectExit
    return { status: "fail", reason: x.exitCode === null ? `killed: ${f ? `${f.class}: ${f.message}` : "no exit code"}` : `exited ${x.exitCode}` };
  }
  if (!f) return { status: "not_executed" };
  return { status: BLOCKED.has(f.class) ? "blocked" : "not_executed", reason: `${f.class}: ${f.message}` };
}

export function buildVerdict(target: Verdict["target"], runs: CheckRun[]): Verdict {
  const checks = runs.map((r): VerdictCheck => {
    const { status, reason } = checkStatus(r.expectExit, r.execution, r.failure);
    return { id: r.id, mandatory: r.mandatory, status, ...(reason ? { reason } : {}), ...(r.execution ? { executionId: r.execution.executionId } : {}), executedBy: "engine" };
  });
  return { contractVersion: "1.0", target, checks, advisory: [], overall: overallOf(checks) };
}

/** Engine-composed rework text: each check that did not pass, its declared description, status and its own log tail. */
export function reworkText(v: Verdict, descriptions: Record<string, string>, tail: (executionId: string) => string): string {
  const lines = [`Verification of ${v.target.taskInstanceId} did not pass. Fix what these checks report:`];
  for (const c of v.checks.filter((c) => c.status !== "pass"))
    lines.push(`- ${c.id} (${descriptions[c.id] ?? ""}): ${c.status}${c.reason ? `, ${c.reason}` : ""}`, ...(c.executionId ? [tail(c.executionId)] : []));
  return lines.join("\n");
}

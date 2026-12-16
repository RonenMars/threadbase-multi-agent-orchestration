// The `mock` runtime (contract §6 L92): deterministic outputs from a fixture file, at cost 0, as one in-process step (§10).
// Fixture file: {"<taskInstanceId>" or "<taskId>": {"<outputName>": "<path relative to the fixture file>"}}; the instance
// id ("translate[en]") wins over the task id ("translate").
import fs from "node:fs";
import path from "node:path";
import type { ArtifactRef } from "../artifacts/store";
import { commitMeta, result, type AttemptContext, type TaskResult } from "./attempt";

export async function runMock(c: AttemptContext, o: { fixtures: string; effort?: string }): Promise<TaskResult> {
  const start = Date.now(), outputs: Record<string, ArtifactRef> = {};
  const map = JSON.parse(fs.readFileSync(o.fixtures, "utf8"));
  const files: Record<string, string> = map[c.taskInstanceId] ?? map[c.taskInstanceId.replace(/\[.*\]$/, "")] ?? {};
  let error: unknown;
  try {
    for (const [name, spec] of Object.entries(c.outputs)) if (files[name] !== undefined)
      outputs[name] = c.store.commitBytes(fs.readFileSync(path.resolve(path.dirname(o.fixtures), files[name])), commitMeta(c, name, spec)).ref;
  } catch (e) { error = e; }
  return result(c, {
    outputs, error, parts: [{ partId: "step", kind: "in-process-step", enforcement: "none" }],
    usage: { costMicroUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: Date.now() - start, model: "mock", effort: o.effort ?? "unknown" },
  });
}

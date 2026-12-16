// What the mock, text and tool.command adapters share: the attempt's identity, output commits, input bytes and the
// TaskResult (contract §5 L64-71, §3 L50 idempotency key, §12 default retryable set).
import { ArtifactError, type ArtifactRef, type ArtifactStore, type CommitMeta } from "../artifacts/store";
import { validateTaskResult } from "../contract/validate";

export interface OutputSpec { type: string; mediaType: string; required: boolean; schema?: unknown; visibility?: "internal" | "publishable" }
export interface AttemptContext {
  runId: string; definitionRef: ArtifactRef; taskInstanceId: string; itemKey?: string; reworkRound: number; attempt: number;
  /** A fan-in input is its item refs in item-key order. */
  inputs: Record<string, ArtifactRef | ArtifactRef[]>;
  /** The task's outputs, with their artifact type's media type, schema and visibility resolved. */
  outputs: Record<string, OutputSpec>;
  store: ArtifactStore; maxOutputBytes: number; maxArtifactBytes: number; secrets: readonly string[];
  /** The task's retry.retryOn; absent means the default set. */
  retryOn?: string[];
}
export interface Probe { passed: boolean; checks: { id: string; passed: boolean; detail?: string }[] }
export interface Part { partId: string; kind: "agent-sdk-session" | "external-command" | "in-process-step"; enforcement: "os" | "none"; executionId?: string; probe?: Probe }
export interface Execution { executionId: string; checkId?: string; adapter: string; argvHash: string; exitCode: number | null; startedAt: string; endedAt: string; evidence: ArtifactRef[] }
export interface Usage { costMicroUsd: number | null; inputTokens: number | null; outputTokens: number | null; durationMs: number; model: string; effort: string }
export interface TaskResult {
  contractVersion: "1.0"; runId: string; definitionRef: ArtifactRef; taskInstanceId: string; itemKey?: string; reworkRound: number; attempt: number;
  status: "succeeded" | "failed"; inputs: AttemptContext["inputs"]; failure?: { class: string; message: string; retryable: boolean };
  outputs: Record<string, ArtifactRef>; executions: Execution[]; enforcement: "os" | "none"; parts: Part[]; usage: Usage;
}

/** A task failure of `failureClass` (§12); any other error is an engine fault and is thrown. */
export class AdapterFailure extends Error {
  constructor(readonly failureClass: string, message: string) { super(message); }
}
export const DEFAULT_RETRYABLE = ["infrastructure", "resource_timeout", "tool_unavailable"];
export const isJson = (mediaType: string) => mediaType === "application/json" || mediaType.endsWith("+json");
export const idempotencyKey = (c: AttemptContext) => `${c.runId}/${c.taskInstanceId}/r${c.reworkRound}/a${c.attempt}`;

export const commitMeta = (c: AttemptContext, outputName: string, s: Omit<OutputSpec, "required">): CommitMeta => ({
  idempotencyKey: idempotencyKey(c), outputName, type: s.type, mediaType: s.mediaType, schema: s.schema, visibility: s.visibility,
  producedBy: { runId: c.runId, taskInstanceId: c.taskInstanceId, reworkRound: c.reworkRound, attempt: c.attempt },
  maxBytes: c.maxOutputBytes, secrets: c.secrets,
});

/** An input's bytes as stored; a fan-in is one JSON array of its items in order, bounded by maxArtifactBytes (§4 L55). */
export function inputBytes(c: AttemptContext, v: ArtifactRef | ArtifactRef[]): Buffer {
  if (!Array.isArray(v)) return c.store.read(v);
  const items = v.map((r) => { const s = c.store.read(r).toString("utf8"); return isJson(r.mediaType) ? JSON.parse(s) : s; });
  const b = Buffer.from(JSON.stringify(items));
  if (b.length > c.maxArtifactBytes) throw new AdapterFailure("limit_exceeded", `fan-in input is ${b.length} bytes, over maxArtifactBytes ${c.maxArtifactBytes}`);
  return b;
}

/** The attempt's TaskResult, checked against the contract schema. Succeeds only with every required output committed (§5 L68). */
export function result(c: AttemptContext, r: { outputs: Record<string, ArtifactRef>; error?: unknown; executions?: Execution[]; parts: Part[]; usage: Usage }): TaskResult {
  let error = r.error;
  const missing = Object.keys(c.outputs).filter((n) => c.outputs[n].required && !r.outputs[n]);
  if (error === undefined && missing.length) error = new AdapterFailure("output_invalid", `required output not produced: ${missing.join(", ")}`);
  if (error !== undefined && !(error instanceof AdapterFailure || error instanceof ArtifactError)) throw error;
  const failure = error && { class: error.failureClass, message: error.message, retryable: (c.retryOn ?? DEFAULT_RETRYABLE).includes(error.failureClass) };
  const doc: TaskResult = {
    contractVersion: "1.0", runId: c.runId, definitionRef: c.definitionRef, taskInstanceId: c.taskInstanceId, ...(c.itemKey ? { itemKey: c.itemKey } : {}),
    reworkRound: c.reworkRound, attempt: c.attempt, status: failure ? "failed" : "succeeded", inputs: c.inputs, ...(failure ? { failure } : {}),
    outputs: failure ? {} : r.outputs, executions: r.executions ?? [],
    enforcement: r.parts.length && r.parts.every((p) => p.enforcement === "os") ? "os" : "none", parts: r.parts, usage: r.usage,
  };
  const errors = validateTaskResult(doc);
  if (errors.length) throw new Error(`TaskResult does not match the contract: ${errors.map((e) => `${e.path} ${e.message}`).join("; ")}`);
  return doc;
}

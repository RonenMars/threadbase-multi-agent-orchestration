// The `text` runtime (contract §6 L89-92): one model call, cost reported as null (§13 L134), one in-process step (§10).
// The output is parsed and validated on commit (the store's Ajv, §7 L82) whether or not the API enforced the schema;
// a parse or schema failure is `output_invalid` (§5 L68).
import type { ArtifactRef } from "../artifacts/store";
import { AdapterFailure, commitMeta, inputBytes, isJson, result, type AttemptContext, type TaskResult } from "./attempt";

export interface TextRequest {
  model: string; maxTokens: number; system?: string; effort?: string; prompt: string;
  /** Present only when the API can enforce it as structured output (`output_config.format`). */
  jsonSchema?: object;
}
export interface TextReply { text: string; stopReason: string; inputTokens: number | null; outputTokens: number | null }
/** The model call; in production a client for the credential proxy address with the attempt's token (§10 L132). */
export interface TextClient { create(r: TextRequest): Promise<TextReply> }

// Keywords structured output does not support; pattern and $ref are left out too, to stay on the safe side.
const UNSUPPORTED = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "minLength", "maxLength", "pattern",
  "minItems", "maxItems", "uniqueItems", "contains", "minProperties", "maxProperties", "patternProperties", "propertyNames", "$ref", "$dynamicRef"]);
// ponytail: a fixed size stands in for the API's grammar size limit, which has no documented number; lower it if a 400 still says too large.
const MAX_SCHEMA_CHARS = 16_384;
const FENCE = /^\s*```(?:json)?\s*\n([\s\S]*?)\n?```\s*$/;

/** Whether structured output can enforce `schema`: every object closed, no unsupported keyword, and small enough. */
export function enforceable(schema: unknown): boolean {
  const ok = (n: unknown): boolean => {
    if (Array.isArray(n)) return n.every(ok);
    if (!n || typeof n !== "object") return true;
    const o = n as Record<string, unknown>;
    if (Object.keys(o).some((k) => UNSUPPORTED.has(k))) return false;
    if ((o.type === "object" || "properties" in o) && o.additionalProperties !== false) return false;
    return Object.values(o).every(ok);
  };
  return JSON.stringify(schema).length <= MAX_SCHEMA_CHARS && ok(schema);
}

export async function runText(c: AttemptContext, o: { client: TextClient; model: string; effort?: string; system?: string; maxTokens: number }): Promise<TaskResult> {
  const start = Date.now(), outputs: Record<string, ArtifactRef> = {};
  let reply: TextReply | undefined, error: unknown;
  try {
    const entries = Object.entries(c.outputs);
    // ponytail: the reply is the step's one output; several outputs would need one object holding each.
    if (entries.length !== 1) throw new AdapterFailure("invalid_definition", `a text step has exactly one output, not ${entries.length}`);
    const [[name, spec]] = entries;
    const json = isJson(spec.mediaType) && spec.schema !== undefined, enforce = json && enforceable(spec.schema);
    const prompt = [
      ...Object.entries(c.inputs).map(([n, v]) => `<input name="${n}">\n${inputBytes(c, v).toString("utf8")}\n</input>`),
      ...(json && !enforce ? [`Reply with one JSON document and nothing else. It must match this JSON Schema:\n${JSON.stringify(spec.schema)}`] : []),
    ].join("\n\n");
    try {
      reply = await o.client.create({ model: o.model, maxTokens: o.maxTokens, system: o.system, effort: o.effort, prompt, ...(enforce ? { jsonSchema: spec.schema as object } : {}) });
    } catch (e) {
      throw new AdapterFailure("agent_error", `model call failed: ${(e as Error).message}`);
    }
    const body = json ? reply.text.replace(FENCE, "$1") : reply.text;
    outputs[name] = c.store.commitBytes(Buffer.from(body), commitMeta(c, name, spec)).ref;
  } catch (e) { error = e; }
  return result(c, {
    outputs, error, parts: [{ partId: "step", kind: "in-process-step", enforcement: "none" }],
    usage: { costMicroUsd: null, inputTokens: reply?.inputTokens ?? null, outputTokens: reply?.outputTokens ?? null, durationMs: Date.now() - start, model: o.model, effort: o.effort ?? "unknown" },
  });
}

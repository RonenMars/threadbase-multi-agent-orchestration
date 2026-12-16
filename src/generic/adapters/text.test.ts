import { afterAll, expect, it } from "vitest";
import { validateTaskResult } from "../contract/validate";
import { enforceable, runText, type TextRequest } from "./text";
import { ctx, input, LOCALE, LOCALE_OUT, tmpStore } from "./test-support";

const t = tmpStore();
afterAll(() => t.end());
const CLOSED = { type: "object", required: ["a"], additionalProperties: false, properties: { a: { type: "string" } } };
// A fake client: no network at all.
const fake = (reply: string | Error) => {
  const calls: TextRequest[] = [];
  return { calls, create: async (r: TextRequest) => { calls.push(r); if (reply instanceof Error) throw reply; return { text: reply, stopReason: "end_turn", inputTokens: 10, outputTokens: 5 }; } };
};
// A task instance per run: a commit under an idempotency key already used returns the first entry (contract §7).
let n = 0;
const run = (client: ReturnType<typeof fake>, over: Parameters<typeof ctx>[1] = {}) =>
  runText(ctx(t.store, { taskInstanceId: `copy${++n}`, outputs: LOCALE_OUT, ...over }), { client, model: "m-1", effort: "low", system: "You write copy.", maxTokens: 1000 });
const GOOD = '{"lang":"he","strings":{"hero":"שלום"}}';

it("decides per schema whether structured output can enforce it", () => {
  expect(enforceable(CLOSED)).toBe(true);
  expect(enforceable(LOCALE)).toBe(false);
  expect(enforceable({ anyOf: [{ type: "object", properties: {} }] })).toBe(false);
  expect(enforceable({ type: "array", items: { ...CLOSED, additionalProperties: true } })).toBe(false);
  expect(enforceable({ ...CLOSED, properties: { a: { type: "string", minLength: 1 } } })).toBe(false);
  expect(enforceable({ ...CLOSED, properties: { a: { type: "integer", maximum: 3 } } })).toBe(false);
  const big = Object.fromEntries(Array.from({ length: 2000 }, (_, i) => [`k${i}`, { type: "string" }]));
  expect(enforceable({ ...CLOSED, properties: big })).toBe(false);
});

it("asks for plain JSON when the schema cannot be enforced, passes the inputs, and accepts valid output at cost null", async () => {
  const c = fake(GOOD);
  const r = await run(c, { inputs: { brief: input(t.store, "brief", '{"site":"tavlit"}') } });
  expect(validateTaskResult(r)).toEqual([]);
  expect(r).toMatchObject({ status: "succeeded", enforcement: "none", parts: [{ kind: "in-process-step", enforcement: "none" }] });
  expect(r.usage).toMatchObject({ costMicroUsd: null, inputTokens: 10, outputTokens: 5, model: "m-1", effort: "low" });
  expect(t.store.read(r.outputs.locale).toString("utf8")).toBe(GOOD);
  expect(c.calls).toHaveLength(1);
  expect(c.calls[0].jsonSchema).toBeUndefined();
  expect(c.calls[0].prompt).toContain(JSON.stringify(LOCALE));
  expect(c.calls[0].prompt).toContain('{"site":"tavlit"}');
  expect(c.calls[0]).toMatchObject({ model: "m-1", system: "You write copy.", effort: "low", maxTokens: 1000 });
});

it("passes an enforceable schema as structured output", async () => {
  const c = fake('{"a":"x"}');
  const r = await run(c, { outputs: { o: { type: "o", mediaType: "application/json", required: true, schema: CLOSED } } });
  expect(r.status).toBe("succeeded");
  expect(c.calls[0].jsonSchema).toEqual(CLOSED);
  expect(c.calls[0].prompt).not.toContain(JSON.stringify(CLOSED));
});

it("fails output_invalid, never a crash, on invalid JSON and on a schema failure", async () => {
  for (const reply of ["not json {", '{"lang":"hebrew","strings":{}}']) {
    const r = await run(fake(reply));
    expect(validateTaskResult(r)).toEqual([]);
    expect(r).toMatchObject({ status: "failed", outputs: {}, failure: { class: "output_invalid", retryable: false } });
  }
});

it("accepts JSON inside a code fence", async () => {
  const r = await run(fake("```json\n" + GOOD + "\n```"));
  expect(r.status).toBe("succeeded");
  expect(t.store.read(r.outputs.locale).toString("utf8")).toBe(GOOD);
});

it("fails agent_error when the model call fails, and invalid_definition for a step with more than one output", async () => {
  expect((await run(fake(new Error("socket hang up")))).failure).toMatchObject({ class: "agent_error" });
  const two = await run(fake(GOOD), { outputs: { ...LOCALE_OUT, other: LOCALE_OUT.locale } });
  expect(two.failure).toMatchObject({ class: "invalid_definition" });
});

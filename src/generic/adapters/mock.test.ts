import fs from "node:fs";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { validateTaskResult } from "../contract/validate";
import { idempotencyKey } from "./attempt";
import { runMock } from "./mock";
import { ctx, LOCALE_OUT, tmpStore } from "./test-support";

const t = tmpStore();
afterAll(() => t.end());
const fx = path.join(t.dir, "fixtures");
fs.mkdirSync(fx);
const put = (n: string, doc: unknown) => fs.writeFileSync(path.join(fx, n), JSON.stringify(doc));
put("he.json", { lang: "he", strings: { hero: "שלום" } });
put("en.json", { lang: "en", strings: { hero: "Hello" } });
put("fr.json", { lang: "fr", strings: { hero: "Bonjour" } });
put("bad.json", { lang: "hebrew", strings: {} });
put("map.json", { copy: { locale: "he.json" }, "translate[en]": { locale: "en.json" }, translate: { locale: "fr.json" }, bad: { locale: "bad.json" }, gone: { locale: "nope.json" } });
const fixtures = path.join(fx, "map.json");
const run = (over: Parameters<typeof ctx>[1]) => runMock(ctx(t.store, { outputs: LOCALE_OUT, ...over }), { fixtures });
const text = (r: Awaited<ReturnType<typeof run>>) => t.store.read(r.outputs.locale).toString("utf8");

it("returns the configured output per task id and per item, the same artifact on every attempt, at cost 0", async () => {
  const a = await run({ taskInstanceId: "copy" });
  expect(validateTaskResult(a)).toEqual([]);
  expect(a).toMatchObject({ status: "succeeded", enforcement: "none", executions: [], parts: [{ kind: "in-process-step", enforcement: "none" }] });
  expect(a.usage).toMatchObject({ costMicroUsd: 0, model: "mock" });
  expect(JSON.parse(text(a)).lang).toBe("he");
  const b = await run({ taskInstanceId: "copy", attempt: 2 });
  expect(b.outputs.locale.artifactId).toBe(a.outputs.locale.artifactId);
  const en = await run({ taskInstanceId: "translate[en]", itemKey: "en" });
  expect(en.itemKey).toBe("en");
  expect(JSON.parse(text(en)).lang).toBe("en");
  expect(JSON.parse(text(await run({ taskInstanceId: "translate[fr]", itemKey: "fr" }))).lang).toBe("fr");
});

it("fails output_invalid when a fixture does not match the output schema or a required output has none", async () => {
  for (const id of ["bad", "nothing"]) {
    const r = await run({ taskInstanceId: id });
    expect(validateTaskResult(r)).toEqual([]);
    expect(r).toMatchObject({ status: "failed", outputs: {}, failure: { class: "output_invalid", retryable: false } });
  }
});

it("throws an engine fault instead of turning it into a task failure, and never returns a TaskResult off the contract", async () => {
  await expect(run({ taskInstanceId: "gone" })).rejects.toThrow(/ENOENT/);
  await expect(run({ taskInstanceId: "copy", runId: "not valid!" })).rejects.toThrow(/does not match the contract/);
});

it("keys every commit by run, task instance, rework round and attempt, and commits nothing when any required output is missing", async () => {
  expect(idempotencyKey(ctx(t.store, { reworkRound: 2, attempt: 3 }))).toBe("r1/copy/r2/a3");
  const r = await run({ taskInstanceId: "copy", reworkRound: 1, outputs: { ...LOCALE_OUT, extra: LOCALE_OUT.locale } });
  expect(r).toMatchObject({ status: "failed", outputs: {}, failure: { class: "output_invalid", message: expect.stringContaining("extra") } });
  expect(r.outputs).toEqual({});
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ArtifactStore, type ArtifactRef } from "../artifacts/store";
import type { AttemptContext } from "./attempt";

export const DEF: ArtifactRef = { artifactId: `sha256:${"0".repeat(64)}`, type: "tb.definition/v1", mediaType: "application/json", bytes: 2, visibility: "internal", redaction: "none" };
// The landing-factory locale type: `strings` is an open object, which structured output refuses.
export const LOCALE = { type: "object", required: ["lang", "strings"], additionalProperties: false, properties: { lang: { type: "string", pattern: "^[a-z]{2}$" }, strings: { type: "object" } } };
export const LOCALE_OUT = { locale: { type: "locale", mediaType: "application/json", required: true, schema: LOCALE } };

export function tmpStore() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "tb-adapters-")));
  return { dir, store: new ArtifactStore(path.join(dir, "store")), end: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

export const ctx = (store: ArtifactStore, over: Partial<AttemptContext> = {}): AttemptContext => ({
  runId: "r1", definitionRef: DEF, taskInstanceId: "copy", reworkRound: 0, attempt: 1, inputs: {}, outputs: {},
  store, maxOutputBytes: 1 << 20, maxArtifactBytes: 1 << 20, secrets: [], ...over,
});

/** Commits `text` as an input artifact. */
export const input = (store: ArtifactStore, name: string, text: string, mediaType = "application/json") =>
  store.commitBytes(Buffer.from(text), { idempotencyKey: "r1/up/r0/a1", outputName: name, type: "t", mediaType, maxBytes: 1 << 20, secrets: [] }).ref;

import { join } from "node:path";
import { ApplicationFailure } from "@temporalio/activity";
import Ajv2020 from "ajv/dist/2020";
import { ArtifactStore, type ArtifactRef } from "../artifacts/store";
import { type ContractError, validateRunConfig, validateStartInput, validateWorkflowDefinition } from "../contract/validate";

const fail = (type: string, message: string) => ApplicationFailure.create({ type, message, nonRetryable: true });
const say = (errs: ContractError[]) => errs.map((e) => `${e.path}: ${e.message}`).join("; ");
const ITEM_KEY = /^[A-Za-z0-9._-]{1,64}$/;

/** Activities of the admission and forEach steps (contract §4). One store per run: `<runsDir>/<runId>/artifacts`. */
export function createLoadDefinitionActivities({ runsDir }: { runsDir: string }) {
  const storeOf = (runId: string) => new ArtifactStore(join(runsDir, runId, "artifacts"));
  const payload = (store: ArtifactStore, key: string, value: unknown) =>
    store.commitBytes(Buffer.from(JSON.stringify(value)), {
      idempotencyKey: key, outputName: key, type: "tb.payload/v1", mediaType: "application/json", maxBytes: 1 << 20, secrets: [],
    }).ref;

  /** Validates the start input, reads and validates the definition and run config, and commits each param as a payload. */
  async function loadRun(input: any) {
    const inputErrs = validateStartInput(input);
    if (inputErrs.length) throw fail("invalid_definition", `start input: ${say(inputErrs)}`);
    const store = storeOf(input.runId);
    if (input.definition.type !== "tb.definition/v1") throw fail("invalid_definition", `definition ref has type ${input.definition.type}`);
    let definition: any;
    try {
      definition = JSON.parse(store.read(input.definition).toString("utf8"));
    } catch (e) {
      throw fail("invalid_definition", `definition unreadable: ${(e as Error).message}`);
    }
    const defErrs = validateWorkflowDefinition(definition);
    if (defErrs.length) {
      const cls = defErrs.some((e) => e.path === "$.contractVersion") ? "contract_version_unsupported" : "invalid_definition";
      throw fail(cls, `definition: ${say(defErrs)}`);
    }
    let runConfig: any;
    try {
      runConfig = JSON.parse(store.read(input.runConfig).toString("utf8"));
    } catch (e) {
      throw fail("config_unavailable", `run config unreadable: ${(e as Error).message}`);
    }
    const cfgErrs = validateRunConfig(runConfig);
    if (cfgErrs.length) throw fail("config_unavailable", `run config: ${say(cfgErrs)}`);
    const params = input.params ?? {};
    const checkParams = new Ajv2020({ strict: false }).compile(definition.paramsSchema ?? {});
    if (!checkParams({ ...params })) throw fail("invalid_definition", `params: ${new Ajv2020().errorsText(checkParams.errors)}`);
    // §3: start-input limits may only lower the definition's.
    const limits = { ...definition.limits };
    for (const [k, v] of Object.entries<number>(input.limits ?? {})) {
      if (v > definition.limits[k]) throw fail("invalid_definition", `limits.${k} ${v} raises the definition's ${definition.limits[k]}`);
      limits[k] = v;
    }
    const paramRefs: Record<string, ArtifactRef> = {};
    for (const [k, v] of Object.entries(params)) paramRefs[k] = payload(store, `params/${k}`, v);
    return { definition, runConfig, limits, paramRefs };
  }

  /** §4 forEach: reads the items array and returns `[{itemKey, itemRef}]`; no truncation. */
  async function expandForEach(o: { runId: string; itemsRef: ArtifactRef; maxItems: number; keyField?: string }) {
    const store = storeOf(o.runId);
    const items = JSON.parse(store.read(o.itemsRef).toString("utf8"));
    if (!Array.isArray(items)) throw fail("limit_exceeded", "forEach items are not a JSON array");
    if (items.length > o.maxItems) throw fail("limit_exceeded", `forEach has ${items.length} items, over maxItems ${o.maxItems}`);
    const width = String(o.maxItems - 1).length;
    const keys = items.map((it, i) => (o.keyField ? it?.[o.keyField] : String(i).padStart(width, "0")));
    for (const k of keys) if (typeof k !== "string" || !ITEM_KEY.test(k)) throw fail("limit_exceeded", `bad forEach item key ${JSON.stringify(k)}`);
    if (new Set(keys).size !== keys.length) throw fail("limit_exceeded", "duplicate forEach item keys");
    return items.map((it, i) => ({ itemKey: keys[i] as string, itemRef: payload(store, `items/${o.itemsRef.artifactId}/${i}`, it) }));
  }

  return { loadRun, expandForEach };
}

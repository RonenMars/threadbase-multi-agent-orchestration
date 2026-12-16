// `project-run`, the operator and consumer surface (contract §3a): JSON on stdout, a non-zero exit on failure.
// Usage errors exit 2. The Temporal address comes from TEMPORAL_ADDRESS, the runs directory from TB_RUNS_DIR.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client, Connection } from "@temporalio/client";
import Ajv2020 from "ajv/dist/2020";
import { ArtifactStore } from "./artifacts/store";
import { CONTRACT_DIR, type ContractError, validateRunConfig, validateWorkflowDefinition } from "./contract/validate";
import { runWorkerProcess } from "./worker";
import { projectRunStartOptions } from "./workflows/project-run";

const USAGE = "usage: project-run validate <definition> [--params <file>] [--run-config <file>] | start <definition> --params <file> --run-config <file> [--run-id <id>] | status <runId> | result <runId> | cancel <runId> | contract-version | worker [--config <file>]";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/; // §3
const FLAGS = new Set(["params", "run-config", "run-id", "config"]);

class Exit extends Error {
  constructor(readonly code: number, readonly out: object) { super(); }
}
const usage = () => new Exit(2, { ok: false, error: USAGE });
const refuse = (failureClass: string, errors: ContractError[]) => new Exit(1, { ok: false, failureClass, errors });

function parse(argv: string[]) {
  const pos: string[] = [], opts: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i].startsWith("--") ? argv[i].slice(2) : undefined;
    if (flag === undefined) pos.push(argv[i]);
    else if (FLAGS.has(flag) && i + 1 < argv.length) opts[flag] = argv[++i];
    else throw usage();
  }
  return { pos, opts };
}
const env = (name: string) => process.env[name] || (() => { throw new Exit(1, { ok: false, error: `${name} is not set` }); })();
const runIdOf = (id: string | undefined) => {
  if (id === undefined) throw usage();
  if (!RUN_ID.test(id)) throw refuse("invalid_definition", [{ path: "$.runId", keyword: "pattern", message: `run id ${JSON.stringify(id)} does not match ${RUN_ID}` }]);
  return id;
};
function readJson(file: string, failureClass: string) {
  try {
    return { bytes: fs.readFileSync(file), doc: JSON.parse(fs.readFileSync(file, "utf8")) };
  } catch (e) {
    throw refuse(failureClass, [{ path: "$", keyword: "read", message: `${file}: ${(e as Error).message}` }]);
  }
}

/** The checks `start` runs before it writes anything: the definition and the files it names, the params, the run config. */
function check(defFile: string, paramsFile?: string, runConfigFile?: string) {
  const def = readJson(defFile, "invalid_definition").doc;
  const errs = validateWorkflowDefinition(def);
  if (errs.length) throw refuse(errs.some((e) => e.path === "$.contractVersion") ? "contract_version_unsupported" : "invalid_definition", errs);
  const files: Record<string, Buffer> = {}, missing: ContractError[] = [];
  for (const [id, role] of Object.entries<any>(def.roles)) {
    const file = role.systemPrompt?.file;
    if (typeof file !== "string") continue;
    try {
      files[file] = fs.readFileSync(path.resolve(path.dirname(defFile), file));
    } catch (e) {
      missing.push({ path: `$.roles.${id}.systemPrompt.file`, keyword: "file", message: `${file}: ${(e as Error).message}` });
    }
  }
  if (missing.length) throw refuse("invalid_definition", missing);
  const params = paramsFile === undefined ? undefined : readJson(paramsFile, "invalid_definition").doc;
  if (params !== undefined) {
    const ok = new Ajv2020({ strict: false }).compile(def.paramsSchema ?? {});
    if (!ok(params)) throw refuse("invalid_definition", (ok.errors ?? []).map((e) => ({ path: `$.params${e.instancePath.replace(/\//g, ".")}`, keyword: e.keyword, message: e.message ?? e.keyword })));
  }
  const runConfig = runConfigFile === undefined ? undefined : readJson(runConfigFile, "config_unavailable");
  if (runConfig) {
    const rcErrs = validateRunConfig(runConfig.doc);
    if (rcErrs.length) throw refuse("config_unavailable", rcErrs);
  }
  return { def, files, params, runConfig };
}

async function withClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const connection = await Connection.connect({ address: process.env.TEMPORAL_ADDRESS });
  try {
    return await fn(new Client({ connection }));
  } finally {
    await connection.close();
  }
}

async function start(defFile: string, opts: Record<string, string>) {
  if (opts.params === undefined || opts["run-config"] === undefined) throw usage();
  const runId = runIdOf(opts["run-id"] ?? randomUUID());
  const runsDir = env("TB_RUNS_DIR");
  const { def, files, params, runConfig } = check(defFile, opts.params, opts["run-config"]);
  // §3a: the definition, the run config and every file the definition names go to the run's store; the stored
  // definition names each prompt by its ref, so nothing reads a path outside the store. §7: no producedBy on these.
  const store = new ArtifactStore(path.join(runsDir, runId, "artifacts"));
  const commit = (outputName: string, bytes: Buffer, type: string, mediaType: string) => store.commitBytes(bytes, {
    idempotencyKey: `start/${createHash("sha256").update(bytes).digest("hex")}`, outputName, type, mediaType, maxBytes: def.limits.maxArtifactBytes, secrets: [],
  }).ref;
  const refs = Object.fromEntries(Object.entries(files).map(([f, b]) => [f, commit(`file:${f}`, b, "tb.payload/v1", "text/plain")]));
  for (const role of Object.values<any>(def.roles)) if (typeof role.systemPrompt?.file === "string") role.systemPrompt = refs[role.systemPrompt.file];
  const definition = commit("definition", Buffer.from(JSON.stringify(def)), "tb.definition/v1", "application/json");
  const rc = commit("run-config", runConfig!.bytes, "tb.run-config/v1", "application/json");
  const input = { contractVersion: "1.0", runId, definition, params, runConfig: rc };
  await withClient((c) => c.workflow.start("projectRunWorkflow", {
    ...projectRunStartOptions(runId), args: [input],
    workflowExecutionTimeout: `${def.limits.timeoutSec + 360}s`, // §13: the server backstop
  }));
  return { ok: true, runId, workflowId: `run-${runId}`, definition, runConfig: rc, files: refs };
}

/** `result`: the run manifest once one is written (E7); until then the workflow's own outcome. */
async function result(runId: string) {
  const file = path.join(env("TB_RUNS_DIR"), runId, "manifest.json");
  if (fs.existsSync(file)) {
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ok: manifest.status === "succeeded", runId, manifest };
  }
  return withClient(async (c) => {
    const h = c.workflow.getHandle(`run-${runId}`);
    const temporalStatus = (await h.describe()).status.name;
    if (temporalStatus === "RUNNING" || temporalStatus === "PAUSED") return { ok: false, runId, state: "open", temporalStatus };
    try {
      return { ok: true, runId, status: "succeeded", temporalStatus, manifest: null, result: await h.result() };
    } catch (e: any) {
      if (temporalStatus === "CANCELLED") return { ok: false, runId, status: "cancelled", temporalStatus, manifest: null };
      if (temporalStatus === "TIMED_OUT") // §13: no worker ran the deadline, so nothing was cleaned up
        return { ok: false, runId, status: "failed", temporalStatus, manifest: null, cleanup: "not_done", failure: { class: "timeout", message: "closed by the server timeout; cleanup not done" } };
      return { ok: false, runId, status: "failed", temporalStatus, manifest: null, failure: { class: e?.cause?.type ?? "internal", message: e?.cause?.message ?? String(e?.message ?? e) } };
    }
  });
}

async function dispatch([cmd, ...rest]: string[]): Promise<object> {
  const { pos, opts } = parse(rest);
  const arg = () => pos[0] ?? (() => { throw usage(); })();
  switch (cmd) {
    case "contract-version": {
      const accepts = (n: string) => {
        const v = JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, `${n}.schema.json`), "utf8")).properties.contractVersion;
        return v.enum ?? [v.const];
      };
      return { ok: true, major: 1, accepts: { definition: accepts("workflow-definition"), startInput: accepts("start-input"), runConfig: accepts("run-config") } };
    }
    case "validate": {
      const { def } = check(arg(), opts.params, opts["run-config"]);
      return { ok: true, contractVersion: def.contractVersion, id: def.id, version: def.version, files: Object.values<any>(def.roles).flatMap((r) => typeof r.systemPrompt?.file === "string" ? [r.systemPrompt.file] : []) };
    }
    case "start": return start(arg(), opts);
    case "status": {
      const runId = runIdOf(pos[0]);
      return withClient(async (c) => {
        const h = c.workflow.getHandle(`run-${runId}`);
        const temporalStatus = (await h.describe()).status.name;
        return { ok: true, runId, workflowId: h.workflowId, temporalStatus, status: await h.query("status") };
      });
    }
    case "result": return result(runIdOf(pos[0]));
    case "cancel": {
      const runId = runIdOf(pos[0]);
      return withClient(async (c) => {
        await c.workflow.getHandle(`run-${runId}`).cancel(); // §3: Temporal cancellation of run-<runId>
        return { ok: true, runId, workflowId: `run-${runId}`, cancelRequested: true };
      });
    }
    case "worker": {
      await runWorkerProcess(env("TB_RUNS_DIR"), opts.config);
      return { ok: true, worker: "stopped" };
    }
    default: throw usage();
  }
}

/** Prints one JSON document and returns the exit code. */
export async function main(argv: string[]): Promise<number> {
  let code = 0, out: object;
  try {
    out = await dispatch(argv);
    if ((out as { ok?: boolean }).ok === false) code = 1;
  } catch (e) {
    if (e instanceof Exit) ({ code, out } = e);
    else { code = 1; out = { ok: false, error: (e as Error)?.message ?? String(e) }; }
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  return code;
}

// Validators for the contract v1 documents (contract §2). The vendored schemas in contracts/v1/ decide the shape;
// validateWorkflowDefinition adds the definition rules the contract states beyond JSON Schema (§4, §6, §8, §10).
import Ajv2020, { type ErrorObject } from "ajv/dist/2020";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const CONTRACT_DIR = join(__dirname, "../../../contracts/v1");

/** One refusal: `path` is a JSON path into the document (`$`, `$.tasks[2].id`); `keyword` is the schema keyword or the semantic check. */
export interface ContractError {
  path: string;
  keyword: string;
  message: string;
}

// strictRequired and strictTypes off: the contract uses `not: {required}` and typeless subschemas; unknown keywords still throw.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false, strictTypes: false });
const NAMES = [
  "artifact-ref", "failure-class", "progress-event", "run-config", "run-manifest",
  "start-input", "task-result", "verdict", "workflow-definition",
] as const;
for (const n of NAMES) ajv.addSchema(JSON.parse(readFileSync(join(CONTRACT_DIR, `${n}.schema.json`), "utf8")));

function jsonPath(doc: unknown, pointer: string): string {
  let at = "$";
  let cur: any = doc;
  for (const raw of pointer.split("/").slice(1)) {
    const seg = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    at += Array.isArray(cur) ? `[${seg}]` : `.${seg}`;
    cur = cur?.[seg];
  }
  return at;
}

function toError(doc: unknown, e: ErrorObject): ContractError {
  const p = e.params as Record<string, unknown>;
  const message =
    e.keyword === "required" ? `missing ${p.missingProperty}`
    : e.keyword === "additionalProperties" ? `unknown field ${p.additionalProperty}`
    : e.propertyName !== undefined ? `key ${e.propertyName}: ${e.message}`
    : (e.message ?? e.keyword);
  return { path: jsonPath(doc, e.instancePath), keyword: e.keyword, message };
}

function schemaValidator(name: (typeof NAMES)[number]) {
  const v = ajv.getSchema(`https://threadbase.sh/contracts/v1/${name}.schema.json`)!;
  return (doc: unknown): ContractError[] => (v(doc) ? [] : (v.errors ?? []).map((e) => toError(doc, e)));
}

export const validateStartInput = schemaValidator("start-input");
export const validateRunConfig = schemaValidator("run-config");
export const validateTaskResult = schemaValidator("task-result");
export const validateVerdict = schemaValidator("verdict");
export const validateProgressEvent = schemaValidator("progress-event");
export const validateRunManifest = schemaValidator("run-manifest");
export const validateArtifactRef = schemaValidator("artifact-ref");
export const validateFailureClass = schemaValidator("failure-class");
const definitionSchema = schemaValidator("workflow-definition");

/** Shape-validated definition, as far as the semantic checks read it. */
interface CommandArgs { cwd: { workspace: string }; env?: string[]; stdin?: string; outputs?: Record<string, string> }
interface TaskSpec {
  id: string;
  kind: "agent" | "tool" | "verify";
  dependsOn: string[];
  inputs: Record<string, { from: string } | { param: string }>;
  outputs: Record<string, { type: string; required: boolean }>;
  role?: string;
  args?: CommandArgs;
  resources: { id: string; units: number }[];
  workspaces: { id: string; mode: "ro" | "rw" }[];
  permissionProfile: string;
  forEach?: { items: string; as: string };
  targets?: string[];
  checks?: { id: string; command: CommandArgs }[];
  onFail?: { rework: string[] };
}
interface Definition {
  paramsSchema?: { properties?: Record<string, unknown> };
  roles: Record<string, { tools: string[] }>;
  artifactTypes: Record<string, unknown>;
  resources: Record<string, unknown>;
  workspaces: Record<string, { ref: { param?: string }; mode: "ro" | "rw" }>;
  permissionProfiles: Record<string, { fs: { read: string[]; write: string[] }; tools: string[]; env: string[] }>;
  tasks: TaskSpec[];
}

const MAX_DEFINITION_BYTES = 256 * 1024; // §7: admission refuses a parsed definition above 256 KiB
const MAX_CHECKS = 20; // §4: P0 admission envelope, at most 20 checks per verify task
const BUILT_IN_TYPES = new Set(["tb.verdict/v1", "tb.execution-log/v1", "tb.definition/v1", "tb.run-config/v1", "tb.payload/v1"]);

// Keys are definition data: never resolve one through Object.prototype ("constructor" is a legal id).
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const pick = <T>(o: Record<string, T>, k: string): T | undefined => (own(o, k) ? o[k] : undefined);

/** Contract-v1 workflow definition: the schema, then (only on a schema-valid document) the semantic rules. Any error is `invalid_definition`. */
export function validateWorkflowDefinition(doc: unknown): ContractError[] {
  const shape = definitionSchema(doc);
  return shape.length ? shape : definitionRules(doc as Definition);
}

function definitionRules(d: Definition): ContractError[] {
  const errs: ContractError[] = [];
  const err = (path: string, keyword: string, message: string) => errs.push({ path, keyword, message });
  const ref = (ok: boolean, path: string, what: string) => ok || err(path, "unknownReference", `names no ${what}`);

  if (Buffer.byteLength(JSON.stringify(d)) > MAX_DEFINITION_BYTES) err("$", "maxDefinitionBytes", `definition is above ${MAX_DEFINITION_BYTES} bytes`);

  const params = d.paramsSchema?.properties ?? {};
  const isParam = (name: string) => own(params, name);
  for (const [id, w] of Object.entries(d.workspaces)) {
    if (w.ref.param !== undefined) ref(isParam(w.ref.param), `$.workspaces.${id}.ref.param`, "paramsSchema property");
  }
  for (const [id, p] of Object.entries(d.permissionProfiles)) {
    for (const k of ["read", "write"] as const) {
      p.fs[k].forEach((w, i) => ref(w === "artifacts" || own(d.workspaces, w), `$.permissionProfiles.${id}.fs.${k}[${i}]`, "workspace"));
    }
  }

  const tasks = new Map<string, TaskSpec>();
  d.tasks.forEach((t, i) => (tasks.has(t.id) ? err(`$.tasks[${i}].id`, "duplicateId", `task id ${t.id} repeats`) : tasks.set(t.id, t)));
  // "<taskId>.<output>" names a declared output of a task
  const output = (r: string) => {
    const [task, out] = r.split(".");
    const t = tasks.get(task);
    return t && own(t.outputs, out) ? t : undefined;
  };

  d.tasks.forEach((t, i) => {
    const at = `$.tasks[${i}]`;
    const profile = pick(d.permissionProfiles, t.permissionProfile);
    const mounted = new Set(t.workspaces.map((w) => w.id));
    t.dependsOn.forEach((dep, j) => ref(tasks.has(dep), `${at}.dependsOn[${j}]`, "task"));
    for (const [name, input] of Object.entries(t.inputs)) {
      if ("param" in input) ref(isParam(input.param), `${at}.inputs.${name}.param`, "paramsSchema property");
      else ref(output(input.from) !== undefined, `${at}.inputs.${name}.from`, "task output");
    }
    for (const [name, o] of Object.entries(t.outputs)) {
      ref(own(d.artifactTypes, o.type) || BUILT_IN_TYPES.has(o.type), `${at}.outputs.${name}.type`, "artifact type");
    }
    if (t.forEach) {
      const src = output(t.forEach.items);
      ref(src !== undefined, `${at}.forEach.items`, "task output");
      if (src?.forEach) err(`${at}.forEach.items`, "nestedForEach", `${src.id} is itself a forEach task`);
      if (own(t.inputs, t.forEach.as)) err(`${at}.forEach.as`, "forEachAs", `${t.forEach.as} is also a declared input`);
    }
    if (t.role !== undefined) {
      const role = pick(d.roles, t.role);
      ref(role !== undefined, `${at}.role`, "role");
      const extra = role && profile ? role.tools.filter((x) => !profile.tools.includes(x)) : [];
      if (extra.length) err(`${at}.role`, "toolsSubset", `role tools outside profile ${t.permissionProfile}: ${extra.join(", ")}`);
    }
    ref(profile !== undefined, `${at}.permissionProfile`, "permission profile");
    t.resources.forEach((r, j) => ref(own(d.resources, r.id), `${at}.resources[${j}].id`, "resource"));
    t.workspaces.forEach((w, j) => {
      const def = pick(d.workspaces, w.id);
      ref(def !== undefined, `${at}.workspaces[${j}].id`, "workspace");
      if (def?.mode === "ro" && w.mode === "rw") err(`${at}.workspaces[${j}].mode`, "workspaceMode", `${w.id} is ro in the definition`);
    });

    const command = (c: CommandArgs, cat: string) => {
      ref(mounted.has(c.cwd.workspace), `${cat}.cwd.workspace`, "workspace the task mounts");
      c.env?.forEach((n, j) => profile && !profile.env.includes(n) && err(`${cat}.env[${j}]`, "envSubset", `${n} is not in profile ${t.permissionProfile} env`));
      if (c.stdin !== undefined) ref(own(t.inputs, c.stdin), `${cat}.stdin`, "input");
      for (const name of Object.keys(c.outputs ?? {})) ref(own(t.outputs, name), `${cat}.outputs.${name}`, "task output");
    };
    if (t.args) command(t.args, `${at}.args`);

    if (t.kind === "verify") {
      const targets = (t.targets ?? []).map((x) => tasks.get(x));
      t.targets?.forEach((x, j) => ref(tasks.has(x), `${at}.targets[${j}]`, "task"));
      t.onFail?.rework.forEach((x, j) => ref(tasks.has(x), `${at}.onFail.rework[${j}]`, "task"));
      if (t.role !== undefined && targets.some((x) => x?.role === t.role)) err(`${at}.role`, "verifierRole", "verifier role equals a target's role");
      // §8: a check's scripts come from its cwd, so no target and no task sharing a target's role may write that worktree.
      const roles = new Set(targets.map((x) => x?.role).filter((r) => r !== undefined));
      const writers = d.tasks.filter((x) => targets.includes(x) || (x.role !== undefined && roles.has(x.role)));
      const written = new Set(writers.flatMap((x) => x.workspaces.filter((w) => w.mode === "rw").map((w) => w.id)));
      const checks = t.checks ?? [];
      if (checks.length > MAX_CHECKS) err(`${at}.checks`, "maxChecks", `more than ${MAX_CHECKS} checks`);
      const seen = new Set<string>();
      checks.forEach((c, j) => {
        if (seen.has(c.id)) err(`${at}.checks[${j}].id`, "duplicateId", `check id ${c.id} repeats`);
        seen.add(c.id);
        command(c.command, `${at}.checks[${j}].command`);
        if (written.has(c.command.cwd.workspace)) err(`${at}.checks[${j}].command.cwd.workspace`, "checkWorkspace", `${c.command.cwd.workspace} is a worktree a target writes`);
      });
    }
  });

  // §4: the graph is acyclic. Edges: dependsOn, input `from` and `forEach.items` producers. Kahn's algorithm.
  const deps = new Map(
    d.tasks.map((t) => [
      t.id,
      new Set([
        ...t.dependsOn,
        ...Object.values(t.inputs).flatMap((x) => ("from" in x ? [x.from.split(".")[0]] : [])),
        ...(t.forEach ? [t.forEach.items.split(".")[0]] : []),
      ].filter((x) => tasks.has(x))),
    ]),
  );
  const done = new Set<string>();
  for (let progress = true; progress; ) {
    progress = false;
    for (const [id, ds] of deps) {
      if (!done.has(id) && [...ds].every((x) => done.has(x))) {
        done.add(id);
        progress = true;
      }
    }
  }
  const stuck = d.tasks.findIndex((t) => !done.has(t.id));
  if (stuck >= 0) {
    const ids = d.tasks.filter((t) => !done.has(t.id)).map((t) => t.id);
    err(`$.tasks[${stuck}].dependsOn`, "cycle", `dependency cycle among ${ids.join(", ")}`);
  }
  return errs;
}

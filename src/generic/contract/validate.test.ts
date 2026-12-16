import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import {
  CONTRACT_DIR,
  type ContractError,
  validateArtifactRef,
  validateFailureClass,
  validateProgressEvent,
  validateRunConfig,
  validateRunManifest,
  validateStartInput,
  validateTaskResult,
  validateVerdict,
  validateWorkflowDefinition,
} from "./validate";

// sha256 of coordination/contract/v1/SHA256SUMS (contract 1.1, ADR-012): a re-sum of a drifted file changes it.
const CANONICAL_SUMS_SHA256 = "a4b07bc9f34b7e2615f8d3fa94ad7e645164634ba241b05b9e1eef2b1ddbbcd5";

const sha256 = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");
const load = (rel: string): any => JSON.parse(readFileSync(join(CONTRACT_DIR, rel), "utf8"));
const fixture = (name: string): any => JSON.parse(readFileSync(join(__dirname, "fixtures", name), "utf8"));
const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? (n === "__pycache__" ? [] : files(p)) : [p];
  });

describe("vendored contract v1", () => {
  it("SHA256SUMS is the canonical file", () => {
    expect(sha256(join(CONTRACT_DIR, "SHA256SUMS"))).toBe(CANONICAL_SUMS_SHA256);
  });

  it("every file matches its recorded sum and nothing is unlisted", () => {
    const listed = new Map(
      readFileSync(join(CONTRACT_DIR, "SHA256SUMS"), "utf8")
        .trim()
        .split("\n")
        .map((l) => {
          const [digest, rel] = l.split(/\s+\*?/);
          return [rel, digest] as const;
        }),
    );
    const present = files(CONTRACT_DIR).map((p) => relative(CONTRACT_DIR, p)).filter((r) => r !== "SHA256SUMS");
    expect(present.sort()).toEqual([...listed.keys()].sort());
    for (const [rel, digest] of listed) expect(sha256(join(CONTRACT_DIR, rel)), rel).toBe(digest);
    expect(listed.size).toBe(28);
  });
});

const VALIDATORS: Record<string, (doc: unknown) => ContractError[]> = {
  "artifact-ref": validateArtifactRef,
  "failure-class": validateFailureClass,
  "progress-event": validateProgressEvent,
  "run-config": validateRunConfig,
  "run-manifest": validateRunManifest,
  "start-input": validateStartInput,
  "task-result": validateTaskResult,
  verdict: validateVerdict,
  "workflow-definition": validateWorkflowDefinition,
};
// The one rule each invalid example breaks (check.py EXPECT), as path and schema keyword.
const EXPECT: Record<string, [string, string]> = {
  "artifact-ref": ["$.artifactId", "pattern"],
  "failure-class": ["$", "enum"],
  "progress-event": ["$", "required"],
  "run-config": ["$.repos.app", "pattern"],
  "run-manifest": ["$.status", "enum"],
  "start-input": ["$", "additionalProperties"],
  "task-result": ["$.status", "enum"],
  verdict: ["$.checks[1].mandatory", "const"],
  "workflow-definition": ["$.permissionProfiles.confined.env[2]", "pattern"],
};

const has = (errs: ContractError[], keyword: string, path: string) =>
  expect(errs, JSON.stringify(errs, null, 1)).toContainEqual(expect.objectContaining({ keyword, path }));

describe("contract examples", () => {
  for (const [name, validate] of Object.entries(VALIDATORS)) {
    it(`${name}: the valid example is accepted`, () => {
      expect(validate(load(`examples/${name}.valid.json`))).toEqual([]);
    });
    it(`${name}: the invalid example is refused at ${EXPECT[name][0]}`, () => {
      const errs = validate(load(`examples/${name}.invalid.json`));
      has(errs, EXPECT[name][1], EXPECT[name][0]);
      for (const e of errs) expect(e.message.length).toBeGreaterThan(0);
    });
  }
  it("required and unknown-field errors name the field", () => {
    expect(validateProgressEvent(load("examples/progress-event.invalid.json"))).toContainEqual(
      expect.objectContaining({ path: "$", message: "missing seq" }),
    );
    expect(validateStartInput(load("examples/start-input.invalid.json"))).toContainEqual(
      expect.objectContaining({ path: "$", message: "unknown field priority" }),
    );
  });
});

describe("first consumer (landing-factory option-b)", () => {
  it("landing-page.v1.json validates", () => {
    expect(validateWorkflowDefinition(fixture("landing-page.v1.json"))).toEqual([]);
  });
  it("run-config.example.json (1.1) validates", () => {
    expect(validateRunConfig(fixture("run-config.example.json"))).toEqual([]);
  });
});

describe("run config 1.0 / 1.1", () => {
  it("refuses toolchains in a 1.0 document", () => {
    const rc = { ...fixture("run-config.example.json"), contractVersion: "1.0" };
    has(validateRunConfig(rc), "not", "$");
  });
  it("reports every error, with a slash key unescaped in the path", () => {
    const rc = fixture("run-config.example.json");
    rc.repos.factory = "relative";
    rc.toolchains.factory["apps/web/node_modules"] = "relative";
    const errs = validateRunConfig(rc);
    has(errs, "pattern", "$.repos.factory");
    has(errs, "pattern", "$.toolchains.factory.apps/web/node_modules");
  });
  it("refuses a 1.1 unenforced task without commits", () => {
    const rc = {
      ...fixture("run-config.example.json"),
      unenforcedTasks: [{ taskId: "intake", approvalRef: "x", commands: [["node"]] }],
    };
    has(validateRunConfig(rc), "required", "$.unenforcedTasks[0]");
  });
});

// Semantic checks: each mutates the valid example definition and expects one refusal.
// Tasks: 0 list-items (tool), 1 analyze (agent, forEach), 2 check (verify, forEach), 3 summarize (agent).
type Case = [string, (d: any) => void, string, string];
const CASES: Case[] = [
  ["duplicate task id", (d) => (d.tasks[3].id = "analyze"), "duplicateId", "$.tasks[3].id"],
  ["dependsOn names no task", (d) => (d.tasks[1].dependsOn = ["nope"]), "unknownReference", "$.tasks[1].dependsOn[0]"],
  ["dependsOn cycle", (d) => (d.tasks[0].dependsOn = ["summarize"]), "cycle", "$.tasks[0].dependsOn"],
  ["self dependency", (d) => (d.tasks[0].dependsOn = ["list-items"]), "cycle", "$.tasks[0].dependsOn"],
  [
    "cycle through an input",
    (d) => (d.tasks[0].inputs = { s: { from: "summarize.summary" } }),
    "cycle",
    "$.tasks[0].dependsOn",
  ],
  ["input param not in paramsSchema", (d) => (d.tasks[3].inputs.ref = { param: "nope" }), "unknownReference", "$.tasks[3].inputs.ref.param"],
  ["param with no paramsSchema", (d) => delete d.paramsSchema, "unknownReference", "$.tasks[3].inputs.ref.param"],
  ["workspace ref param not in paramsSchema", (d) => (d.workspaces.source.ref = { param: "nope" }), "unknownReference", "$.workspaces.source.ref.param"],
  ["input from unknown task", (d) => (d.tasks[2].inputs.analysis.from = "nope.analysis"), "unknownReference", "$.tasks[2].inputs.analysis.from"],
  ["input from unknown output", (d) => (d.tasks[2].inputs.analysis.from = "analyze.nope"), "unknownReference", "$.tasks[2].inputs.analysis.from"],
  ["forEach.items names no output", (d) => (d.tasks[1].forEach.items = "list-items.nope"), "unknownReference", "$.tasks[1].forEach.items"],
  ["forEach.items names no task", (d) => (d.tasks[1].forEach.items = "nope.items"), "unknownReference", "$.tasks[1].forEach.items"],
  [
    "nested forEach",
    (d) => (d.tasks[3].forEach = { items: "analyze.analysis", as: "x", maxItems: 2 }),
    "nestedForEach",
    "$.tasks[3].forEach.items",
  ],
  ["forEach.as shadows an input", (d) => (d.tasks[2].forEach.as = "analysis"), "forEachAs", "$.tasks[2].forEach.as"],
  ["unknown role", (d) => (d.tasks[1].role = "nope"), "unknownReference", "$.tasks[1].role"],
  ["role named like a prototype key", (d) => (d.tasks[1].role = "constructor"), "unknownReference", "$.tasks[1].role"],
  ["profile named like a prototype key", (d) => (d.tasks[0].permissionProfile = "constructor"), "unknownReference", "$.tasks[0].permissionProfile"],
  ["output named like a prototype key", (d) => (d.tasks[2].inputs.analysis.from = "analyze.constructor"), "unknownReference", "$.tasks[2].inputs.analysis.from"],
  ["unknown permission profile", (d) => (d.tasks[0].permissionProfile = "nope"), "unknownReference", "$.tasks[0].permissionProfile"],
  ["unknown resource", (d) => (d.tasks[0].resources = [{ id: "nope", units: 1 }]), "unknownReference", "$.tasks[0].resources[0].id"],
  ["unknown task workspace", (d) => (d.tasks[1].workspaces = [{ id: "nope", mode: "ro" }]), "unknownReference", "$.tasks[1].workspaces[0].id"],
  [
    "cwd workspace not mounted by the task",
    (d) => {
      d.workspaces.other = { repo: "app", ref: { sha: "a".repeat(40) }, mode: "ro" };
      d.tasks[0].args.cwd.workspace = "other";
    },
    "unknownReference",
    "$.tasks[0].args.cwd.workspace",
  ],
  ["stdin names no input", (d) => (d.tasks[2].checks[0].command.stdin = "nope"), "unknownReference", "$.tasks[2].checks[0].command.stdin"],
  ["command output names no task output", (d) => (d.tasks[0].args.outputs = { nope: "x" }), "unknownReference", "$.tasks[0].args.outputs.nope"],
  ["output type not declared", (d) => (d.tasks[1].outputs.analysis.type = "nope"), "unknownReference", "$.tasks[1].outputs.analysis.type"],
  ["verify target names no task", (d) => (d.tasks[2].targets = ["nope"]), "unknownReference", "$.tasks[2].targets[0]"],
  ["rework names no task", (d) => (d.tasks[2].onFail.rework = ["nope"]), "unknownReference", "$.tasks[2].onFail.rework[0]"],
  ["profile fs names no workspace", (d) => (d.permissionProfiles.confined.fs.read = ["nope"]), "unknownReference", "$.permissionProfiles.confined.fs.read[0]"],
  ["profile fs write names no workspace", (d) => (d.permissionProfiles.confined.fs.write = ["artifacts", "nope"]), "unknownReference", "$.permissionProfiles.confined.fs.write[1]"],
  ["task raises ro to rw", (d) => (d.tasks[0].workspaces[0].mode = "rw"), "workspaceMode", "$.tasks[0].workspaces[0].mode"],
  ["tool env outside the profile env", (d) => (d.tasks[0].args.env = ["PATH", "HOME"]), "envSubset", "$.tasks[0].args.env[1]"],
  ["check env outside the profile env", (d) => (d.tasks[2].checks[0].command.env = ["HOME"]), "envSubset", "$.tasks[2].checks[0].command.env[0]"],
  ["role tools outside the profile tools", (d) => d.roles.analyst.tools.push("Bash"), "toolsSubset", "$.tasks[1].role"],
  [
    "more than 20 checks",
    (d) => {
      const c = d.tasks[2].checks[0];
      d.tasks[2].checks = Array.from({ length: 21 }, (_, i) => ({ ...c, id: `c${i}` }));
    },
    "maxChecks",
    "$.tasks[2].checks",
  ],
  ["duplicate check id", (d) => d.tasks[2].checks.push({ ...d.tasks[2].checks[0] }), "duplicateId", "$.tasks[2].checks[1].id"],
  ["verifier role equals a target role", (d) => (d.tasks[2].role = "analyst"), "verifierRole", "$.tasks[2].role"],
  [
    "check runs in a worktree a target wrote",
    (d) => {
      d.workspaces.source.mode = "rw";
      d.tasks[1].workspaces[0].mode = "rw";
    },
    "checkWorkspace",
    "$.tasks[2].checks[0].command.cwd.workspace",
  ],
  [
    "check runs in a worktree a role-less target wrote",
    (d) => {
      d.workspaces.source.mode = "rw";
      d.tasks[0].workspaces[0].mode = "rw";
      d.tasks[2].targets = ["list-items"];
    },
    "checkWorkspace",
    "$.tasks[2].checks[0].command.cwd.workspace",
  ],
  [
    "check runs in a worktree a task sharing a target's role wrote (§8)",
    (d) => {
      d.workspaces.source.mode = "rw";
      d.tasks[3].workspaces[0].mode = "rw";
    },
    "checkWorkspace",
    "$.tasks[2].checks[0].command.cwd.workspace",
  ],
  ["definition above 256 KiB", (d) => (d.paramsSchema.description = "x".repeat(262_144)), "maxDefinitionBytes", "$"],
];

describe("workflow definition semantic checks", () => {
  for (const [name, mutate, keyword, path] of CASES) {
    it(`refuses: ${name}`, () => {
      const d = load("examples/workflow-definition.valid.json");
      mutate(d);
      has(validateWorkflowDefinition(d), keyword, path);
    });
  }
  it("accepts a definition just under 256 KiB", () => {
    const d = load("examples/workflow-definition.valid.json");
    d.paramsSchema.description = "";
    const pad = 262_144 - Buffer.byteLength(JSON.stringify(d));
    d.paramsSchema.description = "x".repeat(pad);
    expect(validateWorkflowDefinition(d)).toEqual([]);
  });
  it("accepts a check in a worktree only a task with no target role writes (§8)", () => {
    const d = load("examples/workflow-definition.valid.json");
    d.workspaces.source.mode = "rw";
    d.tasks[0].workspaces[0].mode = "rw";
    expect(validateWorkflowDefinition(d)).toEqual([]);
  });
  it("skips semantic checks when the schema refuses", () => {
    const d = load("examples/workflow-definition.invalid.json");
    d.tasks[1].dependsOn = ["nope"];
    expect(validateWorkflowDefinition(d).map((e: ContractError) => e.keyword)).not.toContain("unknownReference");
  });
});

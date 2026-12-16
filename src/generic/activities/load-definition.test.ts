import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ArtifactStore } from "../artifacts/store";
import { GIT, GIT_ENV } from "../git/engine-git";
import { createLoadDefinitionActivities } from "./load-definition";

const FIXTURES = join(__dirname, "../contract/fixtures");
const DEF = JSON.parse(readFileSync(join(FIXTURES, "landing-page.v1.json"), "utf8"));
const DIR = mkdtempSync(join(tmpdir(), "e2-load-"));
afterAll(() => rmSync(DIR, { recursive: true, force: true }));
// The factory repo the definition's workspace maps to: branch main at MAIN.
const REPO = join(DIR, "factory");
const git = (...a: string[]) => {
  const r = spawnSync(GIT, ["-C", REPO, ...a], { env: GIT_ENV, encoding: "utf8" });
  if (r.status) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
mkdirSync(REPO);
git("init", "-q", "-b", "main");
git("-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "a");
const MAIN = git("rev-parse", "HEAD");
const RUN_CONFIG = { ...JSON.parse(readFileSync(join(FIXTURES, "run-config.example.json"), "utf8")), repos: { factory: REPO } };
const { loadRun, expandForEach } = createLoadDefinitionActivities({ runsDir: DIR });

const storeOf = (runId: string) => new ArtifactStore(join(DIR, runId, "artifacts"));
const commit = (runId: string, doc: unknown, type: string, key = type) =>
  storeOf(runId).commitBytes(Buffer.from(typeof doc === "string" ? doc : JSON.stringify(doc)), {
    idempotencyKey: key, outputName: key, type, mediaType: "application/json", maxBytes: 1 << 20, secrets: [],
  }).ref;
function input(runId: string, over: Record<string, unknown> = {}) {
  return {
    contractVersion: "1.0", runId, definition: commit(runId, DEF, "tb.definition/v1"), params: { slug: "acme", ref: "main" },
    runConfig: commit(runId, RUN_CONFIG, "tb.run-config/v1"), ...over,
  };
}
const failsWith = (p: Promise<unknown>, type: string) => expect(p).rejects.toMatchObject({ type, nonRetryable: true });

describe("loadRun", () => {
  it("returns the parsed definition, run config, effective limits and committed param refs", async () => {
    const r = await loadRun(input("ok", { limits: { maxConcurrency: 2, budgetMicroUsd: 1000 } }));
    expect(r.definition).toEqual(DEF);
    expect(r.runConfig).toEqual(RUN_CONFIG);
    expect(r.limits).toEqual({ ...DEF.limits, maxConcurrency: 2, budgetMicroUsd: 1000 });
    expect(Object.keys(r.paramRefs)).toEqual(["slug", "ref"]);
    expect(r.paramRefs.slug.type).toBe("tb.payload/v1");
    expect(JSON.parse(storeOf("ok").read(r.paramRefs.slug).toString())).toBe("acme");
  });
  it("keeps the definition's limits when the start input sets none", async () => {
    expect((await loadRun(input("nolimits"))).limits).toEqual(DEF.limits);
  });
  it("refuses limits that raise the definition's", async () => {
    await failsWith(loadRun(input("raise", { limits: { maxTaskInstances: 21 } })), "invalid_definition");
  });
  it("accepts limits equal to the definition's", async () => {
    expect((await loadRun(input("equal", { limits: { maxTaskInstances: 20 } }))).limits.maxTaskInstances).toBe(20);
  });
  it("refuses an invalid start input", async () => {
    await failsWith(loadRun(input("badinput", { extra: 1 })), "invalid_definition"); // otherwise loadable: only the start-input check refuses it
  });
  it("refuses params that fail paramsSchema", async () => {
    await failsWith(loadRun(input("badparams", { params: { slug: "ACME!", ref: "main" } })), "invalid_definition");
  });
  it("refuses a definition ref of another type", async () => {
    await failsWith(loadRun(input("wrongtype", { definition: commit("wrongtype", DEF, "tb.payload/v1", "x") })), "invalid_definition");
  });
  it("refuses an invalid definition and maps an unsupported version to contract_version_unsupported", async () => {
    const asDef = (ref: any) => ({ ...ref, type: "tb.definition/v1" }); // bytes the store would not accept as a definition
    await failsWith(loadRun(input("baddef", { definition: asDef(commit("baddef", { ...DEF, tasks: "no" }, "tb.payload/v1")) })), "invalid_definition");
    await failsWith(loadRun(input("v2", { definition: asDef(commit("v2", { ...DEF, contractVersion: "2.0" }, "tb.payload/v1")) })), "contract_version_unsupported");
  });
  it("pins each mounted workspace to the commit its ref resolves to at run start", async () => {
    expect((await loadRun(input("pin"))).workspaceShas).toEqual({ factory: MAIN });
    const bySha = { ...DEF, workspaces: { factory: { ...DEF.workspaces.factory, ref: { sha: MAIN } } } };
    expect((await loadRun(input("pinsha", { definition: commit("pinsha", bySha, "tb.definition/v1"), params: { slug: "acme", ref: "nope" } }))).workspaceShas).toEqual({ factory: MAIN });
    // a workspace no task mounts is not resolved, so its unmapped repo does not refuse the run
    const spare = { ...DEF, workspaces: { ...DEF.workspaces, spare: { repo: "spare", ref: { param: "ref" }, mode: "ro" } } };
    expect((await loadRun(input("spare", { definition: commit("spare", spare, "tb.definition/v1") }))).workspaceShas).toEqual({ factory: MAIN });
  });
  it("fails config_unavailable when a mounted workspace's repo is unmapped or its ref resolves to no commit", async () => {
    await failsWith(loadRun(input("norepo", { runConfig: commit("norepo", { ...RUN_CONFIG, repos: {} }, "tb.run-config/v1") })), "config_unavailable");
    await failsWith(loadRun(input("noref", { params: { slug: "acme", ref: "nope" } })), "config_unavailable");
    await failsWith(loadRun(input("dashref", { params: { slug: "acme", ref: "--git-dir=/" } })), "config_unavailable"); // never an option to git
    const badSha = { ...DEF, workspaces: { factory: { ...DEF.workspaces.factory, ref: { sha: "0".repeat(40) } } } };
    await failsWith(loadRun(input("badsha", { definition: commit("badsha", badSha, "tb.definition/v1") })), "config_unavailable");
  });
  it("fails config_unavailable on an invalid or missing run config", async () => {
    await failsWith(loadRun(input("badcfg", { runConfig: { ...commit("badcfg", { repos: 1 }, "tb.payload/v1"), type: "tb.run-config/v1" } })), "config_unavailable");
    const missing = { ...commit("other", RUN_CONFIG, "tb.run-config/v1"), artifactId: `sha256:${"0".repeat(64)}` };
    await failsWith(loadRun(input("nocfg", { runConfig: missing })), "config_unavailable");
  });
});

describe("expandForEach", () => {
  const items = (runId: string, doc: unknown) => commit(runId, doc, "language-list", `items-${JSON.stringify(doc)}`);
  it("returns zero-padded index keys and per-item refs in item order", async () => {
    const list = Array.from({ length: 11 }, (_, i) => `x${i}`);
    const r = await expandForEach({ runId: "fe", itemsRef: items("fe", list), maxItems: 12 });
    expect(r.map((x: any) => x.itemKey)).toEqual(list.map((_, i) => String(i).padStart(2, "0")));
    expect(JSON.parse(storeOf("fe").read(r[10].itemRef).toString())).toBe("x10");
  });
  it("uses keyField values as keys", async () => {
    const r = await expandForEach({ runId: "fe", itemsRef: items("fe", [{ k: "de" }, { k: "fr" }]), maxItems: 4, keyField: "k" });
    expect(r.map((x: any) => x.itemKey)).toEqual(["de", "fr"]);
    expect(JSON.parse(storeOf("fe").read(r[1].itemRef).toString())).toEqual({ k: "fr" });
  });
  it("fails limit_exceeded over maxItems, on duplicate keys and on bad keys; nothing is truncated", async () => {
    await failsWith(expandForEach({ runId: "fe", itemsRef: items("fe", ["a", "b", "c"]), maxItems: 2 }), "limit_exceeded");
    await failsWith(expandForEach({ runId: "fe", itemsRef: items("fe", [{ k: "a" }, { k: "a" }]), maxItems: 4, keyField: "k" }), "limit_exceeded");
    await failsWith(expandForEach({ runId: "fe", itemsRef: items("fe", [{ k: "a b" }]), maxItems: 4, keyField: "k" }), "limit_exceeded");
    await failsWith(expandForEach({ runId: "fe", itemsRef: items("fe", { not: "array" }), maxItems: 4 }), "limit_exceeded");
  });
  it("accepts exactly maxItems", async () => {
    expect(await expandForEach({ runId: "fe", itemsRef: items("fe", ["a", "b"]), maxItems: 2 })).toHaveLength(2);
  });
});

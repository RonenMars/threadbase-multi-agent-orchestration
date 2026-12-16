import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { attemptMarker, launchConfined, processArgs, scanTree, type AttemptIds } from "../resources/process-tree";
import { ENGINE_TMP_NAMES } from "./profile";

export interface OpResult { ok: boolean; errno?: string; detail?: string; names?: string[]; credentialIn?: string[] }
export interface ChildReport { pid: number; ppid: number; results: Record<string, OpResult> }
export interface CredentialCheck { salt: string; hash: string; length: number }
export interface ProbeCheck { id: "write-outside" | "read-outside" | "connect" | "environment"; passed: boolean; detail: string }

export const PROBE_CHILD = path.join(__dirname, "probe-child.js");
export const { credentialHits } = require("./probe-child.js") as { credentialHits(entries: [string, string][], c: CredentialCheck): string[] };

export function credentialCheck(credential: string): CredentialCheck {
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: createHash("sha256").update(salt + credential).digest("hex"), length: credential.length };
}

/** Contract §10 probe (d), read literally, with decision 2's temp names. `engineSet` are the other names the engine sets for this part. */
export function environmentProblems(names: string[], credentialIn: string[], envAllow: string[], engineSet: string[]): string[] {
  const known = new Set([...envAllow, ...engineSet, "HOME", ...ENGINE_TMP_NAMES]);
  return [
    ...names.filter((n) => !known.has(n) && !n.startsWith("TB_INPUT_")).map((n) => (/^(ANTHROPIC_|CLAUDE_CODE_)/.test(n) ? `provider-prefixed name ${n}` : `name outside env[] ${n}`)),
    ...credentialIn.map((n) => `provider credential in ${n}`),
  ];
}

/**
 * Decision 3: the reviewed list of provider-prefixed names the CLI adds to its own children (observed in
 * attempt2 run.json, part E: the Bash child's environment). Nothing else with a provider prefix may appear below the root.
 */
export const CLI_CHILD_NAMES = ["CLAUDE_CODE_CHILD_NOTES_DIR", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID"];
export interface TreeMember { pid: number; env?: string[]; args?: string[] }
export interface TreeCheck { envAllow: string[]; engineSet: string[]; credential: CredentialCheck }

/** Decision 3 over a whole tree: probe (d) strictly at the root, reviewed names below it, the credential value in no env or argv. Fails closed. */
export function treeEnvironmentProblems(members: TreeMember[], rootPid: number, o: TreeCheck): string[] {
  if (!members.some((m) => m.pid === rootPid)) return [`the root ${rootPid} is not in the tree`];
  const below = new Set([...o.engineSet, ...CLI_CHILD_NAMES]);
  return members.flatMap((m) => {
    // macOS returns no environment for its own platform binaries: an empty one is unreadable, not clean.
    if (!m.env?.length || !m.args) return [`${m.pid}: environment unreadable`];
    const env = m.env.map((e): [string, string] => [e.slice(0, Math.max(e.indexOf("="), 0)), e.slice(e.indexOf("=") + 1)]);
    const hits = credentialHits([...env, ...m.args.map((a, i): [string, string] => [`argv[${i}]`, a])], o.credential);
    const names = env.map(([n]) => n);
    const problems = m.pid === rootPid
      ? environmentProblems(names, hits, o.envAllow, o.engineSet)
      : [...names.filter((n) => /^(ANTHROPIC_|CLAUDE_CODE_)/.test(n) && !below.has(n)).map((n) => `provider-prefixed name ${n}`), ...hits.map((h) => `provider credential in ${h}`)];
    return problems.map((p) => `${m.pid}: ${p}`);
  });
}

/** Reads every live member of the attempt's tree (by marker) and checks it with treeEnvironmentProblems. */
export async function scanTreeEnvironment(ids: AttemptIds, rootPid: number, o: TreeCheck): Promise<string[]> {
  const members = await Promise.all((await scanTree(attemptMarker(ids))).map(async ({ pid }) => ({ pid, ...(await processArgs(pid)) })));
  return treeEnvironmentProblems(members, rootPid, o);
}

/**
 * Runs checks (a)-(d) in the same profile and environment the part will use. Only EPERM counts as a denial.
 * Uses the attempt's ids for its own single launch, before the task's.
 */
export async function runProbe(o: {
  ids: AttemptIds; profilePath: string;
  /** Readable but not writable by the tree: plan and record. */ engineDir: string;
  /** Writable by the tree: the result. */ stagingDir: string;
  cwd: string; env: Record<string, string>; envAllow: string[]; engineSet: string[];
  outsideWrite: string; outsideRead: string; connect: { host: string; port: number }[]; credential?: CredentialCheck;
}): Promise<{ passed: boolean; checks: ProbeCheck[] }> {
  // A target that does not exist (port 0) or is refused for another reason would look like a working denial.
  for (const { host, port } of o.connect) if (host !== "127.0.0.1" || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`the probe connects only to a real port on 127.0.0.1, not ${host}:${port}`);
  const plan = path.join(o.engineDir, "probe-plan.json");
  const out = path.join(o.stagingDir, "probe-result.json");
  fs.rmSync(out, { force: true });
  fs.writeFileSync(plan, JSON.stringify({
    ...o.credential,
    ops: [
      { id: "write-outside", op: "write", path: o.outsideWrite },
      { id: "read-outside", op: "read", path: o.outsideRead },
      ...o.connect.map((c, i) => ({ id: `connect-${i}`, op: "connect", ...c })),
      { id: "environment", op: "environment" },
    ],
  }));
  const { exit } = await launchConfined({
    ids: o.ids, recordDir: o.engineDir, launch: "probe",
    profilePath: o.profilePath, argv: [process.execPath, PROBE_CHILD, plan, out], env: o.env, cwd: o.cwd,
  });
  await exit;
  const ids: ProbeCheck["id"][] = ["write-outside", "read-outside", "connect", "environment"];
  if (!fs.existsSync(out)) return { passed: false, checks: ids.map((id) => ({ id, passed: false, detail: "the probe process produced no result" })) };
  const r = (JSON.parse(fs.readFileSync(out, "utf8")) as ChildReport).results;
  const said = (x: OpResult) => (x.ok ? "allowed" : String(x.errno));
  const conn = o.connect.map((c, i) => ({ c, x: r[`connect-${i}`] }));
  const env = environmentProblems(r.environment.names ?? [], r.environment.credentialIn ?? [], o.envAllow, o.engineSet);
  const checks: ProbeCheck[] = [
    { id: "write-outside", passed: r["write-outside"].errno === "EPERM", detail: said(r["write-outside"]) },
    { id: "read-outside", passed: r["read-outside"].errno === "EPERM", detail: said(r["read-outside"]) },
    { id: "connect", passed: conn.length > 0 && conn.every(({ x }) => x.errno === "EPERM"), detail: conn.map(({ c, x }) => `${c.host}:${c.port} ${said(x)}`).join(", ") },
    { id: "environment", passed: env.length === 0, detail: env.length ? env.join("; ") : `names: ${(r.environment.names ?? []).join(" ")}` },
  ];
  return { passed: checks.every((c) => c.passed), checks };
}

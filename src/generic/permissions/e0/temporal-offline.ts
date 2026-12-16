// Started by run.ts under a profile without non-loopback network. argv[2]: JSON {path} or {downloadDir}.
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Worker } from "@temporalio/worker";
import { execFileSync } from "node:child_process";
import { trivial } from "./workflow";

async function main() {
  const a = JSON.parse(process.argv[2]) as { path?: string; downloadDir?: string };
  // The bare binary listens on every interface: only the loopback wrapper may be started.
  if (a.path && !a.path.endsWith("/temporal-test-server-loopback")) throw new Error("refused: not the loopback wrapper");
  const env = await TestWorkflowEnvironment.createTimeSkipping({
    server: { executable: a.path ? { type: "existing-path", path: a.path } : { type: "cached-download", downloadDir: a.downloadDir! } },
  });
  try {
    const worker = await Worker.create({ connection: env.nativeConnection, taskQueue: "e0", workflowsPath: require.resolve("./workflow") });
    const t0 = Date.now();
    const result = await worker.runUntil(env.client.workflow.execute(trivial, { args: ["e0"], taskQueue: "e0", workflowId: "e0" }));
    const pids = execFileSync("/usr/bin/pgrep", ["-P", String(process.pid)], { encoding: "utf8" }).trim().split("\n").join(",");
    const listening = execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", pids, "-iTCP", "-sTCP:LISTEN", "-Fn"], { encoding: "utf8" }).split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
    console.log(JSON.stringify({ result, ms: Date.now() - t0, listening }));
  } finally {
    await env.teardown();
  }
}
main().catch((e) => { console.log(JSON.stringify({ error: String(e?.message ?? e).slice(0, 300), cause: String(e?.cause?.message ?? "").slice(0, 300) })); process.exit(1); });

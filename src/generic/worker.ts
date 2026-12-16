// Generic engine worker (contract §3): its own process and Worker on queue `project-runs`; reads no TEMPORAL_TASK_QUEUE.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createLoadDefinitionActivities } from "./activities/load-definition";
import { createTaskExecutionActivities, type TaskExecutionDeps } from "./activities/task-execution";
import { runProbe } from "./permissions/probe";
import { PROJECT_RUNS_QUEUE } from "./workflows/project-run";

export function createProjectRunWorker(o: { connection: NativeConnection; runsDir: string; taskExecution: Omit<TaskExecutionDeps, "runsDir"> }) {
  return Worker.create({
    connection: o.connection, taskQueue: PROJECT_RUNS_QUEUE, workflowsPath: join(__dirname, "workflows"), // directory: the bundler resolves index.ts or index.js
    activities: { ...createLoadDefinitionActivities({ runsDir: o.runsDir }), ...createTaskExecutionActivities({ ...o.taskExecution, runsDir: o.runsDir }) },
  });
}

const CONFIG_KEYS = new Set(["mockFixtures", "recordDir", "claimDir", "attemptRoot", "workspaceRoot", "read", "hostEnv", "secrets", "probe"]);

/** The operator's worker config, 1:1 onto TaskExecutionDeps. Nothing is defaulted but the empty `read` and `hostEnv`:
 *  a dir or probe left out stays unset, so a task that needs it fails closed in task-execution. `probe` holds runProbe's
 *  own targets; its engine dir is `recordDir`, its claim dir `claimDir` and it stages in the attempt's HOME. */
export function taskExecutionFromConfig(c: Record<string, any>): Omit<TaskExecutionDeps, "runsDir"> {
  const unknown = Object.keys(c).filter((k) => !CONFIG_KEYS.has(k));
  if (unknown.length) throw new Error(`worker config: unknown field ${unknown.join(", ")}`);
  const { probe, read = [], hostEnv = {}, ...rest } = c;
  return {
    ...rest, read, hostEnv,
    ...(probe ? { probe: (p: any) => runProbe({ ...p, ...probe, engineDir: c.recordDir, claimDir: c.claimDir, stagingDir: p.env.HOME }) } : {}),
  } as Omit<TaskExecutionDeps, "runsDir">;
}

/** The worker process (`project-run worker`): TEMPORAL_ADDRESS, the runs dir, and the operator config file. Runs until SIGINT or SIGTERM. */
export async function runWorkerProcess(runsDir: string, configFile?: string): Promise<void> {
  const taskExecution = taskExecutionFromConfig(configFile ? JSON.parse(readFileSync(configFile, "utf8")) : {});
  const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS });
  try {
    await (await createProjectRunWorker({ connection, runsDir, taskExecution })).run();
  } finally {
    await connection.close();
  }
}

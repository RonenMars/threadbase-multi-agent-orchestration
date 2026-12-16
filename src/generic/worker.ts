// Generic engine worker (contract §3): its own process and Worker on queue `project-runs`; reads no TEMPORAL_TASK_QUEUE.
import { join } from "node:path";
import { type NativeConnection, Worker } from "@temporalio/worker";
import { createLoadDefinitionActivities } from "./activities/load-definition";
import { createTaskExecutionActivities, type TaskExecutionDeps } from "./activities/task-execution";
import { PROJECT_RUNS_QUEUE } from "./workflows/project-run";

/** The process entry (connection, deps from deployment config) is E13's: the task-execution deps (probe, sandbox paths) are not ours to invent. */
export function createProjectRunWorker(o: { connection: NativeConnection; runsDir: string; taskExecution: TaskExecutionDeps }) {
  return Worker.create({
    connection: o.connection, taskQueue: PROJECT_RUNS_QUEUE, workflowsPath: join(__dirname, "workflows"), // directory: the bundler resolves index.ts or index.js
    // ponytail: load-definition keeps one store per run (<runsDir>/<runId>/artifacts) but E3's deps take one store for every run, and
    // loadTaskSpec gets no runId to pick one; a worker therefore serves the runs of taskExecution.store only until E3 takes a store per run.
    activities: { ...createLoadDefinitionActivities({ runsDir: o.runsDir }), ...createTaskExecutionActivities(o.taskExecution) },
  });
}

// Generic engine worker (contract §3): its own process and Worker on queue `project-runs`; reads no TEMPORAL_TASK_QUEUE.
import { join } from "node:path";
import { NativeConnection, Worker } from "@temporalio/worker";
import { createLoadDefinitionActivities } from "./activities/load-definition";
import { PROJECT_RUNS_QUEUE } from "./workflows/project-run";

export function createProjectRunWorker(o: { connection: NativeConnection; runsDir: string }) {
  return Worker.create({
    connection: o.connection, taskQueue: PROJECT_RUNS_QUEUE, workflowsPath: join(__dirname, "workflows"), // directory: the bundler resolves index.ts or index.js
    activities: { ...createLoadDefinitionActivities({ runsDir: o.runsDir }) }, // E3 adds its task-execution activities at merge
  });
}

if (require.main === module) {
  (async () => {
    const connection = await NativeConnection.connect({ address: process.env.TEMPORAL_ADDRESS ?? "localhost:7233" });
    const worker = await createProjectRunWorker({ connection, runsDir: process.env.TB_RUNS_DIR ?? join(process.cwd(), "runs") });
    await worker.run();
  })().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

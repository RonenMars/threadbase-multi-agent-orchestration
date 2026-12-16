import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkflowFailedError } from "@temporalio/client";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { expect, it } from "vitest";
import { createProjectRunWorker } from "./worker";
import { projectRunStartOptions } from "./workflows/project-run";

it("serves projectRunWorkflow from workflows/index.ts on queue project-runs with the load activities", async () => {
  const dir = mkdtempSync(join(tmpdir(), "e2-worker-"));
  const env = await TestWorkflowEnvironment.createTimeSkipping({
    server: { executable: { type: "existing-path", path: join(tmpdir(), "temporal-test-server-sdk-typescript-1.27.0") } },
  });
  try {
    const worker = await createProjectRunWorker({ connection: env.nativeConnection, runsDir: dir });
    expect(worker.options.taskQueue).toBe("project-runs");
    const err = await worker.runUntil(
      env.client.workflow.execute("projectRunWorkflow", { ...projectRunStartOptions("w1"), args: [{ contractVersion: "1.0", runId: "w1" }] }).catch((e) => e),
    );
    expect(err).toBeInstanceOf(WorkflowFailedError);
    expect(err.cause).toMatchObject({ type: "invalid_definition" }); // raised by the loadRun activity, so it is registered
  } finally {
    await env.teardown();
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

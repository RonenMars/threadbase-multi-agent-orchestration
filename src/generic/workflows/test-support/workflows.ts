// Test-only workflowsPath: the real parent plus a stub `taskRunWorkflow` under E3's name, so E2's tests don't depend on E3.
import { CancellationScope, getExternalWorkflowHandle, proxyActivities, sleep, workflowInfo } from "@temporalio/workflow";
export { projectRunWorkflow } from "../project-run";

const { stubTask } = proxyActivities<{ stubTask(input: any): Promise<any> }>({ startToCloseTimeout: "1 minute" });

export async function taskRunWorkflow(input: any): Promise<any> {
  const parent = workflowInfo().parent!;
  const task = { taskInstanceId: input.taskInstanceId, reworkRound: input.reworkRound, attempt: 1 };
  const parentHandle = getExternalWorkflowHandle(parent.workflowId, parent.runId);
  await parentHandle.signal("taskEvent", { type: "task_started", ts: "2001-02-03T04:05:06.000Z", task, payload: {} });
  if (input.taskId === "hang") {
    // cancel test: only a parent cancel ends it; a short cleanup on cancel shows the parent waits for the child
    try { await sleep("1 day"); } catch (e) { await CancellationScope.nonCancellable(() => sleep("10 seconds")); throw e; }
  }
  const out = await stubTask(input); // a TaskRunResult
  if (input.taskId === "chatty") {
    // progress-log test: signal what a real child sends after its attempt
    await Promise.all(Object.entries<any>(out.result.outputs).map(([outputName, ref]) =>
      parentHandle.signal("taskEvent", { type: "artifact_committed", ts: new Date().toISOString(), task, payload: { outputName, artifactId: ref.artifactId } })));
    await parentHandle.signal("taskEvent", { type: "task_succeeded", ts: new Date().toISOString(), task, payload: {} });
  }
  return out;
}

// Test-only workflowsPath for task-run.test.ts: the child, and a parent that starts it as project-run would and keeps
// the taskEvent signals it receives.
import { executeChild, setHandler } from "@temporalio/workflow";
import { taskEvent, taskRunChildOptions, taskRunWorkflow, type TaskEvent, type TaskRunInput, type TaskRunResult } from "./task-run";

export { taskRunWorkflow };

export async function testParent(i: TaskRunInput): Promise<{ out: TaskRunResult; events: TaskEvent[] }> {
  const events: TaskEvent[] = [];
  setHandler(taskEvent, (e) => void events.push(e));
  const out = await executeChild(taskRunWorkflow, taskRunChildOptions(i));
  return { out, events };
}

// projectRunWorkflow: the generic parent (contract §3, §4, §5, §11, §13, §14). Imports only @temporalio/workflow (§3).
import {
  ApplicationFailure, CancellationScope, WorkflowIdReusePolicy,
  condition, defineQuery, defineSignal, isCancellation, proxyActivities, setHandler, startChild, workflowInfo,
} from "@temporalio/workflow";
import { checkStatus } from "../verify/verdict";
import { overallOf, planRework, reworkClosure } from "../verify/rework";
import { taskRunChildOptions, taskRunWorkflow, type ArtifactRef as Ref, type Leftover, type TaskRunInput, type TaskRunResult } from "./task-run";

export const PROJECT_RUNS_QUEUE = "project-runs";
/** Client start options for a run (E13 uses these): ID `run-<runId>`, REJECT_DUPLICATE, queue `project-runs`. */
export const projectRunStartOptions = (runId: string) => ({
  workflowId: `run-${runId}`, taskQueue: PROJECT_RUNS_QUEUE, workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
});

type State = "pending" | "ready" | "running" | "succeeded" | "failed" | "cancelled" | "skipped";
interface Inst {
  id: string; taskId: string; itemKey?: string; itemRef?: Ref; state: State; failureClass?: string; outputs?: Record<string, Ref>;
  /** §8 rework: this instance's current round, the `_rework` instructions it gets, and a re-run owed once it stops running. */
  round?: number; rework?: Ref; again?: boolean;
}
interface Admitted { definition: any; runConfig: unknown; limits: Record<string, number>; paramRefs: Record<string, Ref>; workspaceShas: Record<string, string> }

const MAX_PAYLOAD = 4096; // §7: no signal, query, child input or result over 4 KB
const LOG_SIZE = 200; // bounded progress log (§13 history bounds)
const CHILD_EVENTS = new Set(["task_started", "artifact_committed", "task_succeeded", "task_failed", "task_retrying"]);
const DONE: State[] = ["succeeded", "failed", "cancelled", "skipped"];
const BAD: State[] = ["failed", "cancelled", "skipped"];

export const statusQuery = defineQuery<unknown>("status");
export const progressQuery = defineQuery<unknown, [number?]>("progress");
export const taskEventSignal = defineSignal<[any]>("taskEvent");

const act = proxyActivities<{
  loadRun(input: unknown): Promise<Admitted>;
  expandForEach(o: { runId: string; itemsRef: Ref; maxItems: number; keyField?: string }): Promise<{ itemKey: string; itemRef: Ref }[]>;
}>({ startToCloseTimeout: "1 minute", retry: { maximumAttempts: 3 } });

const classOf = (e: unknown): string => {
  for (let c: any = e; c; c = c.cause) if (c instanceof ApplicationFailure && c.type) return c.type;
  return "internal";
};
const failRun = (cls: string, message: string) => ApplicationFailure.create({ type: cls, message, nonRetryable: true });

export async function projectRunWorkflow(input: any): Promise<{ runId: string; status: "succeeded"; tasks: Record<string, State>; leftovers: Leftover[] }> {
  const runId: string = input?.runId;
  const events: any[] = [];
  let seq = 0;
  let runState = "admitting";
  let failure: { class: string; message: string } | undefined;
  let def: any;
  const insts = new Map<string, Inst[]>(); // taskId → instances in item order; absent = not instantiated yet
  const budget = { ceilingMicroUsd: 0, settledMicroUsd: 0, outstandingMicroUsd: 0 };
  const leftovers: Leftover[] = []; // §14: what children left, for status, the result and the closing event
  const closing = () => ({ leftovers, cleanup: leftovers.length ? "incomplete" : "complete" });

  const emit = (type: string, payload: object = {}, task?: object, ts = new Date().toISOString()) => {
    events.push({
      contractVersion: "1.0", eventId: `${runId}:${++seq}`, seq, runId, definition: { id: def?.id, version: def?.version },
      ts, type, ...(task ? { task } : {}), payload,
    });
    if (events.length > LOG_SIZE) events.shift();
  };
  const all = () => [...insts.values()].flat();
  setHandler(statusQuery, () => ({
    runId, state: runState, ...(failure ? { failure } : {}), budget, leftovers,
    tasks: Object.fromEntries(all().map((i) => [i.id, { state: i.state, ...(i.failureClass ? { failureClass: i.failureClass } : {}) }])),
  }));
  setHandler(progressQuery, (afterSeq = 0) => {
    const out: any[] = [];
    let size = 64;
    for (const e of events) {
      if (e.seq <= afterSeq) continue;
      size += JSON.stringify(e).length + 1;
      if (size > MAX_PAYLOAD) break;
      out.push(e);
    }
    return { events: out, nextSeq: out.length ? out[out.length - 1].seq : afterSeq };
  });
  let dirty = false;
  setHandler(taskEventSignal, (e) => {
    if (!def || !CHILD_EVENTS.has(e?.type) || JSON.stringify(e).length > MAX_PAYLOAD) return;
    emit(e.type, e.payload ?? {}, e.task, e.ts); // the child's own ts (§11)
    leftovers.push(...(e.payload?.leftovers ?? [])); // §14: a cancelled child's, sent before it closes (it returns no result)
  });

  // ---- admission ----
  let admitted: Admitted;
  try {
    admitted = await act.loadRun(input);
  } catch (e) {
    throw failRun(classOf(e), `admission failed: ${(e as Error).message}`);
  }
  if (workflowInfo().workflowId !== `run-${runId}`) throw failRun("invalid_definition", `workflow id must be run-${runId}`);
  def = admitted.definition;
  const limits = admitted.limits;
  budget.ceilingMicroUsd = limits.budgetMicroUsd;
  runState = "running";
  emit("run_started");

  const spec = new Map<string, any>(def.tasks.map((t: any) => [t.id, t]));
  const taskOf = (from: string) => from.slice(0, from.indexOf("."));
  const outOf = (from: string) => from.slice(from.indexOf(".") + 1);
  const deps = new Map<string, string[]>(def.tasks.map((t: any) => {
    const d = new Set<string>(t.dependsOn);
    for (const i of Object.values<any>(t.inputs)) if (i.from) d.add(taskOf(i.from));
    if (t.forEach) d.add(taskOf(t.forEach.items));
    return [t.id, [...d]];
  }));
  const itemWise = (t: any, u: any) => !!t.forEach && t.forEach.items === u.forEach?.items;
  const reservationOf = (t: any): number => t.budgetMicroUsd ?? def.roles?.[t.role]?.budgetMicroUsd ?? 0;

  let running = 0;
  let started = 0;
  let boundBytes = 0;
  let warned = false;
  let stopping = false;
  const expanding = new Set<string>();
  const fail = (cls: string, message: string) => { failure ??= { class: cls, message }; };
  const stop = (cls: string, message: string) => { fail(cls, message); stopping = true; };
  const setFailed = (i: Inst, cls: string) => { i.state = "failed"; i.failureClass = cls; fail(cls, `${i.id} failed ${cls}`); };

  /** Instances `inst` waits on; undefined while a dependency task is not instantiated yet. */
  const depInsts = (t: any, itemKey?: string): Inst[] | undefined => {
    const out: Inst[] = [];
    for (const u of deps.get(t.id)!) {
      const us = insts.get(u);
      if (!us) return undefined;
      out.push(...(itemKey !== undefined && itemWise(t, spec.get(u)) && us[0].itemKey !== undefined ? us.filter((x) => x.itemKey === itemKey) : us));
    }
    return out;
  };

  const bind = (t: any, inst: Inst) => {
    const inputs: Record<string, Ref | Ref[]> = {};
    for (const [name, b] of Object.entries<any>(t.inputs)) {
      if (b.param) { if (admitted.paramRefs[b.param]) inputs[name] = admitted.paramRefs[b.param]; continue; }
      const [u, out] = [taskOf(b.from), outOf(b.from)];
      const us = insts.get(u)!;
      if (spec.get(u).forEach && !(inst.itemKey !== undefined && itemWise(t, spec.get(u)))) {
        inputs[name] = us.map((x) => x.outputs?.[out]).filter((r): r is Ref => !!r); // fan-in, item order
      } else {
        const r = us.find((x) => x.itemKey === inst.itemKey || x.itemKey === undefined)?.outputs?.[out];
        if (r) inputs[name] = r;
      }
    }
    if (t.forEach && inst.itemRef) inputs[t.forEach.as] = inst.itemRef;
    if (inst.rework) inputs._rework = inst.rework; // §8: delimited data, never instructions in the prompt
    return inputs;
  };

  const settle = (reservation: number, cost: unknown) => {
    budget.outstandingMicroUsd -= reservation;
    budget.settledMicroUsd += typeof cost === "number" ? cost : reservation; // §13: null cost settles at the full reservation
    if (!warned && budget.ceilingMicroUsd > 0 && budget.settledMicroUsd >= 0.8 * budget.ceilingMicroUsd) {
      warned = true;
      emit("budget_warning", { settledMicroUsd: budget.settledMicroUsd, ceilingMicroUsd: budget.ceilingMicroUsd });
    }
  };

  const runChild = async (inst: Inst, childInput: TaskRunInput, reservation: number) => {
    let out: TaskRunResult;
    try {
      out = await startChild(taskRunWorkflow, taskRunChildOptions(childInput)).then((h) => h.result()); // the child throws only on cancellation
    } catch (e) {
      settle(reservation, null);
      if (isCancellation(e)) inst.state = "cancelled";
      else setFailed(inst, classOf(e));
      return;
    } finally {
      running--;
      dirty = true;
    }
    settle(reservation, out.spentMicroUsd); // §13: all attempts' spend, not the accepted attempt's cost
    leftovers.push(...out.leftovers);
    if (inst.again) return reset(inst); // a rework re-runs it: this round's result is stale
    const result = out.result;
    if (result.status !== "succeeded") return setFailed(inst, result.failure?.class ?? "internal");
    // Bind only the accepted attempt's outputs (§5).
    const outputs: Record<string, Ref> = result.outputs ?? {};
    const bytes = Object.values(outputs).reduce((n, r) => n + r.bytes, 0);
    if (boundBytes + bytes > limits.maxArtifactBytes) return setFailed(inst, "limit_exceeded");
    boundBytes += bytes;
    inst.outputs = outputs;
    inst.state = "succeeded";
    if (spec.get(inst.taskId).kind === "verify") verdict(inst, result);
  };

  const reset = (x: Inst) => {
    x.state = "pending"; x.round = (x.round ?? 0) + 1; x.again = false;
    delete x.outputs; delete x.failureClass;
  };
  const reworks = new Map<string, number>(); // verify instance → reworks it triggered
  let rounds = 0; // rework rounds in the run (maxReworkRoundsTotal)
  /** §8: the gate. `overall` comes from this verify attempt's own execution records, never from agent output. */
  const verdict = (inst: Inst, result: TaskRunResult["result"]) => {
    const t = spec.get(inst.taskId);
    const exec = (id: string) => ((result.executions ?? []) as any[]).find((x) => x.checkId === id);
    const overall = overallOf(t.checks.map((k: any) => ({ mandatory: k.mandatory, status: checkStatus(k.command.expectExit, exec(k.id)).status })));
    emit("verdict_recorded", { overall, verdict: inst.outputs?.verdict }, { taskInstanceId: inst.id, reworkRound: inst.round ?? 0, attempt: result.attempt });
    const done = reworks.get(inst.id) ?? 0;
    const plan = planRework({ overall, onFail: t.onFail, reworksDone: done, roundsDone: rounds, maxReworkRoundsTotal: limits.maxReworkRoundsTotal });
    if (plan.action === "pass") return;
    if (plan.action === "fail") return stop(plan.failureClass, `${inst.id}: verdict ${overall}`);
    reworks.set(inst.id, done + 1);
    rounds++;
    // An item-wise verify reworks only its own item's instances; otherwise every instance of the listed tasks.
    const seeds = plan.tasks.flatMap((id) => (insts.get(id) ?? []).filter((x) => !(inst.itemKey !== undefined && itemWise(t, spec.get(id))) || x.itemKey === inst.itemKey));
    const graph = new Map(all().map((x) => [x.id, (depInsts(spec.get(x.taskId), x.itemKey) ?? []).map((y) => y.id)]));
    const rerun = reworkClosure(seeds.map((x) => x.id), graph).add(inst.id);
    const instructions = inst.outputs?.["rework-instructions"];
    emit("rework_started", { rework: plan.tasks, instances: rerun.size }, { taskInstanceId: inst.id, reworkRound: inst.round ?? 0, attempt: result.attempt });
    for (const x of all()) if (rerun.has(x.id)) { delete x.rework; x.state === "running" ? (x.again = true) : reset(x); }
    for (const x of seeds) x.rework = instructions;
  };

  const expand = async (t: any, producer: Inst) => {
    expanding.add(t.id);
    try {
      const items = await act.expandForEach({ runId, itemsRef: producer.outputs![outOf(t.forEach.items)], maxItems: t.forEach.maxItems, keyField: t.forEach.keyField });
      insts.set(t.id, items.map((x) => ({ id: `${t.id}[${x.itemKey}]`, taskId: t.id, itemKey: x.itemKey, itemRef: x.itemRef, state: "pending" as State })));
    } catch (e) {
      const inst: Inst = { id: t.id, taskId: t.id, state: "pending" };
      insts.set(t.id, [inst]);
      if (isCancellation(e)) inst.state = "cancelled";
      else setFailed(inst, classOf(e));
    } finally {
      expanding.delete(t.id);
      dirty = true;
    }
  };

  /** One scheduling pass: instantiate, skip, start ready instances in definition then item order. */
  const schedule = () => {
    for (const t of def.tasks) {
      if (insts.has(t.id) || expanding.has(t.id)) continue;
      if (!t.forEach) { insts.set(t.id, [{ id: t.id, taskId: t.id, state: "pending" }]); continue; }
      const ds = depInsts(t);
      if (!ds) continue;
      // A failed dependency that is not one of this task's own items skips the whole task.
      if (ds.some((d) => BAD.includes(d.state) && (d.itemKey === undefined || !itemWise(t, spec.get(d.taskId))))) {
        insts.set(t.id, [{ id: t.id, taskId: t.id, state: "skipped", failureClass: "dependency_failed" }]);
        continue;
      }
      const producer = insts.get(taskOf(t.forEach.items))![0];
      if (producer.state === "succeeded" && !stopping) void expand(t, producer);
    }
    for (const t of def.tasks) {
      for (const inst of insts.get(t.id) ?? []) {
        if (inst.state !== "pending") continue;
        const ds = depInsts(t, inst.itemKey);
        if (!ds) continue;
        if (ds.some((d) => BAD.includes(d.state))) { inst.state = "skipped"; inst.failureClass = "dependency_failed"; continue; }
        if (!ds.every((d) => d.state === "succeeded")) continue;
        inst.state = "ready";
        emit("task_ready", {}, { taskInstanceId: inst.id, reworkRound: inst.round ?? 0, attempt: 1 });
      }
    }
    for (const t of def.tasks) {
      for (const inst of insts.get(t.id) ?? []) {
        if (inst.state !== "ready" || stopping) continue;
        if (running >= limits.maxConcurrency) return;
        if (started + 1 > limits.maxTaskInstances) return stop("limit_exceeded", `next child start exceeds maxTaskInstances ${limits.maxTaskInstances}`);
        if (workflowInfo().continueAsNewSuggested) return stop("limit_exceeded", "history limit reached (no continue-as-new, §14)");
        const reservation = reservationOf(t);
        if (reservation > budget.ceilingMicroUsd - budget.settledMicroUsd - budget.outstandingMicroUsd) {
          if (budget.outstandingMicroUsd > 0) return; // wait for a reservation to settle, keep start order
          return stop("budget_exceeded", `${inst.id} needs ${reservation} µUSD, over the remaining run budget`);
        }
        const childInput: TaskRunInput = {
          contractVersion: "1.0", runId, definitionRef: input.definition, runConfigRef: input.runConfig, taskId: t.id, taskInstanceId: inst.id,
          ...(inst.itemKey !== undefined ? { itemKey: inst.itemKey } : {}), reworkRound: inst.round ?? 0, reservationMicroUsd: reservation, inputs: bind(t, inst),
          workspaceShas: admitted.workspaceShas,
        };
        // ponytail: over 4 KB fails closed; a tb.payload/v1 indirection for large fan-ins is not built.
        if (JSON.stringify(childInput).length > MAX_PAYLOAD) { setFailed(inst, "limit_exceeded"); continue; }
        inst.state = "running";
        running++;
        started++;
        budget.outstandingMicroUsd += reservation;
        void runChild(inst, childInput, reservation);
      }
    }
  };

  const finished = () => running === 0 && expanding.size === 0 && def.tasks.every((t: any) => insts.get(t.id)?.every((i) => DONE.includes(i.state)));

  try {
    for (;;) {
      schedule();
      if (finished()) break;
      if (stopping && running === 0 && expanding.size === 0) break;
      await condition(() => dirty);
      dirty = false;
    }
  } catch (e) {
    if (!isCancellation(e)) throw e;
    runState = "cancelling";
    emit("run_cancelling", { reason: "cancel" });
    await CancellationScope.nonCancellable(() => condition(() => running === 0 && expanding.size === 0));
    for (const i of all()) if (!DONE.includes(i.state)) i.state = "cancelled";
    runState = "cancelled";
    emit("run_cancelled", closing());
    throw e;
  }
  // Stopped early: nothing new starts; what never ran is cancelled.
  for (const t of def.tasks) if (!insts.has(t.id)) insts.set(t.id, [{ id: t.id, taskId: t.id, state: "cancelled" }]);
  for (const i of all()) if (!DONE.includes(i.state)) i.state = "cancelled";
  if (failure) {
    runState = "failed";
    emit("run_failed", { failureClass: failure.class, ...closing() });
    throw failRun(failure.class, failure.message);
  }
  runState = "succeeded";
  emit("run_succeeded", closing());
  return { runId, status: "succeeded", tasks: Object.fromEntries(all().map((i) => [i.id, i.state])), leftovers };
}

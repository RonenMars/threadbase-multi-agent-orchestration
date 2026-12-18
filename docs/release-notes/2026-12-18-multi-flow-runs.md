# Multi-flow runs — sessions that follow a flow of steps

**Shipped:** 2026-12-18
**PR:** [#43 — feat(flows): run sessions through flows defined in files](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/43)
**Squash commit on main:** pending merge

## What shipped

A multi-agent session can now follow a flow: a list of agent, check and decision steps kept as one YAML file in `flows/`.
The session names the flow when it starts (or carries a definition a person built), and each message then runs as a `flowRunWorkflow` child that moves through the steps, sends work back when a check rejects it, and asks a person on a card at each decision.
Two flows ship: `default`, which is today's weaver → burler → sign-off as a flow, and `build-feature`, which writes a spec for the person to approve before it designs, builds, reviews and verifies the work.
Sessions that name no flow run the old pipeline unchanged.
The wire types come from `@threadbase-sh/agent-types` 1.3.0: 1.2.0 added the definition types, the validator and the `flow`, `step` and `ending` event fields, and 1.3.0 adds the `rerun` field on the `userInput` signal, caps on a flow's name, version and label languages, and the recorded run.

## Why it matters

Until now every message went through the same three phases, and changing them meant changing workflow code.
A flow is data, so a new way of working is a new file, read at the next session start with no deploy.

The person also gets control over a run they could not steer before.
They can stop a run at any step without losing what it did, and the next message, or a `rerun` request (which the app's rerun button will send), either starts over or continues from the step the run ended at, with the earlier steps' outputs carried forward.
When a check keeps rejecting, they decide what happens next instead of the worker overruling the check.

Every event now says which flow and step it belongs to and which attempt it is, so the streamer and the app can draw the run as a list of steps rather than a single stage label.

## Architecture

- **`flowRunWorkflow`** (`src/threadbase/flow-run.ts`, id `turn-<turnId>`) — runs one message through a flow's steps. It answers `runState` and `attemptOutput(step, attempt)` while it runs and after it closes, and handles its own stop so it always ends through its own code.
- **`runFlow`** (`src/engine/flow.ts`) — the product-agnostic send-back loop beside the existing phase engine. A check that has used its send-backs asks "What now?": Try again, Continue anyway, Retry on a stronger model, or Stop.
- **`orchestratorWorkflow`** — gains optional `flow` and `definition` start fields, resolves the flow once and carries it through continue-as-new, routes `stop` (`{ turnId }`) to the running run or drops a queued message, and answers `latestRun`.
- **`catalogueWorkflow`** (`src/threadbase/catalogue.ts`) — returns the flows and roles this worker can run, so the streamer can prove a flow-aware worker is listening.
- **`resolveFlow`, `flowCatalogue`** — local activities that read `flows/` and `roles.yaml` and validate each flow.
- **Client methods** (`src/client.ts`) — `stopRun`, `getLatestRun`, `getRunState` and `getAttemptOutput`, for the streamer to call.
- **Wire contract** — events carry `flow`, `step` (id, label, kind, position, attempt, role) and, on the last event, `ending` (`finished`, `stopped`, `failed`). `stage` keeps the five values an older app knows. The `userInput` signal takes an optional `rerun: { choice: 'start' | 'continue', runId }`.

## User-visible behavior

- A flow session's run shows one stage per step: `processing` for an agent step (`rework` from its second attempt), `review` for a check, `sign-off` for a decision, and `done`.
- A decision card with no `onTimeout` stops the run after its timeout, 24 hours by default; `build-feature`'s spec card never approves the spec on the person's behalf.
  An `onTimeout` that tries again does so once a run, so an unanswered card cannot loop; the next timeout of that card stops the run.
- A message after a stopped or failed run first asks "Start from the beginning" or "Continue from <step>"; continuing gives the new message as notes to the first agent step that runs from the resume point, after any notes from a check.
- A stopped run ends with `ending: "stopped"` and a final message saying where it stopped; no step's output is sent as the message's answer, and the steps that ran stay readable in the run's step list.
- A step that still fails after its retries ends the run with `terminal_failure` and `ending: "failed"`, names the step, and keeps the earlier steps' outputs.

## Operator-facing details

- **Deploy order:** release agent-types 1.3.0 first (done), then this worker **on every host**, then the streamer, then the app.
  The streamer sends `flow: "default"` to any worker, and any other flow only after a catalogue read has succeeded, so a streamer that lands first does not strand runs.
- **Rollback:** roll the worker back only after ending every open multi-agent session (see "Ending orphaned sessions" in the README).
  An older worker cannot replay a flow run, so a session left open across a rollback fails its workflow task.
- **Retention:** a closed run's step list is readable only for the Temporal namespace's retention period, which this repo does not set. Thirty days is recommended:

  ```bash
  temporal operator namespace update --namespace default --retention 720h
  ```

- **Replay rule:** from this release on, runs of the released code may still be open on a worker when a new one deploys.
  A change to `src/engine/flow.ts`, `src/threadbase/flow-run.ts` or the session workflow that changes which commands a workflow issues goes behind `patched()` or a new optional input field.
- **Optional env:** `FLOWS_DIR` (default `flows/` at the repo root) points at another set of flows. Flow files and `roles.yaml` are read again at each session start and catalogue read.
- **Roles:** `roles.yaml` gains `spec-writer` (an `agent-sdk` role whose session stops at $1) and two optional fields per role, `description` and `mayAsk`.
- **Stop on a session without a flow** only drops a queued message; the turn already running goes on.
- **Ending a session:** terminating a session also terminates its open run, which then answers no query. Send the run `stop` first to keep its step list.

## Tests

- **Unit and workflow tests** — the send-back loop, the flow run, stop and endings, run state, continue from a step, continue-as-new with a flow, the catalogue, and the flow files against `roles.yaml`.
- **Parity** — `default` run through the flow loop emits the old pipeline's events in the same order, apart from the new fields. The one difference: after "Request changes" the reviewer checks the new answer before the sign-off card reopens.
- **Replay** — three new Temporal histories (`test/fixtures/flow-*.json`: a run with a send-back and an answered decision, a stopped run, and a session carrying a flow) replay beside the eight recorded from the old pipeline.
- **Recorded run** — `scripts/record-run.ts` records a `build-feature` run (review and verify each send the work back once, the spec card is approved) that agent-types 1.3.0 publishes as `fixtures/build-feature-run.json`; `test/record-run.test.ts` checks every event against the published type and that a second recording differs only in ids and times.
- **Integration tests** — unchanged: the installed streamer (1.151.0) drops the flow fields, so `test/integration/` covers sessions without a flow.

## Breaking changes

**None.**
Every new start field and signal field is optional, and a session without a flow issues the same commands as before.

## Deferred

See [`docs/ROADMAP.md`](../ROADMAP.md) for sequencing.

- **Agent questions** — `mayAsk` is listed in the catalogue, but no step asks a person anything mid-step yet (plan unit U24).
- **A `tests` step** — no shipped role can run tests; `build-feature` checks the work by reading it.

## Related work in tb-streamer

The streamer side (start with a flow, catalogue route, progress relay, stop, run-state read, rerun) is planned as units U11–U17 and is not yet released.

# Roadmap

New work starts as a GitHub issue; status, priority and roadmap live on the [ThreadWave board](https://github.com/users/RonenMars/projects/2).
This doc holds design and reasoning, not status.

What has shipped, what is next, and what is deferred with the signal that would bring it back.
Each milestone keeps the wire contract the streamer relies on: `orchestratorWorkflow`, `session-<id>`, the `agent-tasks` queue, the `userInput` signal, the `stage` query, and the existing event types and stages.

## Shipped

- **Milestone B (2026-06-04):** the multi-agent worker, with the session orchestrator, a worker → reviewer → sign-off turn and signed progress webhooks ([#1](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/1), notes in [`release-notes/2026-06-04-milestone-b.md`](release-notes/2026-06-04-milestone-b.md)).
- **M0 (2026-11-25):** progress delivery to the streamer works again ([#13](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/13)).
  The streamer now comes from npm as `@threadbase-sh/streamer`, so the integration scenarios run in CI without a sibling checkout.
  The streamer cancels `session-<id>` when a multi-agent session is stopped or killed.
  `@threadbase-sh/agent-types` also comes from npm, replacing the submodule ([#21](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/21)).
  The README documents the one-off command that ends orphaned `session-*` workflows.
- **M1 (2026-11-25):** turns run on a product-agnostic engine in `src/engine/`, through the new `pipelineWorkflow` child ([#14](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/14), notes in [`release-notes/2026-11-25-engine-extract.md`](release-notes/2026-11-25-engine-extract.md)).
- **M2 (2026-11-25):** the orchestrator continues as new between turns, so a long session keeps a bounded history ([#16](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/16), notes in [`release-notes/2026-11-25-continue-as-new.md`](release-notes/2026-11-25-continue-as-new.md)).
- **M3 (2026-11-26):** the runtime seam, with a text runtime and a Claude Agent SDK runtime, a secret guard, roles as data in `roles.yaml` and the additive `projectPath` start argument ([#17](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/17), notes in [`release-notes/2026-11-25-runtime-seam.md`](release-notes/2026-11-25-runtime-seam.md)).
- **M4 (2026-11-26):** durable human gates on the phone.
  Sign-off is a real gate: Approve, Request changes or Stop ([#18](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/18), notes in [`release-notes/2026-11-26-human-gates.md`](release-notes/2026-11-26-human-gates.md)).
- **M5 (2026-11-28):** reaching the rework cap opens a gate (accept anyway, retry on a stronger model, or stop) instead of overruling the reviewer ([#20](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/20), notes in [`release-notes/2026-11-28-rework-gate.md`](release-notes/2026-11-28-rework-gate.md)).
  The per-turn spend cap that was planned with it is deferred, below.
- **M6 (2026-11-28):** CI hardening ([#24](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/24), notes in [`release-notes/2026-11-28-hardened-ci.md`](release-notes/2026-11-28-hardened-ci.md)).
  A diff-driven skip gate with a paths file replaces the `[skip-ci]` text tag.
  gitleaks runs over the change's commits, next to `npm audit --omit=dev`.
  Actions are pinned by SHA, with `permissions: contents: read` and concurrency groups.

- **Multi-flow runs (2026-12-18):** a session can follow a flow, a list of agent, check and decision steps kept as one file in `flows/`, with send-backs, a stop, and a rerun that starts over or continues from the step a run ended at ([#43](https://github.com/RonenMars/threadbase-multi-agent-orchestration/pull/43), notes in [`release-notes/2026-12-18-multi-flow-runs.md`](release-notes/2026-12-18-multi-flow-runs.md)).
  Sessions that name no flow run the pipeline as before.
  Events carry the flow, the step and the run's ending, from `@threadbase-sh/agent-types` 1.2.0.

## Next

The next step is a real run of a multi-agent session from the mobile app, to prove the shipped milestones together.
What it finds becomes the next milestone.

## Deferred

- **Per-turn spend cap.** A cap over the runtimes' reported cost that ends the turn with `terminal_failure` and a reason. Dropped from M5 for now (2026-11-28). It needs pricing for the text runtime, which reports no cost.
  Tracked in [#19](https://github.com/RonenMars/threadbase-multi-agent-orchestration/issues/19).
- **LLM-as-orchestrator.** The pipeline is a fixed list of phases. An LLM that picks the next phase comes once the static pipeline is proven in real traffic.
  Tracked in [#30](https://github.com/RonenMars/threadbase-multi-agent-orchestration/issues/30).
- **Workflow state promotion.** The workflow keeps no conversation history; it rides in each `userInput` payload, composed by the streamer. Once cross-turn reasoning needs it, hold a compact summary plus a recent-turn buffer in the workflow.
  Build it as progressive disclosure: a role gets the summary by default and fetches older detail only when it asks.
  Tracked in [#29](https://github.com/RonenMars/threadbase-multi-agent-orchestration/issues/29).
- **Review memory (lessons and precedents).** Once gates produce decisions worth reusing.
  Same shape: surface a short index of lessons, and load a full precedent only when a role asks for it.
  Agent SDK sessions load no settings or skills from disk (`settingSources: []`), so this goes through an activity, not skills.
  Tracked in [#33](https://github.com/RonenMars/threadbase-multi-agent-orchestration/issues/33).
- **Batches.** If the phone gets a batch UI.
  Tracked in [#34](https://github.com/RonenMars/threadbase-multi-agent-orchestration/issues/34).
- **Postgres-backed progress event dedupe.** The streamer dedupes progress events in memory per session. Move to a Postgres unique-index table when duplicate UI blocks during restarts stop being acceptable, when the streamer needs more than one replica per session, or when live delivery needs an audit trail. Design: [`plans/postgres-dedupe.md`](plans/postgres-dedupe.md).
  Tracked in [threadbase-streamer#1404](https://github.com/RonenMars/threadbase-streamer/issues/1404).
- **Structured error codes on the streamer's PTY endpoints.** Multi-agent endpoints return `{error, code}`; the older PTY endpoints return only `{error}`. Retrofit them when the mobile app needs to tell PTY errors apart, a second consumer wants typed errors, or the untyped shape causes a real bug. Design: [`plans/structured-error-codes-retrofit.md`](plans/structured-error-codes-retrofit.md).
  Tracked in [threadbase-streamer#1405](https://github.com/RonenMars/threadbase-streamer/issues/1405).

- **Agent questions.** Flow agents with `mayAsk` can now ask mid-step. Streamer and mobile support for typed answers is still pending.
  That is U24 of the multi-flow runs plan, after the streamer and the app can show a run.
- **A `tests` step.** No shipped role can run tests, so `build-feature` checks the work by reading it.
  The recording rules for a Playwright `tests` step are listed in the multi-flow runs plan, under deferred work.

## Known gap

The mobile app cannot yet open a multi-agent session or show its answer.
The streamer side shipped in [threadbase-streamer#1337](https://github.com/RonenMars/threadbase-streamer/issues/1337).
Tracked in [threadbase-mobile#1629](https://github.com/RonenMars/threadbase-mobile/issues/1629).

## The wire types

`@threadbase-sh/agent-types` lives in [threadbase-agent-types](https://github.com/RonenMars/threadbase-agent-types) and is published on npm.
This repo installs it from npm, and Dependabot proposes version bumps.

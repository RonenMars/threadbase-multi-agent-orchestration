# threadbase-orchestration

The Temporal worker behind Threadbase's multi-agent mode.
Each streamer session runs one long-lived workflow, and each message the phone sends runs a turn through a pipeline of agents (weaver → burler → sign-off), with every step retried by Temporal and the whole session surviving crashes.

```
phone ──▶ tb-streamer ──start / signal──▶ Temporal ──▶ this worker (agent activities → Claude)
            ▲                                              │
            └──────── signed progress webhook ─────────────┘
```

## How a session runs

- **tb-streamer starts the session.** With `MULTI_AGENT_FLOW=true`, it starts `orchestratorWorkflow(sessionId, { projectPath, flow })` with id `session-<sessionId>` on the `agent-tasks` queue.
  The second argument is optional; a streamer that sends `[sessionId]` alone gets text agents only.
  `flow` names a flow file, and `definition` carries a flow the person built in place of a name; with neither, the session runs the pipeline below, unchanged.
  A session with a flow works as described under [Sessions with a flow](#sessions-with-a-flow).
- **Each message is a `userInput` signal.** The orchestrator queues signals and runs them one at a time as child `pipelineWorkflow`s.
- **A turn moves through stages:** `processing` (weaver drafts), `review` (burler scores), `rework` (weaver revises, up to 2 times), `sign-off`, `done`.
- **Two gates ask a human,** as cards the phone answers through the `gateAnswer` signal.
  If the burler still rejects after 2 reworks, the rework-cap gate offers Accept anyway (releases the answer with no sign-off), Retry on a stronger model, or Stop, and stops after 12 hours unanswered.
  Sign-off offers Approve, Request changes or Stop, and approves after 12 hours unanswered.
- **Progress goes back by webhook.** Every stage change and agent answer is POSTed to `PROGRESS_WEBHOOK_URL/<sessionId>/progress`, signed as described below.
- **Every turn ends** with an `agent_output` at `done` or a `terminal_failure`, which releases the streamer's turn lock.
- **Queries:** `stage` returns the current stage, `queueDepth` the number of waiting inputs.

### Sessions with a flow

- **A flow is a file.** Each file in `flows/` (or `FLOWS_DIR`) is one flow, `<name>.yaml`; `default` and `build-feature` ship.
  The header of [`flows/default.yaml`](flows/default.yaml) lists every field.
  A file is checked against `roles.yaml` when it is read; one that fails is left out of the catalogue, and each message of a session that names it ends in a `terminal_failure` carrying the faults.
- **The session reads its flow once,** at start, and keeps it through continue-as-new, so an edit to the file applies to new sessions only.
- **Each message runs a child `flowRunWorkflow`** with id `turn-<turnId>`.
  It runs the steps in order: an agent step runs its role, a check approves the work or sends it back to an earlier agent step, and a decision asks a person through a card.
  After a send-back the run moves forward again through every step after the one it returned to.
- **A check that has used its send-backs** asks "What now?": Try again, Continue anyway, Retry on a stronger model, or Stop.
  A decision card with no `onTimeout` stops the run after its timeout, 24 hours by default.
  An `onTimeout` that tries again does so once a run; the next timeout of that card stops the run.
- **Agent questions** are opt-in with `mayAsk: true` on an `agent-sdk` role in a project directory.
  Use one worker host with the same home and working directory so the SDK can resume the asking session.
  A suggested answer or typed reply resumes the same attempt. Later steps and retries receive the question and answer.
  Stop or 24 hours without an answer ends the run. Checks always return verdicts.
- **Events name their flow and step.** Each event carries `flow`, `step` (id, label, kind, position, attempt, role), and the last one `ending`: `finished`, `stopped` or `failed`.
  `stage` keeps the values an older app knows: an agent step is `processing`, then `rework`; a check is `review`; a decision is `sign-off`.
- **`stop` on the session** (`{ turnId }`) stops that run, or drops the message if no run has taken it yet.
  A stopped run ends through its own code, so its state stays readable.
  On a session without a flow, `stop` only drops a queued message; the turn already running goes on.
- **A message after a stopped or failed run** first asks whether to start from the beginning or continue from the step it ended at; continuing passes the earlier steps' outputs on and gives the message to the first agent step as notes.
  A rerun button sends `rerun: { choice, runId }` with no new message and gets no card.
- **Queries:** `runState` on `turn-<turnId>` returns the steps, attempts, open card and ending; `attemptOutput(step, attempt)` one attempt's output; `latestRun` on the session the latest run's id and ending.
  A closed run answers them for as long as the namespace keeps closed workflows (see [Retention](#retention)), and only while a worker runs.
- **`catalogueWorkflow`** returns the flows this worker can run and the roles their steps may name.
  The streamer runs it with a time limit to learn whether a worker that knows flows is listening.

The wire types (`ProgressEvent`, `UserInputSignal`, stages) come from `@threadbase-sh/agent-types`, published to npm from the [agent-types](https://github.com/RonenMars/threadbase-agent-types) repo.
Dependabot proposes version bumps.

## Webhook signing

Each POST carries:

- `X-Timestamp`: unix seconds; the streamer accepts 300 seconds of clock skew.
- `X-Progress-Signature`: hex HMAC-SHA256 of `"<timestamp>.<raw body>"` keyed by `PROGRESS_HMAC_SECRET`.
- `X-Progress-Event-Id`: the event's id, which the streamer uses to drop duplicates.

A retry is signed again with a fresh timestamp.
A 4xx response is final; 5xx and network errors are retried with backoff.
The full scheme is in [`signed-http-webhook-guide.md`](signed-http-webhook-guide.md).

## Roles

`roles.yaml` defines each role a pipeline or a flow step names (`weaver`, `burler`, `spec-writer`): its runtime, model, prompt file and, for agent sessions, tools and limits.
The file's header lists every field, including the `description` the catalogue shows where a person picks a flow.
It is read on each turn, so an edit applies to the next one.
`spec-writer` writes the spec in `build-feature`; it is an `agent-sdk` role whose session stops at $1.
The weaver's `escalationModel` and `escalationEffort` set what "Retry on a stronger model" runs on (Claude Opus 5.5 at `xhigh` as shipped); without a model the option is not offered.

- **`text`** (the default for both roles) makes one model call with no tools.
- **`agent-sdk`** runs a Claude Agent SDK session in the session's project directory.
  It loads no settings, hooks or MCP config from disk, gets only the tools its role lists (read-only `Read`, `Grep`, `Glob` by default), refuses anything else, and may start subagents one level deep.
  Its activity times out after 30 minutes instead of 5, heartbeats every 20 seconds, and stops on its role's `maxBudgetUsd` or `maxTurns` without a retry.
- **Without a project path**, an `agent-sdk` role runs as `text`, and the turn shows a note saying so.
- **Secrets stay out of agent sessions.**
  A hook refuses reads and writes of `.env*` (other than `.env.example`), key and credential files, `~/.ssh`, `~/.aws` and the other credential folders, the streamer's config folder (`THREADBASE_CONFIG_DIR`, or `~/.threadbase`), and `/proc` and `/sys`, which expose other processes' environments.
  It also refuses searches rooted at or above the home folder.
  Grep output has secret files' lines removed.
  The session gets only the environment variables it needs (`PATH`, `HOME`, locale, `ANTHROPIC_*`, `CLAUDE_CODE_*`), and secret values are masked in its logs.
  The `Bash` check matches the command text, so it is a tripwire rather than a boundary: give a role `Bash` only if it needs it.

## Layout

| Path | Role |
|---|---|
| `src/engine/` | The product-agnostic phase loop: agent, review with rework, gate |
| `src/threadbase/orchestrator.ts` | The session workflow: signal queue, one turn at a time |
| `src/engine/flow.ts` | The flow loop: agent, check and decision steps with send-backs |
| `src/threadbase/pipeline.ts` | One turn: the weaver → burler → rework → sign-off spec, run by the engine |
| `src/threadbase/flow-run.ts` | One message of a session with a flow: `flowRunWorkflow`, its stop, cards and queries |
| `src/threadbase/flow.ts` | A flow definition's steps, progress events and agent context |
| `src/threadbase/catalogue.ts` | `catalogueWorkflow`: the flows and roles this worker can run |
| `flows/`, `src/flows.ts` | The flows, and their loader |
| `src/threadbase/stages.ts` | Maps engine events onto the agent-types stages |
| `src/threadbase/signals.ts` | `userInput` signal, `stage` and `queueDepth` queries |
| `src/threadbase/progress.ts` | The signed progress webhook |
| `src/workflows/index.ts` | The worker's workflow bundle entry |
| `src/workflows/turn.ts` | The previous turn workflow, frozen so turns started before the switch can finish |
| `src/activities/agents.ts` | The agent activities: run each role on its runtime |
| `roles.yaml`, `src/roles.ts` | The roles, and their loader |
| `src/runtimes/` | The runtime seam: `text`, `agent-sdk`, the heartbeat wrapper and the secret guard |
| `src/client.ts` | Start, signal, query and end sessions (used by the smoke scripts) |
| `src/worker.ts` | The worker process |
| `src/scripts/` | Smoke scripts and a mock webhook receiver |
| `scripts/record-history.ts` | Records the Temporal histories in `test/fixtures/` that the replay test runs |
| `scripts/record-run.ts` | Records a `build-feature` run's events for agent-types' `fixtures/build-feature-run.json` |
| `test/integration/` | Worker and the real streamer progress route in one process |

## Run it

```bash
npm install
cp .env.example .env              # set ANTHROPIC_API_KEY
npm run temporal:up               # Temporal on :7233, UI on http://localhost:8080
npm run worker                    # leave running
```

Then either:

- **Against the streamer:** run tb-streamer with `MULTI_AGENT_FLOW=true` and the same `PROGRESS_HMAC_SECRET`, and point `PROGRESS_WEBHOOK_URL` at its `/internal/sessions`.
- **Without the streamer:** `npm run smoke:receiver` in one terminal and `npm run smoke:session` in another.

`npm run temporal:reset` wipes Temporal's database.

## Configuration

| Variable | Default |
|---|---|
| `TEMPORAL_ADDRESS` | `localhost:7233` |
| `TEMPORAL_NAMESPACE` | `default` |
| `TEMPORAL_TASK_QUEUE` | `agent-tasks` |
| `ANTHROPIC_API_KEY` | required |
| `AGENT_MODEL` | `claude-opus-4-7`; a role's `model` wins |
| `ROLES_FILE` | `roles.yaml` at the repo root |
| `FLOWS_DIR` | `flows/` at the repo root |
| `PROGRESS_WEBHOOK_URL` | `http://localhost:3456/internal/sessions` |
| `PROGRESS_HMAC_SECRET` | `dev-secret-change-me`; must match the streamer's |
| `PROGRESS_WEBHOOK_ATTEMPTS` | `3` |
| `PROGRESS_WEBHOOK_FIRST_DELAY_MS` | `200` |
| `PROGRESS_WEBHOOK_BACKOFF` | `4` |
| `PROGRESS_WEBHOOK_TIMEOUT_MS` | `2000` |

## Checks

```bash
npm run typecheck && npm test     # unit and integration tests; no Temporal server or API key needed
```

CI skips typecheck and tests when every changed file is listed in [`.github/ci-skip-paths`](.github/ci-skip-paths).
The Scan job always runs: gitleaks over the change's commits, then `npm audit --omit=dev`.

## Key rules

- **Workflow code is deterministic:** no network, clock or randomness in `src/engine/`, `src/workflows/` or the `src/threadbase/` workflow files; side effects go in activities, which Temporal records and replays.
- **Event ids come from `workflow.uuid4()`,** so a replayed workflow sends the same ids and the streamer drops the duplicates.
- **Scale by running more workers** on the `agent-tasks` queue.

## Known limits

- Retries from the rework-cap gate have no spend cap; each one needs a human answer.
- Both shipped roles run as `text`; switching one to `agent-sdk` is a `roles.yaml` edit.
- The text runtime reports no cost yet.

## Retention

A closed run's state is readable only for the namespace's retention period, which this repo does not set.
Thirty days is recommended:

```bash
temporal operator namespace update --namespace default --retention 720h
```

## Ending orphaned sessions

The streamer ends a session's workflow when the session is stopped or killed.
Workflows left running by an older streamer stay open until you end them.
Terminating a session also terminates the run it has open, and a terminated run answers no query, so its step list is lost.
To keep it, send the run `stop` first:

```bash
temporal workflow signal --workflow-id session-<sessionId> --name stop --input '{"turnId":"<turnId>"}'
```

To end one session:

```bash
temporal workflow terminate --workflow-id session-<sessionId> --reason "orphaned session"
```

To end every running session workflow at once, **including live sessions**:

```bash
temporal workflow terminate --query 'WorkflowType="orchestratorWorkflow" AND ExecutionStatus="Running"' --reason "orphaned session"
```

Without a local `temporal` CLI, prefix either command with `docker exec temporal` to use the one in the server container.

## Relationship to Claude Code dynamic workflows

[Claude Code dynamic workflows](https://claude.com/blog/introducing-dynamic-workflows-in-claude-code) and this service solve different problems. Dynamic workflows are an *interactive*, session-scoped fan-out tool for ad-hoc analysis; this service is a *durable* production pipeline driven by the Threadbase backend.

| Dimension | Claude Code dynamic workflows | threadbase-orchestration |
|---|---|---|
| **Trigger** | Developer in a Claude Code session | A message from the phone, via tb-streamer |
| **Durability** | Session-scoped; dies with the session | Event-sourced; survives crashes and restarts |
| **Retries** | Internal verification loops | Per-activity `retryPolicy` enforced by Temporal |
| **Scale model** | One session, many subagents | Many workers on the `agent-tasks` queue |
| **Cost** | Substantially more tokens than a normal session | One LLM call per agent stage per task |
| **Best for** | One-off codebase audits, migrations, deep review | Reliably processing every inbound message |

Dynamic workflows can't replace this pipeline (no durability, no per-step retries, no caller-facing workflow ID). This pipeline can't replace dynamic workflows (over-engineered for ad-hoc analysis). They compose well: use dynamic workflows *on this repo* for migrations and audits.

Full comparison and use-case guidance: [docs/comparisons/claude-code-dynamic-workflows.md](docs/comparisons/claude-code-dynamic-workflows.md).

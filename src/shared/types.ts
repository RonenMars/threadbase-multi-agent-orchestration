// Shared domain types passed between the backend, workflows, and activities.
// Everything here must be plain, JSON-serializable data — Temporal serializes
// workflow inputs/outputs and activity args across process boundaries.

export interface Task {
  id: string;
  sessionId: string; // ties back to a Threadbase session / WebSocket channel
  prompt: string;
  context?: string;
}

export interface Draft {
  taskId: string;
  content: string;
  /** Shown to the user before the output, e.g. why a role ran without tools. */
  note?: string;
}

export interface Review {
  taskId: string;
  approved: boolean;
  notes: string;
  note?: string;
}

/** Which role an agent activity runs, and the directory an agent-sdk role works in. */
export interface AgentCall {
  role: string;
  cwd?: string;
  /** Run the role on its escalation model and effort. */
  escalate?: boolean;
}

export interface Result {
  taskId: string;
  content: string;
  review: Review;
  reworkAttempts: number;
}

import type { ConversationTurn, FlowDefinition, FlowLabel, FlowRef, RunEnding, StepKind, UserInputSignal } from '@threadbase-sh/agent-types';

/** The `userInput` signal. A rerun button sends `rerun` with the turn id of the run it refers to, and no new message. */
export interface RunInput extends UserInputSignal {
  rerun?: { choice: 'start' | 'continue'; runId: string };
}

/**
 * Per-turn child workflow input. The orchestrator passes this when starting a
 * `turnWorkflow`. It is built by stitching the user's prompt onto a snapshot
 * of conversation history that tb-streamer composed.
 */
export interface TurnInput {
  sessionId: string;
  turnId: string;
  prompt: string;
  conversationHistory: ConversationTurn[];
  /** The session's project directory, for agent-sdk roles. */
  projectPath?: string;
}

/** One message of a session bound to a flow. */
export interface FlowRunInput extends TurnInput {
  definition: FlowDefinition;
  /** How many of the oldest history turns the session left out to fit the size budget. */
  leftOut?: number;
  /** A stopped or failed run this one may continue. The run first asks where to start, unless `chosen`. */
  last?: Required<Pick<LatestRun, 'prompt' | 'at' | 'outputs'>>;
  /** A rerun button already chose to continue `last`: no card, and no notes. */
  chosen?: true;
}

/** One run of one step. Cards are keyed by run, step id and attempt number. */
export interface AttemptRecord {
  step: string;
  /** 1 on the step's first run. */
  attempt: number;
  status: 'running' | 'done' | 'stopped' | 'failed';
  /** The step that sent this one back, when it runs again. */
  sentBackBy?: string;
  notes?: string;
  /** A checking step's verdict. */
  approved?: boolean;
}

/** What the `runState` query on `turn-<turnId>` returns. When it and the live events disagree, it wins. */
export interface RunState {
  flow: FlowRef;
  steps: Array<{ id: string; label?: FlowLabel; kind: StepKind; role?: string }>;
  attempts: AttemptRecord[];
  /** The checks a person overruled with "continue". */
  overruled: string[];
  /** The card that waits for an answer. The where-to-start card names the step it offers and attempt 0. */
  card?: { step: string; attempt: number; gateId: string; question: string; options: string[] };
  ending?: RunEnding;
}

/** The session's latest run that ran a step. The `latestRun` query answers its `turnId` and `ending`. */
export interface LatestRun {
  turnId: string;
  ending: RunEnding;
  /** The message the run worked on. */
  prompt: string;
  /** When the run stopped or failed past its first step: the step it ended at. */
  at?: string;
  /** With `at`: the latest output of each agent step before it. */
  outputs?: Record<string, string>;
}

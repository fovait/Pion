import type { RunEvent } from "../agent/events.ts";
import type {
  RunDiagnostic,
} from "../agent/loop.ts";

/** A redacted summary of the loop outcome retained when session persistence fails. */
export interface CompletedOutcomeSummary {
  readonly status: "completed";
  readonly runId: string;
  readonly turns: number;
}

export interface FailedOutcomeSummary {
  readonly status: "failed";
  readonly runId: string;
  readonly turns: number;
  readonly error: RunDiagnostic;
}

export interface AbortedOutcomeSummary {
  readonly status: "aborted";
  readonly runId: string;
  readonly turns: number;
  readonly reason?: string;
}

export type OriginalOutcomeSummary =
  | CompletedOutcomeSummary
  | FailedOutcomeSummary
  | AbortedOutcomeSummary;

/** The only diagnostic category a Coordinator can add at the session boundary. */
export interface SessionFailureDiagnostic {
  readonly code: "session_error";
  readonly message: string;
}

export interface RunCompletedEvent {
  readonly type: "run_completed";
  readonly runId: string;
  readonly turns: number;
}

export interface RunFailedEvent {
  readonly type: "run_failed";
  readonly runId: string;
  readonly turns: number;
  readonly error: RunDiagnostic | SessionFailureDiagnostic;
  /** Present when any completed, failed, or aborted outcome is replaced by append failure. */
  readonly originalOutcome?: OriginalOutcomeSummary;
}

export interface RunAbortedEvent {
  readonly type: "run_aborted";
  readonly runId: string;
  readonly turns: number;
  readonly reason?: string;
}

/** Application lifecycle events; the Agent Loop contributes only the non-terminal member. */
export type ApplicationTerminalEvent = RunCompletedEvent | RunFailedEvent | RunAbortedEvent;
export type ApplicationRunEvent = RunEvent | ApplicationTerminalEvent;
export type ApplicationEventType = ApplicationRunEvent["type"];
export type ApplicationRunEventListener = (event: ApplicationRunEvent) => void;

export function isApplicationTerminalEvent(
  value: ApplicationRunEvent,
): value is ApplicationTerminalEvent {
  return value.type === "run_completed"
    || value.type === "run_failed"
    || value.type === "run_aborted";
}

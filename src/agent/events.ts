import type {
  AssistantMessage,
  ToolCall,
  ToolResult,
} from "./messages.ts";
import type { ToolConfirmationRequest, ToolStartedRequest } from "../tools/registry.ts";

/**
 * Events emitted by the Agent Loop are observations, not application
 * lifecycle notifications.  In particular, the loop deliberately does not
 * emit `run_completed`, `run_failed`, or `run_aborted`; those belong to the
 * Application Coordinator introduced by a later milestone.
 */
export interface RunStartedEvent {
  readonly type: "run_started";
  readonly runId: string;
}

export interface AssistantDeltaEvent {
  readonly type: "assistant_delta";
  readonly runId: string;
  readonly turn: number;
  readonly text: string;
}

export interface AssistantMessageFinalizedEvent {
  readonly type: "assistant_message_finalized";
  readonly runId: string;
  readonly turn: number;
  readonly message: AssistantMessage;
}

export interface ToolCallRequestedEvent {
  readonly type: "tool_call_requested";
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface ToolConfirmationRequiredEvent {
  readonly type: "tool_confirmation_required";
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly name: string;
  readonly target: string;
}

export interface ToolStartedEvent {
  readonly type: "tool_started";
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly name: string;
}

export interface ToolFinishedEvent {
  readonly type: "tool_finished";
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly name: string;
  readonly result: ToolResult;
}

export interface ToolDeniedEvent {
  readonly type: "tool_denied";
  readonly runId: string;
  readonly turn: number;
  readonly toolCallId: string;
  readonly name: string;
  readonly result: ToolResult;
}

/** The complete set of events an Agent Loop may emit. */
export type RunEvent =
  | RunStartedEvent
  | AssistantDeltaEvent
  | AssistantMessageFinalizedEvent
  | ToolCallRequestedEvent
  | ToolConfirmationRequiredEvent
  | ToolStartedEvent
  | ToolFinishedEvent
  | ToolDeniedEvent;

export type RunEventType = RunEvent["type"];

/** Kept as a value as well as a type so Coordinator code can guard its boundary. */
export const NON_TERMINAL_RUN_EVENT_TYPES = [
  "run_started",
  "assistant_delta",
  "assistant_message_finalized",
  "tool_call_requested",
  "tool_confirmation_required",
  "tool_started",
  "tool_finished",
  "tool_denied",
] as const satisfies readonly RunEventType[];

export type RunEventListener = (event: RunEvent) => void;

/**
 * Keep the two Registry hook payloads in one place for callers that bridge
 * the Registry to a RunEvent listener.  The loop itself expands these values
 * into the correlation-complete events above.
 */
export type RegistryConfirmationPayload = ToolConfirmationRequest;
export type RegistryStartedPayload = ToolStartedRequest;

/** A small runtime guard useful at application boundaries. */
export function isNonTerminalRunEvent(value: unknown): value is RunEvent {
  return typeof value === "object"
    && value !== null
    && "type" in value
    && NON_TERMINAL_RUN_EVENT_TYPES.includes(
      (value as { type?: unknown }).type as RunEventType,
    );
}

/**
 * The function is intentionally exhaustive: adding an application terminal
 * event to this union should require an explicit design change here.
 */
export function eventToolCall(event: RunEvent): ToolCall | undefined {
  if (event.type !== "tool_call_requested") {
    return undefined;
  }
  return {
    toolCallId: event.toolCallId,
    name: event.name,
    argumentsJson: event.argumentsJson,
  };
}

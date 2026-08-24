/**
 * Messages used by the agent runtime.
 *
 * These types deliberately do not contain provider-specific fields such as
 * `delta`, `choices`, or `reasoning_content`. An adapter translates between
 * this model and a provider wire format.
 */

export interface SystemMessage {
  readonly role: "system";
  readonly content: string;
}

export interface UserMessage {
  readonly role: "user";
  readonly content: string;
}

/**
 * A provider-independent request for one tool invocation.
 *
 * The arguments stay as JSON text until the Tool Registry parses and validates
 * them. This preserves the provider's streamed fragments without leaking
 * provider-specific fields into the rest of the agent.
 */
export interface ToolCall {
  readonly toolCallId: string;
  readonly name: string;
  readonly argumentsJson: string;
}

/** Fields shared by every bounded, serializable Tool Registry result. */
export interface ToolResultBase {
  readonly toolCallId: string;
  readonly name: string;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ToolSuccessResult extends ToolResultBase {
  readonly status: "success";
  readonly isError: false;
}

export interface ToolErrorResult extends ToolResultBase {
  readonly status: "error";
  readonly isError: true;
  readonly code: string;
}

export interface ToolDeniedResult extends ToolResultBase {
  readonly status: "denied";
  readonly isError: true;
  readonly code: "confirmation_denied";
}

export interface ToolAbortedResult extends ToolResultBase {
  readonly status: "aborted";
  readonly isError: true;
  readonly code: "aborted";
}

/** A discriminated, bounded, serializable Tool Registry result. */
export type ToolResult =
  | ToolSuccessResult
  | ToolErrorResult
  | ToolDeniedResult
  | ToolAbortedResult;

export type ToolResultStatus = ToolResult["status"];

export interface AssistantMessage {
  readonly role: "assistant";
  readonly content: string;
  readonly toolCalls?: readonly ToolCall[];
}

export interface ToolMessage {
  readonly role: "tool";
  readonly toolCallId: string;
  readonly name: string;
  readonly result: ToolResult;
}

export type AgentMessage = SystemMessage | UserMessage | AssistantMessage | ToolMessage;

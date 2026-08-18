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

export interface AssistantMessage {
  readonly role: "assistant";
  readonly content: string;
}

export type AgentMessage = SystemMessage | UserMessage | AssistantMessage;

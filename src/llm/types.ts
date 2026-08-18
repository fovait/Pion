import type { AgentMessage } from "../agent/messages.ts";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonSchema = { readonly [key: string]: JsonValue };

/** Provider-facing tool metadata. Execution functions belong to M2's registry. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly parameters: JsonSchema;
}

export interface LLMStreamRequest {
  readonly messages: readonly AgentMessage[];
  readonly tools: readonly ToolSpec[];
  readonly signal?: AbortSignal;
}

export interface LLMUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly promptCacheHitTokens?: number;
  readonly promptCacheMissTokens?: number;
}

export interface TextDeltaEvent {
  readonly type: "text_delta";
  readonly text: string;
}

export interface ToolCallDeltaEvent {
  readonly type: "tool_call_delta";
  readonly index: number;
  readonly idDelta?: string;
  readonly nameDelta?: string;
  readonly argumentsDelta?: string;
}

export interface UsageEvent {
  readonly type: "usage";
  readonly usage: LLMUsage;
}

export interface StreamDoneEvent {
  readonly type: "done";
  readonly finishReason: string | null;
  readonly toolCalls: readonly LLMToolCall[];
}

export interface LLMToolCall {
  readonly id: string;
  readonly name: string;
  /** Kept as text until M2 parses it as unknown and validates it. */
  readonly argumentsJson: string;
}

export type LLMEvent =
  | TextDeltaEvent
  | ToolCallDeltaEvent
  | UsageEvent
  | StreamDoneEvent;

export interface LLMPort {
  stream(request: LLMStreamRequest): AsyncIterable<LLMEvent>;
}

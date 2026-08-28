import type {
  AgentMessage,
  AssistantMessage,
  ToolCall,
  ToolMessage,
  ToolResult,
} from "../agent/messages.ts";
import {
  limitToolResultEnvelope,
  validateToolCallMetadata,
} from "../tools/registry.ts";
import type { SecretRedactor } from "../security/redaction.ts";
import {
  MAX_SESSION_RECORD_BYTES,
  SESSION_RECORD_TYPE,
  SESSION_RECORD_VERSION,
  SessionError,
  type SessionRecord,
} from "./types.ts";

const TOOL_RESULT_COMMON_KEYS = [
  "content",
  "isError",
  "name",
  "status",
  "toolCallId",
  "truncated",
] as const;

/** Validate and clone one internal message without accepting unknown fields. */
export function validateAgentMessage(value: unknown): AgentMessage {
  const object = record(value, "message");
  const role = object.role;
  if (typeof role !== "string") {
    fail("message role must be a supported string");
  }

  switch (role) {
    case "system":
      exactKeys(object, ["content", "role"], "system message");
      return {
        role,
        content: stringField(object.content, "system content"),
      };
    case "user":
      exactKeys(object, ["content", "role"], "user message");
      return {
        role,
        content: stringField(object.content, "user content"),
      };
    case "assistant":
      return validateAssistantMessage(object);
    case "tool":
      return validateToolMessage(object);
    default:
      fail("message role must be system, user, assistant, or tool");
  }
}

/** Validate one strict versioned JSONL record and return a canonical clone. */
export function validateSessionRecord(value: unknown): SessionRecord {
  const object = record(value, "session record");
  exactKeys(object, ["message", "type", "version"], "session record");
  if (object.version !== SESSION_RECORD_VERSION) {
    fail("unsupported session record version");
  }
  if (object.type !== SESSION_RECORD_TYPE) {
    fail("unsupported session record type");
  }
  return {
    version: SESSION_RECORD_VERSION,
    type: SESSION_RECORD_TYPE,
    message: validateAgentMessage(object.message),
  };
}

/**
 * Serialize one message record.  The returned value excludes the JSONL
 * newline so callers can build one append payload for an entire batch.
 */
export function serializeSessionRecord(message: unknown): string {
  const recordValue = validateSessionRecord({
    version: SESSION_RECORD_VERSION,
    type: SESSION_RECORD_TYPE,
    message,
  });
  let serialized: string;
  try {
    serialized = JSON.stringify(recordValue);
  } catch {
    fail("session record is not serializable");
  }
  if (Buffer.byteLength(serialized, "utf8") > MAX_SESSION_RECORD_BYTES) {
    fail(`session record exceeds ${MAX_SESSION_RECORD_BYTES} UTF-8 bytes`);
  }
  return serialized;
}

/** Parse one non-empty JSONL line and enforce the per-record byte limit. */
export function parseSessionRecordLine(line: string, lineNumber?: number): SessionRecord {
  if (typeof line !== "string" || line.length === 0) {
    fail(lineNumber === undefined ? "session contains an empty line" : `session line ${lineNumber} is empty`);
  }
  if (Buffer.byteLength(line, "utf8") > MAX_SESSION_RECORD_BYTES) {
    fail(lineNumber === undefined
      ? `session record exceeds ${MAX_SESSION_RECORD_BYTES} UTF-8 bytes`
      : `session line ${lineNumber} exceeds ${MAX_SESSION_RECORD_BYTES} UTF-8 bytes`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    fail(lineNumber === undefined ? "session line is not valid JSON" : `session line ${lineNumber} is not valid JSON`);
  }
  try {
    return validateSessionRecord(parsed);
  } catch (error: unknown) {
    if (error instanceof SessionError) {
      throw error;
    }
    fail(lineNumber === undefined ? "session line is invalid" : `session line ${lineNumber} is invalid`);
  }
}

/**
 * Apply the configured known-secret redactor to message data and validate the
 * resulting shape again.  Unknown sensitive values intentionally remain
 * possible; redaction is not an information-flow or sandbox guarantee.
 */
export function redactAgentMessage(value: unknown, redactor: SecretRedactor): AgentMessage {
  if (typeof redactor !== "function") {
    fail("session redactor must be an explicit function");
  }
  const message = validateAgentMessage(value);
  let redacted: AgentMessage;
  try {
    switch (message.role) {
      case "system":
        redacted = { role: "system", content: redactText(message.content, redactor) };
        break;
      case "user":
        redacted = { role: "user", content: redactText(message.content, redactor) };
        break;
      case "assistant":
        redacted = {
          role: "assistant",
          content: redactText(message.content, redactor),
          ...(message.toolCalls === undefined
            ? {}
            : { toolCalls: message.toolCalls.map((call) => redactToolCall(call, redactor)) }),
        };
        break;
      case "tool":
        redacted = {
          role: "tool",
          toolCallId: redactText(message.toolCallId, redactor),
          name: redactText(message.name, redactor),
          result: redactToolResult(message.result, redactor),
        };
        break;
    }
  } catch (error: unknown) {
    if (error instanceof SessionError) {
      throw error;
    }
    fail("session redaction failed");
  }
  return validateAgentMessage(redacted);
}

/** Validate a complete history and its assistant-call/tool-result ordering. */
export function validateMessageSequence(messages: readonly unknown[]): void {
  if (!Array.isArray(messages)) {
    fail("session messages must be an array");
  }

  const seenCallIds = new Set<string>();
  let pending: readonly ToolCall[] = [];

  for (const value of messages) {
    const message = validateAgentMessage(value);
    if (message.role === "assistant") {
      if (pending.length > 0) {
        fail("assistant tool calls must be followed immediately by tool results");
      }
      const calls = message.toolCalls ?? [];
      for (const call of calls) {
        if (seenCallIds.has(call.toolCallId)) {
          fail("tool call ids must be globally unique in a session");
        }
        seenCallIds.add(call.toolCallId);
      }
      pending = calls;
      continue;
    }

    if (message.role === "tool") {
      const expected = pending[0];
      if (expected === undefined) {
        fail("tool result has no preceding assistant tool call");
      }
      if (message.toolCallId !== expected.toolCallId || message.name !== expected.name) {
        fail("tool result is out of declared tool-call order");
      }
      if (message.result.toolCallId !== message.toolCallId
        || message.result.name !== message.name) {
        fail("tool result correlation does not match its tool message");
      }
      pending = pending.slice(1);
      continue;
    }

    if (pending.length > 0) {
      fail("assistant tool calls must be followed immediately by tool results");
    }
  }

  if (pending.length > 0) {
    fail("assistant tool calls are missing finalized tool results");
  }
}

function validateAssistantMessage(object: Record<string, unknown>): AssistantMessage {
  const hasToolCalls = Object.prototype.hasOwnProperty.call(object, "toolCalls");
  exactKeys(
    object,
    hasToolCalls ? ["content", "role", "toolCalls"] : ["content", "role"],
    "assistant message",
  );
  const content = stringField(object.content, "assistant content");
  if (!hasToolCalls) {
    return { role: "assistant", content };
  }
  if (!Array.isArray(object.toolCalls)) {
    fail("assistant toolCalls must be an array");
  }
  return {
    role: "assistant",
    content,
    toolCalls: object.toolCalls.map((call) => validateToolCall(call)),
  };
}

function validateToolMessage(object: Record<string, unknown>): ToolMessage {
  exactKeys(object, ["name", "result", "role", "toolCallId"], "tool message");
  const toolCallId = stringField(object.toolCallId, "tool message toolCallId");
  const name = stringField(object.name, "tool message name");
  try {
    validateToolCallMetadata({ toolCallId, name });
  } catch {
    fail("tool message metadata is invalid");
  }
  const result = validateToolResult(object.result);
  if (result.toolCallId !== toolCallId || result.name !== name) {
    fail("tool result correlation does not match its tool message");
  }
  return { role: "tool", toolCallId, name, result };
}

function validateToolCall(value: unknown): ToolCall {
  const object = record(value, "tool call");
  exactKeys(object, ["argumentsJson", "name", "toolCallId"], "tool call");
  const toolCallId = stringField(object.toolCallId, "tool call toolCallId");
  const name = stringField(object.name, "tool call name");
  try {
    validateToolCallMetadata({ toolCallId, name });
  } catch {
    fail("tool call metadata is invalid");
  }
  return {
    toolCallId,
    name,
    argumentsJson: stringField(object.argumentsJson, "tool call argumentsJson"),
  };
}

function validateToolResult(value: unknown): ToolResult {
  const object = record(value, "tool result");
  const status = object.status;
  if (status !== "success" && status !== "error" && status !== "denied" && status !== "aborted") {
    fail("tool result status is invalid");
  }
  exactKeys(
    object,
    status === "success"
      ? [...TOOL_RESULT_COMMON_KEYS]
      : [...TOOL_RESULT_COMMON_KEYS, "code"],
    "tool result",
  );

  const toolCallId = stringField(object.toolCallId, "tool result toolCallId");
  const name = stringField(object.name, "tool result name");
  try {
    validateToolCallMetadata({ toolCallId, name });
  } catch {
    fail("tool result metadata is invalid");
  }
  const content = stringField(object.content, "tool result content");
  if (typeof object.truncated !== "boolean") {
    fail("tool result truncated must be a boolean");
  }

  let result: ToolResult;
  if (status === "success") {
    if (object.isError !== false) {
      fail("success tool result must have isError: false");
    }
    result = {
      toolCallId,
      name,
      status,
      isError: false,
      content,
      truncated: object.truncated,
    };
  } else {
    if (object.isError !== true || typeof object.code !== "string") {
      fail("error tool result must have isError: true and a code");
    }
    if (status === "denied" && object.code !== "confirmation_denied") {
      fail("denied tool result code is invalid");
    }
    if (status === "aborted" && object.code !== "aborted") {
      fail("aborted tool result code is invalid");
    }
    result = {
      toolCallId,
      name,
      status,
      isError: true,
      code: object.code,
      content,
      truncated: object.truncated,
    } as ToolResult;
  }

  let bounded: ToolResult;
  try {
    bounded = limitToolResultEnvelope(result);
  } catch {
    fail("tool result exceeds its serialized size limit");
  }
  if (JSON.stringify(bounded) !== JSON.stringify(result)) {
    fail("tool result must already be size-bounded; session load will not truncate it");
  }
  return bounded;
}

function redactToolCall(call: ToolCall, redactor: SecretRedactor): ToolCall {
  return {
    toolCallId: redactText(call.toolCallId, redactor),
    name: redactText(call.name, redactor),
    argumentsJson: redactText(call.argumentsJson, redactor),
  };
}

function redactToolResult(result: ToolResult, redactor: SecretRedactor): ToolResult {
  const common = {
    toolCallId: redactText(result.toolCallId, redactor),
    name: redactText(result.name, redactor),
    content: redactText(result.content, redactor),
    truncated: result.truncated,
  };
  if (result.status === "success") {
    return {
      ...common,
      status: "success",
      isError: false,
    };
  }
  if (result.status === "denied") {
    return {
      ...common,
      status: "denied",
      isError: true,
      code: "confirmation_denied",
    };
  }
  if (result.status === "aborted") {
    return {
      ...common,
      status: "aborted",
      isError: true,
      code: "aborted",
    };
  }
  return {
    ...common,
    status: "error",
    isError: true,
    code: redactText(result.code, redactor),
  };
}

function redactText(value: string, redactor: SecretRedactor): string {
  const redacted = redactor(value);
  if (typeof redacted !== "string") {
    fail("session redactor must return strings");
  }
  return redacted;
}

function record(value: unknown, subject: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    fail(`${subject} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    fail(`${subject} must be a plain object`);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  object: Record<string, unknown>,
  expected: readonly string[],
  subject: string,
): void {
  const actual = Object.keys(object).sort();
  const wanted = [...expected].sort();
  if (actual.length !== wanted.length || actual.some((key, index) => key !== wanted[index])) {
    fail(`${subject} contains unexpected or missing fields`);
  }
}

function stringField(value: unknown, subject: string): string {
  if (typeof value !== "string") {
    fail(`${subject} must be a string`);
  }
  return value;
}

function fail(message: string): never {
  throw new SessionError(message);
}

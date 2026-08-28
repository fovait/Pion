import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { AgentMessage } from "../../src/agent/messages.ts";
import {
  redactAgentMessage,
  serializeSessionRecord,
  validateAgentMessage,
  validateMessageSequence,
  validateSessionRecord,
} from "../../src/session/validation.ts";
import { SessionError } from "../../src/session/types.ts";

function pair(id: string, name = "read_file"): readonly [AgentMessage, AgentMessage] {
  return [
    {
      role: "assistant",
      content: "call",
      toolCalls: [{ toolCallId: id, name, argumentsJson: "{}" }],
    },
    {
      role: "tool",
      toolCallId: id,
      name,
      result: {
        toolCallId: id,
        name,
        status: "success",
        isError: false,
        content: "ok",
        truncated: false,
      },
    },
  ];
}

function assertInvalid(action: () => unknown): void {
  assert.throws(action, (error: unknown) => error instanceof SessionError);
}

test("strictly validates AgentMessage, ToolCall, ToolResult, and record keys", () => {
  assert.deepEqual(
    validateAgentMessage({ role: "user", content: "hello" }),
    { role: "user", content: "hello" },
  );
  assert.deepEqual(
    validateSessionRecord({
      version: 1,
      type: "message",
      message: { role: "user", content: "hello" },
    }),
    {
      version: 1,
      type: "message",
      message: { role: "user", content: "hello" },
    },
  );

  assertInvalid(() => validateAgentMessage({ role: "user", content: "x", extra: true }));
  assertInvalid(() => validateAgentMessage({
    role: "assistant",
    content: "x",
    toolCalls: [{ toolCallId: "call-1", name: "read_file", argumentsJson: "{}", extra: true }],
  }));
  assertInvalid(() => validateAgentMessage({
    role: "tool",
    toolCallId: "call-1",
    name: "read_file",
    result: {
      toolCallId: "call-1",
      name: "read_file",
      status: "success",
      isError: false,
      content: "ok",
      truncated: false,
      extra: true,
    },
  }));
  assertInvalid(() => validateSessionRecord({
    version: 1,
    type: "message",
    message: { role: "user", content: "x" },
    extra: true,
  }));
  assertInvalid(() => validateSessionRecord({
    version: 9,
    type: "message",
    message: { role: "user", content: "x" },
  }));
  assertInvalid(() => validateSessionRecord({
    version: 1,
    type: "metadata",
    message: { role: "user", content: "x" },
  }));
});

test("enforces declared tool-call order, adjacency, correlation, and global ids", () => {
  const first = pair("call-1");
  const second = pair("call-2", "grep");
  validateMessageSequence([...first, ...second]);

  assertInvalid(() => validateMessageSequence([first[0]]));
  assertInvalid(() => validateMessageSequence([first[1]]));
  assertInvalid(() => validateMessageSequence([first[0], second[1], first[1]]));
  assertInvalid(() => validateMessageSequence([
    ...first,
    ...pair("call-1", "grep"),
  ]));
  assertInvalid(() => validateMessageSequence([
    first[0],
    {
      role: "user",
      content: "interleaved",
    },
    first[1],
  ]));

  assertInvalid(() => validateAgentMessage({
    role: "tool",
    toolCallId: "call-1",
    name: "read_file",
    result: {
      toolCallId: "call-1",
      name: "grep",
      status: "success",
      isError: false,
      content: "ok",
      truncated: false,
    },
  }));
});

test("redacts known strings without claiming to remove unknown secrets", () => {
  const message: AgentMessage = {
    role: "tool",
    toolCallId: "call-1",
    name: "read_file",
    result: {
      toolCallId: "call-1",
      name: "read_file",
      status: "error",
      isError: true,
      code: "tool_error",
      content: "known UNDECLARED_VALUE",
      truncated: false,
    },
  };
  const redacted = redactAgentMessage(message, (value) => value.replaceAll("known", "[REDACTED]"));
  assert.equal(redacted.role, "tool");
  assert.equal(redacted.result.content, "[REDACTED] UNDECLARED_VALUE");
  assert.equal(redacted.result.status, "error");
  assert.equal(redacted.result.code, "tool_error");
  assert.equal(serializeSessionRecord(redacted).includes("UNDECLARED_VALUE"), true);
  assert.equal(serializeSessionRecord(redacted).includes("known"), false);
  assertInvalid(() => redactAgentMessage({ role: "user", content: "x" }, undefined as never));
});

test("does not silently truncate an over-sized ToolResult", () => {
  assertInvalid(() => validateAgentMessage({
    role: "tool",
    toolCallId: "call-1",
    name: "read_file",
    result: {
      toolCallId: "call-1",
      name: "read_file",
      status: "success",
      isError: false,
      content: "x".repeat(70 * 1024),
      truncated: false,
    },
  }));
});

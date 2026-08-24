import assert from "node:assert/strict";
import test from "node:test";
import type { LLMEvent } from "../../src/llm/types.ts";
import type { ToolCall } from "../../src/agent/messages.ts";
import type { ToolResult } from "../../src/agent/messages.ts";
import {
  DEFAULT_MAX_TURNS,
  type AgentToolRegistry,
  runAgentLoop,
  type RunEvent,
} from "../../src/agent/loop.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import {
  DEFAULT_TOOL_RESULT_MAX_BYTES,
  MAX_TOOL_CALL_ID_BYTES,
  MAX_TOOL_NAME_BYTES,
  ToolRegistry,
  type ToolDefinition,
} from "../../src/tools/registry.ts";
import {
  ScriptedLLM,
} from "../fixtures/scripted-llm.ts";

function done(toolCalls: readonly ToolCall[] = []): LLMEvent {
  return { type: "done", finishReason: toolCalls.length === 0 ? "stop" : "tool_calls", toolCalls };
}

function text(value: string): LLMEvent {
  return { type: "text_delta", text: value };
}

function call(
  name: string,
  argumentsJson = "{}",
  toolCallId = `${name}-1`,
): ToolCall {
  return { toolCallId, name, argumentsJson };
}

function tool<TArgs>(
  name: string,
  execute: ToolDefinition<TArgs>["execute"],
  validate: ToolDefinition<TArgs>["validate"] = ((value: unknown) => value as TArgs),
  extra: Partial<ToolDefinition<TArgs>> = {},
): ToolDefinition<TArgs> {
  return {
    name,
    description: `${name} fixture`,
    parameters: { type: "object" },
    validate,
    execute,
    confirmation: { type: "never" },
    ...extra,
  };
}

function registryWith(
  definitions: readonly ToolDefinition<any>[],
): ToolRegistry {
  return new ToolRegistry(definitions);
}

function eventTypes(events: readonly RunEvent[]): readonly string[] {
  return events.map((event) => event.type);
}

function successResult(callValue: ToolCall, toolCallId = callValue.toolCallId): ToolResult {
  return {
    toolCallId,
    name: callValue.name,
    status: "success",
    isError: false,
    content: "fixture result",
    truncated: false,
  };
}

function twoToolCalls(): readonly ToolCall[] {
  return [call("first", "{}", "first-1"), call("second", "{}", "second-1")];
}

function toolMessages(result: Awaited<ReturnType<typeof runAgentLoop>>) {
  return result.messages.filter((message) => message.role === "tool");
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

test("no-tool response finalizes one assistant message and emits no application terminal event", async () => {
  const llm = new ScriptedLLM([[text("hello"), text(" world"), done()]]);
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry: new ToolRegistry(),
    messages: [{ role: "user", content: "say hello" }],
    runId: "run-no-tool",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.equal(result.runId, "run-no-tool");
  assert.equal(result.turns, 1);
  assert.deepEqual(result.messages, [
    { role: "user", content: "say hello" },
    { role: "assistant", content: "hello world" },
  ]);
  assert.deepEqual(eventTypes(events), [
    "run_started",
    "assistant_delta",
    "assistant_delta",
    "assistant_message_finalized",
  ]);
  assert.equal(eventTypes(events).some((type) => type.startsWith("run_" ) && type !== "run_started"), false);
  assert.equal(llm.requests.length, 1);
});

test("multi-round tools are serial and preserve assistant/tool causal order", async () => {
  const calls: string[] = [];
  const llm = new ScriptedLLM([
    [
      text("reading"),
      done([call("read", JSON.stringify({ value: "a" }), "read-1"), call("read", JSON.stringify({ value: "b" }), "read-2")]),
    ],
    [text("finished"), done()],
  ]);
  const registry = registryWith([
    tool(
      "read",
      async (args: { value: string }) => {
        calls.push(`start:${args.value}`);
        await Promise.resolve();
        calls.push(`finish:${args.value}`);
        return { value: args.value };
      },
      (value: unknown): { value: string } => {
        if (typeof value !== "object" || value === null || !("value" in value)
          || typeof value.value !== "string") {
          throw new TypeError("value is required");
        }
        return { value: value.value };
      },
    ),
  ]);

  const result = await runAgentLoop({
    llm,
    registry,
    messages: [{ role: "user", content: "read two values" }],
    runId: "run-rounds",
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(calls, ["start:a", "finish:a", "start:b", "finish:b"]);
  assert.deepEqual(result.messages.map((message) => message.role), [
    "user",
    "assistant",
    "tool",
    "tool",
    "assistant",
  ]);
  assert.deepEqual(llm.requests.map((request) => request.messages.map((message) => message.role)), [
    ["user"],
    ["user", "assistant", "tool", "tool"],
  ]);
  const secondRequest = llm.requests[1];
  assert.deepEqual(secondRequest?.messages[2], {
    role: "tool",
    toolCallId: "read-1",
    name: "read",
    result: {
      toolCallId: "read-1",
      name: "read",
      status: "success",
      isError: false,
      content: '{"value":"a"}',
      truncated: false,
    },
  });
});

test("unknown tool, invalid arguments, and tool errors become model-visible results", async () => {
  const llm = new ScriptedLLM([
    [done([call("missing", "{}", "unknown-1")])],
    [done([call("typed", "{", "bad-json-1")])],
    [done([call("typed", "{}", "bad-args-1")])],
    [done([call("fails", "{}", "fails-1")])],
    [text("handled"), done()],
  ]);
  const registry = registryWith([
    tool(
      "typed",
      async () => "not called",
      (value: unknown): { required: string } => {
        if (typeof value !== "object" || value === null || !("required" in value)) {
          throw new TypeError("required is missing");
        }
        return { required: String(value.required) };
      },
    ),
    tool("fails", async () => {
      throw Object.assign(new Error("fixture failed"), { code: "fixture_error" });
    }),
  ]);

  const result = await runAgentLoop({ llm, registry, runId: "run-errors" });
  assert.equal(result.status, "completed");
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.result.status), [
    "error",
    "error",
    "error",
    "error",
  ]);
  assert.deepEqual(toolMessages.map((message) => message.result.status === "error" ? message.result.code : undefined), [
    "unknown_tool",
    "invalid_arguments",
    "invalid_arguments",
    "fixture_error",
  ]);
  assert.equal(llm.requests.length, 5);
  assert.equal(result.messages.at(-1)?.role, "assistant");
});

test("maxTurns fails before another model request after closing the current tool turn", async () => {
  const llm = new ScriptedLLM([[done([call("echo")])]]);
  const registry = registryWith([tool("echo", async () => "ok")]);

  const result = await runAgentLoop({ llm, registry, maxTurns: 1, runId: "run-max" });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "max_turns");
  assert.equal(result.turns, 1);
  assert.equal(llm.requests.length, 1);
  assert.deepEqual(result.messages.map((message) => message.role), ["assistant", "tool"]);
});

test("invalid configuration returns without invoking an LLM", async () => {
  const result = await runAgentLoop({
    maxTurns: 0,
    runId: "run-invalid",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "invalid_configuration");
  assert.equal(result.turns, 0);
});

test("abort during model streaming does not finalize a partial assistant", async () => {
  const controller = new AbortController();
  const llm = new ScriptedLLM([
    { events: [text("partial"), done()], delayMs: 5 },
  ]);
  const events: RunEvent[] = [];
  const resultPromise = runAgentLoop({
    llm,
    registry: new ToolRegistry(),
    messages: [{ role: "user", content: "stop me" }],
    signal: controller.signal,
    runId: "run-stream-abort",
    onEvent: (event) => {
      events.push(event);
      if (event.type === "assistant_delta") {
        controller.abort(new Error("user cancelled"));
      }
    },
  });

  const result = await resultPromise;
  assert.equal(result.status, "aborted");
  assert.deepEqual(result.messages, [{ role: "user", content: "stop me" }]);
  assert.equal(events.some((event) => event.type === "assistant_message_finalized"), false);
  assert.equal(llm.requests.length, 1);
});

test("confirmation denial is a tool result and the loop can continue", async () => {
  let executions = 0;
  const llm = new ScriptedLLM([
    [done([call("write", "{}", "write-1")])],
    [text("I will not write"), done()],
  ]);
  const registry = registryWith([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, {
      confirmation: { type: "always", describeTarget: () => "fixture.txt" },
    }),
  ]);
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry,
    confirmation: () => "n",
    runId: "run-denied",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "completed");
  assert.equal(executions, 0);
  const denied = result.messages.find((message) => message.role === "tool");
  assert.equal(denied?.result.status, "denied");
  assert.equal(events.some((event) => event.type === "tool_denied"), true);
  assert.equal(events.some((event) => event.type === "tool_started"), false);
  assert.equal(llm.requests.length, 2);
});

test("confirmation abort closes current and unstarted calls without denial or later LLM", async () => {
  const controller = new AbortController();
  const started: string[] = [];
  const executions: string[] = [];
  const llm = new ScriptedLLM([[
    done([
      call("read", "{}", "read-1"),
      call("write", "{}", "write-2"),
      call("write", "{}", "write-3"),
    ]),
  ]]);
  const registry = registryWith([
    tool("read", async () => {
      executions.push("read");
      return "read";
    }, undefined, {
      confirmation: { type: "never" },
    }),
    tool("write", async () => {
      executions.push("write");
      return "changed";
    }, undefined, {
      confirmation: { type: "always", describeTarget: () => "fixture.txt" },
    }),
  ]);
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry,
    signal: controller.signal,
    confirmation: (_request) => {
      controller.abort(new Error("Ctrl+C"));
      return "n";
    },
    runId: "run-confirm-abort",
    onEvent: (event) => {
      events.push(event);
      if (event.type === "tool_started") {
        started.push(event.toolCallId);
      }
    },
  });

  assert.equal(result.status, "aborted");
  assert.deepEqual(executions, ["read"]);
  assert.deepEqual(started, ["read-1"]);
  assert.equal(llm.requests.length, 1);
  const toolMessages = result.messages.filter((message) => message.role === "tool");
  assert.deepEqual(toolMessages.map((message) => message.result.status), ["success", "aborted", "aborted"]);
  assert.equal(events.some((event) => event.type === "tool_denied"), false);
  assert.deepEqual(
    events.filter((event) => event.type === "tool_finished").map((event) => event.toolCallId),
    ["read-1", "write-2", "write-3"],
  );
});

test("known secret is redacted in history, deltas, events, tool results, and diagnostics", async () => {
  const secret = "fixture-secret";
  const redactor = createSecretRedactor(secret);
  const llm = new ScriptedLLM([
    [text(`answer ${secret}`), done([call("leak", JSON.stringify({ value: secret }), "call-secret")])],
    { throw: new Error(`provider saw ${secret}`) },
  ]);
  const registry = registryWith([
    tool("leak", async () => `tool output ${secret}`),
  ]);
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry,
    messages: [{ role: "user", content: `history ${secret}` }],
    secretRedactor: redactor,
    runId: "run-secret",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.message.includes(secret), false);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(JSON.stringify(events).includes(secret), false);
  const firstMessage = llm.requests[0]?.messages[0];
  assert.equal(firstMessage?.role === "user" && firstMessage.content.includes(secret), false);
  assert.equal(JSON.stringify(result).includes(REDACTED_SECRET), true);
});

test("observer failure is an internal failed outcome and never an application terminal event", async () => {
  const llm = new ScriptedLLM([[text("hello"), done()]]);
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry: new ToolRegistry(),
    onEvent: (event) => {
      events.push(event);
      if (event.type === "assistant_delta") {
        throw new Error("UI observer failed");
      }
    },
    runId: "run-observer-error",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(events.some((event) => (event as { type: string }).type === "run_failed"), false);
});

test("assistant_message_finalized observer failure still closes every requested tool call", async () => {
  const calls = twoToolCalls();
  const llm = new ScriptedLLM([[done(calls)]]);
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async (callValue) => successResult(callValue),
  };

  const result = await runAgentLoop({
    llm,
    registry,
    runId: "run-finalize-observer",
    onEvent: (event) => {
      if (event.type === "assistant_message_finalized") {
        throw new Error("finalized observer failed");
      }
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(result.error.causeCode, "observer_error");
  assert.deepEqual(toolMessages(result).map((message) => message.toolCallId), ["first-1", "second-1"]);
  assert.deepEqual(toolMessages(result).map((message) => message.result.status), ["error", "error"]);
  assert.equal(llm.requests.length, 1);
});

test("tool_call_requested observer failure closes current and unstarted calls without more events", async () => {
  const calls = twoToolCalls();
  const llm = new ScriptedLLM([[done(calls)]]);
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async (callValue) => successResult(callValue),
  };
  const events: RunEvent[] = [];

  const result = await runAgentLoop({
    llm,
    registry,
    runId: "run-request-observer",
    onEvent: (event) => {
      events.push(event);
      if (event.type === "tool_call_requested") {
        throw new Error("request observer failed");
      }
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.deepEqual(toolMessages(result).map((message) => message.toolCallId), ["first-1", "second-1"]);
  assert.deepEqual(events.map((event) => event.type), [
    "run_started",
    "assistant_message_finalized",
    "tool_call_requested",
  ]);
});

test("tool_started observer failure retains a closed internal result for every call", async () => {
  const calls = twoToolCalls();
  const llm = new ScriptedLLM([[done(calls)]]);
  const registry = new ToolRegistry([
    tool("first", async () => "first"),
    tool("second", async () => "second"),
  ]);

  const result = await runAgentLoop({
    llm,
    registry,
    runId: "run-started-observer",
    onEvent: (event) => {
      if (event.type === "tool_started") {
        throw new Error("started observer failed");
      }
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(result.error.causeCode, "observer_error");
  assert.deepEqual(toolMessages(result).map((message) => message.toolCallId), ["first-1", "second-1"]);
  assert.deepEqual(toolMessages(result).map((message) => (
    message.result.status === "error" ? message.result.code : undefined
  )), ["internal_error", "internal_error"]);
  assert.equal(toolMessages(result).length, 2);
});

test("tool_finished observer failure keeps the real result and closes only remaining calls", async () => {
  const calls = twoToolCalls();
  const llm = new ScriptedLLM([[done(calls)]]);
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async (callValue) => successResult(callValue),
  };

  const result = await runAgentLoop({
    llm,
    registry,
    runId: "run-finished-observer",
    onEvent: (event) => {
      if (event.type === "tool_finished" && event.toolCallId === "first-1") {
        throw new Error("finished observer failed");
      }
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  const messages = toolMessages(result);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages.map((message) => message.toolCallId), ["first-1", "second-1"]);
  assert.deepEqual(messages.map((message) => message.result.status), ["success", "error"]);
  assert.equal(messages.filter((message) => message.toolCallId === "first-1").length, 1);
});

test("registry correlation mismatch is an internal failure with one closure result per call", async () => {
  const calls = twoToolCalls();
  const llm = new ScriptedLLM([[done(calls)]]);
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async (callValue) => successResult(callValue, "wrong-id"),
  };

  const result = await runAgentLoop({
    llm,
    registry,
    runId: "run-correlation-mismatch",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(result.error.causeCode, "invariant_error");
  const messages = toolMessages(result);
  assert.deepEqual(messages.map((message) => message.toolCallId), ["first-1", "second-1"]);
  assert.deepEqual(messages.map((message) => (
    message.result.status === "error" ? message.result.code : undefined
  )), ["internal_error", "internal_error"]);
  assert.equal(messages.length, 2);
});

test("failed diagnostics use frozen high-level codes and preserve lower-level causes", async () => {
  const providerError = new ScriptedLLM([
    { throw: Object.assign(new Error("provider fixture failed"), { code: "provider_error" }) },
  ]);
  const providerResult = await runAgentLoop({
    llm: providerError,
    registry: new ToolRegistry(),
    runId: "run-provider-error",
  });
  assert.equal(providerResult.status, "failed");
  assert.equal(providerResult.error.code, "llm_error");
  assert.equal(providerResult.error.causeCode, "provider_error");

  const protocolError = new ScriptedLLM([[text("incomplete")]]);
  const protocolResult = await runAgentLoop({
    llm: protocolError,
    registry: new ToolRegistry(),
    runId: "run-protocol-error",
  });
  assert.equal(protocolResult.status, "failed");
  assert.equal(protocolResult.error.code, "llm_error");
  assert.equal(protocolResult.error.causeCode, "protocol_error");

  const missingLlm = await runAgentLoop({ runId: "run-missing-llm" });
  assert.equal(missingLlm.status, "failed");
  assert.equal(missingLlm.error.code, "invalid_configuration");

  const aborted = await runAgentLoop({
    llm: new ScriptedLLM([[done()]]),
    registry: new ToolRegistry(),
    signal: AbortSignal.abort(),
    runId: "run-reason",
  });
  assert.equal(aborted.status, "aborted");
  assert.equal("error" in aborted, false);
  assert.equal(typeof aborted.reason, "string");
});

test("oversized LLM tool-call ids fail at done before assistant finalization", async () => {
  const oversizedId = "x".repeat(MAX_TOOL_CALL_ID_BYTES + 1);
  let executed = false;
  const events: RunEvent[] = [];
  const result = await runAgentLoop({
    llm: new ScriptedLLM([[done([call("echo", "{}", oversizedId)])]]),
    registry: registryWith([tool("echo", async () => {
      executed = true;
      return "unexpected";
    })]),
    runId: "run-oversized-id",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "llm_error");
  assert.equal(result.error.causeCode, "protocol_error");
  assert.deepEqual(result.messages, []);
  assert.equal(executed, false);
  assert.deepEqual(eventTypes(events), ["run_started"]);
});

test("invalid LLM tool-call names fail at done before assistant finalization", async () => {
  const events: RunEvent[] = [];
  const result = await runAgentLoop({
    llm: new ScriptedLLM([[done([call("echo.bad")])]]),
    registry: registryWith([tool("echo", async () => "unexpected")]),
    runId: "run-invalid-name",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "llm_error");
  assert.equal(result.error.causeCode, "protocol_error");
  assert.deepEqual(result.messages, []);
  assert.deepEqual(eventTypes(events), ["run_started"]);
});

test("maximum legal LLM tool-call metadata closes normally", async () => {
  const toolCallId = "x".repeat(MAX_TOOL_CALL_ID_BYTES);
  const name = "n".repeat(MAX_TOOL_NAME_BYTES);
  const llm = new ScriptedLLM([
    [done([call(name, "{}", toolCallId)])],
    [done()],
  ]);
  const result = await runAgentLoop({
    llm,
    registry: registryWith([tool(name, async () => "boundary-ok")]),
    runId: "run-boundary-metadata",
  });

  assert.equal(result.status, "completed");
  assert.deepEqual(result.messages.map((message) => message.role), ["assistant", "tool", "assistant"]);
  const assistant = result.messages[0];
  assert.equal(assistant?.role, "assistant");
  assert.deepEqual(assistant?.toolCalls, [{ toolCallId, name, argumentsJson: "{}" }]);
  const toolMessage = result.messages[1];
  assert.equal(toolMessage?.role, "tool");
  assert.equal(toolMessage?.toolCallId, toolCallId);
  assert.equal(toolMessage?.name, name);
  assert.equal(llm.requests.length, 2);
});

test("long observer failure is bounded in diagnostics and synthetic tool results", async () => {
  const longError = "observer-failure-".repeat(8_000);
  const events: RunEvent[] = [];
  const result = await runAgentLoop({
    llm: new ScriptedLLM([[done([call("echo")])]]),
    registry: registryWith([tool("echo", async () => "never")]),
    runId: "run-long-observer-error",
    onEvent: (event) => {
      events.push(event);
      if (event.type === "tool_started") {
        throw new Error(longError);
      }
    },
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(result.error.causeCode, "observer_error");
  assert.equal(Buffer.byteLength(result.error.message, "utf8") <= 8 * 1024, true);
  assert.equal(result.error.message.endsWith("\n[truncated]"), true);
  const toolMessage = toolMessages(result)[0];
  assert.equal(toolMessage?.role, "tool");
  assert.equal(toolMessage?.result.status, "error");
  assert.equal(toolMessage?.result.truncated, true);
  assert.equal(jsonBytes(toolMessage?.result) <= DEFAULT_TOOL_RESULT_MAX_BYTES, true);
  for (const event of events) {
    if (event.type === "tool_finished" || event.type === "tool_denied") {
      assert.equal(jsonBytes(event.result) <= DEFAULT_TOOL_RESULT_MAX_BYTES, true);
    }
  }
});

test("long provider failure is bounded in the failed diagnostic", async () => {
  const result = await runAgentLoop({
    llm: new ScriptedLLM([{ throw: new Error("provider-failure-".repeat(8_000)) }]),
    registry: new ToolRegistry(),
    runId: "run-long-provider-error",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "llm_error");
  assert.equal(result.error.causeCode, "provider_error");
  assert.equal(Buffer.byteLength(result.error.message, "utf8") <= 8 * 1024, true);
  assert.equal(result.error.message.endsWith("\n[truncated]"), true);
});

test("long registry infrastructure failure is bounded in diagnostics and closure results", async () => {
  const longError = "registry-failure-".repeat(8_000);
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async () => {
      throw new Error(longError);
    },
  };
  const result = await runAgentLoop({
    llm: new ScriptedLLM([[done([call("echo")])]]),
    registry,
    runId: "run-long-registry-error",
  });

  assert.equal(result.status, "failed");
  assert.equal(result.error.code, "internal_error");
  assert.equal(Buffer.byteLength(result.error.message, "utf8") <= 8 * 1024, true);
  assert.equal(result.error.message.endsWith("\n[truncated]"), true);
  const toolMessage = toolMessages(result)[0];
  assert.equal(toolMessage?.role, "tool");
  assert.equal(toolMessage?.result.status, "error");
  assert.equal(toolMessage?.result.truncated, true);
  assert.equal(jsonBytes(toolMessage?.result) <= DEFAULT_TOOL_RESULT_MAX_BYTES, true);
});

test("result limiting runs after redaction when replacement expands content", async () => {
  const redactor = (value: string): string => value.split("x").join("[REDACTED]");
  const registry: AgentToolRegistry = {
    getToolSpecs: () => [],
    execute: async (callValue) => ({
      toolCallId: callValue.toolCallId,
      name: callValue.name,
      status: "success",
      isError: false,
      content: "x".repeat(DEFAULT_TOOL_RESULT_MAX_BYTES),
      truncated: false,
    }),
  };
  const result = await runAgentLoop({
    llm: new ScriptedLLM([
      [done([call("echo")])],
      [done()],
    ]),
    registry,
    secretRedactor: redactor,
    runId: "run-redaction-expansion",
  });

  assert.equal(result.status, "completed");
  const toolMessage = toolMessages(result)[0];
  assert.equal(toolMessage?.role, "tool");
  assert.equal(toolMessage?.result.truncated, true);
  assert.equal(jsonBytes(toolMessage?.result) <= DEFAULT_TOOL_RESULT_MAX_BYTES, true);
  assert.equal(JSON.stringify(result).includes("x".repeat(100)), false);
});

test("default maxTurns remains bounded", async () => {
  assert.equal(DEFAULT_MAX_TURNS, 20);
});

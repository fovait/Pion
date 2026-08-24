import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregateToolCallDeltas,
  buildDeepSeekRequest,
  DeepSeekAbortError,
  DeepSeekBodySizeLimitError,
  DeepSeekConfigurationError,
  DeepSeekHttpError,
  DeepSeekPort,
  DeepSeekProtocolError,
  DeepSeekTimeoutError,
} from "../../src/llm/deepseek.ts";
import type { AgentMessage } from "../../src/agent/messages.ts";
import type { FetchLike, DeepSeekConfig } from "../../src/llm/deepseek.ts";
import type { LLMStreamRequest, ToolSpec } from "../../src/llm/types.ts";

const apiKey = "unit-test-secret";

function sseResponse(events: readonly string[], contentType = "text/event-stream"): Response {
  const body = events.map((event) => `data: ${event}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": contentType } });
}

function portWithFetch(fetchImpl: FetchLike, extra: Partial<DeepSeekConfig> = {}): DeepSeekPort {
  return new DeepSeekPort({ apiKey, fetchImpl, ...extra });
}

async function collect(
  port: DeepSeekPort,
  messages: readonly AgentMessage[] = [{ role: "user", content: "hello" }],
  tools: readonly ToolSpec[] = [],
  signal?: AbortSignal,
) {
  const events = [];
  const request: LLMStreamRequest = { messages, tools, signal };
  for await (const event of port.stream(request)) {
    events.push(event);
  }
  return events;
}

test("buildDeepSeekRequest keeps internal messages and ToolSpec provider boundaries separate", () => {
  const messages: readonly AgentMessage[] = [
    { role: "system", content: "You are a test assistant." },
    { role: "user", content: "Read a file." },
    { role: "assistant", content: "I can help with that." },
  ];
  const tool = Object.assign(
    {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string" } } },
    },
    {
      execute: () => "must not cross the port",
      confirmation: "always",
      maxResultBytes: 64 * 1024,
    },
  );

  const request = buildDeepSeekRequest(messages, [tool], "test-model");
  const serialized = JSON.stringify(request);

  assert.equal(request.thinking.type, "disabled");
  assert.equal(request.stream, true);
  assert.equal(request.stream_options.include_usage, true);
  assert.deepEqual(request.tools, [
    {
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    },
  ]);
  assert.equal(serialized.includes("execute"), false);
  assert.equal(serialized.includes("confirmation"), false);
  assert.equal(serialized.includes("maxResultBytes"), false);
  assert.equal(serialized.includes(apiKey), false);
  assert.deepEqual(request.messages, messages);
  assert.notStrictEqual(request.messages, messages);
  assert.notStrictEqual(request.messages[0], messages[0]);
});

test("buildDeepSeekRequest omits empty tools and keeps the configured model at the provider edge", () => {
  const request = buildDeepSeekRequest(
    [{ role: "user", content: "hello" }],
    [],
    "a-model-selected-for-this-request",
  );

  assert.equal(request.model, "a-model-selected-for-this-request");
  assert.equal("tools" in request, false);
  assert.deepEqual(request.thinking, { type: "disabled" });
  assert.deepEqual(request.stream_options, { include_usage: true });
});

test("buildDeepSeekRequest maps internal assistant tool calls and tool results through an allowlist", () => {
  const request = buildDeepSeekRequest(
    [
      {
        role: "assistant",
        content: "",
        toolCalls: [{
          toolCallId: "call-1",
          name: "read_file",
          argumentsJson: '{"path":"README.md"}',
        }],
      },
      {
        role: "tool",
        toolCallId: "call-1",
        name: "read_file",
        result: Object.assign({
          toolCallId: "call-1",
          name: "read_file",
          status: "success",
          content: "README contents",
          isError: false,
          truncated: false,
        } as const, {
          execute: "registry-only",
          validate: "registry-only",
          confirmation: "registry-only",
          maxResultBytes: 64 * 1024,
        }),
      },
    ],
    [],
    "test-model",
  );

  assert.deepEqual(request.messages, [
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "call-1",
        type: "function",
        function: {
          name: "read_file",
          arguments: '{"path":"README.md"}',
        },
      }],
    },
    {
      role: "tool",
      tool_call_id: "call-1",
      content: JSON.stringify({
        toolCallId: "call-1",
        name: "read_file",
        status: "success",
        content: "README contents",
        isError: false,
        truncated: false,
      }),
    },
  ]);

  const serialized = JSON.stringify(request);
  assert.equal(serialized.includes("execute"), false);
  assert.equal(serialized.includes("validate"), false);
  assert.equal(serialized.includes("confirmation"), false);
  assert.equal(serialized.includes("maxResultBytes"), false);

  const toolWireMessage = request.messages[1];
  assert.equal(toolWireMessage.role, "tool");
  if (toolWireMessage.role !== "tool") return;
  assert.deepEqual(JSON.parse(toolWireMessage.content), {
    toolCallId: "call-1",
    name: "read_file",
    status: "success",
    content: "README contents",
    isError: false,
    truncated: false,
  });
});

test("DeepSeekPort parses text, usage choices=[], finish reason, and [DONE]", async () => {
  let requestBody: unknown;
  const fetchImpl: FetchLike = async (_input, init) => {
    requestBody = JSON.parse(String(init?.body));
    return sseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "Hello" }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ index: 0, delta: { content: " world" }, finish_reason: "stop" }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } }),
    ]);
  };

  const events = await collect(portWithFetch(fetchImpl));
  assert.deepEqual(events, [
    { type: "text_delta", text: "Hello" },
    { type: "text_delta", text: " world" },
    { type: "usage", usage: { promptTokens: 2, completionTokens: 3, totalTokens: 5 } },
    { type: "done", finishReason: "stop", toolCalls: [] },
  ]);
  assert.equal((requestBody as { thinking: { type: string } }).thinking.type, "disabled");
});

test("DeepSeekPort emits tool-call deltas and aggregates fragmented calls at done", async () => {
  const fetchImpl: FetchLike = async () => sseResponse([
    JSON.stringify({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read_", arguments: '{"path":' } }] },
        finish_reason: null,
      }],
    }),
    JSON.stringify({
      choices: [{
        index: 0,
        delta: { tool_calls: [{ index: 0, function: { name: "file", arguments: '"README.md"}' } }] },
        finish_reason: "tool_calls",
      }],
    }),
  ]);

  const events = await collect(portWithFetch(fetchImpl));
  assert.deepEqual(events.filter((event) => event.type === "tool_call_delta"), [
    {
      type: "tool_call_delta",
      index: 0,
      idDelta: "call-1",
      nameDelta: "read_",
      argumentsDelta: '{"path":',
    },
    {
      type: "tool_call_delta",
      index: 0,
      nameDelta: "file",
      argumentsDelta: '"README.md"}',
    },
  ]);
  assert.deepEqual(events.at(-1), {
    type: "done",
    finishReason: "tool_calls",
    toolCalls: [{ toolCallId: "call-1", name: "read_file", argumentsJson: '{"path":"README.md"}' }],
  });
});

test("aggregateToolCallDeltas sorts indexes and rejects incomplete calls", () => {
  assert.deepEqual(
    aggregateToolCallDeltas([
      { type: "tool_call_delta", index: 1, idDelta: "b", nameDelta: "second", argumentsDelta: "{}" },
      { type: "tool_call_delta", index: 0, idDelta: "a", nameDelta: "first", argumentsDelta: "{}" },
    ]),
    [
      { toolCallId: "a", name: "first", argumentsJson: "{}" },
      { toolCallId: "b", name: "second", argumentsJson: "{}" },
    ],
  );
  assert.throws(
    () => aggregateToolCallDeltas([{ type: "tool_call_delta", index: 0, argumentsDelta: "{}" }]),
    (error: unknown) => error instanceof DeepSeekProtocolError,
  );
});

test("DeepSeekPort bounds and redacts non-2xx diagnostics", async () => {
  const fetchImpl: FetchLike = async () => new Response(
    `bad ${apiKey} Authorization: Bearer another-secret ${"x".repeat(100)}`,
    {
      status: 401,
      statusText: apiKey,
      headers: { "content-type": "text/plain" },
    },
  );
  const port = portWithFetch(fetchImpl, { maxErrorBodyBytes: 32 });

  await assert.rejects(
    collect(port),
    (error: unknown) => {
      assert.equal(error instanceof DeepSeekHttpError, true);
      if (!(error instanceof DeepSeekHttpError)) return false;
      assert.equal(error.status, 401);
      assert.equal(error.statusText.includes(apiKey), false);
      assert.equal(error.message.includes(apiKey), false);
      assert.equal(error.bodyPreview.includes(apiKey), false);
      assert.equal(error.bodyPreview.includes("another-secret"), false);
      assert.equal(error.bodyPreview.includes("[truncated]"), true);
      return true;
    },
  );
});

test("DeepSeekPort rejects a non-SSE success response", async () => {
  const fetchImpl: FetchLike = async () => new Response("{}", {
    headers: { "content-type": "application/json" },
  });

  await assert.rejects(
    collect(portWithFetch(fetchImpl)),
    (error: unknown) => error instanceof DeepSeekProtocolError && /content-type/.test(error.message),
  );
});

test("DeepSeekPort distinguishes caller abort from timeout", async () => {
  const waitingFetch: FetchLike = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
  });

  const caller = new AbortController();
  const callerPromise = collect(portWithFetch(waitingFetch), undefined, undefined, caller.signal);
  caller.abort();
  await assert.rejects(callerPromise, (error: unknown) => error instanceof DeepSeekAbortError);

  const timeoutPromise = collect(
    portWithFetch(waitingFetch, { timeoutMs: 10 }),
  );
  await assert.rejects(timeoutPromise, (error: unknown) => error instanceof DeepSeekTimeoutError);
});

test("DeepSeekPort preserves caller-first abort when fetch rejects after the timeout", async () => {
  const delayedAbortFetch: FetchLike = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      setTimeout(() => reject(init.signal?.reason), 20);
    }, { once: true });
  });
  const caller = new AbortController();
  const promise = collect(
    portWithFetch(delayedAbortFetch, { timeoutMs: 5 }),
    undefined,
    undefined,
    caller.signal,
  );

  caller.abort(new Error("caller cancelled first"));
  await assert.rejects(promise, (error: unknown) => error instanceof DeepSeekAbortError);
});

test("DeepSeekPort preserves timeout-first abort when fetch rejects after the caller", async () => {
  const delayedAbortFetch: FetchLike = async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      setTimeout(() => reject(init.signal?.reason), 20);
    }, { once: true });
  });
  const caller = new AbortController();
  const promise = collect(
    portWithFetch(delayedAbortFetch, { timeoutMs: 5 }),
    undefined,
    undefined,
    caller.signal,
  );

  await new Promise<void>((resolve) => setTimeout(resolve, 10));
  caller.abort(new Error("caller cancelled second"));
  await assert.rejects(promise, (error: unknown) => error instanceof DeepSeekTimeoutError);
});

test("DeepSeekPort validates the Node timer range", () => {
  for (const timeoutMs of [0, -1, 1.5, Number.MAX_SAFE_INTEGER, 2_147_483_648]) {
    assert.throws(
      () => new DeepSeekPort({ apiKey, timeoutMs }),
      (error: unknown) => error instanceof DeepSeekConfigurationError,
    );
  }
  assert.doesNotThrow(() => new DeepSeekPort({ apiKey, timeoutMs: 2_147_483_647 }));
});

test("DeepSeekPort reports an incomplete provider stream", async () => {
  const fetchImpl: FetchLike = async () => new Response("data: {\"choices\":[]}", {
    headers: { "content-type": "text/event-stream" },
  });

  await assert.rejects(
    collect(portWithFetch(fetchImpl)),
    (error: unknown) => error instanceof DeepSeekProtocolError,
  );
});

test("DeepSeekPort narrows malformed provider JSON rather than trusting type assertions", async (t) => {
  const cases: readonly [string, unknown][] = [
    ["a non-object chunk", []],
    ["a missing choices array", {}],
    ["an empty choices array without usage", { choices: [] }],
    ["a nonzero choice index", { choices: [{ index: 1, delta: {}, finish_reason: null }] }],
    ["a missing delta object", { choices: [{ index: 0, finish_reason: null }] }],
    ["a non-string content", { choices: [{ index: 0, delta: { content: 42 }, finish_reason: null }] }],
    ["a malformed usage object", { choices: [], usage: { total_tokens: 1 } }],
    [
      "a usage cache count with an invalid type",
      {
        choices: [],
        usage: {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
          prompt_cache_hit_tokens: "1",
        },
      },
    ],
    [
      "a usage cache count with an invalid integer",
      {
        choices: [],
        usage: {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
          prompt_cache_miss_tokens: 1.5,
        },
      },
    ],
    [
      "a tool fragment id with an invalid type",
      {
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: 42 }] },
          finish_reason: null,
        }],
      },
    ],
    [
      "a tool fragment function name with an invalid type",
      {
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { name: 42 } }] },
          finish_reason: null,
        }],
      },
    ],
    [
      "a tool fragment function arguments with an invalid type",
      {
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: 42 } }] },
          finish_reason: null,
        }],
      },
    ],
    ["multiple choices", { choices: [{ index: 0, delta: {} }, { index: 1, delta: {} }] }],
  ];

  for (const [label, chunk] of cases) {
    await t.test(label, async () => {
      const fetchImpl: FetchLike = async () => sseResponse([JSON.stringify(chunk)]);
      await assert.rejects(
        collect(portWithFetch(fetchImpl)),
        (error: unknown) => error instanceof DeepSeekProtocolError,
      );
    });
  }
});

test("DeepSeekPort preserves an unknown provider finish reason as data", async () => {
  const fetchImpl: FetchLike = async () => sseResponse([
    JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "future_provider_reason" }] }),
  ]);

  const events = await collect(portWithFetch(fetchImpl));
  assert.deepEqual(events.at(-1), {
    type: "done",
    finishReason: "future_provider_reason",
    toolCalls: [],
  });
});

test("DeepSeekPort rejects invalid content types, missing bodies, bad JSON, and incomplete tool calls", async (t) => {
  const cases: readonly [string, () => Promise<Response>][] = [
    ["missing content type", async () => new Response("data: [DONE]\n\n")],
    ["missing response body", async () => new Response(null, { headers: { "content-type": "text/event-stream" } })],
    ["invalid SSE JSON", async () => sseResponse(["{"])],
    ["a tool call without an id", async () => sseResponse([
      JSON.stringify({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { name: "read_file", arguments: "{}" } }] },
          finish_reason: "tool_calls",
        }],
      }),
    ])],
    ["a tool call without a function name", async () => sseResponse([
      JSON.stringify({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ index: 0, id: "call-1", function: { arguments: "{}" } }] },
          finish_reason: "tool_calls",
        }],
      }),
    ])],
  ];

  for (const [label, response] of cases) {
    await t.test(label, async () => {
      const fetchImpl: FetchLike = async () => response();
      await assert.rejects(
        collect(portWithFetch(fetchImpl)),
        (error: unknown) => error instanceof DeepSeekProtocolError,
      );
    });
  }
});

test("DeepSeekPort does not call fetch for a pre-aborted request", async () => {
  let calls = 0;
  const fetchImpl: FetchLike = async () => {
    calls += 1;
    return sseResponse([]);
  };
  const controller = new AbortController();
  controller.abort(new Error("test cancellation"));

  await assert.rejects(
    collect(portWithFetch(fetchImpl), undefined, undefined, controller.signal),
    (error: unknown) => error instanceof DeepSeekAbortError,
  );
  assert.equal(calls, 0);
});

test("DeepSeekPort aborts an in-flight response body and releases its reader", async () => {
  let cancelled = false;
  let released = false;
  let resolveReaderStarted: (() => void) | undefined;
  const readerStarted = new Promise<void>((resolve) => {
    resolveReaderStarted = resolve;
  });
  const body = new ReadableStream<Uint8Array>({
    cancel() {
      cancelled = true;
    },
  });
  const originalGetReader = body.getReader.bind(body);
  Object.defineProperty(body, "getReader", {
    value: () => {
      const reader = originalGetReader();
      resolveReaderStarted?.();
      const originalReleaseLock = reader.releaseLock.bind(reader);
      reader.releaseLock = () => {
        released = true;
        originalReleaseLock();
      };
      return reader;
    },
  });

  const fetchImpl: FetchLike = async () => ({
      ok: true,
      headers: new Headers({ "content-type": "text/event-stream" }),
      body,
    }) as Response;
  const controller = new AbortController();
  const promise = collect(portWithFetch(fetchImpl), undefined, undefined, controller.signal);
  await readerStarted;
  controller.abort(new Error("test cancellation"));

  await assert.rejects(promise, (error: unknown) => error instanceof DeepSeekAbortError);
  assert.equal(cancelled, true);
  assert.equal(released, true);
});

test("DeepSeekPort enforces its response byte limit before parsing an oversized chunk", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("data: this exceeds eight bytes\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const fetchImpl: FetchLike = async () => ({
    ok: true,
    headers: new Headers({ "content-type": "text/event-stream" }),
    body,
  }) as Response;

  await assert.rejects(
    collect(portWithFetch(fetchImpl, { maxBodyBytes: 8 })),
    (error: unknown) => error instanceof DeepSeekBodySizeLimitError,
  );
  assert.equal(cancelled, true);
});

test("DeepSeekPort cancels the response reader when a consumer stops before [DONE]", async () => {
  let cancelled = false;
  let released = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(
        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"first\"},\"finish_reason\":null}]}\n\n",
      ));
    },
    cancel() {
      cancelled = true;
    },
  });
  const originalGetReader = body.getReader.bind(body);
  Object.defineProperty(body, "getReader", {
    value: () => {
      const reader = originalGetReader();
      const originalReleaseLock = reader.releaseLock.bind(reader);
      reader.releaseLock = () => {
        released = true;
        originalReleaseLock();
      };
      return reader;
    },
  });
  const fetchImpl: FetchLike = async () => new Response(body, {
    headers: { "content-type": "text/event-stream" },
  });

  for await (const event of portWithFetch(fetchImpl).stream({
    messages: [{ role: "user", content: "hello" }],
    tools: [],
  })) {
    assert.deepEqual(event, { type: "text_delta", text: "first" });
    break;
  }

  assert.equal(cancelled, true);
  assert.equal(released, true);
});

import assert from "node:assert/strict";
import test from "node:test";
import type { AgentMessage, ToolCall } from "../../src/agent/messages.ts";
import {
  coordinateAgentRun,
  type ApplicationCoordinatorOptions,
} from "../../src/application/coordinator.ts";
import type {
  ApplicationRunEvent,
  RunFailedEvent,
} from "../../src/application/events.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import type { SessionStore } from "../../src/session/store.ts";
import { ScriptedLLM } from "../fixtures/scripted-llm.ts";
import type { LLMEvent } from "../../src/llm/types.ts";

function done(toolCalls: readonly ToolCall[] = []): LLMEvent {
  return {
    type: "done",
    finishReason: toolCalls.length === 0 ? "stop" : "tool_calls",
    toolCalls,
  };
}

function text(value: string): LLMEvent {
  return { type: "text_delta", text: value };
}

function baseOptions(
  llm: ScriptedLLM,
  extra: Partial<ApplicationCoordinatorOptions> = {},
): ApplicationCoordinatorOptions {
  return {
    llm,
    secretRedactor: createSecretRedactor("known-secret"),
    runId: "coordinator-test",
    ...extra,
  };
}

function memoryStore(
  initial: readonly AgentMessage[] = [],
  hooks: {
    readonly onLoad?: () => void;
    readonly onAppend?: (messages: readonly AgentMessage[]) => void;
    readonly failLoad?: boolean;
    readonly failAppend?: boolean;
  } = {},
): SessionStore & { readonly appended: AgentMessage[][] } {
  let history = [...initial];
  const appended: AgentMessage[][] = [];
  return {
    sessionId: "memory",
    filePath: "/memory/session.jsonl",
    appended,
    async load() {
      hooks.onLoad?.();
      if (hooks.failLoad) throw new Error("known-secret load failed");
      return history.map((message) => structuredClone(message));
    },
    async appendBatch(messages) {
      hooks.onAppend?.(messages);
      if (hooks.failAppend) throw new Error("known-secret append failed");
      const copy = messages.map((message) => structuredClone(message));
      appended.push(copy);
      history = [...history, ...copy];
    },
  };
}

function terminalTypes(events: readonly ApplicationRunEvent[]): readonly string[] {
  return events
    .filter((event) => event.type === "run_completed"
      || event.type === "run_failed"
      || event.type === "run_aborted")
    .map((event) => event.type);
}

test("completed persists before the unique terminal event", async () => {
  const order: string[] = [];
  const store = memoryStore([], { onAppend: () => order.push("append") });
  const events: ApplicationRunEvent[] = [];
  const result = await coordinateAgentRun(baseOptions(
    new ScriptedLLM([[text("hello"), done()]]),
    {
      sessionStore: store,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "run_completed") order.push("terminal");
      },
    },
  ));

  assert.equal(result.status, "completed");
  assert.deepEqual(order, ["append", "terminal"]);
  assert.deepEqual(store.appended, [[
    { role: "assistant", content: "hello" },
  ]]);
  assert.deepEqual(terminalTypes(events), ["run_completed"]);
  assert.equal(events.some((event) => event.type === "run_started"), true);
});

test("failed and aborted outcomes also persist before their terminal", async () => {
  for (const scenario of ["failed", "aborted"] as const) {
    const order: string[] = [];
    const store = memoryStore([], { onAppend: () => order.push("append") });
    const events: ApplicationRunEvent[] = [];
    const controller = new AbortController();
    const llm = scenario === "failed"
      ? new ScriptedLLM([{ throw: new Error("known-secret provider failure") }])
      : new ScriptedLLM([{ events: [text("partial")], delayMs: 10 }]);
    if (scenario === "aborted") {
      setTimeout(() => controller.abort(), 1);
    }
    const result = await coordinateAgentRun(baseOptions(llm, {
      sessionStore: store,
      signal: controller.signal,
      maxTurns: scenario === "failed" ? 1 : undefined,
      onEvent: (event) => {
        events.push(event);
        if (event.type === "run_failed" || event.type === "run_aborted") order.push("terminal");
      },
    }));
    assert.equal(result.status, scenario);
    assert.deepEqual(order, ["append", "terminal"]);
    assert.deepEqual(terminalTypes(events), [scenario === "failed" ? "run_failed" : "run_aborted"]);
  }
});

test("append failure replaces the loop terminal and preserves a redacted outcome summary", async () => {
  const store = memoryStore([], { failAppend: true });
  const events: ApplicationRunEvent[] = [];
  const result = await coordinateAgentRun(baseOptions(
    new ScriptedLLM([[text("finished"), done()]]),
    { sessionStore: store, onEvent: (event) => events.push(event) },
  ));

  assert.equal(result.status, "failed");
  assert.equal(result.turns, 1);
  assert.equal(result.messages.length, 1);
  assert.equal("originalOutcome" in result, true);
  assert.deepEqual(terminalTypes(events), ["run_failed"]);
  const terminal = events.at(-1);
  assert.equal(terminal?.type, "run_failed");
  const failure = terminal as RunFailedEvent;
  assert.equal(failure.error.code, "session_error");
  assert.equal(failure.error.message.includes("known-secret"), false);
  assert.equal(failure.error.message.includes(REDACTED_SECRET), true);
  assert.deepEqual(failure.originalOutcome, {
    status: "completed",
    runId: "coordinator-test",
    turns: 1,
  });
  assert.equal("messages" in failure.originalOutcome!, false);
});

test("load failure never calls the LLM and emits only session failure", async () => {
  const store = memoryStore([], { failLoad: true });
  const llm = new ScriptedLLM([[text("should not run"), done()]]);
  const events: ApplicationRunEvent[] = [];
  const result = await coordinateAgentRun(baseOptions(llm, {
    sessionStore: store,
    onEvent: (event) => events.push(event),
  }));

  assert.equal(result.status, "failed");
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(terminalTypes(events), ["run_failed"]);
  const failure = events.at(-1) as RunFailedEvent;
  assert.equal(failure.error.code, "session_error");
  assert.equal(failure.originalOutcome, undefined);
  assert.equal(failure.error.message.includes("known-secret"), false);
});

test("requires an explicit redactor before loading a session or calling the model", async () => {
  let loads = 0;
  const store = memoryStore([], { onLoad: () => loads += 1 });
  const llm = new ScriptedLLM([[text("must not run"), done()]]);

  await assert.rejects(
    () => coordinateAgentRun({ llm, sessionStore: store } as never),
    TypeError,
  );

  assert.equal(loads, 0);
  assert.equal(llm.requests.length, 0);
  assert.deepEqual(store.appended, []);
});

test("rejects an invalid runId before loading a session or calling the model", async () => {
  let loads = 0;
  const store = memoryStore([], { onLoad: () => loads += 1 });
  const llm = new ScriptedLLM([[done()]]);

  await assert.rejects(
    () => coordinateAgentRun({
      ...baseOptions(llm),
      sessionStore: store,
      runId: 42 as never,
    }),
    /runId must be a non-empty string/u,
  );
  assert.equal(loads, 0);
  assert.equal(llm.requests.length, 0);
});

test("no-session mode uses seed messages without any session access", async () => {
  let loads = 0;
  let appends = 0;
  const forbiddenStore = memoryStore([], {
    onLoad: () => loads += 1,
    onAppend: () => appends += 1,
  });
  const seed: AgentMessage = { role: "user", content: "seed" };
  const llm = new ScriptedLLM([[done()]]);
  const result = await coordinateAgentRun(baseOptions(llm, {
    seedMessages: [seed],
    // Deliberately keep this object out of the call; the assertion below is
    // a reminder that no-session is represented by no sessionStore value.
  }));

  assert.equal(result.status, "completed");
  assert.equal(loads, 0);
  assert.equal(appends, 0);
  assert.deepEqual(llm.requests[0]?.messages, [seed]);
  void forbiddenStore;
});

test("empty session seeds once, while a resumed session ignores seed and slices only new messages", async () => {
  const seed: AgentMessage = { role: "system", content: "seed system" };
  const empty = memoryStore([]);
  const emptyLlm = new ScriptedLLM([[text("new"), done()]]);
  await coordinateAgentRun(baseOptions(emptyLlm, {
    sessionStore: empty,
    seedMessages: [seed],
  }));
  assert.deepEqual(emptyLlm.requests[0]?.messages, [seed]);
  assert.deepEqual(empty.appended[0], [seed, { role: "assistant", content: "new" }]);

  const history: AgentMessage[] = [{ role: "user", content: "old" }];
  const resumed = memoryStore(history);
  const resumedLlm = new ScriptedLLM([[text("continued"), done()]]);
  await coordinateAgentRun(baseOptions(resumedLlm, {
    sessionStore: resumed,
    seedMessages: [seed],
  }));
  assert.deepEqual(resumedLlm.requests[0]?.messages, history);
  assert.deepEqual(resumed.appended[0], [{ role: "assistant", content: "continued" }]);
});

test("non-terminal events are forwarded but never persisted, and terminal is unique", async () => {
  const store = memoryStore([]);
  const events: ApplicationRunEvent[] = [];
  await coordinateAgentRun(baseOptions(
    new ScriptedLLM([[text("hello"), done()]]),
    { sessionStore: store, onEvent: (event) => events.push(event) },
  ));

  assert.deepEqual(store.appended[0], [{ role: "assistant", content: "hello" }]);
  assert.deepEqual(terminalTypes(events), ["run_completed"]);
  assert.equal(events.filter((event) => event.type === "assistant_delta").length, 1);
});

test("known secret is redacted in loop diagnostics and session failure", async () => {
  const store = memoryStore([], { failAppend: true });
  const events: ApplicationRunEvent[] = [];
  await coordinateAgentRun(baseOptions(
    new ScriptedLLM([{ throw: new Error("known-secret provider failure") }]),
    { sessionStore: store, onEvent: (event) => events.push(event) },
  ));
  const failure = events.at(-1) as RunFailedEvent;
  assert.equal(failure.error.code, "session_error");
  assert.equal(JSON.stringify(failure).includes("known-secret"), false);
  assert.equal(JSON.stringify(failure).includes(REDACTED_SECRET), true);
  assert.equal(JSON.stringify(failure).includes("messages"), false);
});

test("an invalid loop configuration leaves an empty incremental batch", async () => {
  const seed: AgentMessage = { role: "user", content: "must not be reconstructed" };
  const store = memoryStore([]);
  const events: ApplicationRunEvent[] = [];
  const result = await coordinateAgentRun({
    secretRedactor: createSecretRedactor("known-secret"),
    sessionStore: store,
    seedMessages: [seed],
    runId: "early-config",
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.status, "failed");
  assert.deepEqual(store.appended, [[]]);
  assert.deepEqual(terminalTypes(events), ["run_failed"]);
});

test("untyped loop messages cannot override coordinator-owned history", async () => {
  const events: ApplicationRunEvent[] = [];
  const seed: AgentMessage = { role: "user", content: "owned seed" };
  const llm = new ScriptedLLM([[done()]]);
  const options = {
    ...baseOptions(llm, { seedMessages: [seed] }),
    messages: [{ role: "user", content: "external" }],
    onEvent: (event: ApplicationRunEvent) => events.push(event),
  } as ApplicationCoordinatorOptions & { readonly messages: readonly AgentMessage[] };
  await coordinateAgentRun(options);
  assert.deepEqual(llm.requests[0]?.messages, [seed]);
  assert.equal(events.some((event) => event.type === "run_started"), true);
  assert.deepEqual(terminalTypes(events), ["run_completed"]);
});

import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentToolRegistry } from "../../src/agent/loop.ts";
import type { AgentMessage, ToolCall, ToolResult } from "../../src/agent/messages.ts";
import { coordinateAgentRun } from "../../src/application/coordinator.ts";
import type { ApplicationRunEvent } from "../../src/application/events.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import { createJsonlSessionStore, type SessionStore } from "../../src/session/store.ts";
import { createCodingToolDefinitions } from "../../src/tools/coding-tools.ts";
import { ToolRegistry, type ConfirmationCallback } from "../../src/tools/registry.ts";
import { ScriptedLLM } from "../fixtures/scripted-llm.ts";

const KNOWN_SECRET = "M4_KNOWN_SECRET";

function done(toolCalls: readonly ToolCall[] = []) {
  return {
    type: "done" as const,
    finishReason: toolCalls.length === 0 ? "stop" : "tool_calls",
    toolCalls,
  };
}

function fakeReadonlyRegistry(): AgentToolRegistry {
  return {
    getToolSpecs() {
      return [{
        name: "read_file",
        description: "Read one fixture file.",
        parameters: {
          type: "object",
          properties: { path: { type: "string" } },
          required: ["path"],
          additionalProperties: false,
        },
      }];
    },
    async execute(call): Promise<ToolResult> {
      assert.equal(call.name, "read_file");
      return {
        toolCallId: call.toolCallId,
        name: call.name,
        status: "success",
        isError: false,
        content: `package contents include ${KNOWN_SECRET}`,
        truncated: false,
      };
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

function trackingStore(store: SessionStore, order: string[]): SessionStore {
  return {
    ...store,
    async appendBatch(messages) {
      await store.appendBatch(messages);
      order.push("append");
    },
  };
}

async function temporaryWorkspace(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pion-m4-session-coordinator-"));
  t.after(async () => {
    await rm(cwd, { recursive: true, force: true });
  });
  return cwd;
}

test("coordinates a real JSONL session across a tool run and a resumed user run", async (t) => {
  const cwd = await temporaryWorkspace(t);
  const redactor = createSecretRedactor(KNOWN_SECRET);
  const sessionId = "m4-integration";
  const initialStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const firstEvents: ApplicationRunEvent[] = [];
  const firstOrder: string[] = [];
  const firstLlm = new ScriptedLLM([
    [
      { type: "text_delta", text: `Inspecting ${KNOWN_SECRET}.` },
      { type: "tool_call_delta", index: 0, idDelta: "wire-only-id", nameDelta: "read_file" },
      done([{ toolCallId: "read-1", name: "read_file", argumentsJson: "{\"path\":\"package.json\"}" }]),
    ],
    [
      { type: "text_delta", text: "The package was inspected." },
      done(),
    ],
  ]);

  const first = await coordinateAgentRun({
    llm: firstLlm,
    registry: fakeReadonlyRegistry(),
    sessionStore: trackingStore(initialStore, firstOrder),
    secretRedactor: redactor,
    runId: "m4-first",
    onEvent: (event) => {
      firstEvents.push(event);
      if (event.type === "run_completed") firstOrder.push("terminal");
    },
  });

  assert.equal(first.status, "completed");
  assert.equal(first.messages.length, 3);
  assert.deepEqual(first.messages.map((message) => message.role), ["assistant", "tool", "assistant"]);
  assert.deepEqual(firstOrder, ["append", "terminal"]);
  assert.deepEqual(terminalTypes(firstEvents), ["run_completed"]);
  assert.equal(firstEvents.some((event) => event.type === "assistant_delta"), true);

  const rawAfterFirst = await readFile(initialStore.filePath, "utf8");
  assert.equal(rawAfterFirst.includes(KNOWN_SECRET), false);
  assert.equal(rawAfterFirst.includes(REDACTED_SECRET), true);
  assert.equal(rawAfterFirst.includes("assistant_delta"), false);
  assert.equal(rawAfterFirst.includes("finishReason"), false);
  assert.equal(rawAfterFirst.includes("wire-only-id"), false);
  assert.equal(rawAfterFirst.split("\n").filter(Boolean).length, 3);

  const restoredStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const restoredHistory = await restoredStore.load();
  assert.deepEqual(restoredHistory, first.messages);

  const secondEvents: ApplicationRunEvent[] = [];
  const secondOrder: string[] = [];
  const secondLlm = new ScriptedLLM([[
    { type: "text_delta", text: "The resumed request is complete." },
    done(),
  ]]);
  const second = await coordinateAgentRun({
    llm: secondLlm,
    registry: fakeReadonlyRegistry(),
    sessionStore: trackingStore(restoredStore, secondOrder),
    secretRedactor: redactor,
    runId: "m4-second",
    userMessage: `continue with ${KNOWN_SECRET}`,
    onEvent: (event) => {
      secondEvents.push(event);
      if (event.type === "run_completed") secondOrder.push("terminal");
    },
  });

  assert.equal(second.status, "completed");
  assert.equal(second.messages.length, 5);
  assert.deepEqual(second.messages.slice(0, 3), restoredHistory);
  assert.deepEqual(second.messages.slice(3).map((message) => message.role), ["user", "assistant"]);
  assert.deepEqual(secondOrder, ["append", "terminal"]);
  assert.deepEqual(terminalTypes(secondEvents), ["run_completed"]);

  const providerHistory = secondLlm.requests[0]?.messages;
  assert.deepEqual(providerHistory?.slice(0, 3), restoredHistory);
  assert.deepEqual(providerHistory?.[3], { role: "user", content: `continue with ${REDACTED_SECRET}` });

  const reloadedStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const reloaded = await reloadedStore.load();
  assert.deepEqual(reloaded, second.messages);
  assert.equal(reloaded.length, 5);
  assert.equal((reloaded[3] as AgentMessage).role, "user");
  assert.equal(JSON.stringify(reloaded).includes(KNOWN_SECRET), false);
});

test("closes a real JSONL multi-tool abort and resumes from a rebuilt coordinator", async (t) => {
  const cwd = await temporaryWorkspace(t);
  const redactor = createSecretRedactor(KNOWN_SECRET);
  const sessionId = "m6-multi-tool-abort";
  const editablePath = join(cwd, "editable.txt");
  const runMarkerPath = join(cwd, "run-marker.txt");
  await writeFile(join(cwd, "fixture.txt"), `package contents include ${KNOWN_SECRET}\n`, "utf8");
  await writeFile(editablePath, "before\n", "utf8");

  const definitions = await createCodingToolDefinitions({ cwd });
  const controller = new AbortController();
  let resolveConfirmationStarted!: () => void;
  const confirmationStarted = new Promise<void>((resolve) => {
    resolveConfirmationStarted = resolve;
  });
  const confirmationCallback: ConfirmationCallback = async (request, signal) => {
    assert.equal(request.name, "edit_file");
    assert.equal(signal, controller.signal);
    resolveConfirmationStarted();
    return new Promise<string>(() => {});
  };
  const registry = new ToolRegistry(definitions, {
    cwd,
    confirmation: (...args) => confirmationCallback(...args),
    secretRedactor: redactor,
  });
  const calls: readonly ToolCall[] = [
    {
      toolCallId: "read-1",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "fixture.txt" }),
    },
    {
      toolCallId: "edit-1",
      name: "edit_file",
      argumentsJson: JSON.stringify({
        path: "editable.txt",
        old_text: "before\n",
        new_text: "after\n",
      }),
    },
    {
      toolCallId: "run-1",
      name: "run_command",
      argumentsJson: JSON.stringify({
        command: `printf '${KNOWN_SECRET}' > run-marker.txt`,
      }),
    },
  ];
  const firstLlm = new ScriptedLLM([[
    { type: "text_delta", text: `Inspecting ${KNOWN_SECRET}.` },
    {
      type: "tool_call_delta",
      index: 0,
      idDelta: "provider-wire-only-id",
      nameDelta: "edit_file",
      argumentsDelta: "{\"path\":\"editable.txt\"}",
    },
    done(calls),
  ]]);
  const initialStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const firstOrder: string[] = [];
  const firstEvents: ApplicationRunEvent[] = [];
  const first = coordinateAgentRun({
    llm: firstLlm,
    registry,
    sessionStore: trackingStore(initialStore, firstOrder),
    secretRedactor: redactor,
    seedMessages: [{ role: "system", content: "Pion M6 session integration test" }],
    runId: "m6-abort-first",
    signal: controller.signal,
    confirmation: (...args) => confirmationCallback(...args),
    onEvent: (event) => {
      firstEvents.push(event);
      if (event.type === "run_aborted") firstOrder.push("terminal");
    },
  });

  await confirmationStarted;
  controller.abort(new Error("confirmation interrupted"));
  const firstResult = await first;

  assert.equal(firstResult.status, "aborted");
  assert.deepEqual(firstResult.messages.map((message) => message.role), [
    "system",
    "assistant",
    "tool",
    "tool",
    "tool",
  ]);
  const firstAssistant = firstResult.messages[1];
  assert.equal(firstAssistant?.role, "assistant");
  assert.deepEqual(
    firstAssistant?.toolCalls,
    calls.map((call) => ({ ...call, argumentsJson: redactor(call.argumentsJson) })),
  );
  const firstToolMessages = firstResult.messages.slice(2);
  assert.deepEqual(firstToolMessages.map((message) => message.role), ["tool", "tool", "tool"]);
  assert.deepEqual(
    firstToolMessages.map((message) => message.role === "tool" ? message.result.status : undefined),
    ["success", "aborted", "aborted"],
  );
  assert.deepEqual(
    firstToolMessages.map((message) => message.role === "tool"
      ? [message.toolCallId, message.name, message.result.toolCallId, message.result.name]
      : undefined),
    calls.map((call) => [call.toolCallId, call.name, call.toolCallId, call.name]),
  );
  assert.equal(firstToolMessages[0]?.role === "tool"
    && firstToolMessages[0].result.content.includes(KNOWN_SECRET), false);
  assert.deepEqual(
    firstEvents.filter((event) => event.type === "tool_finished")
      .map((event) => event.result.status),
    ["success", "aborted", "aborted"],
  );
  assert.deepEqual(
    firstEvents.filter((event) => event.type === "tool_started")
      .map((event) => event.name),
    ["read_file"],
  );
  assert.deepEqual(
    firstEvents.filter((event) => event.type === "tool_confirmation_required")
      .map((event) => event.name),
    ["edit_file"],
  );
  assert.equal(firstEvents.some((event) => event.type === "tool_denied"), false);
  assert.deepEqual(terminalTypes(firstEvents), ["run_aborted"]);
  assert.deepEqual(firstOrder, ["append", "terminal"]);
  assert.equal(firstLlm.requests.length, 1);
  assert.equal(await readFile(editablePath, "utf8"), "before\n");
  await assert.rejects(access(runMarkerPath));

  const rawAfterAbort = await readFile(initialStore.filePath, "utf8");
  assert.equal(rawAfterAbort.includes(KNOWN_SECRET), false);
  assert.equal(rawAfterAbort.includes(REDACTED_SECRET), true);
  assert.equal(rawAfterAbort.includes("delta"), false);
  assert.equal(rawAfterAbort.includes("finishReason"), false);
  assert.equal(rawAfterAbort.includes("provider-wire-only-id"), false);
  assert.equal(rawAfterAbort.split("\n").filter(Boolean).length, firstResult.messages.length);

  const restoredStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const restoredHistory = await restoredStore.load();
  assert.deepEqual(restoredHistory, firstResult.messages);

  const continuationDefinitions = await createCodingToolDefinitions({ cwd });
  const continuationRegistry = new ToolRegistry(continuationDefinitions, {
    cwd,
    secretRedactor: redactor,
  });
  const secondLlm = new ScriptedLLM([[
    { type: "text_delta", text: `Resumed after ${KNOWN_SECRET}.` },
    done(),
  ]]);
  const secondEvents: ApplicationRunEvent[] = [];
  const secondOrder: string[] = [];
  const secondResult = await coordinateAgentRun({
    llm: secondLlm,
    registry: continuationRegistry,
    sessionStore: trackingStore(restoredStore, secondOrder),
    secretRedactor: redactor,
    runId: "m6-abort-continued",
    userMessage: `Continue after ${KNOWN_SECRET}.`,
    onEvent: (event) => {
      secondEvents.push(event);
      if (event.type === "run_completed") secondOrder.push("terminal");
    },
  });

  assert.equal(secondResult.status, "completed");
  assert.deepEqual(secondResult.messages.slice(0, restoredHistory.length), restoredHistory);
  assert.deepEqual(secondResult.messages.slice(restoredHistory.length).map((message) => message.role), [
    "user",
    "assistant",
  ]);
  assert.deepEqual(secondOrder, ["append", "terminal"]);
  assert.deepEqual(terminalTypes(secondEvents), ["run_completed"]);
  assert.equal(secondLlm.requests.length, 1);
  assert.deepEqual(secondLlm.requests[0]?.messages.slice(0, restoredHistory.length), restoredHistory);
  assert.deepEqual(secondLlm.requests[0]?.messages[restoredHistory.length], {
    role: "user",
    content: `Continue after ${REDACTED_SECRET}.`,
  });

  const reloadedStore = await createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
  const reloadedHistory = await reloadedStore.load();
  assert.deepEqual(reloadedHistory, secondResult.messages);
  const rawAfterResume = await readFile(reloadedStore.filePath, "utf8");
  assert.equal(rawAfterResume.includes(KNOWN_SECRET), false);
  assert.equal(rawAfterResume.includes("provider-wire-only-id"), false);
  assert.equal(rawAfterResume.includes("delta"), false);
});

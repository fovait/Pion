import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentToolRegistry } from "../../src/agent/loop.ts";
import type { AgentMessage, ToolCall, ToolResult } from "../../src/agent/messages.ts";
import { coordinateAgentRun } from "../../src/application/coordinator.ts";
import type { ApplicationRunEvent } from "../../src/application/events.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import { createJsonlSessionStore, type SessionStore } from "../../src/session/store.ts";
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

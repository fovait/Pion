import assert from "node:assert/strict";
import test from "node:test";
import {
  createToolAbortScope,
  getToolAbortCause,
  ToolAbortError,
  throwIfToolAborted,
} from "../../src/tools/abort.ts";
import {
  DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
  JsonPayloadError,
  serializeJsonPayload,
} from "../../src/tools/output-limit.ts";
import { createSecretRedactor } from "../../src/security/redaction.ts";
import { ToolOperationError, ToolRegistry } from "../../src/tools/registry.ts";

test("tool abort scope distinguishes caller and deadline and is reusable after cleanup", async () => {
  const caller = new AbortController();
  const callerScope = createToolAbortScope({ signal: caller.signal, deadlineMs: 100 });
  caller.abort();
  assert.equal(callerScope.signal.aborted, true);
  assert.equal(callerScope.getCause(), "caller");
  assert.equal(getToolAbortCause(callerScope.signal), "caller");
  assert.equal(callerScope.isDeadlineExceeded(), false);
  callerScope.cleanup();
  callerScope.cleanup();

  const deadlineScope = createToolAbortScope({ deadlineMs: 5 });
  await new Promise<void>((resolve) => {
    if (deadlineScope.signal.aborted) {
      resolve();
      return;
    }
    deadlineScope.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  assert.equal(deadlineScope.getCause(), "deadline");
  assert.equal(getToolAbortCause(deadlineScope.signal), "deadline");
  assert.equal(deadlineScope.isDeadlineExceeded(), true);
  assert.throws(
    () => throwIfToolAborted(deadlineScope.signal),
    (error: unknown) => error instanceof ToolAbortError
      && error.cause === "deadline"
      && error.code === "timeout",
  );
  deadlineScope.cleanup();
});

test("JSON payload helper produces bounded, valid JSON for unknown values", () => {
  const value: { bigint: bigint; self?: unknown } = { bigint: 42n };
  value.self = value;
  const payload = serializeJsonPayload(value);
  assert.deepEqual(JSON.parse(payload), { bigint: "42n", self: "[Circular]" });
  assert.equal(Buffer.byteLength(payload, "utf8") <= DEFAULT_TOOL_PAYLOAD_MAX_BYTES, true);

  assert.throws(
    () => serializeJsonPayload("x".repeat(DEFAULT_TOOL_PAYLOAD_MAX_BYTES), 100),
    (error: unknown) => error instanceof JsonPayloadError && error.code === "payload_too_large",
  );
});

test("ToolOperationError keeps redacted structured details inside the normal envelope", async () => {
  const registry = new ToolRegistry([{
    name: "structured",
    description: "structured error fixture",
    parameters: { type: "object", additionalProperties: false },
    confirmation: { type: "never" },
    validate: () => ({}),
    execute: () => {
      throw new ToolOperationError("structured_error", "failed known-secret", {
        reason: "known-secret",
        nested: { value: "known-secret" },
      });
    },
  }], { secretRedactor: createSecretRedactor("known-secret") });

  const result = await registry.execute({
    toolCallId: "call-1",
    name: "structured",
    argumentsJson: "{}",
  });
  assert.equal(result.status, "error");
  assert.equal(result.code, "structured_error");
  assert.equal(result.content.includes("known-secret"), false);
  assert.deepEqual(JSON.parse(result.content), {
    message: "failed [REDACTED]",
    details: {
      reason: "[REDACTED]",
      nested: { value: "[REDACTED]" },
    },
  });
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= 64 * 1024, true);
});

test("deadline ToolAbortError is a timeout result rather than an aborted result", async () => {
  const registry = new ToolRegistry([{
    name: "deadline",
    description: "deadline fixture",
    parameters: { type: "object", additionalProperties: false },
    confirmation: { type: "never" },
    validate: () => ({}),
    execute: () => {
      throw new ToolAbortError("deadline");
    },
  }]);

  const result = await registry.execute({
    toolCallId: "call-timeout",
    name: "deadline",
    argumentsJson: "{}",
  });
  assert.equal(result.status, "error");
  assert.equal(result.code, "timeout");
});

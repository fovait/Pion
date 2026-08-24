import assert from "node:assert/strict";
import test from "node:test";
import {
  createAbortedToolResult,
  DEFAULT_TOOL_RESULT_MAX_BYTES,
  MAX_TOOL_CALL_ID_BYTES,
  MAX_TOOL_NAME_BYTES,
  MIN_TOOL_RESULT_MAX_BYTES,
  TOOL_RESULT_TRUNCATION_MARKER,
  limitToolResultEnvelope,
  ToolConfirmationError,
  ToolExecutionAbortedError,
  ToolRegistryInternalError,
  ToolRegistryValidationError,
  ToolRegistry,
  type ToolDefinition,
  validateToolCallMetadata,
} from "../../src/tools/registry.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import type { ToolCall } from "../../src/agent/messages.ts";

const parameters = { type: "object", additionalProperties: false };

function call(
  name: string,
  argumentsJson = "{}",
  toolCallId = "call-1",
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
    description: `${name} test tool`,
    parameters,
    confirmation: { type: "never" },
    validate,
    execute,
    ...extra,
  };
}

function alwaysConfirmation<TArgs>(): NonNullable<ToolDefinition<TArgs>["confirmation"]> {
  return { type: "always", describeTarget: () => "write target" };
}

function rawDefinition(confirmation: unknown, includeConfirmation = true): ToolDefinition<unknown> {
  const definition: Record<string, unknown> = {
    name: "invalid-confirmation",
    description: "invalid confirmation test tool",
    parameters,
    validate: (value: unknown) => value,
    execute: async () => "must not execute",
  };
  if (includeConfirmation) {
    definition.confirmation = confirmation;
  }
  return definition as unknown as ToolDefinition<unknown>;
}

test("getToolSpecs projects only provider metadata", () => {
  const registry = new ToolRegistry([
    tool("private", async () => "ok", undefined, {
      confirmation: alwaysConfirmation(),
      maxResultBytes: MIN_TOOL_RESULT_MAX_BYTES,
    }),
  ]);

  const specs = registry.getToolSpecs();
  assert.deepEqual(specs, [{ name: "private", description: "private test tool", parameters }]);
  assert.equal("execute" in specs[0], false);
  assert.equal("validate" in specs[0], false);
  assert.equal("confirmation" in specs[0], false);
  assert.equal("maxResultBytes" in specs[0], false);
});

test("tool definitions require a strict, fail-closed confirmation policy", () => {
  const invalidDefinitions = [
    rawDefinition(undefined, false),
    rawDefinition(null),
    rawDefinition([]),
    rawDefinition({ type: "unknown" }),
    rawDefinition({ type: "never", extra: true }),
    rawDefinition({ type: "always" }),
    rawDefinition({ type: "always", describeTarget: "not-a-function" }),
    rawDefinition({ type: "always", describeTarget: () => "target", extra: true }),
  ];

  for (const definition of invalidDefinitions) {
    assert.throws(
      () => new ToolRegistry([definition]),
      (error: unknown) => error instanceof ToolRegistryValidationError,
    );
  }
});

test("limitToolResultEnvelope validates metadata and bounds every result envelope", () => {
  const base = {
    toolCallId: "x".repeat(MAX_TOOL_CALL_ID_BYTES),
    name: "n".repeat(MAX_TOOL_NAME_BYTES),
    status: "success" as const,
    isError: false as const,
    content: "🙂".repeat(10_000),
    truncated: false,
  };
  const bounded = limitToolResultEnvelope(base, MIN_TOOL_RESULT_MAX_BYTES);
  assert.equal(bounded.status, "success");
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.content.endsWith(TOOL_RESULT_TRUNCATION_MARKER), true);
  assert.equal(
    Buffer.byteLength(JSON.stringify(bounded), "utf8") <= MIN_TOOL_RESULT_MAX_BYTES,
    true,
  );

  assert.throws(
    () => limitToolResultEnvelope({ ...base, toolCallId: "x".repeat(MAX_TOOL_CALL_ID_BYTES + 1) }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
  assert.throws(
    () => limitToolResultEnvelope({
      ...base,
      status: "error",
      isError: true,
      code: "INVALID-CODE",
    } as never),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
});

test("tool-call metadata validation is reusable and bounded", () => {
  assert.deepEqual(
    validateToolCallMetadata({
      toolCallId: "call-1",
      name: "read_file",
      argumentsJson: "{}",
    }),
    { toolCallId: "call-1", name: "read_file" },
  );
  assert.throws(
    () => validateToolCallMetadata({ toolCallId: "", name: "read_file" }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
  assert.throws(
    () => validateToolCallMetadata({ toolCallId: "call-1", name: "read.file" }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
  assert.throws(
    () => validateToolCallMetadata({
      toolCallId: "call-1",
      name: "n".repeat(MAX_TOOL_NAME_BYTES + 1),
    }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
  assert.throws(
    () => validateToolCallMetadata({
      toolCallId: "🙂".repeat(Math.floor(MAX_TOOL_CALL_ID_BYTES / 4) + 1),
      name: "read_file",
    }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
});

test("invalid metadata is rejected before even a pre-aborted result", async () => {
  const controller = new AbortController();
  controller.abort();
  const registry = new ToolRegistry([tool("read_file", async () => "ok")]);

  await assert.rejects(
    registry.execute({ toolCallId: "", name: "read_file", argumentsJson: "{}" }, {
      signal: controller.signal,
    }),
    (error: unknown) => error instanceof ToolRegistryValidationError
      && error.code === "invalid_tool_metadata",
  );
  assert.throws(
    () => createAbortedToolResult({
      toolCallId: "call-1",
      name: "bad.name",
      argumentsJson: "{}",
    }),
    (error: unknown) => error instanceof ToolRegistryValidationError,
  );
});

test("denied and aborted results honor the definition envelope limit", async () => {
  const registry = new ToolRegistry([
    tool("write", async () => "changed", undefined, {
      confirmation: alwaysConfirmation(),
      maxResultBytes: MIN_TOOL_RESULT_MAX_BYTES,
    }),
  ]);

  const denied = await registry.execute(call("write"), { confirmation: () => "n" });
  assert.equal(denied.status, "denied");
  assert.equal(Buffer.byteLength(JSON.stringify(denied), "utf8") <= MIN_TOOL_RESULT_MAX_BYTES, true);

  const controller = new AbortController();
  controller.abort();
  const aborted = await registry.execute(call("write"), { signal: controller.signal });
  assert.equal(aborted.status, "aborted");
  assert.equal(Buffer.byteLength(JSON.stringify(aborted), "utf8") <= MIN_TOOL_RESULT_MAX_BYTES, true);
});

test("the minimum envelope fits the largest legal tool metadata", async () => {
  const name = "n".repeat(MAX_TOOL_NAME_BYTES);
  const toolCallId = "x".repeat(MAX_TOOL_CALL_ID_BYTES);
  const registry = new ToolRegistry([
    tool(name, async () => "changed", undefined, {
      maxResultBytes: MIN_TOOL_RESULT_MAX_BYTES,
    }),
  ]);
  const controller = new AbortController();
  controller.abort();
  const result = await registry.execute({
    toolCallId,
    name,
    argumentsJson: "{}",
  }, { signal: controller.signal });
  assert.equal(result.status, "aborted");
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= MIN_TOOL_RESULT_MAX_BYTES, true);
});

test("invalid or oversized tool error codes normalize to tool_error", async () => {
  const registry = new ToolRegistry([
    tool("bad-code", async () => {
      throw Object.assign(new Error("failed"), { code: "A".repeat(65) });
    }),
  ]);
  const result = await registry.execute(call("bad-code"));
  assert.equal(result.status, "error");
  assert.equal(result.code, "tool_error");
});

test("registry standardizes unknown tools, malformed JSON, and validation errors", async () => {
  const registry = new ToolRegistry([
    tool(
      "typed",
      async () => "never",
      (value: unknown): { value: string } => {
        if (typeof value !== "object" || value === null || !("value" in value)) {
          throw new TypeError("value is required");
        }
        return { value: String(value.value) };
      },
    ),
  ]);

  const unknown = await registry.execute(call("missing"));
  assert.equal(unknown.status, "error");
  assert.equal(unknown.code, "unknown_tool");

  const malformed = await registry.execute(call("typed", "{"));
  assert.equal(malformed.status, "error");
  assert.equal(malformed.code, "invalid_arguments");

  const invalid = await registry.execute(call("typed", "{}"));
  assert.equal(invalid.status, "error");
  assert.equal(invalid.code, "invalid_arguments");
});

test("registry turns tool exceptions into model-visible bounded errors", async () => {
  const registry = new ToolRegistry([
    tool("fails", async () => {
      throw Object.assign(new Error("known-secret leaked"), { code: "read_failed" });
    }),
  ], {
    secretRedactor: createSecretRedactor("known-secret"),
  });

  const result = await registry.execute(call("fails"));
  assert.deepEqual(result, {
    toolCallId: "call-1",
    name: "fails",
    status: "error",
    isError: true,
    code: "read_failed",
    content: `tool execution failed: ${REDACTED_SECRET} leaked`,
    truncated: false,
  });
});

test("registry bounds serialized UTF-8 output without splitting a code point", async () => {
  const registry = new ToolRegistry([
    tool("large", async () => "🙂".repeat(DEFAULT_TOOL_RESULT_MAX_BYTES)),
  ]);

  const result = await registry.execute(call("large"));
  assert.equal(result.status, "success");
  assert.equal(result.truncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= DEFAULT_TOOL_RESULT_MAX_BYTES, true);
  assert.equal(result.content.endsWith(TOOL_RESULT_TRUNCATION_MARKER), true);
  assert.equal(result.content.endsWith("\uD83D"), false);
  const contentWithoutMarker = result.content.slice(0, -TOOL_RESULT_TRUNCATION_MARKER.length);
  assert.equal([...contentWithoutMarker].every((character) => character === "🙂"), true);
});

test("registry rejects a result limit below the stable envelope minimum", () => {
  assert.throws(
    () => new ToolRegistry([tool("too-small", async () => "x", undefined, {
      maxResultBytes: MIN_TOOL_RESULT_MAX_BYTES - 1,
    })]),
    new RegExp(`>= ${MIN_TOOL_RESULT_MAX_BYTES}`),
  );
});

test("truncation preserves the error status and code in the bounded envelope", async () => {
  const registry = new ToolRegistry([
    tool("large-error", async () => {
      throw Object.assign(new Error("🙂".repeat(10_000)), { code: "fixture_error" });
    }, undefined, { maxResultBytes: MIN_TOOL_RESULT_MAX_BYTES }),
  ]);

  const result = await registry.execute(call("large-error"));
  assert.equal(result.status, "error");
  assert.equal(result.code, "fixture_error");
  assert.equal(result.truncated, true);
  assert.equal(result.content.endsWith(TOOL_RESULT_TRUNCATION_MARKER), true);
  assert.equal(Buffer.byteLength(JSON.stringify(result), "utf8") <= MIN_TOOL_RESULT_MAX_BYTES, true);
});

test("confirmation approves only exact y/Y and never calls a denied tool", async () => {
  let executions = 0;
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return { changed: true };
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  for (const answer of ["n", "", "yes", " y", null, undefined]) {
    const result = await registry.execute(call("write", JSON.stringify({ answer }), `call-${executions}`), {
      confirmation: () => answer,
    });
    assert.equal(result.status, "denied");
    assert.equal(result.code, "confirmation_denied");
  }
  assert.equal(executions, 0);

  const approved = await registry.execute(call("write"), { confirmation: () => "y" });
  assert.equal(approved.status, "success");
  assert.equal(executions, 1);

  const uppercase = await registry.execute(call("write", "{}", "call-upper"), {
    confirmation: () => "Y",
  });
  assert.equal(uppercase.status, "success");
  assert.equal(executions, 2);
});

test("confirmation defaults to denied when no callback is supplied", async () => {
  let executions = 0;
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  const result = await registry.execute(call("write"));
  assert.equal(result.status, "denied");
  assert.equal(executions, 0);
});

test("confirmation callback failures are infrastructure errors, not denials", async () => {
  let executions = 0;
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  await assert.rejects(
    registry.execute(call("write"), {
      confirmation: () => {
        throw new Error("input stream failed");
      },
    }),
    (error: unknown) => error instanceof ToolConfirmationError
      && error.code === "confirmation_error",
  );
  assert.equal(executions, 0);
});

test("confirmation receives only a redacted target and stable call identity", async () => {
  let seenRequest: unknown;
  let seenHookRequest: unknown;
  let executions = 0;
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, (value: unknown): { path: string } => {
      if (typeof value !== "object" || value === null || !("path" in value)
        || typeof value.path !== "string") {
        throw new TypeError("path is required");
      }
      return { path: value.path };
    }, {
      confirmation: {
        type: "always",
        describeTarget: (args) => `write ${args.path} known-secret`,
      },
    }),
  ], { secretRedactor: createSecretRedactor("known-secret") });

  const result = await registry.execute(call("write", JSON.stringify({ path: "known-secret.txt" })), {
    onConfirmationRequired: (request) => {
      seenHookRequest = request;
    },
    confirmation: (request) => {
      seenRequest = request;
      return "y";
    },
  });
  assert.equal(result.status, "success");
  assert.equal(executions, 1);
  assert.deepEqual(Object.keys(seenRequest as object).sort(), ["name", "target", "toolCallId"]);
  assert.deepEqual(seenRequest, {
    toolCallId: "call-1",
    name: "write",
    target: `write ${REDACTED_SECRET}.txt ${REDACTED_SECRET}`,
  });
  assert.deepEqual(seenHookRequest, seenRequest);
});

test("observation hooks run in order and expose no arguments or execute function", async () => {
  const events: string[] = [];
  const registry = new ToolRegistry([
    tool("write", async () => {
      events.push("execute");
      return "changed";
    }, (value: unknown): { path: string } => {
      if (typeof value !== "object" || value === null || !("path" in value)
        || typeof value.path !== "string") {
        throw new TypeError("path is required");
      }
      return { path: value.path };
    }, {
      confirmation: {
        type: "always",
        describeTarget: (args) => `write ${args.path}`,
      },
    }),
  ]);

  const result = await registry.execute(call("write", JSON.stringify({ path: "file.txt" })), {
    onConfirmationRequired: (request) => {
      events.push("confirmation-required");
      assert.deepEqual(Object.keys(request).sort(), ["name", "target", "toolCallId"]);
    },
    confirmation: () => {
      events.push("confirmation-callback");
      return "y";
    },
    onStarted: (request) => {
      events.push("started");
      assert.deepEqual(Object.keys(request).sort(), ["name", "toolCallId"]);
    },
  });

  assert.equal(result.status, "success");
  assert.deepEqual(events, [
    "confirmation-required",
    "confirmation-callback",
    "started",
    "execute",
  ]);
});

test("denied confirmation emits no started hook", async () => {
  let confirmationRequired = 0;
  let started = 0;
  let executions = 0;
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  const result = await registry.execute(call("write"), {
    onConfirmationRequired: () => {
      confirmationRequired += 1;
    },
    confirmation: () => "n",
    onStarted: () => {
      started += 1;
    },
  });
  assert.equal(result.status, "denied");
  assert.equal(confirmationRequired, 1);
  assert.equal(started, 0);
  assert.equal(executions, 0);
});

test("pre-abort emits neither observation hook", async () => {
  let confirmationRequired = 0;
  let started = 0;
  const controller = new AbortController();
  controller.abort();
  const registry = new ToolRegistry([
    tool("write", async () => "changed", undefined, { confirmation: alwaysConfirmation() }),
  ]);

  const result = await registry.execute(call("write"), {
    signal: controller.signal,
    onConfirmationRequired: () => {
      confirmationRequired += 1;
    },
    onStarted: () => {
      started += 1;
    },
  });
  assert.equal(result.status, "aborted");
  assert.equal(confirmationRequired, 0);
  assert.equal(started, 0);
});

test("observation hook failures are internal errors and prevent execution", async () => {
  let executions = 0;
  const confirmationRegistry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  await assert.rejects(
    confirmationRegistry.execute(call("write"), {
      onConfirmationRequired: () => {
        throw new Error("UI unavailable");
      },
      confirmation: () => "y",
    }),
    (error: unknown) => error instanceof ToolRegistryInternalError
      && error.code === "internal_error",
  );
  assert.equal(executions, 0);

  const startedRegistry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }),
  ]);
  await assert.rejects(
    startedRegistry.execute(call("write"), {
      onStarted: () => {
        throw new Error("observer unavailable");
      },
    }),
    (error: unknown) => error instanceof ToolRegistryInternalError
      && error.code === "internal_error",
  );
  assert.equal(executions, 0);
});

test("abort during confirmation returns aborted and never executes the side effect", async () => {
  let executions = 0;
  let confirmationStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    confirmationStarted = resolve;
  });
  const controller = new AbortController();
  const registry = new ToolRegistry([
    tool("write", async () => {
      executions += 1;
      return "changed";
    }, undefined, { confirmation: alwaysConfirmation() }),
  ]);

  const resultPromise = registry.execute(call("write"), {
    signal: controller.signal,
    confirmation: async () => {
      confirmationStarted();
      await new Promise<void>(() => undefined);
      return "y";
    },
  });
  await started;
  controller.abort();
  const result = await resultPromise;

  assert.deepEqual(result, createAbortedToolResult(call("write")));
  assert.equal(executions, 0);
});

test("a tool that resolves successfully after abort remains successful", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const registry = new ToolRegistry([
    tool("side-effect", async () => {
      await pending;
      return { changed: true };
    }),
  ]);

  const resultPromise = registry.execute(call("side-effect"), { signal: controller.signal });
  controller.abort();
  release();
  const result = await resultPromise;
  assert.equal(result.status, "success");
  assert.equal(result.isError, false);
});

test("an ordinary execution error after abort remains a tool error", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const controller = new AbortController();
  const registry = new ToolRegistry([
    tool("fails-late", async () => {
      await pending;
      throw new Error("late failure");
    }),
  ]);

  const resultPromise = registry.execute(call("fails-late"), { signal: controller.signal });
  controller.abort();
  release();
  const result = await resultPromise;
  assert.equal(result.status, "error");
  assert.equal(result.code, "tool_error");
});

test("abort result is finalized for an unstarted call", () => {
  assert.deepEqual(createAbortedToolResult(call("write", "{}", "call-2")), {
    toolCallId: "call-2",
    name: "write",
    status: "aborted",
    isError: true,
    code: "aborted",
    content: "tool execution was aborted before it completed",
    truncated: false,
  });
  assert.equal(new ToolExecutionAbortedError().name, "ToolExecutionAbortedError");
});

test("known secret is redacted while unknown sensitive values remain explicitly out of scope", async () => {
  const registry = new ToolRegistry([
    tool("echo", async () => ({ known: "provider-key", unknown: "opaque-value" })),
  ], { secretRedactor: createSecretRedactor("provider-key") });

  const result = await registry.execute(call("echo"));
  assert.equal(result.status, "success");
  assert.equal(result.content.includes(REDACTED_SECRET), true);
  assert.equal(result.content.includes("opaque-value"), true);
});

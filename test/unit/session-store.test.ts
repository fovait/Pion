import { strict as assert } from "node:assert";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentMessage, ToolResult } from "../../src/agent/messages.ts";
import { createSecretRedactor } from "../../src/security/redaction.ts";
import {
  createJsonlSessionStore,
  MAX_SESSION_RECORD_BYTES,
  SessionError,
  type SessionStore,
} from "../../src/session/store.ts";

const identityRedactor = (value: string): string => value;

function successResult(toolCallId: string, name: string): ToolResult {
  return {
    toolCallId,
    name,
    status: "success",
    isError: false,
    content: "ok",
    truncated: false,
  };
}

function resultFor(
  toolCallId: string,
  name: string,
  status: "success" | "error" | "denied" | "aborted",
): ToolResult {
  if (status === "success") {
    return successResult(toolCallId, name);
  }
  if (status === "error") {
    return {
      toolCallId,
      name,
      status,
      isError: true,
      code: "tool_error",
      content: status,
      truncated: false,
    };
  }
  if (status === "denied") {
    return {
      toolCallId,
      name,
      status,
      isError: true,
      code: "confirmation_denied",
      content: status,
      truncated: false,
    };
  }
  return {
    toolCallId,
    name,
    status,
    isError: true,
    code: "aborted",
    content: status,
    truncated: false,
  };
}

function toolPair(
  toolCallId: string,
  name: string,
  status: "success" | "error" | "denied" | "aborted" = "success",
): readonly [AgentMessage, AgentMessage] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [{ toolCallId, name, argumentsJson: "{}" }],
    },
    {
      role: "tool",
      toolCallId,
      name,
      result: resultFor(toolCallId, name, status),
    },
  ];
}

function isSessionError(error: unknown): boolean {
  return error instanceof SessionError && error.code === "session_error";
}

async function makeStore(
  cwd: string,
  sessionId = "session-1",
  redactor = identityRedactor,
): Promise<SessionStore> {
  return createJsonlSessionStore({ cwd, sessionId, secretRedactor: redactor });
}

async function makeWorkspace(t: TestContext, prefix = "pion-session-"): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  t.after(async () => {
    await rm(cwd, { recursive: true, force: true });
  });
  return cwd;
}

async function expectSessionError(action: () => Promise<unknown>): Promise<void> {
  await assert.rejects(action, isSessionError);
}

async function writeRawSession(store: SessionStore, contents: string | Uint8Array): Promise<void> {
  await mkdir(dirname(store.filePath), { recursive: true });
  await writeFile(store.filePath, contents);
}

test("requires an explicit redactor and generates a safe default id", async (t) => {
  const cwd = await makeWorkspace(t);
  await assert.rejects(
    () => createJsonlSessionStore({ cwd } as never),
    isSessionError,
  );
  const store = await createJsonlSessionStore({ cwd, secretRedactor: identityRedactor });
  assert.match(store.sessionId, /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u);
  assert.equal(
    store.filePath,
    join(await realpath(cwd), ".pion", "sessions", `${store.sessionId}.jsonl`),
  );
});

test("creates no directories on missing load and restores a versioned linear history", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd);

  assert.deepEqual(await store.load(), []);
  await assert.rejects(stat(join(cwd, ".pion")), { code: "ENOENT" });

  const firstPair = toolPair("call-1", "read_file");
  const secondPair = toolPair("call-2", "run_command", "denied");
  const thirdPair = toolPair("call-3", "web_fetch", "aborted");
  const messages: AgentMessage[] = [
    { role: "system", content: "system" },
    { role: "user", content: "inspect" },
    ...firstPair,
    ...secondPair,
    ...thirdPair,
    { role: "assistant", content: "finished" },
  ];
  await store.appendBatch(messages);

  const lines = (await readFile(store.filePath, "utf8")).trimEnd().split("\n");
  assert.equal(lines.length, messages.length);
  for (const line of lines) {
    const record = JSON.parse(line) as Record<string, unknown>;
    assert.deepEqual(Object.keys(record).sort(), ["message", "type", "version"]);
    assert.equal(record.version, 1);
    assert.equal(record.type, "message");
  }

  if (process.platform !== "win32") {
    const directoryMode = (await stat(join(cwd, ".pion", "sessions"))).mode & 0o777;
    const fileMode = (await stat(store.filePath)).mode & 0o777;
    assert.equal(directoryMode, 0o700);
    assert.equal(fileMode, 0o600);
  }

  const restored = await makeStore(cwd, store.sessionId);
  assert.deepEqual(await restored.load(), messages);
});

test("appends one payload, requires load, supports empty batches, and redacts known secrets", async (t) => {
  const cwd = await makeWorkspace(t);
  const redactor = createSecretRedactor("KNOWN_SECRET");
  const store = await makeStore(cwd, "redacted", redactor);
  const message: AgentMessage = {
    role: "user",
    content: "KNOWN_SECRET and UNDECLARED_VALUE",
  };

  await expectSessionError(() => store.appendBatch([message]));
  await store.load();
  await store.appendBatch([]);
  await store.appendBatch([message]);

  const persisted = await readFile(store.filePath, "utf8");
  assert.equal(persisted.includes("KNOWN_SECRET"), false);
  assert.equal(persisted.includes("[REDACTED]"), true);
  assert.equal(persisted.includes("UNDECLARED_VALUE"), true);
  assert.deepEqual(await store.load(), [{ role: "user", content: "[REDACTED] and UNDECLARED_VALUE" }]);
});

test("redacts every persistable message payload field and fails closed on invalid redacted metadata", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "all-fields", createSecretRedactor("KNOWN_SECRET"));
  await store.load();
  await store.appendBatch([
    { role: "system", content: "system KNOWN_SECRET" },
    { role: "user", content: "user KNOWN_SECRET" },
    {
      role: "assistant",
      content: "assistant KNOWN_SECRET",
      toolCalls: [{
        toolCallId: "call-1",
        name: "read_file",
        argumentsJson: "{\"path\":\"KNOWN_SECRET\"}",
      }],
    },
    {
      role: "tool",
      toolCallId: "call-1",
      name: "read_file",
      result: {
        toolCallId: "call-1",
        name: "read_file",
        status: "error",
        isError: true,
        code: "tool_error",
        content: "result KNOWN_SECRET and UNDECLARED_VALUE",
        truncated: false,
      },
    },
  ]);

  const persisted = await readFile(store.filePath, "utf8");
  assert.equal(persisted.includes("KNOWN_SECRET"), false);
  assert.equal(persisted.includes("UNDECLARED_VALUE"), true);
  assert.equal((persisted.match(/\[REDACTED\]/gu) ?? []).length, 5);

  const invalidMetadata = await makeStore(
    cwd,
    "invalid-redacted-code",
    createSecretRedactor("secret"),
  );
  await invalidMetadata.load();
  await expectSessionError(() => invalidMetadata.appendBatch([
    {
      role: "assistant",
      content: "",
      toolCalls: [{ toolCallId: "call-2", name: "read_file", argumentsJson: "{}" }],
    },
    {
      role: "tool",
      toolCallId: "call-2",
      name: "read_file",
      result: {
        toolCallId: "call-2",
        name: "read_file",
        status: "error",
        isError: true,
        code: "secret_error",
        content: "error",
        truncated: false,
      },
    },
  ]));
  await assert.rejects(stat(invalidMetadata.filePath), { code: "ENOENT" });
});

test("accepts CRLF and adds a separator when a valid file has no trailing newline", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "no-tail-newline");
  const first = JSON.stringify({
    version: 1,
    type: "message",
    message: { role: "user", content: "first" },
  });
  await writeRawSession(store, `${first}\r\n`);
  await store.load();
  await store.appendBatch([{ role: "user", content: "second" }]);
  assert.deepEqual(await store.load(), [
    { role: "user", content: "first" },
    { role: "user", content: "second" },
  ]);

  const noNewline = await makeStore(cwd, "no-tail-newline");
  await writeRawSession(noNewline, first);
  await noNewline.load();
  await noNewline.appendBatch([{ role: "user", content: "second" }]);
  assert.deepEqual(await noNewline.load(), [
    { role: "user", content: "first" },
    { role: "user", content: "second" },
  ]);
});

test("persists all four finalized tool-result statuses and keeps returned history isolated", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "statuses");
  await store.load();

  const statuses = ["success", "error", "denied", "aborted"] as const;
  const messages: AgentMessage[] = [];
  statuses.forEach((status, index) => messages.push(...toolPair(`status-${index}`, `tool_${index}`, status)));
  await store.appendBatch(messages);

  const loaded = await store.load();
  assert.deepEqual(
    loaded.filter((message): message is Extract<AgentMessage, { role: "tool" }> => message.role === "tool")
      .map((message) => message.result.status),
    statuses,
  );
  (loaded as AgentMessage[]).splice(0, 1);
  assert.equal((await store.load()).length, messages.length);
});

test("rejects malformed records, unknown versions, empty lines, and invalid UTF-8", async (t) => {
  const cwd = await makeWorkspace(t);
  const cases = [
    "not-json\n",
    "\n",
    `${JSON.stringify({ version: 2, type: "message", message: { role: "user", content: "x" } })}\n`,
    `${JSON.stringify({ version: 1, type: "message", message: { role: "user", content: "x" }, extra: true })}\n`,
    `${JSON.stringify({ version: 1, type: "message", message: { role: "assistant", content: "x", toolCalls: [] } })}\n\n`,
  ];
  for (const [index, contents] of cases.entries()) {
    const store = await makeStore(cwd, `bad-${index}`);
    await writeRawSession(store, contents);
    await expectSessionError(() => store.load());
  }

  const invalidUtf8 = await makeStore(cwd, "invalid-utf8");
  await writeRawSession(invalidUtf8, Buffer.from([0x7b, 0xff, 0x7d, 0x0a]));
  await expectSessionError(() => invalidUtf8.load());
});

test("accepts an exact-limit record and rejects an over-sized record", async (t) => {
  const exactCwd = await makeWorkspace(t, "pion-session-exact-");
  const exact = await makeStore(exactCwd, "exact-limit");
  await exact.load();
  const emptyRecordBytes = Buffer.byteLength(JSON.stringify({
    version: 1,
    type: "message",
    message: { role: "user", content: "" },
  }), "utf8");
  const exactContent = "x".repeat(MAX_SESSION_RECORD_BYTES - emptyRecordBytes);
  await exact.appendBatch([{ role: "user", content: exactContent }]);
  assert.equal(
    Buffer.byteLength((await readFile(exact.filePath, "utf8")).trimEnd(), "utf8"),
    MAX_SESSION_RECORD_BYTES,
  );
  assert.equal((await exact.load())[0]?.role, "user");

  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "too-large");
  await store.load();
  await expectSessionError(() => store.appendBatch([
    { role: "user", content: "x".repeat(2 * 1024 * 1024) },
  ]));
  await assert.rejects(stat(join(cwd, ".pion")), { code: "ENOENT" });
});

test("rejects traversal ids, symlink targets, escaped parents, and non-regular targets", async (t) => {
  const cwd = await makeWorkspace(t);
  await assert.rejects(
    () => createJsonlSessionStore({ cwd, sessionId: "../escape", secretRedactor: identityRedactor }),
    isSessionError,
  );

  const symlinkStore = await makeStore(cwd, "symlink");
  const outside = join(cwd, "outside.jsonl");
  await writeFile(outside, "outside\n");
  await mkdir(dirname(symlinkStore.filePath), { recursive: true });
  await symlink(outside, symlinkStore.filePath);
  await expectSessionError(() => symlinkStore.load());

  const directoryStore = await makeStore(cwd, "directory");
  await mkdir(directoryStore.filePath, { recursive: true });
  await expectSessionError(() => directoryStore.load());

  const parentCwd = await makeWorkspace(t, "pion-session-parent-");
  const escapedParent = await makeWorkspace(t, "pion-session-outside-");
  const parentSymlinkStore = await makeStore(parentCwd, "parent-link");
  await symlink(escapedParent, join(parentCwd, ".pion"));
  await expectSessionError(() => parentSymlinkStore.load());

  const sessionsCwd = await makeWorkspace(t, "pion-session-parent-");
  const sessionsOutside = await makeWorkspace(t, "pion-session-outside-");
  const sessionsSymlinkStore = await makeStore(sessionsCwd, "sessions-link");
  await mkdir(join(sessionsCwd, ".pion"));
  await symlink(sessionsOutside, join(sessionsCwd, ".pion", "sessions"));
  await expectSessionError(() => sessionsSymlinkStore.load());
});

test("fails closed for a concurrent append and for an append target error", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "concurrent");
  await store.load();
  const first = store.appendBatch([{ role: "user", content: "first" }]);
  await expectSessionError(() => store.appendBatch([{ role: "user", content: "second" }]));
  await first;

  const broken = await makeStore(cwd, "broken");
  await broken.load();
  await mkdir(broken.filePath, { recursive: true });
  await expectSessionError(() => broken.appendBatch([{ role: "user", content: "cannot write" }]));
  await expectSessionError(() => broken.appendBatch([{ role: "user", content: "still cannot write" }]));
});

test("rejects every overlapping operation on one store instance", async (t) => {
  const cwd = await makeWorkspace(t);
  const store = await makeStore(cwd, "overlap");

  const firstLoad = store.load();
  await expectSessionError(() => store.load());
  await expectSessionError(() => store.appendBatch([]));
  await firstLoad;

  const firstAppend = store.appendBatch([{ role: "user", content: "first" }]);
  await expectSessionError(() => store.load());
  await firstAppend;

  assert.deepEqual(await store.load(), [{ role: "user", content: "first" }]);
});

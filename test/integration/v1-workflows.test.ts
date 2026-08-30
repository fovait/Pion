import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import type {
  AgentMessage,
  ToolCall,
  ToolMessage,
} from "../../src/agent/messages.ts";
import { PION_SYSTEM_SEED, runCli } from "../../src/cli/main.ts";
import type { TextOutput } from "../../src/cli/output.ts";
import type { LLMEvent } from "../../src/llm/types.ts";
import {
  validateMessageSequence,
  validateSessionRecord,
  type SessionRecord,
} from "../../src/session/store.ts";
import { ScriptedLLM } from "../fixtures/scripted-llm.ts";

const KNOWN_SECRET = "KNOWN_SECRET";
const SESSION_ID = "v1-workflow";
const TARGET_FILE = "target.txt";
const OLD_TEXT = 'const value = "before";';
const NEW_TEXT = 'const value = "after";';
const INITIAL_CONTENT = [
  OLD_TEXT,
  `const secret = "${KNOWN_SECRET}";`,
  "const keep = true;",
  "",
].join("\n");
const EXPECTED_CONTENT = INITIAL_CONTENT.replace(OLD_TEXT, NEW_TEXT);

const TOOL_NAMES = [
  "read_file",
  "list_directory",
  "grep",
  "write_file",
  "edit_file",
  "run_command",
  "web_fetch",
] as const;

class Sink implements TextOutput {
  value = "";
  private readonly onWrite: (chunk: string) => void;

  constructor(onWrite: (chunk: string) => void = () => undefined) {
    this.onWrite = onWrite;
  }

  write(chunk: string): void {
    this.value += chunk;
    this.onWrite(chunk);
  }
}

/** A controlled stdin that supplies a confirmation only after its prompt is visible. */
class ControlledInput extends Readable {
  answered = false;

  override _read(_size: number): void {
    // The test pushes input in response to the real readline prompt.
  }

  answer(value: string): void {
    if (this.answered) {
      return;
    }
    this.answered = true;
    this.push(`${value}\n`);
  }
}

interface ControlledStdio {
  readonly input: ControlledInput;
  readonly stdout: Sink;
  readonly stderr: Sink;
}

interface SessionSnapshot {
  readonly path: string;
  readonly raw: string;
  readonly records: readonly SessionRecord[];
  readonly messages: readonly AgentMessage[];
}

function controlledStdio(answer: string | undefined): ControlledStdio {
  const input = new ControlledInput();
  const stdout = new Sink();
  const stderr = new Sink((chunk) => {
    if (answer !== undefined && chunk.includes("Allow ") && !input.answered) {
      // Let readline finish installing its pending question before emitting
      // the answer. This remains a real readline instance in runCli.
      queueMicrotask(() => input.answer(answer));
    }
  });
  return { input, stdout, stderr };
}

function toolCall(
  toolCallId: string,
  name: string,
  args: Record<string, unknown>,
): ToolCall {
  return {
    toolCallId,
    name,
    argumentsJson: JSON.stringify(args),
  };
}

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

function editCall(toolCallId: string): ToolCall {
  return toolCall(toolCallId, "edit_file", {
    path: TARGET_FILE,
    old_text: OLD_TEXT,
    new_text: NEW_TEXT,
  });
}

function readCall(toolCallId: string): ToolCall {
  return toolCall(toolCallId, "read_file", { path: TARGET_FILE });
}

function listCall(toolCallId: string): ToolCall {
  return toolCall(toolCallId, "list_directory", { path: ".", recursive: false });
}

function optionsFor(
  cwd: string,
  llm: ScriptedLLM,
  stdio: ControlledStdio,
): Parameters<typeof runCli>[1] {
  return {
    cwd,
    apiKey: KNOWN_SECRET,
    terminal: false,
    streams: {
      stdin: stdio.input,
      stdout: stdio.stdout,
      stderr: stdio.stderr,
    },
    // Keep every other factory on the production path. In particular this
    // uses the real coding tools, ToolRegistry, and JSONL session store.
    factories: {
      createLlm: () => llm,
    },
  };
}

async function runWorkflow(
  cwd: string,
  prompt: string,
  llm: ScriptedLLM,
  answer?: string,
): Promise<ControlledStdio & { readonly code: number }> {
  const stdio = controlledStdio(answer);
  const code = await runCli(
    ["--session", SESSION_ID, prompt],
    optionsFor(cwd, llm, stdio),
  );
  return { ...stdio, code };
}

async function runNoSessionWorkflow(
  cwd: string,
  prompt: string,
  llm: ScriptedLLM,
  answer?: string,
): Promise<ControlledStdio & { readonly code: number }> {
  const stdio = controlledStdio(answer);
  const code = await runCli(
    ["--no-session", prompt],
    optionsFor(cwd, llm, stdio),
  );
  return { ...stdio, code };
}

async function listenLoopback(server: Server): Promise<string> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await closeServer(server);
    throw new Error("local HTTP fixture did not expose an address");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => {
      if (error !== undefined && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
        reject(error);
        return;
      }
      resolvePromise();
    });
  });
}

async function loadSession(cwd: string): Promise<SessionSnapshot> {
  const path = join(cwd, ".pion", "sessions", `${SESSION_ID}.jsonl`);
  const raw = await readFile(path, "utf8");
  assert.equal(raw.endsWith("\n"), true, "JSONL must end with one newline");
  const lines = raw.slice(0, -1).split("\n");
  assert.ok(lines.every((line) => line.length > 0), "JSONL must not contain empty records");

  const records = lines.map((line) => {
    const parsed: unknown = JSON.parse(line);
    const record = validateSessionRecord(parsed);
    assert.deepEqual(Object.keys(parsed as object).sort(), ["message", "type", "version"]);
    assertNoProviderFields(parsed);
    return record;
  });
  const messages = records.map((record) => record.message);
  validateMessageSequence(messages);
  assert.equal(raw.includes(KNOWN_SECRET), false, "known secret must not enter raw JSONL");
  assertToolCallResultPairs(messages);
  return { path, raw, records, messages };
}

function assertNoProviderFields(value: unknown, path = "record"): void {
  const forbidden = new Set([
    "delta",
    "choices",
    "finish_reason",
    "reasoning_content",
    "provider",
    "wire",
  ]);
  if (Array.isArray(value)) {
    value.forEach((entry, index) => assertNoProviderFields(entry, `${path}[${index}]`));
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    assert.equal(forbidden.has(key), false, `${path}.${key} must not be persisted`);
    assertNoProviderFields(child, `${path}.${key}`);
  }
}

function assertToolCallResultPairs(messages: readonly AgentMessage[]): void {
  const calls = new Map<string, ToolCall>();
  const results = new Map<string, ToolMessage>();

  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        assert.equal(calls.has(call.toolCallId), false, `duplicate tool call ${call.toolCallId}`);
        calls.set(call.toolCallId, call);
      }
    }
    if (message.role === "tool") {
      assert.equal(results.has(message.toolCallId), false, `duplicate tool result ${message.toolCallId}`);
      results.set(message.toolCallId, message);
    }
  }

  assert.equal(results.size, calls.size, "every finalized tool call needs one result");
  for (const [toolCallId, call] of calls) {
    const message = results.get(toolCallId);
    assert.ok(message, `missing tool result for ${toolCallId}`);
    assert.equal(message.name, call.name);
    assert.equal(message.result.toolCallId, toolCallId);
    assert.equal(message.result.name, call.name);
  }
}

function assertToolSpecs(llm: ScriptedLLM): void {
  const firstRequest = llm.requests[0];
  assert.ok(firstRequest, "the scripted model must receive an initial request");
  assert.deepEqual(firstRequest.tools.map((tool) => tool.name), TOOL_NAMES);
  for (const tool of firstRequest.tools) {
    assert.deepEqual(Object.keys(tool).sort(), ["description", "name", "parameters"]);
  }
}

function assertNoKnownSecret(...values: readonly string[]): void {
  for (const value of values) {
    assert.equal(value.includes(KNOWN_SECRET), false, "known secret leaked to CLI output");
  }
}

function assertCompleted(stderr: string): void {
  assert.match(stderr, /\[run [^\]]+\] completed\n/u);
  assert.doesNotMatch(stderr, /\[run [^\]]+\] failed/u);
}

function contentOf(message: AgentMessage | undefined): string | undefined {
  if (message === undefined || !("content" in message)) {
    return undefined;
  }
  return message.content;
}

function assistantToolCalls(message: AgentMessage | undefined): readonly ToolCall[] {
  if (message === undefined || message.role !== "assistant") {
    return [];
  }
  return message.toolCalls ?? [];
}

function toolMessages(messages: readonly AgentMessage[]): readonly ToolMessage[] {
  return messages.filter((message): message is ToolMessage => message.role === "tool");
}

function resultFromRequest(llm: ScriptedLLM, toolCallId: string): ToolMessage["result"] {
  const message = toolMessages(llm.requests.at(-1)?.messages ?? [])
    .find((candidate) => candidate.toolCallId === toolCallId);
  assert.ok(message, `model request is missing tool result ${toolCallId}`);
  return message.result;
}

test("V1 file workflows preserve production tools, session history, and confirmation boundaries", async (t: TestContext) => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-v1-workflow-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, TARGET_FILE), INITIAL_CONTENT, "utf8");

  const firstPrompt = "inspect workspace";
  const firstLlm = new ScriptedLLM([
    [done([listCall("list-1"), readCall("read-1")])],
    [text(`context ${KNOWN_SECRET}`), done()],
  ]);
  const first = await runWorkflow(cwd, firstPrompt, firstLlm);
  assert.equal(first.code, 0);
  assert.equal(firstLlm.requests.length, 2);
  assert.deepEqual(firstLlm.requests[0]?.messages, [
    PION_SYSTEM_SEED,
    { role: "user", content: firstPrompt },
  ]);
  assertToolSpecs(firstLlm);
  assert.equal(first.stderr.value.includes("confirmation required"), false);
  assert.equal(first.stderr.value.includes("Allow "), false);
  assertCompleted(first.stderr.value);
  assertNoKnownSecret(first.stdout.value, first.stderr.value, JSON.stringify(firstLlm.requests));
  assert.equal(await readFile(join(cwd, TARGET_FILE), "utf8"), INITIAL_CONTENT);

  const afterFirst = await loadSession(cwd);
  assert.equal(afterFirst.path, join(cwd, ".pion", "sessions", `${SESSION_ID}.jsonl`));
  assert.equal(afterFirst.records.length, 6);
  assert.deepEqual(afterFirst.messages.map((message) => message.role), [
    "system",
    "user",
    "assistant",
    "tool",
    "tool",
    "assistant",
  ]);
  const firstTools = toolMessages(afterFirst.messages);
  assert.deepEqual(firstTools.map((message) => [message.name, message.result.status]), [
    ["list_directory", "success"],
    ["read_file", "success"],
  ]);
  assert.equal(contentOf(afterFirst.messages.at(-1)), "context [REDACTED]");

  const secondPrompt = "review edit";
  const secondLlm = new ScriptedLLM([
    [done([readCall("read-2"), editCall("edit-2")])],
    [text(`denied ${KNOWN_SECRET}`), done()],
  ]);
  const second = await runWorkflow(cwd, secondPrompt, secondLlm, "n");
  assert.equal(second.code, 0);
  assert.equal(secondLlm.requests.length, 2, "denial must still continue to a model turn");
  assert.deepEqual(secondLlm.requests[0]?.messages, [
    ...afterFirst.messages,
    { role: "user", content: secondPrompt },
  ]);
  assertToolSpecs(secondLlm);
  const editTarget = `${join(cwd, TARGET_FILE)} (old ${Buffer.byteLength(OLD_TEXT)} bytes, new ${Buffer.byteLength(NEW_TEXT)} bytes)`;
  assert.equal(second.stderr.value.includes(`Allow edit_file: ${editTarget}? [y/N] `), true);
  assert.equal((second.stderr.value.match(/Allow edit_file:/gu) ?? []).length, 1);
  assert.equal(second.stderr.value.includes("Allow read_file:"), false);
  assert.match(second.stderr.value, /\[tool edit_file\] denied\n/u);
  assertCompleted(second.stderr.value);
  assertNoKnownSecret(second.stdout.value, second.stderr.value, JSON.stringify(secondLlm.requests));
  assert.equal(await readFile(join(cwd, TARGET_FILE), "utf8"), INITIAL_CONTENT);

  const afterSecond = await loadSession(cwd);
  assert.equal(afterSecond.records.length, 11);
  assert.deepEqual(secondLlm.requests[0]?.messages, [
    ...afterFirst.messages,
    { role: "user", content: secondPrompt },
  ]);
  const secondAdded = afterSecond.messages.slice(afterFirst.messages.length);
  assert.deepEqual(secondAdded.map((message) => message.role), [
    "user",
    "assistant",
    "tool",
    "tool",
    "assistant",
  ]);
  const secondAssistantCalls = assistantToolCalls(secondAdded[1]);
  assert.deepEqual(secondAssistantCalls.map((call) => call.name), ["read_file", "edit_file"]);
  const secondResults = toolMessages(secondAdded);
  assert.deepEqual(secondResults.map((message) => [message.name, message.result.status]), [
    ["read_file", "success"],
    ["edit_file", "denied"],
  ]);
  const deniedEdit = secondResults[1];
  assert.ok(deniedEdit !== undefined && deniedEdit.result.status === "denied");
  assert.equal(deniedEdit.result.code, "confirmation_denied");

  const thirdPrompt = "apply edit";
  const thirdLlm = new ScriptedLLM([
    [done([readCall("read-3"), editCall("edit-3")])],
    [text(`approved ${KNOWN_SECRET}`), done()],
  ]);
  const third = await runWorkflow(cwd, thirdPrompt, thirdLlm, "y");
  assert.equal(third.code, 0);
  assert.equal(thirdLlm.requests.length, 2);
  assert.deepEqual(thirdLlm.requests[0]?.messages, [
    ...afterSecond.messages,
    { role: "user", content: thirdPrompt },
  ]);
  assertToolSpecs(thirdLlm);
  assert.equal(third.stderr.value.includes(`Allow edit_file: ${editTarget}? [y/N] `), true);
  assert.equal((third.stderr.value.match(/Allow edit_file:/gu) ?? []).length, 1);
  assert.equal(third.stderr.value.includes("[tool edit_file] denied"), false);
  assert.match(third.stderr.value, /\[tool edit_file\] finished \(success\)\n/u);
  assertCompleted(third.stderr.value);
  assertNoKnownSecret(third.stdout.value, third.stderr.value, JSON.stringify(thirdLlm.requests));
  assert.equal(await readFile(join(cwd, TARGET_FILE), "utf8"), EXPECTED_CONTENT);

  const afterThird = await loadSession(cwd);
  assert.equal(afterThird.records.length, 16);
  const thirdAdded = afterThird.messages.slice(afterSecond.messages.length);
  assert.deepEqual(thirdAdded.map((message) => message.role), [
    "user",
    "assistant",
    "tool",
    "tool",
    "assistant",
  ]);
  const thirdResults = toolMessages(thirdAdded);
  assert.deepEqual(thirdResults.map((message) => [message.name, message.result.status]), [
    ["read_file", "success"],
    ["edit_file", "success"],
  ]);
  assert.equal(thirdResults[1]?.result.isError, false);
  assertToolCallResultPairs(afterThird.messages);
  assertNoKnownSecret(afterThird.raw);
  assert.equal(afterThird.raw.includes("text_delta"), false);
  assert.equal(afterThird.raw.includes("tool_call_delta"), false);

  await rm(cwd, { recursive: true, force: true });
  await assert.rejects(() => stat(cwd), { code: "ENOENT" });
});

test("V1 run_command workflows enforce production confirmation and preserve structured outcomes", async (t: TestContext) => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-v1-command-workflow-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));

  const marker = join(cwd, "run-command-marker.txt");
  const canonicalCwd = await realpath(cwd);
  const markerCommand = `${process.execPath} -e "require('node:fs').writeFileSync('run-command-marker.txt','executed')"`;
  const target = `run command ${markerCommand} (cwd ${resolve(cwd, ".")})`;

  const deniedLlm = new ScriptedLLM([
    [done([toolCall("command-denied", "run_command", { command: markerCommand, cwd: "." })])],
    [text("The command was denied; continuing safely."), done()],
  ]);
  const denied = await runNoSessionWorkflow(cwd, "run the marker command", deniedLlm, "n");
  assert.equal(denied.code, 0);
  assert.equal(deniedLlm.requests.length, 2, "denial must still continue to a model turn");
  assertToolSpecs(deniedLlm);
  assert.equal(denied.stderr.value.includes(`Allow run_command: ${target}? [y/N] `), true);
  assert.match(denied.stderr.value, /\[tool run_command\] denied\n/u);
  assertCompleted(denied.stderr.value);
  const deniedResult = resultFromRequest(deniedLlm, "command-denied");
  assert.equal(deniedResult.status, "denied");
  assert.equal(deniedResult.code, "confirmation_denied");
  await assert.rejects(() => stat(marker), { code: "ENOENT" });
  assertNoKnownSecret(denied.stdout.value, denied.stderr.value, JSON.stringify(deniedLlm.requests));

  const approvedLlm = new ScriptedLLM([
    [done([toolCall("command-approved", "run_command", { command: markerCommand, cwd: "." })])],
    [text("The marker command completed."), done()],
  ]);
  const approved = await runNoSessionWorkflow(cwd, "run the marker command", approvedLlm, "y");
  assert.equal(approved.code, 0);
  assert.equal(approvedLlm.requests.length, 2);
  assertToolSpecs(approvedLlm);
  assert.equal(approved.stderr.value.includes(`Allow run_command: ${target}? [y/N] `), true);
  assert.match(approved.stderr.value, /\[tool run_command\] finished \(success\)\n/u);
  assertCompleted(approved.stderr.value);
  assert.equal(await readFile(marker, "utf8"), "executed");
  const approvedResult = resultFromRequest(approvedLlm, "command-approved");
  assert.equal(approvedResult.status, "success");
  const approvedOutput = JSON.parse(approvedResult.content) as {
    readonly command?: string;
    readonly cwd?: string;
    readonly exitCode?: number | null;
  };
  assert.equal(approvedOutput.command, markerCommand);
  assert.equal(approvedOutput.cwd, canonicalCwd);
  assert.equal(approvedOutput.exitCode, 0);
  assertNoKnownSecret(approved.stdout.value, approved.stderr.value, JSON.stringify(approvedLlm.requests));

  const nonzeroCommand = `${process.execPath} -e "process.stdout.write('safe stdout'); process.stderr.write('safe stderr'); process.exitCode = 7"`;
  const nonzeroTarget = `run command ${nonzeroCommand} (cwd ${resolve(cwd, ".")})`;
  const nonzeroLlm = new ScriptedLLM([
    [done([toolCall("command-nonzero", "run_command", { command: nonzeroCommand })])],
    [text("I received the nonzero exit details and can continue."), done()],
  ]);
  const nonzero = await runNoSessionWorkflow(cwd, "run the failing command", nonzeroLlm, "y");
  assert.equal(nonzero.code, 0, "a model-visible command error can still complete the run");
  assert.equal(nonzeroLlm.requests.length, 2);
  assertToolSpecs(nonzeroLlm);
  assert.equal(nonzero.stderr.value.includes(`Allow run_command: ${nonzeroTarget}? [y/N] `), true);
  assert.match(nonzero.stderr.value, /\[tool run_command\] finished \(error\)\n/u);
  assertCompleted(nonzero.stderr.value);
  const nonzeroResult = resultFromRequest(nonzeroLlm, "command-nonzero");
  assert.equal(nonzeroResult.status, "error");
  assert.equal(nonzeroResult.code, "nonzero_exit");
  const nonzeroPayload = JSON.parse(nonzeroResult.content) as {
    readonly details?: {
      readonly command?: string;
      readonly exitCode?: number | null;
      readonly stdout?: string;
      readonly stderr?: string;
    };
  };
  assert.equal(nonzeroPayload.details?.command, nonzeroCommand);
  assert.equal(nonzeroPayload.details?.exitCode, 7);
  assert.equal(nonzeroPayload.details?.stdout, "safe stdout");
  assert.equal(nonzeroPayload.details?.stderr, "safe stderr");
  assertNoKnownSecret(nonzero.stdout.value, nonzero.stderr.value, JSON.stringify(nonzeroLlm.requests));
  await assert.rejects(() => stat(join(cwd, ".pion")), { code: "ENOENT" });
});

test("V1 web_fetch workflows enforce production confirmation and follow a same-origin redirect", async (t: TestContext) => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-v1-web-workflow-"));
  const requestedPaths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requestedPaths.push(path);
    if (path === "/start") {
      response.writeHead(302, { location: "/final" });
      response.end();
      return;
    }
    if (path === "/final") {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("local final body");
      return;
    }
    response.writeHead(404);
    response.end();
  });
  t.after(async () => {
    await closeServer(server);
    await rm(cwd, { recursive: true, force: true });
  });

  const baseUrl = await listenLoopback(server);
  const url = `${baseUrl}/start`;
  const deniedLlm = new ScriptedLLM([
    [done([toolCall("fetch-denied", "web_fetch", { url })])],
    [text("The fetch was denied; continuing without a request."), done()],
  ]);
  const denied = await runNoSessionWorkflow(cwd, "fetch the local page", deniedLlm, "n");
  assert.equal(denied.code, 0);
  assert.equal(deniedLlm.requests.length, 2, "denial must still continue to a model turn");
  assertToolSpecs(deniedLlm);
  assert.equal(denied.stderr.value.includes(`Allow web_fetch: GET ${url}? [y/N] `), true);
  assert.match(denied.stderr.value, /\[tool web_fetch\] denied\n/u);
  assertCompleted(denied.stderr.value);
  assert.equal(requestedPaths.length, 0, "denied fetch must not contact the local server");
  const deniedResult = resultFromRequest(deniedLlm, "fetch-denied");
  assert.equal(deniedResult.status, "denied");
  assert.equal(deniedResult.code, "confirmation_denied");
  assertNoKnownSecret(denied.stdout.value, denied.stderr.value, JSON.stringify(deniedLlm.requests));

  requestedPaths.length = 0;
  const approvedLlm = new ScriptedLLM([
    [done([toolCall("fetch-approved", "web_fetch", { url })])],
    [text("The local response was fetched successfully."), done()],
  ]);
  const approved = await runNoSessionWorkflow(cwd, "fetch the local page", approvedLlm, "y");
  assert.equal(approved.code, 0);
  assert.equal(approvedLlm.requests.length, 2);
  assertToolSpecs(approvedLlm);
  assert.equal(approved.stderr.value.includes(`Allow web_fetch: GET ${url}? [y/N] `), true);
  assert.match(approved.stderr.value, /\[tool web_fetch\] finished \(success\)\n/u);
  assertCompleted(approved.stderr.value);
  assert.deepEqual(requestedPaths, ["/start", "/final"]);
  const approvedResult = resultFromRequest(approvedLlm, "fetch-approved");
  assert.equal(approvedResult.status, "success");
  assert.equal(approvedResult.truncated, false);
  assert.equal(Buffer.byteLength(approvedResult.content, "utf8") <= 64 * 1024, true);
  assert.deepEqual(JSON.parse(approvedResult.content), {
    kind: "response",
    requestedUrl: url,
    finalUrl: `${baseUrl}/final`,
    status: 200,
    contentType: "text/plain",
    bytes: Buffer.byteLength("local final body", "utf8"),
    body: "local final body",
    bodyTruncated: false,
    redirectsFollowed: 1,
  });
  assertNoKnownSecret(approved.stdout.value, approved.stderr.value, JSON.stringify(approvedLlm.requests));
});

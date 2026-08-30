import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AgentMessage, ToolCall } from "../../src/agent/messages.ts";
import { runCli, type CliFactories } from "../../src/cli/main.ts";
import type { TextOutput } from "../../src/cli/output.ts";
import type { LineReader, LineReaderOptions } from "../../src/cli/repl.ts";
import type { LLMEvent } from "../../src/llm/types.ts";
import { createSecretRedactor } from "../../src/security/redaction.ts";
import type { SessionStore } from "../../src/session/store.ts";
import { ToolRegistry, type ToolDefinition } from "../../src/tools/registry.ts";
import { ScriptedLLM } from "../fixtures/scripted-llm.ts";

class Sink implements TextOutput {
  value = "";
  write(chunk: string): void { this.value += chunk; }
}

class QueueReader implements LineReader {
  readonly prompts: string[] = [];
  private readonly answers: Array<string | null | Promise<string | null>>;
  closed = false;

  constructor(answers: Array<string | null | Promise<string | null>> = []) {
    this.answers = answers;
  }

  question(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    const answer = this.answers.shift();
    return Promise.resolve(answer ?? null);
  }

  close(): void { this.closed = true; }
}

class PendingReader implements LineReader {
  readonly prompts: string[] = [];
  private resolve: ((value: string | null) => void) | undefined;
  closed = false;

  question(prompt: string): Promise<string | null> {
    this.prompts.push(prompt);
    return new Promise((resolve) => { this.resolve = resolve; });
  }

  close(): void {
    this.closed = true;
    this.resolve?.(null);
    this.resolve = undefined;
  }
}

class SignalBus extends EventEmitter {
  override on(event: "SIGINT", listener: () => void): this {
    return super.on(event, listener);
  }
}

function done(toolCalls: readonly ToolCall[] = []): LLMEvent {
  return { type: "done", finishReason: toolCalls.length === 0 ? "stop" : "tool_calls", toolCalls };
}

function text(value: string): LLMEvent { return { type: "text_delta", text: value }; }

function contentOf(message: AgentMessage | undefined): string | undefined {
  return message !== undefined && "content" in message ? message.content : undefined;
}

async function workspace(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pion-cli-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function factories(llm: ScriptedLLM, reader: LineReader, definitions: readonly ToolDefinition<unknown>[] = []): Partial<CliFactories> {
  return {
    createLlm: () => llm,
    createToolDefinitions: () => definitions,
    createRegistry: (tools, options) => new ToolRegistry(tools, options),
    createLineReader: (_options: LineReaderOptions) => reader,
  };
}

function options(
  cwd: string,
  llm: ScriptedLLM,
  reader: LineReader,
  extra: Partial<Parameters<typeof runCli>[1]> = {},
): { readonly stdout: Sink; readonly stderr: Sink; readonly run: Parameters<typeof runCli>[1] } {
  const stdout = new Sink();
  const stderr = new Sink();
  return {
    stdout,
    stderr,
    run: {
      cwd,
      apiKey: "KNOWN_SECRET",
      streams: { stdout, stderr },
      factories: factories(llm, reader),
      ...extra,
    },
  };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error("condition did not become true after microtasks");
}

test("help and argument failures do not require an API key or initialize factories", async (t) => {
  const cwd = await workspace(t);
  const stdout = new Sink();
  const stderr = new Sink();
  const poison = (): never => { throw new Error("factory must not run"); };
  assert.equal(await runCli(["--help"], {
    cwd,
    streams: { stdout, stderr },
    factories: { createLlm: poison, createApplicationOutput: (await import("../../src/cli/output.ts")).createApplicationOutput },
  }), 0);
  assert.match(stdout.value, /Usage: pion/u);
  assert.equal(await runCli(["--unknown"], { cwd, streams: { stdout, stderr } }), 2);
  assert.equal(await runCli(["prompt"], { cwd, streams: { stdout, stderr } }), 2);
  assert.match(stderr.value, /DEEPSEEK_API_KEY/u);
});

test("one-shot success, run failure, and invalid model configuration map to stable exit codes", async (t) => {
  const cwd = await workspace(t);
  const successful = options(cwd, new ScriptedLLM([[text("ok"), done()]]), new QueueReader());
  assert.equal(await runCli(["hello"], successful.run), 0);
  assert.equal(successful.stdout.value, "ok\n");
  const failed = options(cwd, new ScriptedLLM([{ throw: new Error("provider failed") }]), new QueueReader());
  assert.equal(await runCli(["hello"], failed.run), 1);
  const badModel = options(cwd, new ScriptedLLM([[done()]]), new QueueReader());
  assert.equal(await runCli(["hello"], { ...badModel.run, model: "" }), 2);
});

test("REPL ignores blank input and carries out consecutive prompts", async (t) => {
  const cwd = await workspace(t);
  const llm = new ScriptedLLM([[done()], [done()]]);
  const setup = options(cwd, llm, new QueueReader(["", "first", "second", null]));
  assert.equal(await runCli([], setup.run), 0);
  assert.equal(llm.requests.length, 2);
  assert.equal(contentOf(llm.requests[0]?.messages.at(-1)), "first");
  assert.equal(contentOf(llm.requests[1]?.messages.at(-1)), "second");
});

test("explicit and latest-session selection preserve real JSONL history", async (t) => {
  const cwd = await workspace(t);
  const first = options(cwd, new ScriptedLLM([[text("first answer"), done()]]), new QueueReader());
  assert.equal(await runCli(["--session", "history", "first question"], first.run), 0);
  const continuedLlm = new ScriptedLLM([[text("second answer"), done()]]);
  const continued = options(cwd, continuedLlm, new QueueReader());
  assert.equal(await runCli(["--continue", "second question"], continued.run), 0);
  const prior = continuedLlm.requests[0]?.messages ?? [];
  assert.equal(prior.some((message) => message.role === "user" && message.content === "first question"), true);
  assert.equal(prior.some((message) => message.role === "assistant" && message.content === "first answer"), true);
  assert.equal(prior.at(-1)?.role, "user");
  assert.equal(contentOf(prior.at(-1)), "second question");
});

test("continue without a session fails, while no-session never creates storage", async (t) => {
  const cwd = await workspace(t);
  const missing = options(cwd, new ScriptedLLM([[done()]]), new QueueReader());
  assert.equal(await runCli(["--continue", "prompt"], missing.run), 1);
  const none = options(cwd, new ScriptedLLM([[done()]]), new QueueReader());
  assert.equal(await runCli(["--no-session", "prompt"], none.run), 0);
  await assert.rejects(() => lstat(join(cwd, ".pion")), { code: "ENOENT" });
});

test("confirmation accepts only y or Y, and denial remains a completed agent run", async (t) => {
  for (const [answer, shouldExecute] of [["y", true], ["Y", true], ["n", false], ["", false], ["wat", false], [null, false]] as const) {
    const cwd = await workspace(t);
    let executions = 0;
    const definition: ToolDefinition<unknown> = {
      name: "write_test",
      description: "fixture",
      parameters: { type: "object" },
      validate: (value) => value,
      confirmation: { type: "always", describeTarget: () => "fixture-target" },
      execute: () => { executions += 1; return "mutated"; },
    };
    const llm = new ScriptedLLM([[done([{ toolCallId: "call", name: "write_test", argumentsJson: "{}" }])], [done()]]);
    const reader = new QueueReader([answer]);
    const setup = options(cwd, llm, reader, { factories: factories(llm, reader, [definition]) });
    assert.equal(await runCli(["--no-session", "do it"], setup.run), 0, String(answer));
    assert.equal(executions > 0, shouldExecute, String(answer));
    assert.equal(llm.requests.length, 2, String(answer));
  }
});

test("active one-shot SIGINT aborts with 130 and persists the finalized boundary", async (t) => {
  const cwd = await workspace(t);
  const llm = new ScriptedLLM([{ events: [text("partial")], delayMs: 1_000 }]);
  const signal = new SignalBus();
  const setup = options(cwd, llm, new QueueReader(), { signalSource: signal });
  const running = runCli(["interrupt me"], setup.run);
  await until(() => llm.requests.length === 1);
  signal.emit("SIGINT");
  assert.equal(await running, 130);
  assert.match(setup.stderr.value, /aborted/u);
});

test("idle SIGINT exits the REPL successfully", async (t) => {
  const cwd = await workspace(t);
  const reader = new PendingReader();
  const signal = new SignalBus();
  const setup = options(cwd, new ScriptedLLM([[done()]]), reader, { signalSource: signal });
  const running = runCli([], setup.run);
  await until(() => reader.prompts.length === 1);
  signal.emit("SIGINT");
  assert.equal(await running, 0);
  assert.equal(reader.closed, true);
});

test("active REPL interruption returns to the prompt and runs the next request", async (t) => {
  const cwd = await workspace(t);
  const llm = new ScriptedLLM([{ events: [text("partial")], delayMs: 1_000 }, [done()]]);
  const reader = new QueueReader(["first", "second", null]);
  const signal = new SignalBus();
  const setup = options(cwd, llm, reader, { signalSource: signal });
  const running = runCli(["--no-session"], setup.run);
  await until(() => llm.requests.length === 1);
  signal.emit("SIGINT");
  assert.equal(await running, 0);
  assert.equal(llm.requests.length, 2);
});

test("confirmation interruption does not deny or execute the tool, and never asks a second model turn", async (t) => {
  const cwd = await workspace(t);
  let executions = 0;
  const definition: ToolDefinition<unknown> = {
    name: "write_test", description: "fixture", parameters: { type: "object" }, validate: (value) => value,
    confirmation: { type: "always", describeTarget: () => "fixture-target" },
    execute: () => { executions += 1; return "changed"; },
  };
  const llm = new ScriptedLLM([[done([{ toolCallId: "call", name: "write_test", argumentsJson: "{}" }])]]);
  const reader = new PendingReader();
  const signal = new SignalBus();
  const setup = options(cwd, llm, reader, { signalSource: signal, factories: factories(llm, reader, [definition]) });
  const running = runCli(["--no-session", "write"], setup.run);
  await until(() => reader.prompts.some((prompt) => prompt.includes("Allow write_test")));
  signal.emit("SIGINT");
  assert.equal(await running, 130);
  assert.equal(executions, 0);
  assert.equal(llm.requests.length, 1);
  assert.equal(setup.stderr.value.includes("denied"), false);
});

test("an append failure replaces an interrupted result with exit code 1, including a second SIGINT", async (t) => {
  const cwd = await workspace(t);
  let appends = 0;
  const store: SessionStore = {
    sessionId: "memory", filePath: "/memory/session.jsonl",
    async load() { return []; },
    async appendBatch() { appends += 1; throw new Error("append failed"); },
  };
  const llm = new ScriptedLLM([{ events: [text("partial")], delayMs: 1_000 }]);
  const reader = new QueueReader();
  const signal = new SignalBus();
  const setup = options(cwd, llm, reader, {
    signalSource: signal,
    factories: { ...factories(llm, reader), createSessionStore: () => store },
  });
  const running = runCli(["prompt"], setup.run);
  await until(() => llm.requests.length === 1);
  signal.emit("SIGINT");
  signal.emit("SIGINT");
  assert.equal(await running, 1);
  assert.equal(appends, 1);
});

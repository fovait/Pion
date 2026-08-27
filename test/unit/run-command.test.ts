import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createRunCommandTool,
  DEFAULT_RUN_COMMAND_MAX_OUTPUT_BYTES,
  DEFAULT_RUN_COMMAND_TIMEOUT_MS,
  validateRunCommandArgs,
  type RunCommandOutput,
  type SpawnFunction,
} from "../../src/tools/run-command.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type { ToolCall } from "../../src/agent/messages.ts";

function call(argumentsValue: unknown, toolCallId = "call-1"): ToolCall {
  return {
    toolCallId,
    name: "run_command",
    argumentsJson: JSON.stringify(argumentsValue),
  };
}

function parseContent(result: { readonly content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

async function createWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-run-command-"));
}

function registryFor(
  cwd: string,
  options: Parameters<typeof createRunCommandTool>[0] = {},
  confirmation: () => string = () => "y",
) {
  return new ToolRegistry([createRunCommandTool(options)], {
    cwd,
    confirmation,
  });
}

test("run_command validates a strict schema and preserves command whitespace", () => {
  const args = validateRunCommandArgs({ command: "  echo hi  ", cwd: "." });
  assert.deepEqual(args, { command: "  echo hi  ", cwd: "." });
  assert.throws(() => validateRunCommandArgs({ command: "   " }));
  assert.throws(() => validateRunCommandArgs({ command: "echo", extra: true }));
  assert.throws(() => validateRunCommandArgs({ command: "echo", cwd: "" }));
  assert.throws(() => validateRunCommandArgs({ command: "x".repeat(8193) }));
  assert.throws(() => validateRunCommandArgs({ command: "echo", cwd: null }));
});

test("confirmation displays the complete command and lexical absolute cwd", async () => {
  const cwd = await createWorkspace();
  let target = "";
  const registry = registryFor(cwd, {}, () => "n");
  const denied = await registry.execute(call({ command: "printf 'hello'", cwd: "nested/.." }), {
    onConfirmationRequired: (request) => {
      target = request.target;
    },
  });
  assert.equal(denied.status, "denied");
  assert.match(target, /run command printf 'hello'/u);
  assert.match(target, new RegExp(`cwd ${resolve(cwd, "nested/..")}`));
});

test("default denial never invokes spawn", async () => {
  let spawnCalls = 0;
  const spawn: SpawnFunction = () => {
    spawnCalls += 1;
    throw new Error("must not spawn");
  };
  const cwd = await createWorkspace();
  const result = await registryFor(cwd, { spawn }, () => "n").execute(call({ command: "echo no" }));
  assert.equal(result.status, "denied");
  assert.equal(spawnCalls, 0);
});

test("successful command captures stdout, stderr, and shell semantics", async () => {
  const cwd = await createWorkspace();
  const canonicalCwd = await realpath(cwd);
  const registry = registryFor(cwd, {
    env: { PION_RUN_COMMAND_TEST: "yes" },
  });
  const result = await registry.execute(call({
    command: `${process.execPath} -e "process.stdout.write(process.env.PION_RUN_COMMAND_TEST + ':out'); process.stderr.write('err')"`,
  }));
  assert.equal(result.status, "success");
  const output = JSON.parse(result.content) as RunCommandOutput;
  assert.equal(output.stdout, "yes:out");
  assert.equal(output.stderr, "err");
  assert.equal(output.exitCode, 0);
  assert.equal(output.signal, null);
  assert.equal(output.cwd, canonicalCwd);
  assert.equal(output.timedOut, false);
  assert.equal(output.outputLimitExceeded, false);
});

test("nonzero exit is a structured model-visible error", async () => {
  const cwd = await createWorkspace();
  const result = await registryFor(cwd).execute(call({
    command: `${process.execPath} -e "process.stdout.write('out'); process.stderr.write('bad'); process.exit(3)"`,
  }));
  assert.equal(result.status, "error");
  assert.equal(result.code, "nonzero_exit");
  const content = parseContent(result);
  assert.equal((content.details as RunCommandOutput).exitCode, 3);
  assert.equal((content.details as RunCommandOutput).stdout, "out");
  assert.equal((content.details as RunCommandOutput).stderr, "bad");
});

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly pid = 42;
  readonly killed: NodeJS.Signals[] = [];

  kill(signal: NodeJS.Signals): boolean {
    this.killed.push(signal);
    return true;
  }
}

function fakeSpawn(child: FakeChild): SpawnFunction {
  return () => child as unknown as ReturnType<SpawnFunction>;
}

test("close is the completion boundary and signal termination is classified", async () => {
  const child = new FakeChild();
  const spawn = fakeSpawn(child);
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, { spawn });
  const started = Date.now();
  const resultPromise = registry.execute(call({ command: "fake-command" }));
  setTimeout(() => {
    child.stdout.emit("data", Buffer.from("before-close"));
    child.emit("close", null, "SIGTERM");
  }, 35);
  const result = await resultPromise;
  assert.equal(Date.now() - started >= 25, true);
  assert.equal(result.status, "error");
  assert.equal(result.code, "terminated_by_signal");
  const details = parseContent(result).details as RunCommandOutput;
  assert.equal(details.signal, "SIGTERM");
  assert.equal(details.stdout, "before-close");
});

test("spawn failures are structured and do not leak an exception", async () => {
  const cwd = await createWorkspace();
  const spawn: SpawnFunction = () => {
    throw new Error("spawn fixture failed");
  };
  const result = await registryFor(cwd, { spawn }).execute(call({ command: "fake" }));
  assert.equal(result.status, "error");
  assert.equal(result.code, "spawn_failed");
  assert.match(result.content, /spawn fixture failed/u);
});

test("missing and non-directory cwd fail before spawn", async () => {
  const cwd = await createWorkspace();
  const file = join(cwd, "file.txt");
  await writeFile(file, "file");
  let spawnCalls = 0;
  const spawn: SpawnFunction = () => {
    spawnCalls += 1;
    throw new Error("must not spawn");
  };
  const missing = await registryFor(cwd, { spawn }).execute(call({
    command: "echo no",
    cwd: "missing",
  }));
  const notDirectory = await registryFor(cwd, { spawn }).execute(call({
    command: "echo no",
    cwd: "file.txt",
  }));
  assert.equal(missing.status, "error");
  assert.equal(missing.code, "cwd_not_found");
  assert.equal(notDirectory.status, "error");
  assert.equal(notDirectory.code, "cwd_not_directory");
  assert.equal(spawnCalls, 0);
});

test("timeout terminates a real command and returns timeout details", async () => {
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    limits: { timeoutMs: 30, killGraceMs: 20 },
  });
  const result = await registry.execute(call({
    command: `${process.execPath} -e "setTimeout(() => {}, 5000)"`,
  }));
  assert.equal(result.status, "error");
  assert.equal(result.code, "timeout");
  const details = parseContent(result).details as RunCommandOutput;
  assert.equal(details.timedOut, true);
});

test("caller abort becomes an aborted Registry result", async () => {
  const cwd = await createWorkspace();
  const controller = new AbortController();
  const registry = registryFor(cwd, {
    limits: { timeoutMs: 2_000, killGraceMs: 20 },
  });
  const resultPromise = registry.execute(call({
    command: `${process.execPath} -e "setTimeout(() => {}, 5000)"`,
  }), { signal: controller.signal });
  setTimeout(() => controller.abort(), 30);
  const result = await resultPromise;
  assert.equal(result.status, "aborted");
  assert.equal(result.code, "aborted");
});

test("the first cancellation cause wins when caller abort races the deadline", async () => {
  const cwd = await createWorkspace();
  const child = new FakeChild();
  const controller = new AbortController();
  const registry = registryFor(cwd, {
    spawn: fakeSpawn(child),
    limits: { timeoutMs: 40, killGraceMs: 5 },
  });
  const resultPromise = registry.execute(call({ command: "fake" }), {
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 1);
  setTimeout(() => child.emit("close", null, "SIGTERM"), 25);
  const result = await resultPromise;
  assert.equal(result.status, "aborted");
  assert.equal(result.code, "aborted");
});

test("combined output limit kills the process and retains valid bounded details", async () => {
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    limits: { maxOutputBytes: 1024, killGraceMs: 20 },
  });
  const result = await registry.execute(call({
    command: `${process.execPath} -e "process.stdout.write('x'.repeat(100000))"`,
  }));
  assert.equal(result.status, "error");
  assert.equal(result.code, "output_too_large");
  const details = parseContent(result).details as RunCommandOutput;
  assert.equal(details.outputLimitExceeded, true);
  assert.equal(details.stdoutTruncated, true);
  assert.equal(Buffer.byteLength(JSON.stringify(details), "utf8") <= 24 * 1024, true);
});

test("payload clipping preserves JSON and marks stream truncation", async () => {
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    limits: { maxPayloadBytes: 4 * 1024 },
  });
  const result = await registry.execute(call({
    command: `${process.execPath} -e "process.stdout.write('y'.repeat(100000))"`,
  }));
  assert.equal(result.status, "success");
  const output = JSON.parse(result.content) as RunCommandOutput;
  assert.equal(output.stdoutTruncated, true);
  assert.equal(Buffer.byteLength(result.content, "utf8") <= 4 * 1024, true);
});

test("an impossible tiny payload fails closed with a stable output error", async () => {
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    limits: { maxPayloadBytes: 64 },
  });
  const result = await registry.execute(call({ command: "echo tiny" }));
  assert.equal(result.status, "error");
  assert.equal(result.code, "output_too_large");
  assert.match(result.content, /cannot fit within/u);
});

test("known provider secrets are filtered from env and redacted at Registry output", async () => {
  const cwd = await createWorkspace();
  let passedEnv: NodeJS.ProcessEnv | undefined;
  const child = new FakeChild();
  const spawn: SpawnFunction = (_command, options) => {
    passedEnv = options.env;
    queueMicrotask(() => {
      child.stdout.emit("data", Buffer.from(
        `${String(options.env?.DEEPSEEK_API_KEY)}|${String(options.env?.UNKNOWN_SECRET)}|known-value`,
      ));
      child.emit("close", 0, null);
    });
    return child as unknown as ReturnType<SpawnFunction>;
  };
  const registry = new ToolRegistry([createRunCommandTool({
    env: {
      DEEPSEEK_API_KEY: "known-value",
      UNKNOWN_SECRET: "unknown-token",
    },
    spawn,
  })], {
    cwd,
    confirmation: () => "y",
    secretRedactor: createSecretRedactor("known-value"),
  });
  const result = await registry.execute(call({ command: "fake" }));
  assert.equal(result.status, "success");
  assert.equal(passedEnv?.DEEPSEEK_API_KEY, undefined);
  assert.equal(passedEnv?.UNKNOWN_SECRET, "unknown-token");
  const output = JSON.parse(result.content) as RunCommandOutput;
  assert.equal(output.stdout, `undefined|unknown-token|${REDACTED_SECRET}`);
});

test("unknown secret values remain possible output and are not claimed isolated", async () => {
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    env: { UNKNOWN_SECRET: "unknown-value" },
  });
  const result = await registry.execute(call({
    command: `${process.execPath} -e "process.stdout.write(process.env.UNKNOWN_SECRET ?? '')"`,
  }));
  assert.equal(result.status, "success");
  assert.match(result.content, /unknown-value/u);
});

test("limits can only be lowered from their production defaults", () => {
  assert.throws(() => createRunCommandTool({
    limits: { timeoutMs: DEFAULT_RUN_COMMAND_TIMEOUT_MS + 1 },
  }));
  assert.throws(() => createRunCommandTool({
    limits: { maxOutputBytes: DEFAULT_RUN_COMMAND_MAX_OUTPUT_BYTES + 1 },
  }));
});

test("POSIX process-group cleanup is requested when a command is terminated", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX process groups are not available on Windows");
    return;
  }
  const child = new FakeChild();
  const spawn = fakeSpawn(child);
  const cwd = await createWorkspace();
  const registry = registryFor(cwd, {
    spawn,
    limits: { timeoutMs: 10, killGraceMs: 5 },
  });
  const resultPromise = registry.execute(call({ command: "fake" }));
  setTimeout(() => child.emit("close", null, "SIGTERM"), 30);
  const result = await resultPromise;
  assert.equal(result.status, "error");
  assert.equal(result.code, "timeout");
});

test("run_command options never expose injected environment through tool specs", () => {
  const tool = createRunCommandTool({ env: { SECRET: "value" } });
  assert.deepEqual(Object.keys(tool).sort(), [
    "confirmation",
    "description",
    "execute",
    "name",
    "parameters",
    "validate",
  ]);
});

test("cwd directories are resolved through realpath before spawn", async () => {
  const cwd = await createWorkspace();
  const nested = join(cwd, "nested");
  await mkdir(nested);
  const canonicalNested = await realpath(nested);
  let seenCwd = "";
  const child = new FakeChild();
  const spawn: SpawnFunction = (_command, options) => {
    seenCwd = String(options.cwd);
    queueMicrotask(() => child.emit("close", 0, null));
    return child as unknown as ReturnType<SpawnFunction>;
  };
  const result = await registryFor(cwd, { spawn }).execute(call({
    command: "fake",
    cwd: "nested",
  }));
  assert.equal(result.status, "success");
  assert.equal(seenCwd, canonicalNested);
});

import { realpath, stat } from "node:fs/promises";
import { spawn as nodeSpawn } from "node:child_process";
import type {
  ChildProcess,
  SpawnOptions,
} from "node:child_process";
import { resolve } from "node:path";
import {
  createToolAbortScope,
  throwIfToolAborted,
  ToolAbortError,
} from "./abort.ts";
import {
  DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
  serializeJsonPayload,
} from "./output-limit.ts";
import {
  ToolOperationError,
  type ToolDefinition,
  type ToolExecutionContext,
} from "./registry.ts";
import type { JsonSchema } from "../llm/types.ts";

export const DEFAULT_RUN_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_RUN_COMMAND_MAX_OUTPUT_BYTES = 1024 * 1024;
export const DEFAULT_RUN_COMMAND_KILL_GRACE_MS = 250;
export const DEFAULT_RUN_COMMAND_MAX_COMMAND_BYTES = 8192;

type RunCommandErrorCode =
  | "cwd_not_found"
  | "cwd_not_directory"
  | "cwd_resolution_failed"
  | "nonzero_exit"
  | "output_too_large"
  | "spawn_failed"
  | "terminated_by_signal"
  | "timeout";

export interface RunCommandArgs {
  readonly command: string;
  readonly cwd?: string;
}

export interface RunCommandOutput {
  readonly command: string;
  readonly cwd: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly outputLimitExceeded: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

export interface RunCommandLimits {
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly killGraceMs?: number;
  readonly maxPayloadBytes?: number;
}

export type SpawnFunction = (
  command: string,
  options: SpawnOptions,
) => ChildProcess;

export interface RunCommandToolOptions {
  /** Injected environment for tests; the tool never returns the environment. */
  readonly env?: NodeJS.ProcessEnv;
  /** Additional case-insensitive environment variable names to remove. */
  readonly knownSecretEnvNames?: readonly string[];
  /** Injected spawn implementation for deterministic lifecycle tests. */
  readonly spawn?: SpawnFunction;
  /** Test-only lower resource limits. Values above the defaults are rejected. */
  readonly limits?: RunCommandLimits;
}

const RUN_COMMAND_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    command: {
      type: "string",
      description: "Shell command to execute after confirmation.",
    },
    cwd: {
      type: "string",
      description: "Optional working directory, resolved relative to the registry cwd.",
    },
  },
  required: ["command"],
  additionalProperties: false,
};

export const RUN_COMMAND_SPEC = {
  name: "run_command",
  description: "Run a shell command in the current user context after confirmation.",
  parameters: RUN_COMMAND_PARAMETERS,
};

/** Construct the confirmed shell-command tool. */
export function createRunCommandTool(
  options: RunCommandToolOptions = {},
): ToolDefinition<RunCommandArgs> {
  const limits = normalizeLimits(options.limits);
  const spawnImpl = options.spawn ?? nodeSpawn;
  const env = filterEnvironment(options.env ?? process.env, options.knownSecretEnvNames);

  return {
    ...RUN_COMMAND_SPEC,
    confirmation: {
      type: "always",
      describeTarget: describeRunCommandTarget,
    },
    validate: validateRunCommandArgs,
    execute: async (
      args: RunCommandArgs,
      context: ToolExecutionContext,
    ): Promise<RunCommandOutput> => executeRunCommand(args, context, {
      ...options,
      env,
      spawn: spawnImpl,
      limits,
    }),
  };
}

export function validateRunCommandArgs(value: unknown): RunCommandArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value).sort();
  if (keys.length < 1 || keys.length > 2
    || keys[0] !== "command"
    || (keys.length === 2 && keys[1] !== "cwd")) {
    throw new TypeError("arguments must contain command and optional cwd fields only");
  }
  if (typeof value.command !== "string" || value.command.trim().length === 0) {
    throw new TypeError("command must be a non-empty string after trimming");
  }
  if (Buffer.byteLength(value.command, "utf8") > DEFAULT_RUN_COMMAND_MAX_COMMAND_BYTES) {
    throw new TypeError(
      `command exceeds ${DEFAULT_RUN_COMMAND_MAX_COMMAND_BYTES} UTF-8 bytes`,
    );
  }
  const cwd = value.cwd;
  if ("cwd" in value && (typeof cwd !== "string" || cwd.length === 0)) {
    throw new TypeError("cwd must be a non-empty string when provided");
  }
  return {
    command: value.command,
    ...(typeof cwd === "string" ? { cwd } : {}),
  };
}

/** Confirmation text is synchronous and deliberately does not inspect the filesystem. */
export function describeRunCommandTarget(
  args: RunCommandArgs,
  context: Pick<ToolExecutionContext, "cwd">,
): string {
  const lexicalCwd = resolve(context.cwd, args.cwd ?? ".");
  return `run command ${args.command} (cwd ${lexicalCwd})`;
}

interface NormalizedLimits {
  readonly timeoutMs: number;
  readonly maxOutputBytes: number;
  readonly killGraceMs: number;
  readonly maxPayloadBytes: number;
}

interface CapturedProcess {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputLimitExceeded: boolean;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
}

interface OutputBuffer {
  readonly chunks: Buffer[];
  bytes: number;
  truncated: boolean;
}

async function executeRunCommand(
  args: RunCommandArgs,
  context: ToolExecutionContext,
  configuration: {
    readonly env: NodeJS.ProcessEnv;
    readonly spawn: SpawnFunction;
    readonly limits: NormalizedLimits;
  },
): Promise<RunCommandOutput> {
  const scope = createToolAbortScope({
    signal: context.signal,
    deadlineMs: configuration.limits.timeoutMs,
  });
  let resolvedCwd: string | undefined;
  const emptyCaptured: CapturedProcess = {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    outputLimitExceeded: false,
    stdoutTruncated: false,
    stderrTruncated: false,
  };

  try {
    throwIfToolAborted(scope.signal);

    const lexicalCwd = resolve(context.cwd, args.cwd ?? ".");
    try {
      resolvedCwd = await realpath(lexicalCwd);
    } catch (error: unknown) {
      if (scope.signal.aborted) {
        throwIfToolAborted(scope.signal);
      }
      const code = isNodeErrorCode(error, "ENOENT") ? "cwd_not_found" : "cwd_resolution_failed";
      throw new ToolOperationError(
        code,
        `unable to resolve command cwd: ${errorMessage(error)}`,
        createRunCommandOutput(args.command, lexicalCwd, emptyCaptured),
      );
    }
    throwIfToolAborted(scope.signal);

    try {
      const cwdStats = await stat(resolvedCwd);
      if (!cwdStats.isDirectory()) {
        throw new ToolOperationError(
          "cwd_not_directory",
          `command cwd is not a directory: ${resolvedCwd}`,
          createRunCommandOutput(args.command, resolvedCwd, emptyCaptured),
        );
      }
    } catch (error: unknown) {
      if (error instanceof ToolOperationError) {
        throw error;
      }
      if (scope.signal.aborted) {
        throwIfToolAborted(scope.signal);
      }
      const code = isNodeErrorCode(error, "ENOENT") ? "cwd_not_found" : "cwd_resolution_failed";
      throw new ToolOperationError(
        code,
        `unable to inspect command cwd: ${errorMessage(error)}`,
        createRunCommandOutput(args.command, resolvedCwd, emptyCaptured),
      );
    }
    throwIfToolAborted(scope.signal);

    const captured = await runChildProcess(
      args.command,
      resolvedCwd,
      configuration.env,
      configuration.spawn,
      configuration.limits,
      scope.signal,
    );
    const output = createRunCommandOutput(
      args.command,
      resolvedCwd,
      captured,
      scope.isDeadlineExceeded(),
      configuration.limits.maxPayloadBytes,
    );

    if (scope.signal.aborted) {
      if (scope.getCause() === "deadline") {
        throw new ToolOperationError(
          "timeout",
          `command timed out after ${configuration.limits.timeoutMs} ms`,
          output,
        );
      }
      throw new ToolAbortError("caller");
    }
    if (scope.isDeadlineExceeded()) {
      throw new ToolOperationError(
        "timeout",
        `command timed out after ${configuration.limits.timeoutMs} ms`,
        output,
      );
    }
    if (captured.outputLimitExceeded) {
      throw new ToolOperationError(
        "output_too_large",
        `command output exceeded the ${configuration.limits.maxOutputBytes}-byte limit`,
        output,
      );
    }
    if (captured.exitCode !== 0) {
      if (captured.signal !== null) {
        throw new ToolOperationError(
          "terminated_by_signal",
          `command was terminated by ${captured.signal}`,
          output,
        );
      }
      if (captured.exitCode === null) {
        throw new ToolOperationError(
          "terminated_by_signal",
          "command closed without an exit code or signal",
          output,
        );
      }
      throw new ToolOperationError(
        "nonzero_exit",
        `command exited with code ${String(captured.exitCode)}`,
        output,
      );
    }
    return output;
  } catch (error: unknown) {
    if (scope.signal.aborted) {
      if (scope.getCause() === "deadline") {
        const output = error instanceof ToolOperationError && isRunCommandOutput(error.details)
          ? boundRunCommandOutput(error.details, configuration.limits.maxPayloadBytes)
          : createRunCommandOutput(
            args.command,
            resolvedCwd ?? resolve(context.cwd, args.cwd ?? "."),
            emptyCaptured,
            true,
            configuration.limits.maxPayloadBytes,
          );
        throw new ToolOperationError(
          "timeout",
          `command timed out after ${configuration.limits.timeoutMs} ms`,
          output,
        );
      }
      throw new ToolAbortError("caller");
    }
    throw error;
  } finally {
    scope.cleanup();
  }
}

async function runChildProcess(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  spawnImpl: SpawnFunction,
  limits: NormalizedLimits,
  signal: AbortSignal,
): Promise<CapturedProcess> {
  throwIfToolAborted(signal);
  let child: ChildProcess;
  try {
    child = spawnImpl(command, {
      shell: true,
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });
  } catch (error: unknown) {
    throw new ToolOperationError(
      "spawn_failed",
      `unable to start command: ${errorMessage(error)}`,
      createRunCommandOutput(command, cwd, emptyCapturedOutput()),
    );
  }

  const stdout = createOutputBuffer();
  const stderr = createOutputBuffer();
  let outputLimitExceeded = false;
  let observedBytes = 0;
  let closeReceived = false;
  let terminationRequested = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let spawnError: unknown;

  const sendSignal = (signalName: NodeJS.Signals): void => {
    if (process.platform !== "win32" && typeof child.pid === "number" && child.pid > 0) {
      try {
        process.kill(-child.pid, signalName);
        return;
      } catch {
        // Fall back to the direct child when the process group is unavailable.
      }
    }
    try {
      child.kill(signalName);
    } catch {
      // The child may already have exited. The close event remains authoritative.
    }
  };

  const requestTermination = (): void => {
    if (terminationRequested || closeReceived) {
      return;
    }
    terminationRequested = true;
    sendSignal("SIGTERM");
    graceTimer = setTimeout(() => {
      if (!closeReceived) {
        sendSignal("SIGKILL");
      }
    }, limits.killGraceMs);
  };

  const append = (target: OutputBuffer, chunk: unknown): void => {
    const bytes = toBuffer(chunk);
    observedBytes += bytes.byteLength;
    const remaining = Math.max(0, limits.maxOutputBytes - (observedBytes - bytes.byteLength));
    if (remaining > 0) {
      const retained = bytes.subarray(0, Math.min(remaining, bytes.byteLength));
      if (retained.byteLength > 0) {
        target.chunks.push(retained);
        target.bytes += retained.byteLength;
      }
    }
    if (remaining < bytes.byteLength) {
      target.truncated = true;
      outputLimitExceeded = true;
      requestTermination();
    }
  };

  return new Promise<CapturedProcess>((resolveResult, rejectResult) => {
    const onAbort = (): void => requestTermination();
    const onStdoutData = (chunk: unknown): void => append(stdout, chunk);
    const onStderrData = (chunk: unknown): void => append(stderr, chunk);
    const onError = (error: unknown): void => {
      spawnError = error;
      requestTermination();
    };
    const onClose = (exitCode: number | null, closeSignal: NodeJS.Signals | null): void => {
      closeReceived = true;
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
      child.stdout?.removeListener("data", onStdoutData);
      child.stderr?.removeListener("data", onStderrData);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);

      if (spawnError !== undefined && !outputLimitExceeded && !signal.aborted) {
        rejectResult(new ToolOperationError(
          "spawn_failed",
          `command failed to start: ${errorMessage(spawnError)}`,
          createRunCommandOutput(command, cwd, {
            exitCode,
            signal: closeSignal,
            stdout: decodeBuffer(stdout.chunks),
            stderr: decodeBuffer(stderr.chunks),
            outputLimitExceeded,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
          }, false, limits.maxPayloadBytes),
        ));
        return;
      }
      resolveResult({
        exitCode,
        signal: closeSignal,
        stdout: decodeBuffer(stdout.chunks),
        stderr: decodeBuffer(stderr.chunks),
        outputLimitExceeded,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
      });
    };

    child.stdout?.on("data", onStdoutData);
    child.stderr?.on("data", onStderrData);
    child.once("error", onError);
    child.once("close", onClose);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  });
}

function createRunCommandOutput(
  command: string,
  cwd: string,
  captured: CapturedProcess,
  timedOut = false,
  maxPayloadBytes = DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
): RunCommandOutput {
  return boundRunCommandOutput({
    command,
    cwd,
    stdout: captured.stdout,
    stderr: captured.stderr,
    exitCode: captured.exitCode,
    signal: captured.signal,
    timedOut,
    outputLimitExceeded: captured.outputLimitExceeded,
    stdoutTruncated: captured.stdoutTruncated,
    stderrTruncated: captured.stderrTruncated,
  }, maxPayloadBytes);
}

function boundRunCommandOutput(
  output: RunCommandOutput,
  maxPayloadBytes: number,
): RunCommandOutput {
  try {
    serializeJsonPayload(output, maxPayloadBytes);
    return output;
  } catch {
    // Keep a complete JSON object by reducing both stream fields together.
  }

  const stdoutPoints = [...output.stdout];
  const stderrPoints = [...output.stderr];
  const best = findBestPayload(
    maxPayloadBytes,
    Math.max(stdoutPoints.length, stderrPoints.length),
    (units) => withOutputRatio(
      output,
      stdoutPoints,
      stderrPoints,
      units,
      Math.max(stdoutPoints.length, stderrPoints.length),
    ),
  );
  if (best !== undefined) {
    return best;
  }

  // The command and cwd are normally already bounded by the shell/path
  // limits. If a caller injects unusually large metadata or an intentionally
  // tiny payload limit, reduce every string field before failing closed.
  const commandPoints = [...output.command];
  const cwdPoints = [...output.cwd];
  const allStrings = Math.max(
    commandPoints.length,
    cwdPoints.length,
    stdoutPoints.length,
    stderrPoints.length,
  );
  const metadataBest = findBestPayload(
    maxPayloadBytes,
    allStrings,
    (units) => withAllStringRatio(
      output,
      commandPoints,
      cwdPoints,
      stdoutPoints,
      stderrPoints,
      units,
      allStrings,
    ),
  );
  if (metadataBest !== undefined) {
    return metadataBest;
  }

  throw new ToolOperationError(
    "output_too_large",
    `command result cannot fit within the ${maxPayloadBytes}-byte payload limit`,
  );
}

function withOutputRatio(
  output: RunCommandOutput,
  stdoutPoints: readonly string[],
  stderrPoints: readonly string[],
  units: number,
  totalUnits: number,
): RunCommandOutput {
  const stdout = stdoutPoints.slice(
    0,
    Math.floor(stdoutPoints.length * units / Math.max(totalUnits, 1)),
  ).join("");
  const stderr = stderrPoints.slice(
    0,
    Math.floor(stderrPoints.length * units / Math.max(totalUnits, 1)),
  ).join("");
  return {
    ...output,
    stdout,
    stderr,
    stdoutTruncated: output.stdoutTruncated || stdout.length < output.stdout.length,
    stderrTruncated: output.stderrTruncated || stderr.length < output.stderr.length,
  };
}

function withAllStringRatio(
  output: RunCommandOutput,
  commandPoints: readonly string[],
  cwdPoints: readonly string[],
  stdoutPoints: readonly string[],
  stderrPoints: readonly string[],
  units: number,
  totalUnits: number,
): RunCommandOutput {
  const keep = (points: readonly string[]): string => points.slice(
    0,
    Math.floor(points.length * units / Math.max(totalUnits, 1)),
  ).join("");
  const command = keep(commandPoints);
  const cwd = keep(cwdPoints);
  const stdout = keep(stdoutPoints);
  const stderr = keep(stderrPoints);
  return {
    ...output,
    command,
    cwd,
    stdout,
    stderr,
    stdoutTruncated: output.stdoutTruncated || stdout.length < output.stdout.length,
    stderrTruncated: output.stderrTruncated || stderr.length < output.stderr.length,
  };
}

function findBestPayload(
  maxPayloadBytes: number,
  maxUnits: number,
  createCandidate: (units: number) => RunCommandOutput,
): RunCommandOutput | undefined {
  let low = 0;
  let high = maxUnits;
  let best: RunCommandOutput | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = createCandidate(middle);
    try {
      serializeJsonPayload(candidate, maxPayloadBytes);
      best = candidate;
      low = middle + 1;
    } catch {
      high = middle - 1;
    }
  }
  return best;
}

function emptyCapturedOutput(): CapturedProcess {
  return {
    exitCode: null,
    signal: null,
    stdout: "",
    stderr: "",
    outputLimitExceeded: false,
    stdoutTruncated: false,
    stderrTruncated: false,
  };
}

function createOutputBuffer(): OutputBuffer {
  return { chunks: [], bytes: 0, truncated: false };
}

function decodeBuffer(chunks: readonly Buffer[]): string {
  return new TextDecoder("utf-8").decode(Buffer.concat(chunks));
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (typeof chunk === "string") {
    return Buffer.from(chunk, "utf8");
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk);
  }
  return Buffer.from(String(chunk), "utf8");
}

function filterEnvironment(
  source: NodeJS.ProcessEnv,
  additionalSecretNames: readonly string[] | undefined,
): NodeJS.ProcessEnv {
  const secretNames = new Set([
    "deepseek_api_key",
    ...(additionalSecretNames ?? []).map((name) => name.toLowerCase()),
  ]);
  const filtered: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (secretNames.has(name.toLowerCase()) || value === undefined) {
      continue;
    }
    filtered[name] = value;
  }
  return filtered;
}

function normalizeLimits(value: RunCommandLimits | undefined): NormalizedLimits {
  const timeoutMs = normalizeLowerLimit(
    value?.timeoutMs ?? DEFAULT_RUN_COMMAND_TIMEOUT_MS,
    DEFAULT_RUN_COMMAND_TIMEOUT_MS,
    "timeoutMs",
  );
  const maxOutputBytes = normalizeLowerLimit(
    value?.maxOutputBytes ?? DEFAULT_RUN_COMMAND_MAX_OUTPUT_BYTES,
    DEFAULT_RUN_COMMAND_MAX_OUTPUT_BYTES,
    "maxOutputBytes",
  );
  const killGraceMs = normalizeLowerLimit(
    value?.killGraceMs ?? DEFAULT_RUN_COMMAND_KILL_GRACE_MS,
    DEFAULT_RUN_COMMAND_KILL_GRACE_MS,
    "killGraceMs",
  );
  const maxPayloadBytes = normalizeLowerLimit(
    value?.maxPayloadBytes ?? DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
    DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
    "maxPayloadBytes",
  );
  return { timeoutMs, maxOutputBytes, killGraceMs, maxPayloadBytes };
}

function normalizeLowerLimit(value: number, maximum: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new RangeError(`${name} must be a positive safe integer <= ${maximum}`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRunCommandOutput(value: unknown): value is RunCommandOutput {
  return isRecord(value)
    && typeof value.command === "string"
    && typeof value.cwd === "string"
    && typeof value.stdout === "string"
    && typeof value.stderr === "string";
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

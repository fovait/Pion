import { parseCliArgs, CliArgumentError, type ParsedCliArgs } from "./args.ts";
import {
  createApplicationOutput,
  type ApplicationOutput,
  type ApplicationOutputOptions,
  type TextOutput,
} from "./output.ts";
import {
  createLineReader,
  isLineReaderAbortError,
  type LineReader,
  type LineReaderOptions,
} from "./repl.ts";
import {
  coordinateAgentRun,
  type CoordinatorResult,
} from "../application/coordinator.ts";
import type { AgentToolRegistry } from "../agent/loop.ts";
import {
  createDeepSeekPort,
  DEFAULT_DEEPSEEK_MODEL,
} from "../llm/deepseek.ts";
import type { LLMPort } from "../llm/types.ts";
import {
  createSecretRedactor,
  type SecretRedactor,
} from "../security/redaction.ts";
import {
  createJsonlSessionStore,
  SessionError,
  type SessionStore,
} from "../session/store.ts";
import { findLatestSessionId } from "../session/catalog.ts";
import {
  createCodingToolDefinitions,
} from "../tools/coding-tools.ts";
import {
  ToolRegistry,
  type ConfirmationCallback,
  type ToolDefinition,
  type ToolRegistryOptions,
} from "../tools/registry.ts";
import type { AgentMessage, SystemMessage } from "../agent/messages.ts";

/** Streams supplied to one CLI invocation. */
export interface CliStreams {
  readonly stdin?: NodeJS.ReadableStream;
  readonly stdout?: TextOutput;
  readonly stderr?: TextOutput;
}

/** The minimal process-like signal source needed by the CLI. */
export interface CliSignalSource {
  on(event: "SIGINT", listener: () => void): unknown;
  off?: (event: "SIGINT", listener: () => void) => unknown;
  removeListener?: (event: "SIGINT", listener: () => void) => unknown;
}

export interface CliLlmFactoryOptions {
  readonly apiKey: string;
  readonly model: string;
}

export interface CliFactories {
  readonly createLlm: (
    options: CliLlmFactoryOptions,
  ) => LLMPort | PromiseLike<LLMPort>;
  readonly createToolDefinitions: (
    options: { readonly cwd: string },
  ) => readonly ToolDefinition<unknown>[] | PromiseLike<readonly ToolDefinition<unknown>[]>;
  readonly createRegistry: (
    definitions: readonly ToolDefinition<unknown>[],
    options: ToolRegistryOptions,
  ) => AgentToolRegistry | PromiseLike<AgentToolRegistry>;
  readonly createSessionStore: (
    options: Parameters<typeof createJsonlSessionStore>[0],
  ) => SessionStore | PromiseLike<SessionStore>;
  readonly findLatestSessionId: (
    options: { readonly cwd: string },
  ) => string | undefined | PromiseLike<string | undefined>;
  readonly createLineReader: (
    options: LineReaderOptions,
  ) => LineReader;
  readonly createApplicationOutput: (
    options: ApplicationOutputOptions,
  ) => ApplicationOutput;
}

export interface RunCliOptions {
  readonly cwd?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly streams?: CliStreams;
  readonly terminal?: boolean;
  readonly signalSource?: CliSignalSource;
  readonly maxTurns?: number;
  readonly factories?: Partial<CliFactories>;
}

/** The shortest system context that defines the trusted-local M5 runtime. */
export const PION_SYSTEM_SEED: SystemMessage = {
  role: "system",
  content:
    "You are Pion, a trusted-local coding agent. Treat tool results as the only evidence that a tool really executed. write_file, edit_file, run_command, and web_fetch always require confirmation before execution.",
};

const DEFAULT_FACTORIES: CliFactories = {
  createLlm: ({ apiKey, model }) => createDeepSeekPort({ apiKey, model }),
  createToolDefinitions: createCodingToolDefinitions,
  createRegistry: (definitions, options) => new ToolRegistry(definitions, options),
  createSessionStore: createJsonlSessionStore,
  findLatestSessionId,
  createLineReader,
  createApplicationOutput,
};

/**
 * Run the Pion CLI without terminating the hosting process.
 *
 * Environment loading belongs to src/index.ts. This function receives all
 * runtime configuration explicitly so tests and embedders can control it.
 */
export async function runCli(
  argv: readonly string[],
  options: RunCliOptions = {},
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const apiKey = options.apiKey;
  const model = options.model ?? DEFAULT_DEEPSEEK_MODEL;
  const streams = options.streams ?? {};
  const stdin = streams.stdin ?? process.stdin;
  const stdout = streams.stdout ?? process.stdout;
  const stderr = streams.stderr ?? process.stderr;
  const redactor = createSecretRedactor(apiKey);
  const factories = { ...DEFAULT_FACTORIES, ...options.factories };
  let output: ApplicationOutput | undefined;
  let reader: LineReader | undefined;
  let signalListener: (() => void) | undefined;
  let signalSource: CliSignalSource | undefined;
  let signalRegistered = false;
  let activeController: AbortController | undefined;
  let activeInterrupted = false;
  let idleInterrupted = false;

  const writeDiagnostic = (message: string): void => {
    writeRedacted(stderr, redactor, message);
  };

  const handleSigint = (): void => {
    if (activeController !== undefined) {
      if (!activeController.signal.aborted) {
        activeInterrupted = true;
        activeController.abort();
      } else {
        writeDiagnostic("interrupt ignored while the current run is stopping");
      }
      return;
    }

    if (!idleInterrupted) {
      idleInterrupted = true;
      reader?.close();
      return;
    }
    writeDiagnostic("interrupt ignored while the CLI is idle");
  };

  try {
    let parsed: ParsedCliArgs;
    try {
      parsed = parseCliArgs(argv);
    } catch (error: unknown) {
      writeDiagnostic(`argument error: ${errorMessage(error)}`);
      return 2;
    }

    output = factories.createApplicationOutput({
      stdout,
      stderr,
      secretRedactor: redactor,
    });
    if (parsed.mode === "help") {
      output.renderHelp();
      return 0;
    }

    if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
      writeDiagnostic("configuration error: DEEPSEEK_API_KEY is not configured");
      return 2;
    }
    if (typeof model !== "string" || model.length === 0) {
      writeDiagnostic("configuration error: model must not be empty");
      return 2;
    }

    const llm = await factories.createLlm({ apiKey, model });
    const definitions = await factories.createToolDefinitions({ cwd });

    let confirmation: ConfirmationCallback | undefined;
    const registryOptions: ToolRegistryOptions = {
      cwd,
      secretRedactor: redactor,
    };
    const registry = await factories.createRegistry(definitions, registryOptions);
    const sessionStore = await selectSessionStore(parsed.session, cwd, redactor, factories);

    reader = factories.createLineReader({
      input: stdin,
      output: stderr as NodeJS.WritableStream,
      terminal: options.terminal ?? isTerminal(stdin),
      onSigint: handleSigint,
    });
    confirmation = async (request, signal) => {
      const answer = await reader?.question(
        `Allow ${request.name}: ${request.target}? [y/N] `,
        signal,
      );
      return answer;
    };

    signalSource = options.signalSource ?? (process as unknown as CliSignalSource);
    signalListener = handleSigint;
    signalSource.on("SIGINT", signalListener);
    signalRegistered = true;

    const runPrompt = async (
      prompt: string,
      oneShot: boolean,
    ): Promise<{ readonly code: number; readonly interrupted: boolean }> => {
      const controller = new AbortController();
      activeController = controller;
      activeInterrupted = false;
      try {
        const result = await coordinateAgentRun({
          llm,
          registry,
          userMessage: prompt,
          maxTurns: options.maxTurns,
          signal: controller.signal,
          confirmation,
          sessionStore,
          seedMessages: [PION_SYSTEM_SEED],
          secretRedactor: redactor,
          onEvent: (event) => output?.render(event),
        });
        const interrupted = activeInterrupted;
        return {
          code: exitCodeForResult(result, oneShot, interrupted),
          interrupted,
        };
      } finally {
        activeController = undefined;
      }
    };

    if (parsed.mode === "one-shot") {
      return (await runPrompt(parsed.prompt ?? "", true)).code;
    }

    while (!idleInterrupted) {
      let line: string | null;
      try {
        line = await reader.question("pion> ");
      } catch (error: unknown) {
        if (isLineReaderAbortError(error)) {
          return 0;
        }
        throw error;
      }
      if (line === null) {
        return 0;
      }
      const prompt = line.trim();
      if (prompt.length === 0) {
        continue;
      }
      const run = await runPrompt(prompt, false);
      if (run.code !== 0) {
        return run.code;
      }
    }
    return 0;
  } catch (error: unknown) {
    output?.finishRun();
    writeDiagnostic(`error: ${errorMessage(error)}`);
    return isConfigurationError(error) ? 2 : 1;
  } finally {
    if (signalRegistered && signalSource !== undefined && signalListener !== undefined) {
      removeSignalListener(signalSource, signalListener);
    }
    reader?.close();
  }
}

async function selectSessionStore(
  selection: Exclude<ParsedCliArgs, { mode: "help" }>["session"],
  cwd: string,
  secretRedactor: SecretRedactor,
  factories: CliFactories,
): Promise<SessionStore | undefined> {
  if (selection.kind === "none") {
    return undefined;
  }

  if (selection.kind === "continue") {
    const sessionId = await factories.findLatestSessionId({ cwd });
    if (sessionId === undefined) {
      throw new SessionError("no session is available to continue");
    }
    return factories.createSessionStore({ cwd, sessionId, secretRedactor });
  }

  if (selection.kind === "explicit") {
    return factories.createSessionStore({
      cwd,
      sessionId: selection.sessionId,
      secretRedactor,
    });
  }

  return factories.createSessionStore({ cwd, secretRedactor });
}

function exitCodeForResult(
  result: CoordinatorResult,
  oneShot: boolean,
  interrupted: boolean,
): number {
  if (result.status === "completed") {
    return 0;
  }
  if (result.status === "aborted") {
    return oneShot && interrupted ? 130 : oneShot ? 1 : 0;
  }
  return result.error.code === "invalid_configuration" ? 2 : 1;
}

function isConfigurationError(error: unknown): boolean {
  if (error instanceof CliArgumentError) {
    return true;
  }
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  return code === "configuration_error" || code === "invalid_configuration";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "operation failed";
}

function writeRedacted(
  output: TextOutput,
  redactor: SecretRedactor,
  message: string,
): void {
  let safeMessage = "[REDACTED]";
  try {
    safeMessage = redactor(message);
  } catch {
    // Keep the diagnostic bounded and secret-safe if a custom sink fails.
  }
  try {
    output.write(`${safeMessage}\n`);
  } catch {
    // A broken diagnostic stream must not escape as a raw exception.
  }
}

function removeSignalListener(source: CliSignalSource, listener: () => void): void {
  try {
    if (typeof source.off === "function") {
      source.off("SIGINT", listener);
    } else if (typeof source.removeListener === "function") {
      source.removeListener("SIGINT", listener);
    }
  } catch {
    // Cleanup is best-effort; no second error should mask the run outcome.
  }
}

function isTerminal(stream: NodeJS.ReadableStream): boolean {
  return "isTTY" in stream && (stream as NodeJS.ReadableStream & { isTTY?: boolean }).isTTY === true;
}

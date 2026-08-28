import { randomUUID } from "node:crypto";
import type { AgentMessage } from "../agent/messages.ts";
import {
  runAgentLoop,
  type AgentLoopOptions,
  type FailedRunResult,
  type RunDiagnostic,
  type RunResult,
} from "../agent/loop.ts";
import type { SecretRedactor } from "../security/redaction.ts";
import {
  SessionError,
  type SessionStore,
} from "../session/store.ts";
import type {
  ApplicationRunEventListener,
  ApplicationTerminalEvent,
  OriginalOutcomeSummary,
  RunAbortedEvent,
  RunCompletedEvent,
  RunFailedEvent,
  SessionFailureDiagnostic,
} from "./events.ts";

/** Loop options owned by the Coordinator boundary. */
export type CoordinatorLoopOptions = Omit<
  AgentLoopOptions,
  "messages" | "onEvent" | "secretRedactor"
>;

export interface ApplicationCoordinatorOptions extends CoordinatorLoopOptions {
  /** Required so loop diagnostics and session errors share one known-secret policy. */
  readonly secretRedactor: SecretRedactor;
  readonly sessionStore?: SessionStore;
  /** Initial finalized context used only when the loaded session is empty. */
  readonly seedMessages?: readonly AgentMessage[];
  /**
   * Receives Loop observations and exactly one application terminal event.
   * Like AgentLoopOptions.onEvent, this observer must complete synchronously.
   */
  readonly onEvent?: ApplicationRunEventListener;
}

export interface CoordinatorSessionFailureResult {
  readonly status: "failed";
  readonly runId: string;
  readonly turns: number;
  readonly messages: readonly AgentMessage[];
  readonly error: SessionFailureDiagnostic;
  /** Present only when an append failure replaced a Loop outcome. */
  readonly originalOutcome?: OriginalOutcomeSummary;
}

export type CoordinatorResult = RunResult | CoordinatorSessionFailureResult;

/**
 * Run one Agent Loop with optional project-local session coordination.
 *
 * The Coordinator owns the Loop's message context, event observer, and
 * redactor. A caller-provided `messages` field supplied through an untyped
 * value is ignored rather than being allowed to bypass session policy.
 */
export async function coordinateAgentRun(
  options: ApplicationCoordinatorOptions,
): Promise<CoordinatorResult> {
  const input = requireOptions(options) as ApplicationCoordinatorOptions & {
    readonly messages?: readonly AgentMessage[];
  };
  const runId = resolveRunId(input.runId);
  const redactor = requireRedactor(input.secretRedactor);
  const listener = requireListener(input.onEvent);
  const store = input.sessionStore;

  let loadedMessages: readonly AgentMessage[] = [];
  if (store !== undefined) {
    try {
      loadedMessages = await loadSession(store);
    } catch (error: unknown) {
      const diagnostic = sessionDiagnostic(error, redactor);
      const terminal: RunFailedEvent = {
        type: "run_failed",
        runId: redactText(runId, redactor),
        turns: 0,
        error: diagnostic,
      };
      emitTerminal(listener, terminal);
      return {
        status: "failed",
        runId: terminal.runId,
        turns: 0,
        messages: [],
        error: diagnostic,
      };
    }
  }

  const initialMessages = loadedMessages.length === 0
    ? input.seedMessages ?? []
    : loadedMessages;
  const loopOptions = collectLoopOptions(input);

  let result: RunResult;
  try {
    result = await runAgentLoop({
      ...loopOptions,
      runId,
      messages: initialMessages,
      onEvent: listener === undefined ? undefined : (event) => listener(event),
      secretRedactor: redactor,
    });
  } catch (error: unknown) {
    // runAgentLoop normally converts failures into a RunResult.  Keep the
    // application boundary closed if a future implementation leaks one.
    result = unexpectedLoopFailure(runId, error, redactor);
  }

  const newMessages = result.messages.slice(loadedMessages.length);
  if (store !== undefined) {
    try {
      await store.appendBatch(newMessages);
    } catch (error: unknown) {
      const terminal: RunFailedEvent = {
        type: "run_failed",
        runId: result.runId,
        turns: result.turns,
        error: sessionDiagnostic(error, redactor),
        originalOutcome: summarizeOutcome(result, redactor),
      };
      emitTerminal(listener, terminal);
      const sessionError = terminal.error;
      if (sessionError.code !== "session_error") {
        throw new Error("Coordinator session failure diagnostic invariant violated");
      }
      return {
        status: "failed",
        runId: result.runId,
        turns: result.turns,
        messages: result.messages,
        error: sessionError,
        originalOutcome: terminal.originalOutcome,
      };
    }
  }

  const terminal = terminalForResult(result, redactor);
  emitTerminal(listener, terminal);
  return result;
}

async function loadSession(store: SessionStore): Promise<readonly AgentMessage[]> {
  const messages = await store.load();
  if (!Array.isArray(messages)) {
    throw new SessionError("session store returned an invalid message list");
  }
  return messages;
}

function collectLoopOptions(
  input: ApplicationCoordinatorOptions & { readonly messages?: readonly AgentMessage[] },
): CoordinatorLoopOptions {
  const {
    secretRedactor: _secretRedactor,
    sessionStore: _sessionStore,
    seedMessages: _seedMessages,
    onEvent: _onEvent,
    messages: _messages,
    ...loopOptions
  } = input;
  return loopOptions;
}

function resolveRunId(candidate: unknown): string {
  if (candidate === undefined) {
    return randomUUID();
  }
  if (typeof candidate !== "string" || candidate.length === 0) {
    throw new TypeError("application coordinator runId must be a non-empty string");
  }
  return candidate;
}

function requireOptions(candidate: unknown): ApplicationCoordinatorOptions {
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    throw new TypeError("application coordinator options must be an object");
  }
  return candidate as ApplicationCoordinatorOptions;
}

function requireRedactor(candidate: unknown): SecretRedactor {
  if (typeof candidate !== "function") {
    throw new TypeError("application coordinator requires an explicit secretRedactor");
  }
  return candidate as SecretRedactor;
}

function requireListener(candidate: unknown): ApplicationRunEventListener | undefined {
  if (candidate !== undefined && typeof candidate !== "function") {
    throw new TypeError("application coordinator onEvent must be a function");
  }
  return candidate as ApplicationRunEventListener | undefined;
}

function terminalForResult(result: RunResult, redactor: SecretRedactor): ApplicationTerminalEvent {
  switch (result.status) {
    case "completed":
      return {
        type: "run_completed",
        runId: result.runId,
        turns: result.turns,
      } satisfies RunCompletedEvent;
    case "failed":
      return {
        type: "run_failed",
        runId: result.runId,
        turns: result.turns,
        error: redactDiagnostic(result.error, redactor),
      } satisfies RunFailedEvent;
    case "aborted":
      return {
        type: "run_aborted",
        runId: result.runId,
        turns: result.turns,
        ...(result.reason === undefined ? {} : { reason: redactText(result.reason, redactor) }),
      } satisfies RunAbortedEvent;
  }
}

function summarizeOutcome(result: RunResult, redactor: SecretRedactor): OriginalOutcomeSummary {
  switch (result.status) {
    case "completed":
      return {
        status: result.status,
        runId: result.runId,
        turns: result.turns,
      };
    case "failed":
      return {
        status: result.status,
        runId: result.runId,
        turns: result.turns,
        error: redactDiagnostic(result.error, redactor),
      };
    case "aborted":
      return {
        status: result.status,
        runId: result.runId,
        turns: result.turns,
        ...(result.reason === undefined ? {} : { reason: redactText(result.reason, redactor) }),
      };
  }
}

function redactDiagnostic(
  diagnostic: RunDiagnostic,
  redactor: SecretRedactor,
): RunDiagnostic {
  return {
    code: diagnostic.code,
    message: redactText(diagnostic.message, redactor),
    ...(diagnostic.causeCode === undefined
      ? {}
      : { causeCode: redactText(diagnostic.causeCode, redactor) }),
    ...(diagnostic.turn === undefined ? {} : { turn: diagnostic.turn }),
    ...(diagnostic.toolCallId === undefined
      ? {}
      : { toolCallId: redactText(diagnostic.toolCallId, redactor) }),
  };
}

function sessionDiagnostic(error: unknown, redactor: SecretRedactor): SessionFailureDiagnostic {
  const rawMessage = error instanceof Error
    ? error.message
    : typeof error === "string" ? error : "session operation failed";
  return {
    code: "session_error",
    message: redactText(rawMessage, redactor),
  };
}

function redactText(value: string, redactor: SecretRedactor): string {
  try {
    const redacted = redactor(value);
    return typeof redacted === "string" ? redacted : "[REDACTED]";
  } catch {
    return "[REDACTED]";
  }
}

function unexpectedLoopFailure(
  runId: string,
  error: unknown,
  redactor: SecretRedactor,
): FailedRunResult {
  return {
    status: "failed",
    runId,
    turns: 0,
    messages: [],
    error: {
      code: "internal_error",
      message: redactText(
        error instanceof Error ? error.message : "agent loop failed unexpectedly",
        redactor,
      ),
    },
  };
}

function emitTerminal(
  listener: ApplicationRunEventListener | undefined,
  terminal: ApplicationTerminalEvent,
): void {
  if (listener === undefined) {
    return;
  }
  const outcome: unknown = listener(terminal);
  if (isPromiseLike(outcome)) {
    // The event has already been observed and durable state must not be
    // rewritten. Reject the caller's observer contract without emitting a
    // second, contradictory terminal event.
    void Promise.resolve(outcome).catch(() => undefined);
    throw new TypeError("application coordinator onEvent must be synchronous");
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object"
    && value !== null
    && "then" in value
    && typeof (value as { readonly then?: unknown }).then === "function";
}

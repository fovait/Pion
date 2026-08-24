import { randomUUID } from "node:crypto";
import type {
  AgentMessage,
  AssistantMessage,
  SystemMessage,
  ToolCall,
  ToolErrorResult,
  ToolMessage,
  ToolResult,
  ToolSuccessResult,
  UserMessage,
} from "./messages.ts";
import {
  type RunEvent,
  type RunEventListener,
  type ToolConfirmationRequiredEvent,
  type ToolFinishedEvent,
  type ToolStartedEvent,
  type ToolDeniedEvent,
  type ToolCallRequestedEvent,
} from "./events.ts";
import type {
  LLMPort,
  LLMStreamRequest,
  StreamDoneEvent,
  ToolSpec,
} from "../llm/types.ts";
import {
  createAbortedToolResult,
  limitToolResultEnvelope,
  ToolRegistry,
  type ConfirmationCallback,
  type ToolExecutionOptions,
  validateToolCallMetadata,
} from "../tools/registry.ts";
import {
  createSecretRedactor,
  type SecretRedactor,
} from "../security/redaction.ts";

export type { RunEvent, RunEventListener } from "./events.ts";

export const DEFAULT_MAX_TURNS = 20;
const MAX_DIAGNOSTIC_MESSAGE_BYTES = 8 * 1024;
const TEXT_TRUNCATION_MARKER = "\n[truncated]";

/** A bounded, serializable diagnostic returned by the loop. */
export type RunDiagnosticCode =
  | "invalid_configuration"
  | "max_turns"
  | "llm_error"
  | "internal_error";

export interface RunDiagnostic {
  readonly code: RunDiagnosticCode;
  readonly message: string;
  readonly causeCode?: string;
  readonly turn?: number;
  readonly toolCallId?: string;
}

export interface CompletedRunResult {
  readonly status: "completed";
  readonly runId: string;
  readonly turns: number;
  readonly messages: readonly AgentMessage[];
}

export interface FailedRunResult {
  readonly status: "failed";
  readonly runId: string;
  readonly turns: number;
  readonly messages: readonly AgentMessage[];
  readonly error: RunDiagnostic;
}

export interface AbortedRunResult {
  readonly status: "aborted";
  readonly runId: string;
  readonly turns: number;
  readonly messages: readonly AgentMessage[];
  readonly reason?: string;
}

export type RunResult = CompletedRunResult | FailedRunResult | AbortedRunResult;

/**
 * The registry is structural here on purpose.  It keeps the loop testable
 * with a small fake while the production implementation remains ToolRegistry.
 */
export interface AgentToolRegistry {
  getToolSpecs(): readonly ToolSpec[];
  execute(call: ToolCall, options?: ToolExecutionOptions): Promise<ToolResult>;
}

export interface AgentLoopOptions {
  /** The provider port. */
  readonly llm?: LLMPort;
  readonly registry?: AgentToolRegistry;
  /** Existing finalized context. The loop never mutates the caller's array. */
  readonly messages?: readonly AgentMessage[];
  /** Optional user input appended after the existing context. */
  readonly userMessage?: string | UserMessage;
  readonly maxTurns?: number;
  readonly runId?: string;
  readonly signal?: AbortSignal;
  readonly confirmation?: ConfirmationCallback;
  readonly onEvent?: RunEventListener;
  readonly secretRedactor?: SecretRedactor;
}

interface ModelResponse {
  readonly content: string;
  readonly toolCalls: readonly ToolCall[];
}

interface ToolProcessingCompleted {
  readonly status: "completed";
}

interface ToolProcessingAborted {
  readonly status: "aborted";
}

interface ToolProcessingFailed {
  readonly status: "failed";
  readonly error: RunDiagnostic;
}

type ToolProcessingResult =
  | ToolProcessingCompleted
  | ToolProcessingAborted
  | ToolProcessingFailed;

class LoopAbortError extends Error {
  constructor(message = "agent run was aborted") {
    super(message);
    this.name = "LoopAbortError";
  }
}

class LoopProtocolError extends Error {
  readonly code = "protocol_error";

  constructor(message: string) {
    super(message);
    this.name = "LoopProtocolError";
  }
}

class LoopInvariantError extends Error {
  readonly code = "internal_error";

  constructor(message: string) {
    super(message);
    this.name = "LoopInvariantError";
  }
}

class ObserverFailureError extends Error {
  readonly code = "internal_error";
  readonly causeValue: unknown;

  constructor(cause: unknown) {
    super("run event observer failed");
    this.name = "ObserverFailureError";
    this.causeValue = cause;
  }
}

class InvalidLoopConfigError extends Error {
  readonly code = "invalid_configuration";

  constructor(message: string) {
    super(message);
    this.name = "InvalidLoopConfigError";
  }
}

/**
 * Run one serial model → tool → model loop.
 *
 * The returned Promise is the loop's internal outcome.  Application-level
 * terminal events intentionally do not appear here; a later Coordinator owns
 * those after it has dealt with session persistence.
 */
export async function runAgentLoop(options: AgentLoopOptions): Promise<RunResult> {
  const runId = resolveRunId(options.runId);
  const redactor = resolveRedactor(options);
  let messages: AgentMessage[] = [];
  let turns = 0;

  try {
    validateOptions(options, runId, redactor);
    messages = buildInitialMessages(options, redactor);

    const signal = options.signal ?? new AbortController().signal;
    const llm = options.llm;
    if (llm === undefined) {
      throw new InvalidLoopConfigError("llm is required and must provide stream(request)");
    }
    const registry = options.registry ?? new ToolRegistry({ secretRedactor: redactor });
    const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
    const tools = registry.getToolSpecs();
    const emit = createEmitter(runId, options.onEvent, redactor);

    emit.emit({ type: "run_started", runId });
    if (signal.aborted) {
      return abortedResult(runId, turns, messages, redactor, "agent run was aborted before the first model request");
    }

    while (true) {
      if (signal.aborted) {
        return abortedResult(runId, turns, messages, redactor);
      }
      if (turns >= maxTurns) {
        return failedResult(
          runId,
          turns,
          messages,
          redactor,
          {
            code: "max_turns",
            message: `agent loop reached the maximum of ${maxTurns} turns`,
            turn: turns,
          },
        );
      }

      turns += 1;
      let response: ModelResponse;
      try {
        response = await collectModelResponse(
          llm,
          messages,
          tools,
          signal,
          turns,
          emit,
          runId,
          redactor,
        );
      } catch (error: unknown) {
        if (isAbortLike(error, signal)) {
          return abortedResult(runId, turns, messages, redactor);
        }
        return failedResult(
          runId,
          turns,
          messages,
          redactor,
          diagnosticFromError(error, "llm_error", redactor, turns, undefined, "provider_error"),
        );
      }

      if (signal.aborted) {
        // A stream that was interrupted after yielding deltas never creates a
        // finalized assistant message.  This is the key persistence invariant.
        return abortedResult(runId, turns, messages, redactor);
      }

      const assistant = createAssistantMessage(response, redactor);
      messages.push(assistant);
      const toolState = createToolClosureState();
      try {
        emit.emit({
          type: "assistant_message_finalized",
          runId,
          turn: turns,
          message: assistant,
        });
      } catch (error: unknown) {
        const diagnostic = diagnosticFromError(
          emit.failure ?? error,
          "internal_error",
          redactor,
          turns,
        );
        closeCallsWithInternalErrors(
          runId,
          turns,
          response.toolCalls,
          0,
          messages,
          toolState,
          emit,
          redactor,
          diagnostic,
          errorDetail(emit.failure ?? error),
        );
        return failedResult(runId, turns, messages, redactor, diagnostic);
      }

      if (response.toolCalls.length === 0) {
        return completedResult(runId, turns, messages, redactor);
      }

      const toolOutcome = await processToolCalls({
        runId,
        turn: turns,
        calls: response.toolCalls,
        messages,
        registry,
        signal,
        confirmation: options.confirmation,
        events: emit,
        state: toolState,
        redactor,
      });
      if (toolOutcome.status === "aborted") {
        return abortedResult(runId, turns, messages, redactor);
      }
      if (toolOutcome.status === "failed") {
        return failedResult(runId, turns, messages, redactor, toolOutcome.error);
      }

      // Tool results close this turn before maxTurns is evaluated.  Thus a
      // max-turn failure still has a causal assistant/tool message sequence.
      if (turns >= maxTurns) {
        return failedResult(
          runId,
          turns,
          messages,
          redactor,
          {
            code: "max_turns",
            message: `agent loop reached the maximum of ${maxTurns} turns`,
            turn: turns,
          },
        );
      }
      if (signal.aborted) {
        return abortedResult(runId, turns, messages, redactor);
      }
    }
  } catch (error: unknown) {
    // Invalid configuration and observer/registry infrastructure failures do
    // not escape as raw exceptions.  This is also the only outer catch: a
    // provider error is classified in the model request boundary above.
    if (isAbortLike(error, options.signal)) {
      return abortedResult(runId, turns, messages, redactor);
    }
    return failedResult(
      runId,
      turns,
      messages,
      redactor,
      diagnosticFromError(error, "internal_error", redactor, turns),
    );
  }
}

function resolveRunId(candidate: string | undefined): string {
  if (candidate === undefined) {
    return randomUUID();
  }
  return candidate;
}

function resolveRedactor(options: AgentLoopOptions): SecretRedactor {
  const candidate = options.secretRedactor;
  return candidate ?? createSecretRedactor(process.env.DEEPSEEK_API_KEY);
}

function validateOptions(
  options: AgentLoopOptions,
  runId: string,
  redactor: SecretRedactor,
): void {
  if (typeof runId !== "string" || runId.length === 0) {
    throw new InvalidLoopConfigError("runId must be a non-empty string");
  }
  if (typeof redactor !== "function") {
    throw new InvalidLoopConfigError("secretRedactor must be a function");
  }
  const llm = options.llm;
  if (llm === undefined || llm === null || typeof llm !== "object" || typeof llm.stream !== "function") {
    throw new InvalidLoopConfigError("llm is required and must provide stream(request)");
  }
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  if (!Number.isSafeInteger(maxTurns) || maxTurns <= 0) {
    throw new InvalidLoopConfigError("maxTurns must be a positive safe integer");
  }
}

function buildInitialMessages(
  options: AgentLoopOptions,
  redactor: SecretRedactor,
): AgentMessage[] {
  const source = options.messages ?? [];
  if (!Array.isArray(source)) {
    throw new InvalidLoopConfigError("initial messages must be an array");
  }
  const messages = source.map((message) => redactMessage(message, redactor));
  const userInput = options.userMessage;
  if (userInput !== undefined) {
    const message: UserMessage = typeof userInput === "string"
      ? { role: "user", content: userInput }
      : userInput;
    messages.push(redactMessage(message, redactor));
  }
  return messages;
}

async function collectModelResponse(
  llm: LLMPort,
  messages: readonly AgentMessage[],
  tools: readonly ToolSpec[],
  signal: AbortSignal,
  turn: number,
  events: EventSink,
  runId: string,
  redactor: SecretRedactor,
): Promise<ModelResponse> {
  const request: LLMStreamRequest = {
    messages: messages.map((message) => redactMessage(message, redactor)),
    tools: tools.map((tool) => cloneToolSpec(tool)),
    signal,
  };
  let content = "";
  let done: StreamDoneEvent | undefined;

  for await (const event of llm.stream(request)) {
    if (signal.aborted) {
      throw new LoopAbortError();
    }
    if (!isRecord(event) || typeof event.type !== "string") {
      throw new LoopProtocolError("LLM stream yielded an invalid event");
    }
    if (done !== undefined) {
      throw new LoopProtocolError("LLM stream yielded an event after done");
    }

    switch (event.type) {
      case "text_delta": {
        if (typeof event.text !== "string") {
          throw new LoopProtocolError("text_delta.text must be a string");
        }
        content += event.text;
        events.emit({
          type: "assistant_delta",
          runId,
          turn,
          text: event.text,
        });
        break;
      }
      case "tool_call_delta":
        validateToolCallDelta(event);
        // The adapter's `done.toolCalls` is the only finalized source.  A
        // delta is an observation detail and is intentionally not persisted.
        break;
      case "usage":
        // Usage is provider accounting, not an AgentMessage.  The adapter has
        // already validated it; the loop does not need to retain it in M2.
        break;
      case "done":
        done = normalizeDoneEvent(event);
        break;
      default:
        throw new LoopProtocolError("unknown LLM event type");
    }
  }

  if (done === undefined) {
    throw new LoopProtocolError("LLM stream ended without a done event");
  }
  return {
    content: redactor(content),
    toolCalls: done.toolCalls.map((call) => redactToolCall(call, redactor)),
  };
}

interface ToolClosureState {
  readonly finalizedCallIds: Set<string>;
}

function createToolClosureState(): ToolClosureState {
  return { finalizedCallIds: new Set<string>() };
}

async function processToolCalls(input: {
  readonly runId: string;
  readonly turn: number;
  readonly calls: readonly ToolCall[];
  readonly messages: AgentMessage[];
  readonly registry: AgentToolRegistry;
  readonly signal: AbortSignal;
  readonly confirmation: ConfirmationCallback | undefined;
  readonly events: EventSink;
  readonly state: ToolClosureState;
  readonly redactor: SecretRedactor;
}): Promise<ToolProcessingResult> {
  const {
    runId,
    turn,
    calls,
    messages,
    registry,
    signal,
    confirmation,
    events,
    state,
    redactor,
  } = input;

  try {
    for (const call of calls) {
      events.emit(toolCallRequestedEvent(runId, turn, call, redactor));
    }
  } catch (error: unknown) {
    const diagnostic = diagnosticFromError(
      events.failure ?? error,
      "internal_error",
      redactor,
      turn,
    );
    closeCallsWithInternalErrors(
      runId,
      turn,
      calls,
      0,
      messages,
      state,
      events,
      redactor,
      diagnostic,
      errorDetail(events.failure ?? error),
    );
    return { status: "failed", error: diagnostic };
  }

  for (let index = 0; index < calls.length; index += 1) {
    const call = calls[index];
    if (signal.aborted) {
      appendAbortedCalls(runId, turn, calls, index, messages, state, events, redactor);
      if (events.failure !== undefined) {
        return {
          status: "failed",
          error: diagnosticFromError(events.failure, "internal_error", redactor, turn),
        };
      }
      return { status: "aborted" };
    }

    let result: ToolResult;
    try {
      result = await registry.execute(call, {
        signal,
        confirmation,
        onConfirmationRequired: (request) => {
          const event: ToolConfirmationRequiredEvent = {
            type: "tool_confirmation_required",
            runId,
            turn,
            toolCallId: request.toolCallId,
            name: request.name,
            target: request.target,
          };
          events.emit(event);
        },
        onStarted: (request) => {
          const event: ToolStartedEvent = {
            type: "tool_started",
            runId,
            turn,
            toolCallId: request.toolCallId,
            name: request.name,
          };
          events.emit(event);
        },
      });
    } catch (error: unknown) {
      if (isAbortLike(error, signal) && events.failure === undefined) {
        appendAbortedCalls(runId, turn, calls, index, messages, state, events, redactor);
        if (events.failure !== undefined) {
          return {
            status: "failed",
            error: diagnosticFromError(events.failure, "internal_error", redactor, turn),
          };
        }
        return { status: "aborted" };
      }

      const diagnostic = diagnosticFromError(
        events.failure ?? error,
        "internal_error",
        redactor,
        turn,
        call.toolCallId,
      );
      closeCallsWithInternalErrors(
        runId,
        turn,
        calls,
        index,
        messages,
        state,
        events,
        redactor,
        diagnostic,
        errorDetail(events.failure ?? error),
      );
      return { status: "failed", error: diagnostic };
    }

    if (!isToolResult(result)) {
      const diagnostic = {
        code: "internal_error",
        message: "tool registry returned an invalid result",
        turn,
        toolCallId: call.toolCallId,
      } satisfies RunDiagnostic;
      closeCallsWithInternalErrors(
        runId,
        turn,
        calls,
        index,
        messages,
        state,
        events,
        redactor,
        diagnostic,
        "tool registry returned an invalid result",
      );
      return { status: "failed", error: diagnostic };
    }

    if (result.status === "aborted") {
      appendAbortedCalls(runId, turn, calls, index, messages, state, events, redactor);
      if (events.failure !== undefined) {
        return {
          status: "failed",
          error: diagnosticFromError(events.failure, "internal_error", redactor, turn),
        };
      }
      return { status: "aborted" };
    }

    try {
      appendToolResult(runId, turn, call, result, messages, state, events, redactor);
    } catch (error: unknown) {
      const diagnostic = diagnosticFromError(
        events.failure ?? error,
        "internal_error",
        redactor,
        turn,
        call.toolCallId,
      );
      const nextIndex = state.finalizedCallIds.has(call.toolCallId) ? index + 1 : index;
      closeCallsWithInternalErrors(
        runId,
        turn,
        calls,
        nextIndex,
        messages,
        state,
        events,
        redactor,
        diagnostic,
        errorDetail(events.failure ?? error),
      );
      return { status: "failed", error: diagnostic };
    }
  }
  return { status: "completed" };
}

function appendAbortedCalls(
  runId: string,
  turn: number,
  calls: readonly ToolCall[],
  startIndex: number,
  messages: AgentMessage[],
  state: ToolClosureState,
  events: EventSink,
  redactor: SecretRedactor,
): void {
  for (let index = startIndex; index < calls.length; index += 1) {
    const call = calls[index];
    if (state.finalizedCallIds.has(call.toolCallId)) {
      continue;
    }
    try {
      appendToolResult(
        runId,
        turn,
        call,
        createAbortedToolResult(call),
        messages,
        state,
        events,
        redactor,
      );
    } catch (error: unknown) {
      if (events.failure === undefined) {
        throw error;
      }
      // The observer is already broken. The message was either appended
      // before the failed event or will be closed by the next iteration.
    }
  }
}

function closeCallsWithInternalErrors(
  runId: string,
  turn: number,
  calls: readonly ToolCall[],
  startIndex: number,
  messages: AgentMessage[],
  state: ToolClosureState,
  events: EventSink,
  redactor: SecretRedactor,
  diagnostic: RunDiagnostic,
  detail = diagnostic.message,
): void {
  for (let index = startIndex; index < calls.length; index += 1) {
    const call = calls[index];
    if (state.finalizedCallIds.has(call.toolCallId)) {
      continue;
    }
    const result = createInternalToolError(call, detail);
    try {
      const safeResult = appendToolMessage(call, result, messages, state, redactor);
      if (events.failure === undefined) {
        events.emit(toolFinishedEvent(runId, turn, safeResult));
      }
    } catch (error: unknown) {
      if (events.failure === undefined) {
        throw error;
      }
      // Once the observer has failed, no further observation is attempted;
      // continue closing messages in memory.
    }
  }
}

function appendToolResult(
  runId: string,
  turn: number,
  call: ToolCall,
  rawResult: ToolResult,
  messages: AgentMessage[],
  state: ToolClosureState,
  events: EventSink,
  redactor: SecretRedactor,
): void {
  const result = appendToolMessage(call, rawResult, messages, state, redactor);

  if (result.status === "denied") {
    events.emit({
      type: "tool_denied",
      runId,
      turn,
      toolCallId: result.toolCallId,
      name: result.name,
      result,
    } satisfies ToolDeniedEvent);
  }
  events.emit(toolFinishedEvent(runId, turn, result));
}

function appendToolMessage(
  call: ToolCall,
  rawResult: ToolResult,
  messages: AgentMessage[],
  state: ToolClosureState,
  redactor: SecretRedactor,
): ToolResult {
  if (state.finalizedCallIds.has(call.toolCallId)) {
    throw new LoopInvariantError(`duplicate tool result for ${redactor(call.toolCallId)}`);
  }
  if (!isToolResult(rawResult)) {
    throw new LoopInvariantError("tool registry returned an invalid result");
  }
  validateToolResultCorrelation(call, rawResult, redactor);
  const result = limitToolResultEnvelope(redactToolResult(rawResult, redactor));
  messages.push({
    role: "tool",
    toolCallId: result.toolCallId,
    name: result.name,
    result,
  });
  state.finalizedCallIds.add(call.toolCallId);
  return result;
}

function toolFinishedEvent(
  runId: string,
  turn: number,
  result: ToolResult,
): ToolFinishedEvent {
  return {
    type: "tool_finished",
    runId,
    turn,
    toolCallId: result.toolCallId,
    name: result.name,
    result,
  };
}

function createAssistantMessage(
  response: ModelResponse,
  redactor: SecretRedactor,
): AssistantMessage {
  const base: AssistantMessage = {
    role: "assistant",
    content: redactor(response.content),
  };
  if (response.toolCalls.length === 0) {
    return base;
  }
  return {
    ...base,
    toolCalls: response.toolCalls.map((call) => redactToolCall(call, redactor)),
  };
}

function createInternalToolError(
  call: ToolCall,
  detail: string,
): ToolErrorResult {
  return {
    toolCallId: call.toolCallId,
    name: call.name,
    status: "error",
    isError: true,
    code: "internal_error",
    content: `tool registry infrastructure failed: ${detail}`,
    truncated: false,
  };
}

function completedResult(
  runId: string,
  turns: number,
  messages: readonly AgentMessage[],
  redactor: SecretRedactor,
): CompletedRunResult {
  return {
    status: "completed",
    runId: redactor(runId),
    turns,
    messages: messages.map((message) => redactMessage(message, redactor)),
  };
}

function failedResult(
  runId: string,
  turns: number,
  messages: readonly AgentMessage[],
  redactor: SecretRedactor,
  error: RunDiagnostic,
): FailedRunResult {
  return {
    status: "failed",
    runId: redactor(runId),
    turns,
    messages: messages.map((message) => redactMessage(message, redactor)),
    error: redactDiagnostic(error, redactor),
  };
}

function abortedResult(
  runId: string,
  turns: number,
  messages: readonly AgentMessage[],
  redactor: SecretRedactor,
  reason = "agent run was aborted",
): AbortedRunResult {
  return {
    status: "aborted",
    runId: redactor(runId),
    turns,
    messages: messages.map((entry) => redactMessage(entry, redactor)),
    reason: redactor(reason),
  };
}

class EventSink {
  readonly runId: string;
  readonly listener: RunEventListener | undefined;
  readonly redactor: SecretRedactor;
  failure: ObserverFailureError | undefined;

  constructor(runId: string, listener: RunEventListener | undefined, redactor: SecretRedactor) {
    this.runId = runId;
    this.listener = listener;
    this.redactor = redactor;
  }

  emit(event: RunEvent): void {
    if (this.failure !== undefined) {
      return;
    }
    const redacted = redactEvent(event, this.redactor);
    if (this.listener === undefined) {
      return;
    }
    try {
      const outcome = this.listener(redacted);
      if (isPromiseLike(outcome)) {
        void Promise.resolve(outcome).catch(() => undefined);
        throw new ObserverFailureError("onEvent must be synchronous");
      }
    } catch (error: unknown) {
      this.failure = error instanceof ObserverFailureError
        ? error
        : new ObserverFailureError(error);
      throw this.failure;
    }
  }
}

function createEmitter(
  runId: string,
  listener: RunEventListener | undefined,
  redactor: SecretRedactor,
): EventSink {
  return new EventSink(runId, listener, redactor);
}

function toolCallRequestedEvent(
  runId: string,
  turn: number,
  call: ToolCall,
  redactor: SecretRedactor,
): ToolCallRequestedEvent {
  return {
    type: "tool_call_requested",
    runId: redactor(runId),
    turn,
    toolCallId: redactor(call.toolCallId),
    name: redactor(call.name),
    argumentsJson: redactor(call.argumentsJson),
  };
}

function redactEvent(event: RunEvent, redactor: SecretRedactor): RunEvent {
  switch (event.type) {
    case "run_started":
      return { ...event, runId: redactor(event.runId) };
    case "assistant_delta":
      return { ...event, runId: redactor(event.runId), text: redactor(event.text) };
    case "assistant_message_finalized":
      {
        const message = redactMessage(event.message, redactor);
        if (message.role !== "assistant") {
          throw new LoopProtocolError("assistant finalized event carried a non-assistant message");
        }
      return {
        ...event,
        runId: redactor(event.runId),
        message,
      };
      }
    case "tool_call_requested":
      return {
        ...event,
        runId: redactor(event.runId),
        toolCallId: redactor(event.toolCallId),
        name: redactor(event.name),
        argumentsJson: redactor(event.argumentsJson),
      };
    case "tool_confirmation_required":
      return {
        ...event,
        runId: redactor(event.runId),
        toolCallId: redactor(event.toolCallId),
        name: redactor(event.name),
        target: redactor(event.target),
      };
    case "tool_started":
      return {
        ...event,
        runId: redactor(event.runId),
        toolCallId: redactor(event.toolCallId),
        name: redactor(event.name),
      };
    case "tool_finished":
      validateToolResultCorrelation(event, event.result, redactor);
      return {
        ...event,
        runId: redactor(event.runId),
        toolCallId: redactor(event.toolCallId),
        name: redactor(event.name),
        result: redactAndLimitToolResult(event.result, redactor),
      };
    case "tool_denied":
      validateToolResultCorrelation(event, event.result, redactor);
      return {
        ...event,
        runId: redactor(event.runId),
        toolCallId: redactor(event.toolCallId),
        name: redactor(event.name),
        result: redactAndLimitToolResult(event.result, redactor),
      };
  }
}

function redactMessage(message: AgentMessage, redactor: SecretRedactor): AgentMessage {
  if (!isRecord(message) || typeof message.role !== "string") {
    throw new InvalidLoopConfigError("message must have a valid role");
  }
  switch (message.role) {
    case "system":
      assertString(message.content, "system.content");
      return { role: "system", content: redactor(message.content) } satisfies SystemMessage;
    case "user":
      assertString(message.content, "user.content");
      return { role: "user", content: redactor(message.content) } satisfies UserMessage;
    case "assistant": {
      assertString(message.content, "assistant.content");
      const calls = message.toolCalls;
      if (calls !== undefined && !Array.isArray(calls)) {
        throw new InvalidLoopConfigError("assistant.toolCalls must be an array");
      }
      return {
        role: "assistant",
        content: redactor(message.content),
        ...(calls === undefined
          ? {}
          : { toolCalls: calls.map((call) => redactToolCall(call, redactor)) }),
      };
    }
    case "tool": {
      assertString(message.toolCallId, "tool.toolCallId");
      assertString(message.name, "tool.name");
      try {
        validateToolCallMetadata(message);
        validateToolResultCorrelation(message, message.result, redactor);
      } catch (error: unknown) {
        throw new InvalidLoopConfigError(`tool message metadata is invalid: ${errorMessage(error)}`);
      }
      return {
        role: "tool",
        toolCallId: redactor(message.toolCallId),
        name: redactor(message.name),
        result: redactAndLimitToolResult(message.result, redactor),
      } satisfies ToolMessage;
    }
    default:
      throw new InvalidLoopConfigError("unsupported message role");
  }
}

function redactToolCall(call: ToolCall, redactor: SecretRedactor): ToolCall {
  if (!isRecord(call)) {
    throw new InvalidLoopConfigError("tool call must be an object");
  }
  assertString(call.toolCallId, "toolCallId");
  assertString(call.name, "tool name");
  assertString(call.argumentsJson, "tool argumentsJson");
  if (call.toolCallId.length === 0 || call.name.length === 0) {
    throw new InvalidLoopConfigError("tool call id and name must not be empty");
  }
  return {
    toolCallId: redactor(call.toolCallId),
    name: redactor(call.name),
    argumentsJson: redactor(call.argumentsJson),
  };
}

function redactToolResult(result: ToolResult, redactor: SecretRedactor): ToolResult {
  if (!isToolResult(result)) {
    throw new InvalidLoopConfigError("tool result is not a valid finalized result");
  }
  const common = {
    toolCallId: redactor(result.toolCallId),
    name: redactor(result.name),
    content: redactor(result.content),
    truncated: result.truncated,
  };
  switch (result.status) {
    case "success":
      return { ...common, status: "success", isError: false } satisfies ToolSuccessResult;
    case "error":
      return {
        ...common,
        status: "error",
        isError: true,
        code: redactor(result.code),
      } satisfies ToolErrorResult;
    case "denied":
      return {
        ...common,
        status: "denied",
        isError: true,
        code: "confirmation_denied",
      };
    case "aborted":
      return {
        ...common,
        status: "aborted",
        isError: true,
        code: "aborted",
      };
  }
}

function validateToolResultCorrelation(
  call: { readonly toolCallId: string; readonly name: string },
  result: ToolResult,
  redactor: SecretRedactor,
): void {
  validateToolCallMetadata(result);
  if (result.toolCallId !== call.toolCallId || result.name !== call.name) {
    throw new LoopInvariantError(
      `tool result correlation mismatch for ${redactor(call.toolCallId)}`,
    );
  }
}

function redactAndLimitToolResult(result: ToolResult, redactor: SecretRedactor): ToolResult {
  return limitToolResultEnvelope(redactToolResult(result, redactor));
}

function normalizeDoneEvent(event: unknown): StreamDoneEvent {
  if (!isRecord(event)) {
    throw new LoopProtocolError("done event must be an object");
  }
  if (!Array.isArray(event.toolCalls)) {
    throw new LoopProtocolError("done.toolCalls must be an array");
  }
  const calls = event.toolCalls.map((call) => normalizeToolCall(call));
  const ids = new Set<string>();
  for (const call of calls) {
    if (ids.has(call.toolCallId)) {
      throw new LoopProtocolError(`duplicate tool call id: ${call.toolCallId}`);
    }
    ids.add(call.toolCallId);
  }
  const finishReason = event.finishReason;
  if (finishReason !== null && finishReason !== undefined && typeof finishReason !== "string") {
    throw new LoopProtocolError("done.finishReason must be a string or null");
  }
  return {
    type: "done",
    finishReason: finishReason === undefined ? null : finishReason,
    toolCalls: calls,
  };
}

function normalizeToolCall(value: unknown): ToolCall {
  if (!isRecord(value)) {
    throw new LoopProtocolError("done.toolCalls entries must be objects");
  }
  let metadata: ReturnType<typeof validateToolCallMetadata>;
  try {
    metadata = validateToolCallMetadata(value);
  } catch (error: unknown) {
    throw new LoopProtocolError(`invalid done tool-call metadata: ${errorMessage(error)}`);
  }
  if (typeof value.argumentsJson !== "string") {
    throw new LoopProtocolError("done.toolCalls[].argumentsJson must be a string");
  }
  return {
    toolCallId: metadata.toolCallId,
    name: metadata.name,
    argumentsJson: value.argumentsJson,
  };
}

function validateToolCallDelta(value: unknown): void {
  if (!isRecord(value)) {
    throw new LoopProtocolError("tool_call_delta must be an object");
  }
  const index = value.index;
  if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) {
    throw new LoopProtocolError("tool_call_delta.index must be a non-negative integer");
  }
  for (const key of ["idDelta", "nameDelta", "argumentsDelta"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "string") {
      throw new LoopProtocolError(`tool_call_delta.${key} must be a string when present`);
    }
  }
}

function cloneToolSpec(tool: ToolSpec): ToolSpec {
  return {
    name: tool.name,
    description: tool.description,
    parameters: JSON.parse(JSON.stringify(tool.parameters)) as ToolSpec["parameters"],
  };
}

function isToolResult(value: unknown): value is ToolResult {
  if (!isRecord(value)
    || typeof value.toolCallId !== "string"
    || typeof value.name !== "string"
    || typeof value.content !== "string"
    || typeof value.truncated !== "boolean"
    || typeof value.status !== "string") {
    return false;
  }
  if (value.status === "success") {
    return value.isError === false;
  }
  if (value.status === "error") {
    return value.isError === true && typeof value.code === "string";
  }
  if (value.status === "denied") {
    return value.isError === true && value.code === "confirmation_denied";
  }
  if (value.status === "aborted") {
    return value.isError === true && value.code === "aborted";
  }
  return false;
}

function diagnosticFromError(
  error: unknown,
  fallbackCode: RunDiagnosticCode,
  redactor: SecretRedactor,
  turn: number,
  toolCallId?: string,
  fallbackCauseCode?: string,
): RunDiagnostic {
  let code = fallbackCode;
  let message = errorMessage(error);
  let causeCode: string | undefined;
  const candidate = getErrorCode(error);
  if (error instanceof ObserverFailureError) {
    code = "internal_error";
    message = `run event observer failed: ${errorMessage(error.causeValue)}`;
    causeCode = "observer_error";
  } else if (error instanceof InvalidLoopConfigError) {
    code = "invalid_configuration";
  } else if (error instanceof LoopProtocolError) {
    code = "llm_error";
    causeCode = candidate ?? "protocol_error";
  } else if (error instanceof LoopInvariantError) {
    code = "internal_error";
    causeCode = candidate === "internal_error" ? "invariant_error" : candidate;
  } else if (error instanceof LoopAbortError) {
    code = "internal_error";
    causeCode = "unexpected_abort";
  } else if (fallbackCode === "llm_error") {
    code = "llm_error";
    causeCode = candidate ?? fallbackCauseCode;
  } else {
    if (candidate !== undefined && candidate !== code) {
      causeCode = candidate;
    }
  }
  return redactDiagnostic({
    code,
    message,
    ...(causeCode === undefined ? {} : { causeCode }),
    turn,
    ...(toolCallId === undefined ? {} : { toolCallId }),
  }, redactor);
}

function errorDetail(error: unknown): string {
  if (error instanceof ObserverFailureError) {
    return errorMessage(error.causeValue);
  }
  return errorMessage(error);
}

function redactDiagnostic(diagnostic: RunDiagnostic, redactor: SecretRedactor): RunDiagnostic {
  return {
    code: diagnostic.code,
    message: limitUtf8Text(redactor(diagnostic.message), MAX_DIAGNOSTIC_MESSAGE_BYTES),
    ...(diagnostic.causeCode === undefined
      ? {}
      : { causeCode: limitUtf8Text(redactor(diagnostic.causeCode), MAX_DIAGNOSTIC_MESSAGE_BYTES) }),
    ...(diagnostic.turn === undefined ? {} : { turn: diagnostic.turn }),
    ...(diagnostic.toolCallId === undefined
      ? {}
      : { toolCallId: redactor(diagnostic.toolCallId) }),
  };
}

function limitUtf8Text(value: string, maxBytes: number): string {
  if (Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  const codePoints = [...value];
  let low = 0;
  let high = codePoints.length;
  let best = TEXT_TRUNCATION_MARKER;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = `${codePoints.slice(0, middle).join("")}${TEXT_TRUNCATION_MARKER}`;
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return best;
}

function isAbortLike(error: unknown, signal: AbortSignal | undefined): boolean {
  if (signal?.aborted === true) {
    return true;
  }
  if (error instanceof LoopAbortError) {
    return true;
  }
  if (error instanceof Error && error.name === "AbortError") {
    return true;
  }
  return getErrorCode(error) === "aborted";
}

function getErrorCode(error: unknown): string | undefined {
  if (!isRecord(error) || typeof error.code !== "string") {
    return undefined;
  }
  return /^[a-z][a-z0-9_]*$/u.test(error.code) ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function assertString(value: unknown, label: string): asserts value is string {
  if (typeof value !== "string") {
    throw new InvalidLoopConfigError(`${label} must be a string`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object"
    && value !== null
    && "then" in value
    && typeof (value as { then?: unknown }).then === "function";
}

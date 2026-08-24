import type {
  AgentMessage,
  AssistantMessage,
  SystemMessage,
  ToolCall,
  ToolMessage,
  UserMessage,
} from "../agent/messages.ts";
import { createSecretRedactor, type SecretRedactor } from "../security/redaction.ts";
import type {
  JsonSchema,
  LLMEvent,
  LLMPort,
  LLMStreamRequest,
  LLMUsage,
  ToolCallDeltaEvent,
  ToolSpec,
} from "./types.ts";
import {
  DEFAULT_MAX_SSE_BYTES,
  SseBodySizeLimitError,
  SseParseError,
  parseSse,
} from "./sse.ts";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";
export const DEEPSEEK_CHAT_COMPLETIONS_PATH = "/chat/completions";
export const DEFAULT_DEEPSEEK_MODEL = "deepseek-v4-flash";
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_ERROR_BODY_BYTES = 8 * 1024;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface DeepSeekConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly maxErrorBodyBytes?: number;
  readonly fetchImpl?: FetchLike;
}

export type LLMErrorCode =
  | "configuration_error"
  | "provider_error"
  | "protocol_error"
  | "timeout"
  | "aborted"
  | "response_too_large";

export class LLMError extends Error {
  readonly code: LLMErrorCode;

  constructor(code: LLMErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "LLMError";
    this.code = code;
  }
}

export class DeepSeekConfigurationError extends LLMError {
  constructor(message: string) {
    super("configuration_error", message);
    this.name = "DeepSeekConfigurationError";
  }
}

export class DeepSeekAbortError extends LLMError {
  constructor(options?: ErrorOptions) {
    super("aborted", "DeepSeek request was aborted", options);
    this.name = "DeepSeekAbortError";
  }
}

export class DeepSeekTimeoutError extends LLMError {
  readonly timeoutMs: number;

  constructor(timeoutMs: number, options?: ErrorOptions) {
    super("timeout", `DeepSeek request timed out after ${timeoutMs} ms`, options);
    this.name = "DeepSeekTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export class DeepSeekNetworkError extends LLMError {
  constructor(options?: ErrorOptions) {
    super("provider_error", "DeepSeek request failed before a response was received", options);
    this.name = "DeepSeekNetworkError";
  }
}

export class DeepSeekHttpError extends LLMError {
  readonly status: number;
  readonly statusText: string;
  readonly bodyPreview: string;

  constructor(status: number, statusText: string, bodyPreview: string) {
    const suffix = bodyPreview.length > 0 ? `: ${bodyPreview}` : "";
    const label = statusText.length > 0 ? ` ${statusText}` : "";
    super("provider_error", `DeepSeek returned HTTP ${status}${label}${suffix}`);
    this.name = "DeepSeekHttpError";
    this.status = status;
    this.statusText = statusText;
    this.bodyPreview = bodyPreview;
  }
}

export class DeepSeekProtocolError extends LLMError {
  constructor(message: string, options?: ErrorOptions) {
    super("protocol_error", message, options);
    this.name = "DeepSeekProtocolError";
  }
}

export class DeepSeekBodySizeLimitError extends LLMError {
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(error: SseBodySizeLimitError) {
    super("response_too_large", error.message, { cause: error });
    this.name = "DeepSeekBodySizeLimitError";
    this.maxBytes = error.maxBytes;
    this.actualBytes = error.actualBytes;
  }
}

interface WireSystemMessage {
  readonly role: "system";
  readonly content: string;
}

interface WireUserMessage {
  readonly role: "user";
  readonly content: string;
}

interface WireAssistantMessage {
  readonly role: "assistant";
  readonly content: string;
  readonly tool_calls?: readonly WireToolCall[];
}

interface WireToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string;
  };
}

interface WireToolMessage {
  readonly role: "tool";
  readonly tool_call_id: string;
  readonly content: string;
}

type WireMessage =
  | WireSystemMessage
  | WireUserMessage
  | WireAssistantMessage
  | WireToolMessage;

interface WireToolSpec {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: JsonSchema;
  };
}

interface DeepSeekRequest {
  readonly model: string;
  readonly messages: readonly WireMessage[];
  readonly stream: true;
  readonly stream_options: {
    readonly include_usage: true;
  };
  readonly thinking: {
    readonly type: "disabled";
  };
  readonly tools?: readonly WireToolSpec[];
}

interface ToolCallAccumulator {
  toolCallId: string;
  name: string;
  argumentsJson: string;
}

interface RequestAbortState {
  readonly controller: AbortController;
  readonly callerSignal?: AbortSignal;
  readonly timeoutMs: number;
  readonly isTimedOut: () => boolean;
  readonly cleanup: () => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(
  record: Record<string, unknown>,
  key: string,
  context: string,
): string | undefined {
  if (!Object.hasOwn(record, key)) {
    return undefined;
  }
  const value = record[key];
  if (typeof value !== "string") {
    throw new DeepSeekProtocolError(`${context}.${key} must be a string when present`);
  }
  return value;
}

function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function requireNonNegativeInteger(
  record: Record<string, unknown>,
  key: string,
  context: string,
): number {
  const value = readNumber(record, key);
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    throw new DeepSeekProtocolError(`${context}.${key} must be a non-negative integer`);
  }
  return value;
}

function mapSystemMessage(message: SystemMessage): WireSystemMessage {
  return { role: "system", content: message.content };
}

function mapUserMessage(message: UserMessage): WireUserMessage {
  return { role: "user", content: message.content };
}

function mapToolCall(toolCall: ToolCall): WireToolCall {
  // This is an explicit allowlist. Registry-only fields never cross the LLM
  // Port boundary, and the internal toolCallId maps to the provider's id.
  const { toolCallId, name, argumentsJson } = toolCall;
  return {
    id: toolCallId,
    type: "function",
    function: { name, arguments: argumentsJson },
  };
}

function mapAssistantMessage(message: AssistantMessage): WireAssistantMessage {
  if (message.toolCalls === undefined || message.toolCalls.length === 0) {
    return { role: "assistant", content: message.content };
  }

  return {
    role: "assistant",
    content: message.content,
    tool_calls: message.toolCalls.map(mapToolCall),
  };
}

const TOOL_RESULT_WIRE_KEYS = new Set([
  "toolCallId",
  "name",
  "status",
  "code",
  "content",
  "isError",
  "truncated",
]);

function mapToolResult(result: ToolMessage["result"]): string {
  // Preserve the structured result envelope while explicitly filtering
  // registry-only capabilities that might be attached at runtime.
  const wireResult: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(result)) {
    if (TOOL_RESULT_WIRE_KEYS.has(key)) {
      wireResult[key] = value;
    }
  }
  return JSON.stringify(wireResult);
}

function mapToolMessage(message: ToolMessage): WireToolMessage {
  // DeepSeek receives the correlation id in the wire field and the bounded,
  // structured result envelope as JSON content. Registry-only capabilities do
  // not cross the adapter boundary.
  const { toolCallId, result } = message;
  return {
    role: "tool",
    tool_call_id: toolCallId,
    content: mapToolResult(result),
  };
}

function mapMessage(message: AgentMessage): WireMessage {
  switch (message.role) {
    case "system":
      return mapSystemMessage(message);
    case "user":
      return mapUserMessage(message);
    case "assistant":
      return mapAssistantMessage(message);
    case "tool":
      return mapToolMessage(message);
  }
}

function mapToolSpec(tool: ToolSpec): WireToolSpec {
  // Destructuring here is an intentional allowlist: registry-only fields such
  // as execute/confirmation/limits never cross the LLM Port boundary.
  const { name, description, parameters } = tool;
  return {
    type: "function",
    function: { name, description, parameters },
  };
}

export function buildDeepSeekRequest(
  messages: readonly AgentMessage[],
  tools: readonly ToolSpec[],
  model: string,
): DeepSeekRequest {
  const request: DeepSeekRequest = {
    model,
    messages: messages.map(mapMessage),
    stream: true,
    stream_options: { include_usage: true },
    thinking: { type: "disabled" },
  };

  if (tools.length > 0) {
    return { ...request, tools: tools.map(mapToolSpec) };
  }
  return request;
}

export function aggregateToolCallDeltas(
  deltas: readonly ToolCallDeltaEvent[],
): readonly ToolCall[] {
  const calls = new Map<number, ToolCallAccumulator>();

  for (const delta of deltas) {
    if (!Number.isSafeInteger(delta.index) || delta.index < 0) {
      throw new DeepSeekProtocolError("tool call index must be a non-negative integer");
    }

    const current = calls.get(delta.index) ?? { toolCallId: "", name: "", argumentsJson: "" };
    if (delta.idDelta !== undefined) {
      current.toolCallId += delta.idDelta;
    }
    if (delta.nameDelta !== undefined) {
      current.name += delta.nameDelta;
    }
    if (delta.argumentsDelta !== undefined) {
      current.argumentsJson += delta.argumentsDelta;
    }
    calls.set(delta.index, current);
  }

  return [...calls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, call]) => {
      if (call.toolCallId.length === 0 || call.name.length === 0) {
        throw new DeepSeekProtocolError(
          `tool call at index ${index} is missing an id or function name`,
        );
      }
      return {
        toolCallId: call.toolCallId,
        name: call.name,
        argumentsJson: call.argumentsJson,
      };
    });
}

function parseUsage(value: unknown): LLMUsage {
  if (!isRecord(value)) {
    throw new DeepSeekProtocolError("usage must be an object");
  }

  const promptTokens = requireNonNegativeInteger(value, "prompt_tokens", "usage");
  const completionTokens = requireNonNegativeInteger(value, "completion_tokens", "usage");
  const totalTokens = requireNonNegativeInteger(value, "total_tokens", "usage");
  const promptCacheHitTokens = Object.hasOwn(value, "prompt_cache_hit_tokens")
    ? requireNonNegativeInteger(value, "prompt_cache_hit_tokens", "usage")
    : undefined;
  const promptCacheMissTokens = Object.hasOwn(value, "prompt_cache_miss_tokens")
    ? requireNonNegativeInteger(value, "prompt_cache_miss_tokens", "usage")
    : undefined;

  return {
    promptTokens,
    completionTokens,
    totalTokens,
    ...(promptCacheHitTokens !== undefined
      ? { promptCacheHitTokens }
      : {}),
    ...(promptCacheMissTokens !== undefined
      ? { promptCacheMissTokens }
      : {}),
  };
}

function parseToolCallDeltas(value: unknown, context: string): ToolCallDeltaEvent[] {
  if (!Array.isArray(value)) {
    throw new DeepSeekProtocolError(`${context}.tool_calls must be an array`);
  }

  return value.map((rawDelta, position) => {
    if (!isRecord(rawDelta)) {
      throw new DeepSeekProtocolError(`${context}.tool_calls[${position}] must be an object`);
    }

    const index = requireNonNegativeInteger(rawDelta, "index", `${context}.tool_calls[${position}]`);
    const id = readOptionalString(rawDelta, "id", `${context}.tool_calls[${position}]`);
    const functionValue = rawDelta.function;
    if (Object.hasOwn(rawDelta, "function") && !isRecord(functionValue)) {
      throw new DeepSeekProtocolError(
        `${context}.tool_calls[${position}].function must be an object`,
      );
    }

    const functionRecord = isRecord(functionValue) ? functionValue : undefined;
    const name = functionRecord
      ? readOptionalString(functionRecord, "name", `${context}.tool_calls[${position}].function`)
      : undefined;
    const argumentsText = functionRecord
      ? readOptionalString(
        functionRecord,
        "arguments",
        `${context}.tool_calls[${position}].function`,
      )
      : undefined;

    return {
      type: "tool_call_delta",
      index,
      ...(id !== undefined ? { idDelta: id } : {}),
      ...(name !== undefined ? { nameDelta: name } : {}),
      ...(argumentsText !== undefined ? { argumentsDelta: argumentsText } : {}),
    };
  });
}

function parseChunk(
  data: string,
  toolCallDeltas: ToolCallDeltaEvent[],
  state: { finishReason: string | null },
): LLMEvent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data) as unknown;
  } catch (error) {
    throw new DeepSeekProtocolError("SSE data was not valid JSON", { cause: error });
  }

  if (!isRecord(parsed)) {
    throw new DeepSeekProtocolError("SSE JSON chunk must be an object");
  }

  const choicesValue = parsed.choices;
  if (!Array.isArray(choicesValue)) {
    throw new DeepSeekProtocolError("SSE JSON chunk.choices must be an array");
  }

  const events: LLMEvent[] = [];
  const usageValue = parsed.usage;
  if (choicesValue.length === 0) {
    if (usageValue === undefined || usageValue === null) {
      throw new DeepSeekProtocolError("an empty choices array must carry usage");
    }
    events.push({ type: "usage", usage: parseUsage(usageValue) });
    return events;
  }

  if (choicesValue.length !== 1) {
    throw new DeepSeekProtocolError("only one streaming choice is supported");
  }

  const choice = choicesValue[0];
  if (!isRecord(choice)) {
    throw new DeepSeekProtocolError("SSE JSON chunk.choices[0] must be an object");
  }

  const index = requireNonNegativeInteger(choice, "index", "choices[0]");
  if (index !== 0) {
    throw new DeepSeekProtocolError("only streaming choice index 0 is supported");
  }

  const deltaValue = choice.delta;
  if (!isRecord(deltaValue)) {
    throw new DeepSeekProtocolError("SSE JSON chunk.choices[0].delta must be an object");
  }

  const content = deltaValue.content;
  if (content !== undefined && content !== null) {
    if (typeof content !== "string") {
      throw new DeepSeekProtocolError("delta.content must be a string or null");
    }
    if (content.length > 0) {
      events.push({ type: "text_delta", text: content });
    }
  }

  const rawToolCalls = deltaValue.tool_calls;
  if (rawToolCalls !== undefined) {
    const deltas = parseToolCallDeltas(rawToolCalls, "choices[0].delta");
    toolCallDeltas.push(...deltas);
    events.push(...deltas);
  }

  const finishReason = choice.finish_reason;
  if (finishReason !== undefined && finishReason !== null) {
    if (typeof finishReason !== "string") {
      throw new DeepSeekProtocolError("choices[0].finish_reason must be a string or null");
    }
    state.finishReason = finishReason;
  }

  if (usageValue !== undefined && usageValue !== null) {
    events.push({ type: "usage", usage: parseUsage(usageValue) });
  }

  return events;
}

function buildChatCompletionsUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, "");
  if (normalized.length === 0) {
    throw new DeepSeekConfigurationError("baseUrl must not be empty");
  }
  return `${normalized}${DEEPSEEK_CHAT_COMPLETIONS_PATH}`;
}

function createRequestAbortState(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): RequestAbortState {
  const controller = new AbortController();
  let timedOut = false;
  let firstAbortCause: "caller" | "timeout" | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onCallerAbort = (): void => {
    if (controller.signal.aborted || firstAbortCause !== undefined) return;
    firstAbortCause = "caller";
    controller.abort(callerSignal?.reason);
  };

  if (callerSignal?.aborted) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  }

  timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      firstAbortCause = "timeout";
      timedOut = true;
      controller.abort(new DOMException("The operation timed out", "TimeoutError"));
    }
  }, timeoutMs);

  return {
    controller,
    callerSignal,
    timeoutMs,
    isTimedOut: () => timedOut,
    cleanup: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      callerSignal?.removeEventListener("abort", onCallerAbort);
    },
  };
}

function classifyAbort(
  state: RequestAbortState,
  cause?: unknown,
): DeepSeekAbortError | DeepSeekTimeoutError {
  if (state.isTimedOut()) {
    return new DeepSeekTimeoutError(state.timeoutMs, { cause });
  }
  return new DeepSeekAbortError({ cause });
}

async function* readResponseChunks(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  let finished = false;
  const cancelOnAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => {
      // The request error remains the primary diagnostic.
    });
  };
  signal.addEventListener("abort", cancelOnAbort, { once: true });
  if (signal.aborted) {
    cancelOnAbort();
  }
  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      const result = await reader.read();
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      if (result.done) {
        finished = true;
        return;
      }
      yield result.value;
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel(signal.reason);
      } catch {
        // The original request/stream error is more useful than cancel failure.
      }
    }
    reader.releaseLock();
    signal.removeEventListener("abort", cancelOnAbort);
  }
}

interface LimitedBodyResult {
  readonly text: string;
  readonly truncated: boolean;
}

async function readLimitedBody(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<LimitedBodyResult> {
  if (body === null) {
    return { text: "", truncated: false };
  }

  const reader = body.getReader();
  const decoder = new TextDecoder();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;
  let finished = false;
  const cancelOnAbort = (): void => {
    void reader.cancel(signal.reason).catch(() => {
      // The bounded provider diagnostic remains the primary result.
    });
  };
  signal.addEventListener("abort", cancelOnAbort, { once: true });
  if (signal.aborted) {
    cancelOnAbort();
  }

  try {
    while (true) {
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      const result = await reader.read();
      if (signal.aborted) {
        throw signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted", "AbortError");
      }
      if (result.done) {
        finished = true;
        break;
      }
      const remaining = maxBytes - totalBytes;
      if (remaining <= 0) {
        truncated = true;
        break;
      }
      const accepted = result.value.byteLength <= remaining
        ? result.value
        : result.value.subarray(0, remaining);
      chunks.push(accepted);
      totalBytes += accepted.byteLength;
      if (accepted.byteLength < result.value.byteLength) {
        truncated = true;
        break;
      }
    }
  } finally {
    if (!finished) {
      try {
        await reader.cancel();
      } catch {
        // Keep the bounded diagnostic that was already collected.
      }
    }
    reader.releaseLock();
    signal.removeEventListener("abort", cancelOnAbort);
  }

  let text = "";
  for (const chunk of chunks) {
    text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return { text, truncated };
}

function redactErrorText(text: string, redactSecret: SecretRedactor): string {
  let redacted = redactSecret(text);
  redacted = redacted.replace(
    /(authorization\s*[:=]\s*["']?bearer\s+)[^\s,"'}]+/gi,
    "$1[REDACTED]",
  );
  redacted = redacted.replace(/(bearer\s+)[^\s,"'}]+/gi, "$1[REDACTED]");
  return redacted;
}

function validateConfig(config: DeepSeekConfig): Required<
  Pick<DeepSeekConfig, "apiKey" | "baseUrl" | "model" | "timeoutMs" | "maxBodyBytes" | "maxErrorBodyBytes" | "fetchImpl">
> {
  const apiKey = config.apiKey ?? process.env.DEEPSEEK_API_KEY;
  if (apiKey === undefined || apiKey.length === 0) {
    throw new DeepSeekConfigurationError("DEEPSEEK_API_KEY is not configured");
  }

  const baseUrl = config.baseUrl ?? DEEPSEEK_BASE_URL;
  const model = config.model ?? process.env.DEEPSEEK_MODEL ?? DEFAULT_DEEPSEEK_MODEL;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBodyBytes = config.maxBodyBytes ?? DEFAULT_MAX_SSE_BYTES;
  const maxErrorBodyBytes = config.maxErrorBodyBytes ?? DEFAULT_MAX_ERROR_BODY_BYTES;
  const fetchImpl = config.fetchImpl ?? fetch;

  if (model.length === 0) {
    throw new DeepSeekConfigurationError("model must not be empty");
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new DeepSeekConfigurationError(
      `timeoutMs must be a positive safe integer no greater than ${MAX_TIMEOUT_MS}`,
    );
  }
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
    throw new DeepSeekConfigurationError("maxBodyBytes must be a positive safe integer");
  }
  if (!Number.isSafeInteger(maxErrorBodyBytes) || maxErrorBodyBytes <= 0) {
    throw new DeepSeekConfigurationError("maxErrorBodyBytes must be a positive safe integer");
  }

  return {
    apiKey,
    baseUrl,
    model,
    timeoutMs,
    maxBodyBytes,
    maxErrorBodyBytes,
    fetchImpl,
  };
}

export class DeepSeekPort implements LLMPort {
  private readonly config: ReturnType<typeof validateConfig>;

  constructor(config: DeepSeekConfig = {}) {
    this.config = validateConfig(config);
  }

  async *stream(
    requestOptions: LLMStreamRequest,
  ): AsyncGenerator<LLMEvent> {
    const { messages, tools, signal } = requestOptions;
    const abortState = createRequestAbortState(signal, this.config.timeoutMs);
    const request = buildDeepSeekRequest(messages, tools, this.config.model);

    try {
      if (signal?.aborted) {
        throw classifyAbort(abortState);
      }

      let response: Response;
      try {
        response = await this.config.fetchImpl(buildChatCompletionsUrl(this.config.baseUrl), {
          method: "POST",
          headers: {
            accept: "text/event-stream",
            authorization: `Bearer ${this.config.apiKey}`,
            "content-type": "application/json",
          },
          body: JSON.stringify(request),
          signal: abortState.controller.signal,
        });
      } catch (error) {
        if (abortState.controller.signal.aborted) {
          throw classifyAbort(abortState, error);
        }
        throw new DeepSeekNetworkError({ cause: error });
      }

      if (!response.ok) {
        const errorBody = await readLimitedBody(
          response.body,
          this.config.maxErrorBodyBytes,
          abortState.controller.signal,
        );
        const redactSecret = createSecretRedactor(this.config.apiKey);
        const preview = redactErrorText(
          errorBody.text + (errorBody.truncated ? " [truncated]" : ""),
          redactSecret,
        );
        const statusText = redactErrorText(response.statusText, redactSecret);
        throw new DeepSeekHttpError(response.status, statusText, preview);
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.split(";", 1)[0]?.trim() !== "text/event-stream") {
        if (response.body !== null) {
          await response.body.cancel();
        }
        throw new DeepSeekProtocolError("DeepSeek response content-type is not text/event-stream");
      }
      if (response.body === null) {
        throw new DeepSeekProtocolError("DeepSeek response did not include a body");
      }

      const toolCallDeltas: ToolCallDeltaEvent[] = [];
      const state = { finishReason: null as string | null };
      let sawDone = false;

      try {
        for await (const event of parseSse(readResponseChunks(response.body, abortState.controller.signal), {
          maxBytes: this.config.maxBodyBytes,
          signal: abortState.controller.signal,
        })) {
          if (event.data === "[DONE]") {
            sawDone = true;
            break;
          }

          const events = parseChunk(event.data, toolCallDeltas, state);
          for (const parsedEvent of events) {
            yield parsedEvent;
          }
        }
      } catch (error) {
        if (error instanceof SseBodySizeLimitError) {
          throw new DeepSeekBodySizeLimitError(error);
        }
        if (error instanceof SseParseError) {
          throw new DeepSeekProtocolError(error.message, { cause: error });
        }
        throw error;
      }

      if (!sawDone) {
        throw new DeepSeekProtocolError("DeepSeek stream ended before [DONE]");
      }

      yield {
        type: "done",
        finishReason: state.finishReason,
        toolCalls: aggregateToolCallDeltas(toolCallDeltas),
      };
    } catch (error) {
      if (abortState.controller.signal.aborted) {
        if (error instanceof DeepSeekAbortError || error instanceof DeepSeekTimeoutError) {
          throw error;
        }
        throw classifyAbort(abortState, error);
      }
      throw error;
    } finally {
      abortState.cleanup();
    }
  }
}

export function createDeepSeekPort(config: DeepSeekConfig = {}): DeepSeekPort {
  return new DeepSeekPort(config);
}

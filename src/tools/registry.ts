import type {
  ToolAbortedResult,
  ToolCall,
  ToolDeniedResult,
  ToolErrorResult,
  ToolResult,
  ToolSuccessResult,
} from "../agent/messages.ts";
import type { JsonSchema, ToolSpec } from "../llm/types.ts";
import { ToolAbortError } from "./abort.ts";
import {
  DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
  JsonPayloadError,
  serializeJsonPayload,
} from "./output-limit.ts";
import {
  createSecretRedactor,
  type SecretRedactor,
} from "../security/redaction.ts";

export const DEFAULT_TOOL_RESULT_MAX_BYTES = 64 * 1024;
/** The smallest envelope that can contain the largest legal metadata + marker. */
export const MIN_TOOL_RESULT_MAX_BYTES = 512;
export const TOOL_RESULT_TRUNCATION_MARKER = "\n[truncated]";
export const MAX_TOOL_NAME_BYTES = 64;
export const MAX_TOOL_CALL_ID_BYTES = 128;
export const MAX_TOOL_ERROR_CODE_BYTES = 64;
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]+$/u;

export interface ToolExecutionContext {
  readonly cwd: string;
  readonly signal: AbortSignal;
  readonly redact: SecretRedactor;
}

export interface ToolConfirmationRequest {
  readonly toolCallId: string;
  readonly name: string;
  /** A stable, already-redacted human-readable target for a future UI. */
  readonly target: string;
}

export interface ToolStartedRequest {
  readonly toolCallId: string;
  readonly name: string;
}

export interface NeverConfirmation {
  readonly type: "never";
}

export interface AlwaysConfirmation<TArgs> {
  readonly type: "always";
  readonly describeTarget: (args: TArgs, context: ToolExecutionContext) => string;
}

export type ConfirmationPolicy<TArgs = unknown> =
  | NeverConfirmation
  | AlwaysConfirmation<TArgs>;

/** Return the raw y/N answer; only the two exact y spellings approve. */
export type ConfirmationCallback = (
  request: ToolConfirmationRequest,
  signal: AbortSignal,
) => string | null | undefined | Promise<string | null | undefined>;

export interface ToolCallMetadata {
  readonly toolCallId: string;
  readonly name: string;
}

export interface ToolDefinition<TArgs = unknown> extends ToolSpec {
  /** Runtime validation is authoritative; provider JSON Schema is metadata only. */
  readonly validate: (value: unknown) => TArgs;
  readonly execute: (
    args: TArgs,
    context: ToolExecutionContext,
  ) => unknown | Promise<unknown>;
  /** Every definition must state its confirmation policy explicitly. */
  readonly confirmation: ConfirmationPolicy<TArgs>;
  readonly maxResultBytes?: number;
}

/** Structural input used by the non-generic class constructor. */
type RegistrableToolDefinition = Omit<ToolDefinition<never>, "validate"> & {
  readonly validate: (value: unknown) => unknown;
};

export interface ToolRegistryOptions {
  readonly cwd?: string;
  readonly confirmation?: ConfirmationCallback;
  readonly secretRedactor?: SecretRedactor;
}

export interface ToolExecutionOptions {
  readonly signal?: AbortSignal;
  readonly confirmation?: ConfirmationCallback;
  readonly onConfirmationRequired?: (request: ToolConfirmationRequest) => void;
  readonly onStarted?: (request: ToolStartedRequest) => void;
}

interface ErasedToolDefinition {
  readonly spec: ToolSpec;
  readonly validate: (value: unknown) => unknown;
  readonly execute: (
    args: unknown,
    context: ToolExecutionContext,
  ) => unknown | Promise<unknown>;
  readonly confirmation: ConfirmationPolicy<unknown>;
  readonly maxResultBytes: number;
}

/** An abort raised by the confirmation gate or by a cooperative tool. */
export class ToolExecutionAbortedError extends Error {
  constructor(message = "tool execution aborted") {
    super(message);
    this.name = "ToolExecutionAbortedError";
  }
}

/**
 * A concrete tool operation failure with model-visible structured details.
 *
 * Details are serialized only at the Registry boundary, redacted there, and
 * then passed through the same complete 64 KiB ToolResult envelope limiter as
 * every other result. Tool implementations should use this instead of
 * embedding arbitrary JSON in an error message.
 */
export class ToolOperationError extends Error {
  readonly code: string;
  readonly details: unknown;

  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ToolOperationError";
    this.code = code;
    this.details = details;
  }
}

/** A confirmation source failure is an infrastructure failure, not a denial. */
export class ToolConfirmationError extends Error {
  readonly code = "confirmation_error";

  constructor(message: string) {
    super(message);
    this.name = "ToolConfirmationError";
  }
}

/** Observation hook failures are infrastructure errors, never tool results. */
export class ToolRegistryInternalError extends Error {
  readonly code = "internal_error";

  constructor(message: string) {
    super(message);
    this.name = "ToolRegistryInternalError";
  }
}

/** Invalid provider tool-call metadata is an infrastructure validation error. */
export class ToolRegistryValidationError extends Error {
  readonly code = "invalid_tool_metadata";

  constructor(message: string) {
    super(message);
    this.name = "ToolRegistryValidationError";
  }
}

/** A result cannot be returned if its complete serialized envelope exceeds its limit. */
export class ToolResultLimitError extends Error {
  readonly code = "tool_result_limit";

  constructor(message: string) {
    super(message);
    this.name = "ToolResultLimitError";
  }
}

/**
 * The single execution boundary for all registered tools.
 *
 * The registry keeps an erased private definition map. The LLM side only
 * receives the explicitly projected ToolSpec metadata from getToolSpecs().
 */
export class ToolRegistry {
  private readonly definitions = new Map<string, ErasedToolDefinition>();
  private readonly cwd: string;
  private readonly defaultConfirmation: ConfirmationCallback | undefined;
  private readonly redact: SecretRedactor;

  constructor(
    definitionsOrOptions: readonly RegistrableToolDefinition[] | ToolRegistryOptions = [],
    options: ToolRegistryOptions = {},
  ) {
    let definitions: readonly RegistrableToolDefinition[];
    let resolvedOptions: ToolRegistryOptions;
    if (isToolDefinitionArray(definitionsOrOptions)) {
      definitions = definitionsOrOptions;
      resolvedOptions = options;
    } else {
      definitions = [];
      resolvedOptions = definitionsOrOptions;
    }

    this.cwd = resolvedOptions.cwd ?? process.cwd();
    this.defaultConfirmation = resolvedOptions.confirmation;
    this.redact = resolvedOptions.secretRedactor
      ?? createSecretRedactor(process.env.DEEPSEEK_API_KEY);

    for (const definition of definitions) {
      this.registerErased(definition);
    }
  }

  register<TArgs>(definition: ToolDefinition<TArgs>): void {
    this.registerErased(definition);
  }

  private registerErased(definition: RegistrableToolDefinition): void {
    validateToolName(definition.name);
    if (this.definitions.has(definition.name)) {
      throw new Error(`tool already registered: ${definition.name}`);
    }
    if (typeof definition.validate !== "function") {
      throw new TypeError(`tool ${definition.name} must provide validate(value: unknown)`);
    }
    if (typeof definition.execute !== "function") {
      throw new TypeError(`tool ${definition.name} must provide execute(args, context)`);
    }

    const maxResultBytes = normalizeMaxResultBytes(definition.maxResultBytes);
    this.definitions.set(definition.name, {
      spec: {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
      },
      validate: (value: unknown): unknown => definition.validate(value),
      execute: (args: unknown, context: ToolExecutionContext): unknown | Promise<unknown> =>
        definition.execute(args as never, context),
      confirmation: normalizeConfirmationPolicy(definition),
      maxResultBytes,
    });
  }

  /** Project only provider-facing metadata; execute/validate never cross this boundary. */
  getToolSpecs(): readonly ToolSpec[] {
    return [...this.definitions.values()].map(({ spec }) => ({
      name: spec.name,
      description: spec.description,
      parameters: cloneJsonSchema(spec.parameters),
    }));
  }

  async execute(call: ToolCall, options: ToolExecutionOptions = {}): Promise<ToolResult> {
    const signal = options.signal ?? new AbortController().signal;
    const metadata = validateToolCallMetadata(call);
    const normalizedCall = normalizeToolCall(call, metadata);
    const definition = this.definitions.get(normalizedCall.name);
    if (signal.aborted) {
      return createAbortedToolResult(
        normalizedCall,
        definition?.maxResultBytes ?? DEFAULT_TOOL_RESULT_MAX_BYTES,
      );
    }
    if (definition === undefined) {
      return this.errorResult(
        normalizedCall,
        "unknown_tool",
        `unknown tool: ${normalizedCall.name}`,
      );
    }

    let parsedArguments: unknown;
    try {
      parsedArguments = JSON.parse(normalizedCall.argumentsJson) as unknown;
    } catch (error: unknown) {
      return this.errorResult(
        normalizedCall,
        "invalid_arguments",
        `tool arguments are not valid JSON: ${errorMessage(error)}`,
        definition.maxResultBytes,
      );
    }

    let validatedArguments: unknown;
    try {
      validatedArguments = definition.validate(parsedArguments);
    } catch (error: unknown) {
      return this.errorResult(
        normalizedCall,
        "invalid_arguments",
        `tool arguments failed validation: ${errorMessage(error)}`,
        definition.maxResultBytes,
      );
    }

    if (signal.aborted) {
      return createAbortedToolResult(normalizedCall, definition.maxResultBytes);
    }

    const context: ToolExecutionContext = {
      cwd: this.cwd,
      signal,
      redact: this.redact,
    };

    if (definition.confirmation.type === "always") {
      const confirmation = options.confirmation ?? this.defaultConfirmation;
      const answer = await this.askForConfirmation(
        confirmation,
        normalizedCall,
        definition.confirmation,
        validatedArguments,
        context,
        signal,
        options.onConfirmationRequired,
      );
      if (answer === "aborted") {
        return createAbortedToolResult(normalizedCall, definition.maxResultBytes);
      }
      if (answer === "denied") {
        return this.deniedResult(normalizedCall, definition.maxResultBytes);
      }
    }

    if (signal.aborted) {
      return createAbortedToolResult(normalizedCall, definition.maxResultBytes);
    }

    try {
      invokeSynchronousHook(options.onStarted, {
        toolCallId: this.redact(normalizedCall.toolCallId),
        name: this.redact(normalizedCall.name),
      });
    } catch (error: unknown) {
      throw new ToolRegistryInternalError(
        this.redact(`tool started hook failed: ${errorMessage(error)}`),
      );
    }
    if (signal.aborted) {
      return createAbortedToolResult(normalizedCall, definition.maxResultBytes);
    }

    try {
      const output = await definition.execute(validatedArguments, context);
      return this.successResult(
        normalizedCall,
        output,
        definition.maxResultBytes,
      );
    } catch (error: unknown) {
      if (isAbortLike(error)) {
        return createAbortedToolResult(normalizedCall, definition.maxResultBytes);
      }
      if (error instanceof ToolOperationError) {
        return this.errorResult(
          normalizedCall,
          errorCode(error),
          this.serializeOperationError(error),
          definition.maxResultBytes,
        );
      }
      return this.errorResult(
        normalizedCall,
        errorCode(error),
        `tool execution failed: ${errorMessage(error)}`,
        definition.maxResultBytes,
      );
    }
  }

  private async askForConfirmation(
    confirmation: ConfirmationCallback | undefined,
    call: ToolCall,
    policy: AlwaysConfirmation<unknown>,
    validatedArguments: unknown,
    context: ToolExecutionContext,
    signal: AbortSignal,
    onConfirmationRequired: ((request: ToolConfirmationRequest) => void) | undefined,
  ): Promise<"approved" | "denied" | "aborted"> {
    if (signal.aborted) {
      return "aborted";
    }

    let target: string;
    try {
      target = policy.describeTarget(validatedArguments, context);
      if (typeof target !== "string") {
        throw new TypeError("describeTarget must return a string");
      }
    } catch (error: unknown) {
      if (signal.aborted || isAbortLike(error)) {
        return "aborted";
      }
      throw new ToolConfirmationError(
        this.redact(`confirmation target generation failed: ${errorMessage(error)}`),
      );
    }

    const request: ToolConfirmationRequest = {
      toolCallId: this.redact(call.toolCallId),
      name: this.redact(call.name),
      target: this.redact(target),
    };

    if (signal.aborted) {
      return "aborted";
    }
    try {
      invokeSynchronousHook(onConfirmationRequired, request);
    } catch (error: unknown) {
      throw new ToolRegistryInternalError(
        this.redact(`confirmation required hook failed: ${errorMessage(error)}`),
      );
    }
    if (signal.aborted) {
      return "aborted";
    }

    if (confirmation === undefined) {
      return "denied";
    }

    let answer: string | null | undefined;
    try {
      answer = await awaitConfirmation(confirmation, request, signal);
    } catch (error: unknown) {
      if (signal.aborted || isAbortLike(error)) {
        return "aborted";
      }
      throw new ToolConfirmationError(
        this.redact(`confirmation callback failed: ${errorMessage(error)}`),
      );
    }

    if (signal.aborted) {
      return "aborted";
    }
    return answer === "y" || answer === "Y" ? "approved" : "denied";
  }

  private successResult(
    call: ToolCall,
    output: unknown,
    maxResultBytes: number,
  ): ToolSuccessResult {
    const result: ToolSuccessResult = {
      toolCallId: call.toolCallId,
      name: call.name,
      status: "success",
      isError: false,
      content: this.redact(serializeOutput(output)),
      truncated: false,
    };
    return limitToolResultEnvelope(result, maxResultBytes) as ToolSuccessResult;
  }

  private errorResult(
    call: ToolCall,
    code: string,
    message: string,
    maxResultBytes = DEFAULT_TOOL_RESULT_MAX_BYTES,
  ): ToolErrorResult {
    const result: ToolErrorResult = {
      toolCallId: call.toolCallId,
      name: call.name,
      status: "error",
      isError: true,
      code,
      content: this.redact(message),
      truncated: false,
    };
    return limitToolResultEnvelope(result, maxResultBytes) as ToolErrorResult;
  }

  private deniedResult(call: ToolCall, maxResultBytes: number): ToolDeniedResult {
    const result: ToolDeniedResult = {
      toolCallId: call.toolCallId,
      name: call.name,
      status: "denied",
      isError: true,
      code: "confirmation_denied",
      content: "tool execution was not confirmed",
      truncated: false,
    };
    return limitToolResultEnvelope(result, maxResultBytes) as ToolDeniedResult;
  }

  private serializeOperationError(error: ToolOperationError): string {
    const message = this.redact(error.message);
    if (error.details === undefined) {
      return JSON.stringify({ message });
    }

    try {
      const details = serializeJsonPayload(
        redactStructuredValue(error.details, this.redact),
        DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
      );
      return JSON.stringify({ message, details: JSON.parse(details) as unknown });
    } catch (cause: unknown) {
      const details = cause instanceof JsonPayloadError
        ? { truncated: true, code: cause.code }
        : { truncated: true, code: "payload_not_serializable" };
      return JSON.stringify({ message, details });
    }
  }
}

/** Create the finalized result used for the current or any unstarted call. */
export function createAbortedToolResult(
  call: ToolCall,
  maxResultBytes = DEFAULT_TOOL_RESULT_MAX_BYTES,
): ToolAbortedResult {
  const metadata = validateToolCallMetadata(call);
  const normalizedCall = normalizeToolCall(call, metadata);
  const result: ToolAbortedResult = {
    toolCallId: normalizedCall.toolCallId,
    name: normalizedCall.name,
    status: "aborted",
    isError: true,
    code: "aborted",
    content: "tool execution was aborted before it completed",
    truncated: false,
  };
  return limitToolResultEnvelope(result, maxResultBytes) as ToolAbortedResult;
}

/**
 * Validate provider-supplied call identity before any result is constructed.
 * Worker3 and the LLM done-boundary can reuse this same runtime contract.
 */
export function validateToolCallMetadata(value: unknown): ToolCallMetadata {
  if (!isRecord(value)) {
    throw new ToolRegistryValidationError("tool call metadata must be an object");
  }
  const toolCallId = value.toolCallId;
  const name = value.name;
  if (typeof toolCallId !== "string" || toolCallId.length === 0) {
    throw new ToolRegistryValidationError("toolCallId must be a non-empty string");
  }
  if (Buffer.byteLength(toolCallId, "utf8") > MAX_TOOL_CALL_ID_BYTES) {
    throw new ToolRegistryValidationError(
      `toolCallId exceeds ${MAX_TOOL_CALL_ID_BYTES} UTF-8 bytes`,
    );
  }
  const validName = validateToolName(name);
  return { toolCallId, name: validName };
}

function validateToolName(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new ToolRegistryValidationError("tool name must be a non-empty string");
  }
  if (value.length > MAX_TOOL_NAME_BYTES
    || Buffer.byteLength(value, "utf8") > MAX_TOOL_NAME_BYTES
    || !TOOL_NAME_PATTERN.test(value)) {
    throw new ToolRegistryValidationError(
      `tool name must match [A-Za-z0-9_-] and be at most ${MAX_TOOL_NAME_BYTES} UTF-8 bytes`,
    );
  }
  return value;
}

function normalizeToolCall(call: ToolCall, metadata: ToolCallMetadata): ToolCall {
  const candidate: Record<string, unknown> = isRecord(call) ? call : {};
  return {
    toolCallId: metadata.toolCallId,
    name: metadata.name,
    argumentsJson: typeof candidate.argumentsJson === "string" ? candidate.argumentsJson : "",
  };
}

function normalizeConfirmationPolicy<TArgs>(
  definition: Pick<ToolDefinition<TArgs>, "confirmation">,
): ConfirmationPolicy<unknown> {
  const value: unknown = definition.confirmation;
  if (!isObjectRecord(value)) {
    throw new ToolRegistryValidationError(
      "tool confirmation must be an object with a recognized type",
    );
  }

  const keys = Object.keys(value).sort();
  if (value.type === "never") {
    if (keys.length !== 1 || keys[0] !== "type") {
      throw new ToolRegistryValidationError(
        "never confirmation must contain only type: 'never'",
      );
    }
    return { type: "never" };
  }

  if (value.type === "always") {
    if (keys.length !== 2
      || keys[0] !== "describeTarget"
      || keys[1] !== "type"
      || typeof value.describeTarget !== "function") {
      throw new ToolRegistryValidationError(
        "always confirmation must provide describeTarget(args, context)",
      );
    }
    return {
      type: "always",
      describeTarget: value.describeTarget as (
        args: unknown,
        context: ToolExecutionContext,
      ) => string,
    };
  }

  throw new ToolRegistryValidationError(
    "tool confirmation type must be 'never' or 'always'",
  );
}

function normalizeMaxResultBytes(value: number | undefined): number {
  if (value === undefined) {
    return DEFAULT_TOOL_RESULT_MAX_BYTES;
  }
  if (!Number.isSafeInteger(value) || value < MIN_TOOL_RESULT_MAX_BYTES) {
    throw new RangeError(
      `maxResultBytes must be a safe integer >= ${MIN_TOOL_RESULT_MAX_BYTES}`,
    );
  }
  return Math.min(value, DEFAULT_TOOL_RESULT_MAX_BYTES);
}

function cloneJsonSchema(schema: JsonSchema): JsonSchema {
  return JSON.parse(JSON.stringify(schema)) as JsonSchema;
}

async function awaitConfirmation(
  callback: ConfirmationCallback,
  request: ToolConfirmationRequest,
  signal: AbortSignal,
): Promise<string | null | undefined> {
  return new Promise<string | null | undefined>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(new ToolExecutionAbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });

    Promise.resolve()
      .then(() => callback(request, signal))
      .then(
        (answer) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          resolve(answer);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          reject(error);
        },
      );
  });
}

function serializeOutput(output: unknown): string {
  if (typeof output === "string") {
    return output;
  }
  try {
    return JSON.stringify(output) ?? "null";
  } catch (error: unknown) {
    throw new Error(`tool result is not serializable: ${errorMessage(error)}`);
  }
}

/**
 * Bound a complete, redacted ToolResult envelope by its UTF-8 JSON size.
 *
 * This is intentionally exported so the Agent Loop can apply the same
 * invariant to synthetic results. Callers may redact a result first and call
 * this function again; the full envelope is validated and measured each time.
 */
export function limitToolResultEnvelope(
  result: ToolResult,
  maxBytes = DEFAULT_TOOL_RESULT_MAX_BYTES,
): ToolResult {
  const normalizedMaxBytes = normalizeMaxResultBytes(maxBytes);
  validateToolResultEnvelope(result);

  if (serializedByteLength(result) <= normalizedMaxBytes) {
    return result;
  }

  const codePoints = [...result.content];
  let low = 0;
  let high = codePoints.length;
  let best: ToolResult | undefined;

  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate: ToolResult = {
      ...result,
      content: `${codePoints.slice(0, middle).join("")}${TOOL_RESULT_TRUNCATION_MARKER}`,
      truncated: true,
    };
    if (serializedByteLength(candidate) <= normalizedMaxBytes) {
      best = candidate;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  if (best !== undefined) {
    return best;
  }

  throw new ToolResultLimitError(
    `tool result envelope cannot fit within ${normalizedMaxBytes} UTF-8 bytes`,
  );
}

/** Validate the runtime shape that the complete envelope limiter relies on. */
function validateToolResultEnvelope(result: ToolResult): void {
  if (!isObjectRecord(result)) {
    throw new ToolRegistryValidationError("tool result must be an object");
  }

  validateToolCallMetadata(result);
  if (typeof result.content !== "string") {
    throw new ToolRegistryValidationError("tool result content must be a string");
  }
  if (typeof result.truncated !== "boolean") {
    throw new ToolRegistryValidationError("tool result truncated must be a boolean");
  }

  const status = result.status;
  const commonKeys = [
    "content",
    "isError",
    "name",
    "status",
    "toolCallId",
    "truncated",
  ];
  const expectedKeys = status === "success"
    ? commonKeys
    : [...commonKeys, "code"];
  const actualKeys = Object.keys(result).sort();
  expectedKeys.sort();
  if (actualKeys.length !== expectedKeys.length
    || actualKeys.some((key, index) => key !== expectedKeys[index])) {
    throw new ToolRegistryValidationError(
      "tool result contains an invalid envelope shape",
    );
  }

  if (status === "success") {
    if (result.isError !== false) {
      throw new ToolRegistryValidationError(
        "success tool result must have isError: false",
      );
    }
    return;
  }

  if (result.isError !== true) {
    throw new ToolRegistryValidationError(
      "error, denied, and aborted tool results must have isError: true",
    );
  }

  if (status === "error") {
    validateToolResultErrorCode(result.code);
    return;
  }
  if (status === "denied") {
    if (result.code !== "confirmation_denied") {
      throw new ToolRegistryValidationError(
        "denied tool result must use code confirmation_denied",
      );
    }
    return;
  }
  if (status === "aborted") {
    if (result.code !== "aborted") {
      throw new ToolRegistryValidationError(
        "aborted tool result must use code aborted",
      );
    }
    return;
  }

  throw new ToolRegistryValidationError(
    "tool result status must be success, error, denied, or aborted",
  );
}

/** Validate an error code before it becomes part of a model-visible result. */
export function validateToolResultErrorCode(value: unknown): string {
  if (typeof value !== "string"
    || value.length === 0
    || value.length > MAX_TOOL_ERROR_CODE_BYTES
    || Buffer.byteLength(value, "utf8") > MAX_TOOL_ERROR_CODE_BYTES
    || !/^[a-z][a-z0-9_]*$/u.test(value)) {
    throw new ToolRegistryValidationError(
      `tool result error code must match [a-z][a-z0-9_]* and be at most ${MAX_TOOL_ERROR_CODE_BYTES} UTF-8 bytes`,
    );
  }
  return value;
}

function serializedByteLength(result: ToolResult): number {
  try {
    return Buffer.byteLength(JSON.stringify(result), "utf8");
  } catch (error: unknown) {
    throw new ToolRegistryValidationError(
      `tool result envelope is not serializable: ${errorMessage(error)}`,
    );
  }
}

function invokeSynchronousHook<T>(
  hook: ((payload: T) => void) | undefined,
  payload: T,
): void {
  if (hook === undefined) {
    return;
  }
  const outcome = (hook as (value: T) => unknown)(payload);
  if (isPromiseLike(outcome)) {
    void Promise.resolve(outcome).catch(() => undefined);
    throw new TypeError("observation hooks must be synchronous");
  }
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object"
    && value !== null
    && "then" in value
    && typeof (value as { then?: unknown }).then === "function";
}

function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    try {
      return validateToolResultErrorCode(code);
    } catch {
      // Tool exceptions with arbitrary codes are normalized to a stable code.
    }
  }
  return "tool_error";
}

function isAbortLike(error: unknown): boolean {
  return error instanceof ToolExecutionAbortedError
    || (error instanceof ToolAbortError && error.cause === "caller")
    || (error instanceof Error && error.name === "AbortError");
}

function redactStructuredValue(
  value: unknown,
  redact: SecretRedactor,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return redact(value);
  }
  if (typeof value === "bigint") {
    return `${value.toString()}n`;
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const output = value.map((item) => redactStructuredValue(item, redact, seen));
    seen.delete(value);
    return output;
  }
  const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [key, item] of Object.entries(value)) {
    output[redact(key)] = redactStructuredValue(item, redact, seen);
  }
  seen.delete(value);
  return output;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isToolDefinitionArray(
  value: readonly RegistrableToolDefinition[] | ToolRegistryOptions,
): value is readonly RegistrableToolDefinition[] {
  return Array.isArray(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && !Array.isArray(value);
}

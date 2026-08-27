/** Limits for structured tool payloads before they reach the ToolResult layer. */

export const DEFAULT_TOOL_PAYLOAD_MAX_BYTES = 24 * 1024;

export type JsonPayloadErrorCode = "payload_not_serializable" | "payload_too_large";

export class JsonPayloadError extends Error {
  readonly code: JsonPayloadErrorCode;

  constructor(code: JsonPayloadErrorCode, message: string) {
    super(message);
    this.name = "JsonPayloadError";
    this.code = code;
  }
}

/**
 * Serialize unknown tool data into finite JSON and enforce a UTF-8 byte bound.
 *
 * The replacer makes common non-JSON values explicit instead of allowing a
 * BigInt or a circular diagnostic object to escape as an uncaught TypeError.
 * The returned text is always complete JSON; callers must not byte-truncate it
 * themselves because doing so could produce invalid provider input.
 */
export function serializeJsonPayload(
  value: unknown,
  maxBytes = DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
): string {
  const normalizedMaxBytes = normalizePayloadLimit(maxBytes);
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, createSafeJsonReplacer());
  } catch (error: unknown) {
    throw new JsonPayloadError(
      "payload_not_serializable",
      `payload is not JSON serializable: ${errorMessage(error)}`,
    );
  }

  // JSON.stringify returns undefined for top-level undefined, functions and
  // symbols. A JSON null is safer for a tool protocol than an omitted field.
  const text = serialized ?? "null";
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > normalizedMaxBytes) {
    throw new JsonPayloadError(
      "payload_too_large",
      `JSON payload exceeds the ${normalizedMaxBytes}-byte limit (${bytes} bytes)`,
    );
  }
  return text;
}

/** Measure the encoded size using the same UTF-8 rule as the serializer. */
export function jsonPayloadByteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function normalizePayloadLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError("JSON payload maxBytes must be a positive safe integer");
  }
  return value;
}

function createSafeJsonReplacer(): (key: string, value: unknown) => unknown {
  const ancestors: object[] = [];
  return function safeJsonReplacer(this: unknown, key: string, value: unknown): unknown {
    if (typeof value === "bigint") {
      return `${value.toString()}n`;
    }
    if (typeof value !== "object" || value === null) {
      return value;
    }
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop();
    }
    if (ancestors.includes(value)) {
      return "[Circular]";
    }
    ancestors.push(value);
    return value;
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

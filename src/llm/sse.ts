export const DEFAULT_MAX_SSE_BYTES = 1024 * 1024;

export interface SseEvent {
  readonly data: string;
}

export interface SseParserOptions {
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export class SseParseError extends Error {
  readonly code: string = "sse_protocol_error";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SseParseError";
  }
}

export class SseBodySizeLimitError extends SseParseError {
  readonly code = "sse_body_too_large";
  readonly maxBytes: number;
  readonly actualBytes: number;

  constructor(maxBytes: number, actualBytes: number) {
    super(`SSE response exceeded the ${maxBytes}-byte limit`);
    this.name = "SseBodySizeLimitError";
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted", "AbortError");
  }
}

function dispatchData(dataLines: string[], emit: (data: string) => void): void {
  if (dataLines.length > 0) {
    emit(dataLines.join("\n"));
    dataLines.length = 0;
  }
}

/**
 * Parse a data-only Server-Sent Events stream.
 *
 * The input is intentionally an async byte iterable instead of a provider
 * response. That keeps UTF-8 decoding and SSE framing independently testable
 * and lets the adapter own response-reader cleanup.
 */
export async function* parseSse(
  chunks: AsyncIterable<Uint8Array>,
  options: SseParserOptions = {},
): AsyncGenerator<SseEvent> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_SSE_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("maxBytes must be a positive safe integer");
  }

  const iterator = chunks[Symbol.asyncIterator]();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const dataLines: string[] = [];
  let line = "";
  let pendingCarriageReturn = false;
  let totalBytes = 0;

  const events: SseEvent[] = [];
  const consumeLine = (value: string): void => {
    if (value.length === 0) {
      dispatchData(dataLines, (data) => events.push({ data }));
      return;
    }

    if (value.startsWith(":")) {
      return;
    }

    if (value === "data") {
      dataLines.push("");
      return;
    }

    if (value.startsWith("data:")) {
      const data = value.startsWith("data: ") ? value.slice(6) : value.slice(5);
      dataLines.push(data);
    }
    // Unknown SSE fields (event, id, retry, ...) are deliberately ignored.
  };

  const consumeText = (text: string): void => {
    for (const character of text) {
      if (pendingCarriageReturn) {
        pendingCarriageReturn = false;
        if (character === "\n") {
          continue;
        }
      }

      if (character === "\r") {
        consumeLine(line);
        line = "";
        pendingCarriageReturn = true;
      } else if (character === "\n") {
        consumeLine(line);
        line = "";
      } else {
        line += character;
      }
    }
  };

  try {
    while (true) {
      throwIfAborted(options.signal);
      const result = await iterator.next();
      if (result.done) {
        break;
      }

      if (!(result.value instanceof Uint8Array)) {
        throw new SseParseError("SSE source yielded a non-byte chunk");
      }

      totalBytes += result.value.byteLength;
      if (totalBytes > maxBytes) {
        throw new SseBodySizeLimitError(maxBytes, totalBytes);
      }

      try {
        consumeText(decoder.decode(result.value, { stream: true }));
      } catch (error) {
        throw new SseParseError("SSE response is not valid UTF-8", { cause: error });
      }

      while (events.length > 0) {
        yield events.shift() as SseEvent;
      }
    }

    try {
      consumeText(decoder.decode());
    } catch (error) {
      throw new SseParseError("SSE response ended with an incomplete UTF-8 sequence", {
        cause: error,
      });
    }

    if (line.length > 0 || dataLines.length > 0) {
      throw new SseParseError("SSE response ended with a truncated event");
    }

    while (events.length > 0) {
      yield events.shift() as SseEvent;
    }
  } finally {
    await iterator.return?.();
  }
}

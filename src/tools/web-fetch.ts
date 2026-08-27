import {
  createToolAbortScope,
  getToolAbortCause,
  throwIfToolAborted,
  ToolAbortError,
} from "./abort.ts";
import {
  DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
  JsonPayloadError,
  serializeJsonPayload,
} from "./output-limit.ts";
import {
  ToolOperationError,
  type ToolDefinition,
  type ToolExecutionContext,
} from "./registry.ts";
import type { JsonSchema } from "../llm/types.ts";

export const DEFAULT_WEB_FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_WEB_FETCH_MAX_BODY_BYTES = 1024 * 1024;
export const DEFAULT_WEB_FETCH_MAX_REDIRECTS = 5;
export const DEFAULT_WEB_FETCH_MAX_URL_BYTES = 8192;
export const DEFAULT_WEB_FETCH_MAX_PAYLOAD_BYTES = DEFAULT_TOOL_PAYLOAD_MAX_BYTES;

export interface WebFetchArgs {
  readonly url: string;
}

export interface WebFetchResponse {
  readonly kind: "response";
  readonly requestedUrl: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly bytes: number;
  readonly body: string;
  readonly bodyTruncated: boolean;
  readonly redirectsFollowed: number;
}

export type WebFetchRedirectReason =
  | "cross_origin"
  | "protocol_change"
  | "unsupported_protocol";

export interface WebFetchRedirectPause {
  readonly kind: "redirect";
  readonly requestedUrl: string;
  readonly fromUrl: string;
  readonly targetUrl: string;
  readonly status: number;
  readonly reason: WebFetchRedirectReason;
  readonly redirectsFollowed: number;
  readonly requiresNewConfirmation: true;
}

export type WebFetchOutput = WebFetchResponse | WebFetchRedirectPause;

export interface WebFetchLimits {
  readonly timeoutMs?: number;
  readonly maxBodyBytes?: number;
  readonly maxRedirects?: number;
  readonly maxPayloadBytes?: number;
}

export type WebFetchFunction = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface WebFetchToolOptions {
  readonly fetchImpl?: WebFetchFunction;
  /** Test-only lower resource limits; values above the defaults are rejected. */
  readonly limits?: WebFetchLimits;
}

const WEB_FETCH_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    url: {
      type: "string",
      description: "Absolute HTTP(S) URL to fetch after confirmation.",
    },
  },
  required: ["url"],
  additionalProperties: false,
};

export const WEB_FETCH_SPEC = {
  name: "web_fetch",
  description: "Fetch a bounded HTTP(S) response after confirmation.",
  parameters: WEB_FETCH_PARAMETERS,
};

/** Construct the confirmed, bounded HTTP(S) fetch tool. */
export function createWebFetchTool(
  options: WebFetchToolOptions = {},
): ToolDefinition<WebFetchArgs> {
  const limits = normalizeLimits(options.limits);
  const fetchImpl = options.fetchImpl ?? defaultFetch;

  return {
    ...WEB_FETCH_SPEC,
    confirmation: {
      type: "always",
      describeTarget: describeWebFetchTarget,
    },
    validate: validateWebFetchArgs,
    execute: (args: WebFetchArgs, context: ToolExecutionContext): Promise<WebFetchOutput> =>
      executeWebFetch(args, context, fetchImpl, limits),
  };
}

/** Validate and normalize the only accepted argument. */
export function validateWebFetchArgs(value: unknown): WebFetchArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "url") {
    throw new TypeError("arguments must contain exactly the url field");
  }
  if (typeof value.url !== "string" || value.url.length === 0) {
    throw new TypeError("url must be a non-empty string");
  }
  return { url: normalizeInitialUrl(value.url) };
}

/** Confirmation text is synchronous and uses the normalized URL. */
export function describeWebFetchTarget(args: WebFetchArgs): string {
  return `GET ${args.url}`;
}

interface NormalizedLimits {
  readonly timeoutMs: number;
  readonly maxBodyBytes: number;
  readonly maxRedirects: number;
  readonly maxPayloadBytes: number;
}

interface ParsedUrl {
  readonly href: string;
  readonly protocol: string;
  readonly origin: string;
}

interface BoundedBody {
  readonly bytes: number;
  readonly body: string;
}

async function executeWebFetch(
  args: WebFetchArgs,
  context: ToolExecutionContext,
  fetchImpl: WebFetchFunction,
  limits: NormalizedLimits,
): Promise<WebFetchOutput> {
  const scope = createToolAbortScope({
    signal: context.signal,
    deadlineMs: limits.timeoutMs,
  });
  const requestedUrl = args.url;
  let currentUrl = requestedUrl;
  let redirectsFollowed = 0;
  const visited = new Set<string>([requestedUrl]);

  try {
    throwIfToolAborted(scope.signal);

    while (true) {
      throwIfToolAborted(scope.signal);
      let response: Response;
      try {
        response = await fetchImpl(currentUrl, {
          method: "GET",
          redirect: "manual",
          signal: scope.signal,
        });
      } catch (error: unknown) {
        if (scope.signal.aborted) {
          throwCancellation(scope);
        }
        throw new ToolOperationError("network_error", "HTTP request failed");
      }
      throwIfToolAborted(scope.signal);

      if (isRedirectStatus(response.status)) {
        await cancelResponseBody(response);
        const location = getHeader(response, "location");
        if (location === null || location.length === 0) {
          throw new ToolOperationError(
            "invalid_redirect",
            "redirect response did not provide a Location header",
            { fromUrl: currentUrl, redirectsFollowed },
          );
        }

        const target = parseRedirectTarget(location, currentUrl);
        if (visited.has(target.href)) {
          throw new ToolOperationError(
            "redirect_loop",
            "redirect target was already visited",
            { fromUrl: currentUrl, targetUrl: target.href, redirectsFollowed },
          );
        }

        const reason = classifyRedirect(currentUrl, target);
        if (reason !== null) {
          return fitRedirectPause({
            kind: "redirect",
            requestedUrl,
            fromUrl: currentUrl,
            targetUrl: target.href,
            status: response.status,
            reason,
            redirectsFollowed,
            requiresNewConfirmation: true,
          }, limits.maxPayloadBytes);
        }

        if (redirectsFollowed >= limits.maxRedirects) {
          throw new ToolOperationError(
            "too_many_redirects",
            `redirect chain exceeded the ${limits.maxRedirects}-redirect limit`,
            { requestedUrl, fromUrl: currentUrl, targetUrl: target.href, redirectsFollowed },
          );
        }

        visited.add(target.href);
        currentUrl = target.href;
        redirectsFollowed += 1;
        continue;
      }

      const contentType = getContentType(response);
      const body = await readResponseBody(response, scope.signal, limits.maxBodyBytes);
      throwIfToolAborted(scope.signal);
      const output = fitResponseOutput({
        kind: "response",
        requestedUrl,
        finalUrl: currentUrl,
        status: response.status,
        contentType,
        bytes: body.bytes,
        body: body.body,
        bodyTruncated: false,
        redirectsFollowed,
      }, limits.maxPayloadBytes);

      if (response.status < 200 || response.status >= 300) {
        throw new ToolOperationError(
          "http_error",
          `HTTP response returned status ${response.status}`,
          output,
        );
      }
      return output;
    }
  } catch (error: unknown) {
    if (scope.signal.aborted) {
      throwCancellation(scope);
    }
    if (error instanceof ToolOperationError || error instanceof ToolAbortError) {
      throw error;
    }
    throw new ToolOperationError("network_error", "HTTP response processing failed");
  } finally {
    scope.cleanup();
  }
}

async function readResponseBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<BoundedBody> {
  if (response.body === null) {
    return { bytes: 0, body: "" };
  }

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    throw new ToolOperationError("network_error", "HTTP response body could not be read");
  }

  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      throwIfToolAborted(signal);
      const result = await readWithAbort(reader, signal);
      if (result.done) {
        break;
      }
      const chunk = result.value ?? new Uint8Array(0);
      if (bytes + chunk.byteLength > maxBytes) {
        await cancelReader(reader);
        throw new ToolOperationError(
          "response_too_large",
          `HTTP response exceeded the ${maxBytes}-byte body limit`,
          { maxBodyBytes: maxBytes },
        );
      }
      if (chunk.byteLength > 0) {
        chunks.push(chunk);
        bytes += chunk.byteLength;
      }
    }
  } catch (error: unknown) {
    if (error instanceof ToolOperationError || error instanceof ToolAbortError) {
      throw error;
    }
    if (signal.aborted) {
      throw new ToolAbortError(getToolAbortCause(signal) === "deadline" ? "deadline" : "caller");
    }
    throw new ToolOperationError("network_error", "HTTP response body could not be read");
  } finally {
    reader.releaseLock();
  }

  return {
    bytes,
    body: new TextDecoder("utf-8").decode(concatenate(chunks, bytes)),
  };
}

function readWithAbort(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadResult> {
  throwIfToolAborted(signal);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      const abortError = new ToolAbortError(
        getToolAbortCause(signal) === "deadline" ? "deadline" : "caller",
      );
      // Wait for cancel() before rejecting the read. This keeps the finally
      // block from releasing a locked reader while its pending read is still
      // being settled, which otherwise can mask the original abort cause with
      // a TypeError from releaseLock().
      void cancelReader(reader).then(() => reject(abortError), () => reject(abortError));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void reader.read().then(
      (result) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(result);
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

type ReadResult = {
  readonly done: boolean;
  readonly value?: Uint8Array;
};

async function cancelResponseBody(response: Response): Promise<void> {
  if (response.body === null) return;
  try {
    await response.body.cancel();
  } catch {
    // Redirect bodies are intentionally discarded; a cancel race must not
    // turn an otherwise valid redirect into an unbounded read.
  }
}

async function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  try {
    await reader.cancel();
  } catch {
    // The response may already have closed while cancellation was requested.
  }
}

function fitResponseOutput(
  output: WebFetchResponse,
  maxPayloadBytes: number,
): WebFetchResponse {
  try {
    serializeJsonPayload(output, maxPayloadBytes);
    return output;
  } catch (error: unknown) {
    if (!(error instanceof JsonPayloadError) || error.code !== "payload_too_large") {
      throw error;
    }
  }

  const points = [...output.body];
  let low = 0;
  let high = points.length;
  let best: WebFetchResponse | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate: WebFetchResponse = {
      ...output,
      body: points.slice(0, middle).join(""),
      bodyTruncated: true,
    };
    try {
      serializeJsonPayload(candidate, maxPayloadBytes);
      best = candidate;
      low = middle + 1;
    } catch (error: unknown) {
      if (!(error instanceof JsonPayloadError) || error.code !== "payload_too_large") {
        throw error;
      }
      high = middle - 1;
    }
  }
  if (best !== undefined) {
    return best;
  }
  throw new ToolOperationError(
    "payload_too_large",
    `web fetch result cannot fit within the ${maxPayloadBytes}-byte payload limit`,
  );
}

function fitRedirectPause(
  output: WebFetchRedirectPause,
  maxPayloadBytes: number,
): WebFetchRedirectPause {
  try {
    serializeJsonPayload(output, maxPayloadBytes);
    return output;
  } catch (error: unknown) {
    if (error instanceof JsonPayloadError && error.code === "payload_too_large") {
      throw new ToolOperationError(
        "payload_too_large",
        `web fetch redirect result cannot fit within the ${maxPayloadBytes}-byte payload limit`,
      );
    }
    throw error;
  }
}

function parseRedirectTarget(location: string, baseUrl: string): ParsedUrl {
  let parsed: URL;
  try {
    parsed = new URL(location, baseUrl);
  } catch {
    throw new ToolOperationError(
      "invalid_redirect",
      "redirect Location was not a valid URL",
      { fromUrl: baseUrl },
    );
  }
  parsed.hash = "";
  if (hasCredentials(parsed)) {
    throw new ToolOperationError(
      "invalid_redirect",
      "redirect Location contained credentials",
      { fromUrl: baseUrl },
    );
  }
  if (Buffer.byteLength(parsed.href, "utf8") > DEFAULT_WEB_FETCH_MAX_URL_BYTES) {
    throw new ToolOperationError(
      "invalid_redirect",
      `redirect URL exceeds ${DEFAULT_WEB_FETCH_MAX_URL_BYTES} UTF-8 bytes`,
      { fromUrl: baseUrl },
    );
  }
  return {
    href: parsed.href,
    protocol: parsed.protocol.toLowerCase(),
    origin: parsed.origin,
  };
}

function classifyRedirect(currentUrl: string, target: ParsedUrl): WebFetchRedirectReason | null {
  if (target.protocol !== "http:" && target.protocol !== "https:") {
    return "unsupported_protocol";
  }
  const current = new URL(currentUrl);
  if (current.protocol !== target.protocol) {
    return "protocol_change";
  }
  if (current.origin !== target.origin) {
    return "cross_origin";
  }
  return null;
}

function normalizeInitialUrl(value: string): string {
  if (Buffer.byteLength(value, "utf8") > DEFAULT_WEB_FETCH_MAX_URL_BYTES) {
    throw new TypeError(
      `url exceeds ${DEFAULT_WEB_FETCH_MAX_URL_BYTES} UTF-8 bytes`,
    );
  }
  // URL.hash cannot distinguish no fragment from an empty trailing "#".
  // A literal hash always starts a fragment; an encoded path hash is "%23".
  if (value.includes("#")) {
    throw new TypeError("url must not contain a fragment");
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new TypeError("url must be an absolute HTTP(S) URL");
  }
  if (hasCredentials(parsed)) {
    throw new TypeError("url must not contain username or password");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new TypeError("url protocol must be http or https");
  }
  return parsed.href;
}

function hasCredentials(url: URL): boolean {
  const authority = url.href.slice(url.protocol.length + 2).split(/[/?#]/u, 1)[0] ?? "";
  return url.username.length > 0 || url.password.length > 0 || authority.includes("@");
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function getHeader(response: Response, name: string): string | null {
  try {
    const value = response.headers?.get(name);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function getContentType(response: Response): string | null {
  const value = getHeader(response, "content-type");
  if (value === null) return null;
  // Content-Type is the only header exposed by this tool. Keep malformed
  // control characters out of the model-visible JSON even with a fake fetch.
  return value.replace(/[\u0000-\u001f\u007f]/gu, "").slice(0, 1024);
}

function concatenate(chunks: readonly Uint8Array[], bytes: number): Uint8Array {
  const output = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

function throwCancellation(scope: ReturnType<typeof createToolAbortScope>): never {
  if (scope.getCause() === "deadline" || getToolAbortCause(scope.signal) === "deadline") {
    throw new ToolOperationError(
      "timeout",
      `web fetch timed out after ${scope.deadlineMs ?? DEFAULT_WEB_FETCH_TIMEOUT_MS} ms`,
    );
  }
  throw new ToolAbortError("caller");
}

function normalizeLimits(value: WebFetchLimits | undefined): NormalizedLimits {
  return {
    timeoutMs: normalizeLimit(
      value?.timeoutMs,
      DEFAULT_WEB_FETCH_TIMEOUT_MS,
      "timeoutMs",
      false,
    ),
    maxBodyBytes: normalizeLimit(
      value?.maxBodyBytes,
      DEFAULT_WEB_FETCH_MAX_BODY_BYTES,
      "maxBodyBytes",
      true,
    ),
    maxRedirects: normalizeLimit(
      value?.maxRedirects,
      DEFAULT_WEB_FETCH_MAX_REDIRECTS,
      "maxRedirects",
      true,
    ),
    maxPayloadBytes: normalizeLimit(
      value?.maxPayloadBytes,
      DEFAULT_WEB_FETCH_MAX_PAYLOAD_BYTES,
      "maxPayloadBytes",
      false,
    ),
  };
}

function normalizeLimit(
  value: number | undefined,
  defaultValue: number,
  name: string,
  allowZero: boolean,
): number {
  const normalized = value ?? defaultValue;
  const minimum = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(normalized)
    || normalized < minimum
    || normalized > defaultValue) {
    throw new RangeError(
      `web_fetch ${name} must be a ${allowZero ? "non-negative" : "positive"} safe integer <= ${defaultValue}`,
    );
  }
  return normalized;
}

function defaultFetch(input: string, init: RequestInit): Promise<Response> {
  return globalThis.fetch(input, init);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

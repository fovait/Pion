import { parentPort } from "node:worker_threads";

export type GrepWorkerMode = "regex" | "literal";

export interface GrepWorkerRequest {
  readonly id: number;
  readonly content: string;
  readonly pattern: string;
  readonly mode: GrepWorkerMode;
  readonly caseSensitive: boolean;
  readonly maxMatches: number;
  readonly maxLineBytes: number;
}

export interface GrepWorkerMatch {
  readonly line: number;
  readonly column: number;
  readonly text: string;
  readonly textTruncated: boolean;
}

export interface GrepWorkerSuccess {
  readonly type: "success";
  readonly id: number;
  readonly matches: readonly GrepWorkerMatch[];
  readonly truncated: boolean;
}

export interface GrepWorkerFailure {
  readonly type: "error";
  readonly id: number;
  readonly code: "invalid_pattern" | "worker_error";
  readonly message: string;
}

export type GrepWorkerResponse = GrepWorkerSuccess | GrepWorkerFailure;

class InvalidPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPatternError";
  }
}

if (parentPort !== null) {
  parentPort.on("message", (value: unknown) => {
    const requestId = readRequestId(value);
    try {
      const request = validateWorkerRequest(value);
      parentPort?.postMessage(findMatches(request));
    } catch (error: unknown) {
      parentPort?.postMessage({
        type: "error",
        id: requestId,
        code: error instanceof InvalidPatternError ? "invalid_pattern" : "worker_error",
        message: errorMessage(error),
      } satisfies GrepWorkerFailure);
    }
  });
}

function findMatches(request: GrepWorkerRequest): GrepWorkerSuccess {
  const flags = request.caseSensitive ? "u" : "iu";
  let matcher: RegExp;
  try {
    matcher = new RegExp(
      request.mode === "literal" ? escapeRegExp(request.pattern) : request.pattern,
      flags,
    );
  } catch (error: unknown) {
    throw new InvalidPatternError(errorMessage(error));
  }

  const matches: GrepWorkerMatch[] = [];
  let truncated = false;
  const lines = request.content.split("\n");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    if (matches.length >= request.maxMatches) {
      truncated = true;
      break;
    }

    const rawLine = lines[lineIndex];
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    matcher.lastIndex = 0;
    const match = matcher.exec(line);
    if (match === null) {
      continue;
    }

    const lineBytes = Buffer.byteLength(line, "utf8");
    matches.push({
      line: lineIndex + 1,
      // One result represents one matching line; report its first match.
      column: codePointLength(line.slice(0, match.index)) + 1,
      text: truncateUtf8(line, request.maxLineBytes),
      textTruncated: lineBytes > request.maxLineBytes,
    });
    if (matches.length >= request.maxMatches) {
      truncated = true;
      break;
    }
  }

  return { type: "success", id: request.id, matches, truncated };
}

function validateWorkerRequest(value: unknown): GrepWorkerRequest {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("grep worker request must be an object");
  }
  const candidate = value as Record<string, unknown>;
  if (!Number.isSafeInteger(candidate.id)
    || (candidate.id as number) < 0
    || typeof candidate.content !== "string"
    || typeof candidate.pattern !== "string"
    || (candidate.mode !== "regex" && candidate.mode !== "literal")
    || typeof candidate.caseSensitive !== "boolean"
    || !Number.isSafeInteger(candidate.maxMatches)
    || (candidate.maxMatches as number) <= 0
    || !Number.isSafeInteger(candidate.maxLineBytes)
    || (candidate.maxLineBytes as number) <= 0) {
    throw new TypeError("grep worker request has invalid fields");
  }
  return {
    id: candidate.id as number,
    content: candidate.content,
    pattern: candidate.pattern,
    mode: candidate.mode as GrepWorkerMode,
    caseSensitive: candidate.caseSensitive,
    maxMatches: candidate.maxMatches as number,
    maxLineBytes: candidate.maxLineBytes as number,
  };
}

function readRequestId(value: unknown): number {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const id = (value as { id?: unknown }).id;
    if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) {
      return id;
    }
  }
  return -1;
}

function escapeRegExp(value: string): string {
  return value.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
}

function codePointLength(value: string): number {
  return [...value].length;
}

function truncateUtf8(value: string, maxBytes: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.byteLength <= maxBytes) {
    return value;
  }
  let end = maxBytes;
  while (end > 0) {
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return "";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

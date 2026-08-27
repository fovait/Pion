import { lstat } from "node:fs/promises";
import { Worker } from "node:worker_threads";
import type { JsonSchema } from "../llm/types.ts";
import {
  createToolAbortScope,
  throwIfToolAborted,
  ToolAbortError,
} from "./abort.ts";
import {
  DEFAULT_FILE_CONTENT_MAX_BYTES,
  FileToolError,
  readBoundedUtf8File,
} from "./atomic-write.ts";
import {
  DEFAULT_FILE_TREE_MAX_ENTRIES,
  walkFileTree,
  type FileTreeEntry,
} from "./file-tree.ts";
import {
  DEFAULT_TOOL_PAYLOAD_MAX_BYTES,
  JsonPayloadError,
  serializeJsonPayload,
} from "./output-limit.ts";
import { WorkspacePathPolicy } from "./path-policy.ts";
import {
  ToolOperationError,
  type ToolDefinition,
  type ToolExecutionContext,
} from "./registry.ts";
import type {
  GrepWorkerMatch,
  GrepWorkerMode,
  GrepWorkerRequest,
  GrepWorkerResponse,
  GrepWorkerSuccess,
} from "./grep-worker.ts";

export const DEFAULT_GREP_DEADLINE_MS = 10_000;
export const DEFAULT_GREP_MAX_FILES = DEFAULT_FILE_TREE_MAX_ENTRIES;
export const DEFAULT_GREP_MAX_FILE_BYTES = DEFAULT_FILE_CONTENT_MAX_BYTES;
export const DEFAULT_GREP_MAX_MATCHES = 200;
export const DEFAULT_GREP_MAX_PATTERN_BYTES = 1024;
export const DEFAULT_GREP_MAX_LINE_BYTES = 4096;

export interface GrepArgs {
  readonly pattern: string;
  readonly path: string;
  readonly mode: GrepWorkerMode;
  readonly case_sensitive: boolean;
  readonly recursive: boolean;
}

export interface GrepMatch {
  readonly path: string;
  readonly line: number;
  readonly column: number;
  readonly text: string;
  readonly textTruncated: boolean;
}

export interface GrepOutput {
  /** Canonical absolute search root path. */
  readonly path: string;
  readonly pattern: string;
  readonly mode: GrepWorkerMode;
  readonly caseSensitive: boolean;
  readonly recursive: boolean;
  readonly matches: readonly GrepMatch[];
  readonly filesScanned: number;
  readonly filesSkipped: number;
  readonly truncated: boolean;
  readonly truncationReason: "file_limit" | "match_limit" | "output_limit" | null;
}

export interface GrepToolOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly deadlineMs?: number;
  readonly maxFiles?: number;
  readonly maxFileBytes?: number;
  readonly maxMatches?: number;
  readonly maxLineBytes?: number;
  readonly maxPayloadBytes?: number;
}

const GREP_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    pattern: { type: "string", description: "Regular expression or literal text to find." },
    path: { type: "string", description: "Workspace-relative or absolute file/directory path." },
    mode: { type: "string", enum: ["regex", "literal"] },
    case_sensitive: { type: "boolean" },
    recursive: { type: "boolean" },
  },
  required: ["pattern"],
  additionalProperties: false,
};

export const GREP_SPEC = {
  name: "grep",
  description: "Search authorized UTF-8 workspace text with bounded regex or literal matching.",
  parameters: GREP_PARAMETERS,
};

/** Construct the automatic, bounded workspace search tool. */
export function createGrepTool(options: GrepToolOptions = {}): ToolDefinition<GrepArgs> {
  const deadlineMs = normalizeDeadline(options.deadlineMs);
  const maxFiles = normalizePositiveLimit(options.maxFiles, DEFAULT_GREP_MAX_FILES, "maxFiles");
  const maxFileBytes = normalizePositiveLimit(
    options.maxFileBytes,
    DEFAULT_GREP_MAX_FILE_BYTES,
    "maxFileBytes",
  );
  const maxMatches = normalizePositiveLimit(
    options.maxMatches,
    DEFAULT_GREP_MAX_MATCHES,
    "maxMatches",
  );
  const maxLineBytes = normalizePositiveLimit(
    options.maxLineBytes,
    DEFAULT_GREP_MAX_LINE_BYTES,
    "maxLineBytes",
  );
  const maxPayloadBytes = normalizePayloadBytes(options.maxPayloadBytes);
  let policyPromise: Promise<WorkspacePathPolicy> | undefined;
  const getPolicy = (contextCwd: string): Promise<WorkspacePathPolicy> => {
    policyPromise ??= options.policy === undefined
      ? WorkspacePathPolicy.create(options.cwd ?? contextCwd)
      : Promise.resolve(options.policy);
    return policyPromise;
  };

  return {
    ...GREP_SPEC,
    confirmation: { type: "never" },
    validate: validateGrepArgs,
    execute: async (args: GrepArgs, context: ToolExecutionContext): Promise<GrepOutput> => {
      const scope = createToolAbortScope({ signal: context.signal, deadlineMs });
      let worker: GrepWorkerSession | undefined;
      try {
        throwIfToolAborted(scope.signal);
        validateRegexPattern(args);
        const policy = await getPolicy(context.cwd);
        const resolved = await policy.resolvePath(args.path, scope.signal);
        throwIfToolAborted(scope.signal);
        const rootStats = await inspectSearchRoot(resolved.lexicalPath, args.path, scope.signal);
        worker = new GrepWorkerSession(scope.signal);

        if (rootStats.isFile()) {
          const scanned = await scanExplicitFile(
            resolved.realPath,
            args,
            maxFileBytes,
            maxMatches,
            maxLineBytes,
            worker,
            scope.signal,
          );
          return fitGrepOutput(
            resolved.absolutePath,
            args,
            scanned.matches.map((match) => toGrepMatch(resolved.relativePath, match)),
            1,
            0,
            scanned.truncated,
            scanned.truncated ? "match_limit" : null,
            maxPayloadBytes,
          );
        }

        if (!rootStats.isDirectory()) {
          throw new ToolOperationError(
            "not_searchable",
            "the requested path is neither a regular file nor a directory",
            { path: args.path },
          );
        }

        let tree;
        try {
          tree = await walkFileTree(resolved, {
            policy,
            signal: scope.signal,
            recursive: args.recursive,
            maxEntries: maxFiles,
            includeRoot: false,
          });
        } catch (error: unknown) {
          if (scope.signal.aborted) {
            throwIfToolAborted(scope.signal);
          }
          throw new ToolOperationError(
            "search_failed",
            `unable to enumerate search files: ${errorMessage(error)}`,
            { path: args.path },
          );
        }

        const matches: GrepMatch[] = [];
        let filesScanned = 0;
        let filesSkipped = tree.skipped;
        let truncated = tree.truncated;
        let truncationReason: "file_limit" | "match_limit" | null = tree.truncated
          ? "file_limit"
          : null;
        for (const entry of tree.entries) {
          throwIfToolAborted(scope.signal);
          if (entry.type !== "file") {
            continue;
          }
          if (filesScanned >= maxFiles) {
            truncated = true;
            truncationReason = "file_limit";
            break;
          }
          filesScanned += 1;
          let scanned: GrepWorkerSuccess;
          try {
            scanned = await scanFile(
              entry.absolutePath,
              args,
              maxFileBytes,
              maxMatches - matches.length,
              maxLineBytes,
              worker,
              scope.signal,
            );
          } catch (error: unknown) {
            if (isSkippableDirectoryFileError(error)) {
              filesSkipped += 1;
              continue;
            }
            throw error;
          }
          matches.push(...scanned.matches.map((match) => toGrepMatch(entry.relativePath, match)));
          if (scanned.truncated || matches.length >= maxMatches) {
            truncated = true;
            truncationReason = "match_limit";
            break;
          }
        }

        return fitGrepOutput(
          resolved.absolutePath,
          args,
          matches,
          filesScanned,
          filesSkipped,
          truncated,
          truncationReason,
          maxPayloadBytes,
        );
      } finally {
        await worker?.close();
        scope.cleanup();
      }
    },
  };
}

export function validateGrepArgs(value: unknown): GrepArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value).sort();
  const allowed = new Set(["case_sensitive", "mode", "path", "pattern", "recursive"]);
  if (keys.some((key) => !allowed.has(key))) {
    throw new TypeError("arguments contain an unknown field");
  }
  if (typeof value.pattern !== "string" || value.pattern.length === 0) {
    throw new TypeError("pattern must be a non-empty string");
  }
  if (Buffer.byteLength(value.pattern, "utf8") > DEFAULT_GREP_MAX_PATTERN_BYTES) {
    throw new TypeError(`pattern exceeds the ${DEFAULT_GREP_MAX_PATTERN_BYTES}-byte UTF-8 limit`);
  }
  if (value.path !== undefined
    && (typeof value.path !== "string" || value.path.length === 0)) {
    throw new TypeError("path must be a non-empty string");
  }
  if (value.mode !== undefined && value.mode !== "regex" && value.mode !== "literal") {
    throw new TypeError("mode must be 'regex' or 'literal'");
  }
  if (value.case_sensitive !== undefined && typeof value.case_sensitive !== "boolean") {
    throw new TypeError("case_sensitive must be a boolean");
  }
  if (value.recursive !== undefined && typeof value.recursive !== "boolean") {
    throw new TypeError("recursive must be a boolean");
  }
  return {
    pattern: value.pattern,
    path: value.path as string | undefined ?? ".",
    mode: value.mode as GrepWorkerMode | undefined ?? "regex",
    case_sensitive: value.case_sensitive as boolean | undefined ?? true,
    recursive: value.recursive as boolean | undefined ?? true,
  };
}

async function inspectSearchRoot(
  lexicalPath: string,
  requestedPath: string,
  signal: AbortSignal,
): Promise<import("node:fs").Stats> {
  throwIfToolAborted(signal);
  try {
    const stats = await lstat(lexicalPath);
    if (stats.isSymbolicLink()) {
      throw new ToolOperationError(
        "not_searchable",
        "the requested search path is a symlink and is not followed",
        { path: requestedPath },
      );
    }
    return stats;
  } catch (error: unknown) {
    if (signal.aborted) {
      throwIfToolAborted(signal);
    }
    if (error instanceof ToolOperationError) {
      throw error;
    }
    throw new ToolOperationError(
      "search_failed",
      `unable to inspect search path: ${errorMessage(error)}`,
      { path: requestedPath },
    );
  }
}

async function scanExplicitFile(
  targetPath: string,
  args: GrepArgs,
  maxFileBytes: number,
  maxMatches: number,
  maxLineBytes: number,
  worker: GrepWorkerSession,
  signal: AbortSignal,
): Promise<GrepWorkerSuccess> {
  try {
    return await scanFile(
      targetPath,
      args,
      maxFileBytes,
      maxMatches,
      maxLineBytes,
      worker,
      signal,
    );
  } catch (error: unknown) {
    if (error instanceof FileToolError && error.code === "content_too_large") {
      throw new ToolOperationError(
        "file_too_large",
        `file exceeds the ${maxFileBytes}-byte search limit`,
        { path: args.path },
      );
    }
    throw error;
  }
}

async function scanFile(
  targetPath: string,
  args: GrepArgs,
  maxFileBytes: number,
  maxMatches: number,
  maxLineBytes: number,
  worker: GrepWorkerSession,
  signal: AbortSignal,
): Promise<GrepWorkerSuccess> {
  throwIfToolAborted(signal);
  const file = await readBoundedUtf8File(targetPath, maxFileBytes, signal);
  throwIfToolAborted(signal);
  return worker.scan({
    content: file.content,
    pattern: args.pattern,
    mode: args.mode,
    caseSensitive: args.case_sensitive,
    maxMatches,
    maxLineBytes,
  });
}

class GrepWorkerSession {
  private readonly worker: Worker;
  private readonly signal: AbortSignal;
  private readonly pending = new Map<number, {
    readonly resolve: (value: GrepWorkerSuccess) => void;
    readonly reject: (error: unknown) => void;
  }>();
  private nextId = 1;
  private closed = false;
  private termination: Promise<number> | undefined;

  constructor(signal: AbortSignal) {
    this.signal = signal;
    this.worker = new Worker(new URL("./grep-worker.ts", import.meta.url));
    this.worker.on("message", (value: unknown) => this.handleMessage(value));
    this.worker.on("error", (error: unknown) => this.failAll(new ToolOperationError(
      "search_failed",
      `grep worker failed: ${errorMessage(error)}`,
    )));
    this.worker.on("exit", (code: number) => {
      if (!this.closed && code !== 0) {
        this.failAll(new ToolOperationError(
          "search_failed",
          `grep worker exited with code ${code}`,
        ));
      }
    });
    signal.addEventListener("abort", this.onAbort, { once: true });
  }

  scan(request: Omit<GrepWorkerRequest, "id">): Promise<GrepWorkerSuccess> {
    throwIfToolAborted(this.signal);
    if (this.closed) {
      throw new ToolOperationError("search_failed", "grep worker is closed");
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise<GrepWorkerSuccess>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ ...request, id } satisfies GrepWorkerRequest);
    });
  }

  async close(): Promise<void> {
    if (this.closed && this.termination !== undefined) {
      await this.termination;
      return;
    }
    this.closed = true;
    this.signal.removeEventListener("abort", this.onAbort);
    this.failAll(new ToolOperationError("search_failed", "grep worker closed"));
    this.termination ??= this.worker.terminate();
    await this.termination;
  }

  private readonly onAbort = (): void => {
    const reason = this.signal.reason instanceof Error
      ? this.signal.reason
      : new ToolAbortError("caller");
    this.failAll(reason);
    this.termination ??= this.worker.terminate();
  };

  private handleMessage(value: unknown): void {
    const response = value as Partial<GrepWorkerResponse>;
    if (typeof response.id !== "number") {
      this.failAll(new ToolOperationError("search_failed", "grep worker returned an invalid id"));
      return;
    }
    const pending = this.pending.get(response.id);
    if (pending === undefined) {
      return;
    }
    this.pending.delete(response.id);
    if (response.type === "success" && Array.isArray(response.matches)
      && typeof response.truncated === "boolean") {
      pending.resolve(response as GrepWorkerSuccess);
      return;
    }
    if (response.type === "error" && typeof response.message === "string") {
      pending.reject(new ToolOperationError(
        response.code === "invalid_pattern" ? "invalid_pattern" : "search_failed",
        response.message,
      ));
      return;
    }
    pending.reject(new ToolOperationError("search_failed", "grep worker returned an invalid response"));
  }

  private failAll(error: unknown): void {
    for (const { reject } of this.pending.values()) {
      reject(error);
    }
    this.pending.clear();
  }
}

function validateRegexPattern(args: GrepArgs): void {
  if (args.mode !== "regex") {
    return;
  }
  try {
    // The worker performs actual matching. This early compile makes an invalid
    // pattern fail deterministically even when the directory is empty.
    new RegExp(args.pattern, "u");
  } catch (error: unknown) {
    throw new ToolOperationError("invalid_pattern", errorMessage(error));
  }
}

function toGrepMatch(relativePath: string, match: GrepWorkerMatch): GrepMatch {
  return {
    path: displayRelativePath(relativePath),
    line: match.line,
    column: match.column,
    text: match.text,
    textTruncated: match.textTruncated,
  };
}

function fitGrepOutput(
  path: string,
  args: GrepArgs,
  matches: readonly GrepMatch[],
  filesScanned: number,
  filesSkipped: number,
  truncated: boolean,
  truncationReason: "file_limit" | "match_limit" | null,
  maxPayloadBytes: number,
): GrepOutput {
  let count = matches.length;
  while (count >= 0) {
    const outputTruncated = truncated || count < matches.length;
    const output: GrepOutput = {
      path,
      pattern: args.pattern,
      mode: args.mode,
      caseSensitive: args.case_sensitive,
      recursive: args.recursive,
      matches: matches.slice(0, count),
      filesScanned,
      filesSkipped,
      truncated: outputTruncated,
      truncationReason: count < matches.length ? "output_limit" : truncationReason,
    };
    try {
      serializeJsonPayload(output, maxPayloadBytes);
      return output;
    } catch (error: unknown) {
      if (!(error instanceof JsonPayloadError) || error.code !== "payload_too_large") {
        throw error;
      }
      count -= 1;
    }
  }
  throw new ToolOperationError(
    "search_failed",
    `grep output cannot fit within the ${maxPayloadBytes}-byte payload limit`,
    { path },
  );
}

function isSkippableDirectoryFileError(error: unknown): boolean {
  return error instanceof FileToolError
    && (error.code === "content_too_large"
      || error.code === "invalid_utf8"
      || error.code === "not_a_file"
      || error.code === "read_failed");
}

function displayRelativePath(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/");
  return normalized.length === 0 ? "." : normalized;
}

function normalizeDeadline(value: number | undefined): number {
  const deadlineMs = value ?? DEFAULT_GREP_DEADLINE_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0) {
    throw new RangeError("grep deadlineMs must be a non-negative safe integer");
  }
  return deadlineMs;
}

function normalizePositiveLimit(
  value: number | undefined,
  defaultValue: number,
  name: string,
): number {
  const limit = value ?? defaultValue;
  if (!Number.isSafeInteger(limit) || limit <= 0 || limit > defaultValue) {
    throw new RangeError(`${name} must be a positive safe integer <= ${defaultValue}`);
  }
  return limit;
}

function normalizePayloadBytes(value: number | undefined): number {
  const maxBytes = value ?? DEFAULT_TOOL_PAYLOAD_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > DEFAULT_TOOL_PAYLOAD_MAX_BYTES) {
    throw new RangeError(
      `grep maxPayloadBytes must be a positive safe integer <= ${DEFAULT_TOOL_PAYLOAD_MAX_BYTES}`,
    );
  }
  return maxBytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

import { lstat } from "node:fs/promises";
import type { JsonSchema } from "../llm/types.ts";
import {
  createToolAbortScope,
  throwIfToolAborted,
} from "./abort.ts";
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

export const DEFAULT_LIST_DIRECTORY_DEADLINE_MS = 10_000;
export const DEFAULT_LIST_DIRECTORY_MAX_ENTRIES = DEFAULT_FILE_TREE_MAX_ENTRIES;

export interface ListDirectoryArgs {
  readonly path: string;
  readonly recursive: boolean;
}

export interface ListDirectoryEntry {
  readonly path: string;
  readonly type: "file" | "directory" | "symlink" | "other";
  readonly size?: number;
}

export interface ListDirectoryOutput {
  /** Canonical absolute directory path. */
  readonly path: string;
  readonly recursive: boolean;
  readonly entries: readonly ListDirectoryEntry[];
  readonly skipped: number;
  readonly truncated: boolean;
  readonly truncationReason: "entry_limit" | "output_limit" | null;
}

export interface ListDirectoryToolOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly deadlineMs?: number;
  readonly maxEntries?: number;
  readonly maxPayloadBytes?: number;
}

const LIST_DIRECTORY_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Workspace-relative or absolute directory path." },
    recursive: { type: "boolean", description: "Recursively list descendant entries." },
  },
  additionalProperties: false,
};

export const LIST_DIRECTORY_SPEC = {
  name: "list_directory",
  description: "List authorized workspace directory entries without following symlinks.",
  parameters: LIST_DIRECTORY_PARAMETERS,
};

/** Construct the automatic, bounded directory listing tool. */
export function createListDirectoryTool(
  options: ListDirectoryToolOptions = {},
): ToolDefinition<ListDirectoryArgs> {
  const deadlineMs = normalizeDeadline(options.deadlineMs);
  const maxEntries = normalizeMaxEntries(options.maxEntries);
  const maxPayloadBytes = normalizePayloadBytes(options.maxPayloadBytes);
  let policyPromise: Promise<WorkspacePathPolicy> | undefined;
  const getPolicy = (contextCwd: string): Promise<WorkspacePathPolicy> => {
    policyPromise ??= options.policy === undefined
      ? WorkspacePathPolicy.create(options.cwd ?? contextCwd)
      : Promise.resolve(options.policy);
    return policyPromise;
  };

  return {
    ...LIST_DIRECTORY_SPEC,
    confirmation: { type: "never" },
    validate: validateListDirectoryArgs,
    execute: async (
      args: ListDirectoryArgs,
      context: ToolExecutionContext,
    ): Promise<ListDirectoryOutput> => {
      const scope = createToolAbortScope({ signal: context.signal, deadlineMs });
      try {
        throwIfToolAborted(scope.signal);
        const policy = await getPolicy(context.cwd);
        const resolved = await policy.resolvePath(args.path, scope.signal);
        throwIfToolAborted(scope.signal);
        await assertDirectoryRoot(resolved.lexicalPath, args.path, scope.signal);

        let tree;
        try {
          tree = await walkFileTree(resolved, {
            policy,
            signal: scope.signal,
            recursive: args.recursive,
            maxEntries,
            includeRoot: false,
          });
        } catch (error: unknown) {
          if (scope.signal.aborted) {
            throwIfToolAborted(scope.signal);
          }
          throw new ToolOperationError(
            "list_failed",
            `unable to enumerate directory: ${errorMessage(error)}`,
            { path: args.path },
          );
        }
        throwIfToolAborted(scope.signal);
        const entries = tree.entries.map(toListEntry);
        return fitListOutput(
          resolved.absolutePath,
          args.recursive,
          entries,
          tree.skipped,
          tree.truncated,
          maxPayloadBytes,
        );
      } finally {
        scope.cleanup();
      }
    },
  };
}

export function validateListDirectoryArgs(value: unknown): ListDirectoryArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value).sort();
  if (keys.some((key) => key !== "path" && key !== "recursive")) {
    throw new TypeError("arguments contain an unknown field");
  }
  if (keys.length > 2) {
    throw new TypeError("arguments contain too many fields");
  }
  if (value.path !== undefined
    && (typeof value.path !== "string" || value.path.length === 0)) {
    throw new TypeError("path must be a non-empty string");
  }
  if (value.recursive !== undefined && typeof value.recursive !== "boolean") {
    throw new TypeError("recursive must be a boolean");
  }
  return {
    path: value.path as string | undefined ?? ".",
    recursive: value.recursive as boolean | undefined ?? false,
  };
}

async function assertDirectoryRoot(
  lexicalPath: string,
  requestedPath: string,
  signal: AbortSignal,
): Promise<void> {
  throwIfToolAborted(signal);
  let stats: import("node:fs").Stats;
  try {
    stats = await lstat(lexicalPath);
  } catch (error: unknown) {
    if (signal.aborted) {
      throwIfToolAborted(signal);
    }
    throw new ToolOperationError(
      "list_failed",
      `unable to inspect directory: ${errorMessage(error)}`,
      { path: requestedPath },
    );
  }
  if (stats.isSymbolicLink()) {
    throw new ToolOperationError(
      "not_a_directory",
      "the requested path is a symlink, not a directory",
      { path: requestedPath },
    );
  }
  if (!stats.isDirectory()) {
    throw new ToolOperationError(
      "not_a_directory",
      "the requested path is not a directory",
      { path: requestedPath },
    );
  }
}

function toListEntry(entry: FileTreeEntry): ListDirectoryEntry {
  return {
    path: displayRelativePath(entry.relativePath),
    type: entry.type,
    ...(entry.size === undefined ? {} : { size: entry.size }),
  };
}

function fitListOutput(
  path: string,
  recursive: boolean,
  entries: readonly ListDirectoryEntry[],
  skipped: number,
  truncated: boolean,
  maxPayloadBytes: number,
): ListDirectoryOutput {
  let count = entries.length;
  while (count >= 0) {
    const outputTruncated = truncated || count < entries.length;
    const output: ListDirectoryOutput = {
      path,
      recursive,
      entries: entries.slice(0, count),
      skipped,
      truncated: outputTruncated,
      truncationReason: count < entries.length
        ? "output_limit"
        : truncated
          ? "entry_limit"
          : null,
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
    "output_too_large",
    `directory listing cannot fit within the ${maxPayloadBytes}-byte payload limit`,
    { path },
  );
}

function displayRelativePath(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/");
  return normalized.length === 0 ? "." : normalized;
}

function normalizeDeadline(value: number | undefined): number {
  const deadlineMs = value ?? DEFAULT_LIST_DIRECTORY_DEADLINE_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 0) {
    throw new RangeError("list_directory deadlineMs must be a non-negative safe integer");
  }
  return deadlineMs;
}

function normalizeMaxEntries(value: number | undefined): number {
  const maxEntries = value ?? DEFAULT_LIST_DIRECTORY_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries)
    || maxEntries <= 0
    || maxEntries > DEFAULT_LIST_DIRECTORY_MAX_ENTRIES) {
    throw new RangeError(
      `list_directory maxEntries must be a positive safe integer <= ${DEFAULT_LIST_DIRECTORY_MAX_ENTRIES}`,
    );
  }
  return maxEntries;
}

function normalizePayloadBytes(value: number | undefined): number {
  const maxBytes = value ?? DEFAULT_TOOL_PAYLOAD_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > DEFAULT_TOOL_PAYLOAD_MAX_BYTES) {
    throw new RangeError(
      `list_directory maxPayloadBytes must be a positive safe integer <= ${DEFAULT_TOOL_PAYLOAD_MAX_BYTES}`,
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

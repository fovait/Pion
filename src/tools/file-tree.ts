import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import {
  createToolAbortScope,
  throwIfToolAborted,
} from "./abort.ts";
import {
  isDeniedWorkspacePath,
  WorkspacePathPolicy,
  type ResolvedWorkspacePath,
} from "./path-policy.ts";

export const DEFAULT_FILE_TREE_MAX_ENTRIES = 1_000;

export type FileTreeEntryType = "file" | "directory" | "symlink" | "other";

export interface FileTreeEntry {
  /** Canonical path relative to the policy workspace root. */
  readonly relativePath: string;
  /** Canonical absolute path; never derived from an untrusted cwd. */
  readonly absolutePath: string;
  readonly type: FileTreeEntryType;
  /** Present for regular files when lstat provided a stable size. */
  readonly size?: number;
}

export interface FileTreeWalkOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly signal?: AbortSignal;
  readonly deadlineMs?: number;
  /** Maximum number of returned entries. A limit hit returns truncated=true. */
  readonly maxEntries?: number;
  /** Default true; false returns only direct children of the requested root. */
  readonly recursive?: boolean;
  /** Include the requested root itself before walking its children. */
  readonly includeRoot?: boolean;
  /** Default true; can be disabled for a deliberate node_modules inspection. */
  readonly ignoreNodeModules?: boolean;
  /** Additional directory basenames to skip without following them. */
  readonly ignoreDirectoryNames?: readonly string[];
}

export interface FileTreeWalkResult {
  readonly entries: readonly FileTreeEntry[];
  readonly truncated: boolean;
  /** Entries omitted by centralized deny/ignore rules during traversal. */
  readonly skipped: number;
}

/**
 * Deterministically walk an authorized workspace path.
 *
 * Directory names are sorted before traversal, symlinks are emitted as leaf
 * entries but are never followed, and deny patterns are applied to every
 * relative path. The function intentionally returns a finite array so list
 * and grep can apply one shared entry budget before formatting output.
 */
export async function walkFileTree(
  root: string | ResolvedWorkspacePath,
  options: FileTreeWalkOptions = {},
): Promise<FileTreeWalkResult> {
  const maxEntries = normalizeMaxEntries(options.maxEntries);
  const scope = createToolAbortScope({
    signal: options.signal,
    deadlineMs: options.deadlineMs,
  });
  try {
    throwIfToolAborted(scope.signal);
    const policy = options.policy ?? await WorkspacePathPolicy.create(options.cwd);
    const resolved = typeof root === "string"
      ? await policy.resolvePath(root, scope.signal)
      : root;
    const ignoredDirectories = new Set(options.ignoreDirectoryNames ?? []);
    if (options.ignoreNodeModules !== false) {
      ignoredDirectories.add("node_modules");
    }

    const entries: FileTreeEntry[] = [];
    let truncated = false;
    let skipped = 0;
    const rootEntry = await readEntry(resolved.absolutePath, resolved.relativePath);
    if (options.includeRoot === true) {
      if (entries.length < maxEntries) {
        entries.push(rootEntry);
      } else {
        truncated = true;
      }
    }

    if (rootEntry.type !== "directory" || truncated) {
      return { entries, truncated, skipped };
    }

    const visit = async (directory: FileTreeEntry): Promise<void> => {
      throwIfToolAborted(scope.signal);
      if (truncated) {
        return;
      }

      const children = await readDirectoryEntries(directory.absolutePath);
      children.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
      for (const child of children) {
        throwIfToolAborted(scope.signal);
        const relativePath = directory.relativePath.length === 0
          ? child.name
          : `${directory.relativePath}/${child.name}`;
        if (isDeniedWorkspacePath(relativePath)) {
          skipped += 1;
          continue;
        }
        if (child.isDirectory() && ignoredDirectories.has(child.name)) {
          skipped += 1;
          continue;
        }

        const absolutePath = join(directory.absolutePath, child.name);
        const entry = await readEntry(absolutePath, relativePath);
        if (entries.length >= maxEntries) {
          truncated = true;
          return;
        }
        entries.push(entry);
        if (options.recursive !== false && entry.type === "directory") {
          await visit(entry);
          if (truncated) {
            return;
          }
        }
      }
    };

    await visit(rootEntry);
    throwIfToolAborted(scope.signal);
    return { entries, truncated, skipped };
  } finally {
    scope.cleanup();
  }
}

/**
 * Convenience async iterator. It delegates to the bounded walker, so it is
 * finite and deterministic rather than an unbounded filesystem stream.
 */
export async function* iterateFileTree(
  root: string | ResolvedWorkspacePath,
  options: FileTreeWalkOptions = {},
): AsyncGenerator<FileTreeEntry> {
  const result = await walkFileTree(root, options);
  for (const entry of result.entries) {
    yield entry;
  }
}

async function readDirectoryEntries(path: string): Promise<import("node:fs").Dirent[]> {
  const directory = await opendir(path);
  try {
    const entries: import("node:fs").Dirent[] = [];
    for await (const entry of directory) {
      entries.push(entry);
    }
    return entries;
  } finally {
    try {
      await directory.close();
    } catch (error: unknown) {
      // Exhausting for-await closes Dir handles automatically on current Node;
      // close() is still attempted for early exits, but double-close is safe.
      if (!isNodeErrorCode(error, "ERR_DIR_CLOSED")) {
        throw error;
      }
    }
  }
}

async function readEntry(absolutePath: string, relativePath: string): Promise<FileTreeEntry> {
  const stats = await lstat(absolutePath);
  const type: FileTreeEntryType = stats.isSymbolicLink()
    ? "symlink"
    : stats.isFile()
      ? "file"
      : stats.isDirectory()
        ? "directory"
        : "other";
  return {
    relativePath,
    absolutePath,
    type,
    ...(type === "file" ? { size: stats.size } : {}),
  };
}

function normalizeMaxEntries(value: number | undefined): number {
  const maxEntries = value ?? DEFAULT_FILE_TREE_MAX_ENTRIES;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
    throw new RangeError("file tree maxEntries must be a non-negative safe integer");
  }
  return maxEntries;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

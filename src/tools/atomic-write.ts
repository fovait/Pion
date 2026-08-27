import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  throwIfToolAborted,
} from "./abort.ts";
import type { ResolvedWorkspacePath } from "./path-policy.ts";

/** The bounded text-file size shared by the M3 write and edit tools. */
export const DEFAULT_FILE_CONTENT_MAX_BYTES = 256 * 1024;

export type FileToolErrorCode =
  | "content_too_large"
  | "final_content_too_large"
  | "invalid_utf8"
  | "not_a_file"
  | "parent_not_directory"
  | "read_failed"
  | "write_failed"
  | "match_not_found"
  | "match_not_unique";

/** Stable, model-visible errors raised by the file tools. */
export class FileToolError extends Error {
  readonly code: FileToolErrorCode;

  constructor(code: FileToolErrorCode, message: string) {
    super(message);
    this.name = "FileToolError";
    this.code = code;
  }
}

export interface PreparedWriteTarget {
  readonly resolved: ResolvedWorkspacePath;
  /** Canonical target path after the post-mkdir policy recheck. */
  readonly targetPath: string;
  /** True only when the target was absent at the final pre-write check. */
  readonly created: boolean;
  /** Existing target permission bits to preserve across an atomic replacement. */
  readonly mode?: number;
}

/**
 * Create missing parent directories, re-run the workspace policy, and make
 * sure an existing destination resolves to a regular file.  This function
 * is intentionally called only after the Registry confirmation gate.
 */
export async function prepareWriteTarget(
  policy: {
    resolvePathForWrite: (
      requestedPath: string,
      signal?: AbortSignal,
    ) => Promise<ResolvedWorkspacePath>;
  },
  requestedPath: string,
  signal: AbortSignal,
): Promise<PreparedWriteTarget> {
  throwIfToolAborted(signal);
  const initial = await policy.resolvePathForWrite(requestedPath, signal);
  throwIfToolAborted(signal);

  const parentPath = dirname(initial.realPath);
  try {
    await mkdir(parentPath, { recursive: true });
  } catch (error: unknown) {
    if (signal.aborted) {
      throwIfToolAborted(signal);
    }
    throw new FileToolError(
      "parent_not_directory",
      `unable to create parent directories: ${errorMessage(error)}`,
    );
  }
  throwIfToolAborted(signal);

  // The parent may have been replaced after the first realpath check.  The
  // second policy resolution observes the post-mkdir path before any temp
  // file is created or any destination is replaced.
  const rechecked = await policy.resolvePathForWrite(requestedPath, signal);
  throwIfToolAborted(signal);
  const canonicalParent = dirname(rechecked.realPath);

  let parentStats: import("node:fs").Stats;
  try {
    parentStats = await lstat(canonicalParent);
  } catch (error: unknown) {
    if (signal.aborted) {
      throwIfToolAborted(signal);
    }
    throw new FileToolError(
      "parent_not_directory",
      `unable to inspect the parent directory: ${errorMessage(error)}`,
    );
  }
  if (!parentStats.isDirectory()) {
    throw new FileToolError(
      "parent_not_directory",
      `target parent is not a directory: ${canonicalParent}`,
    );
  }

  // Inspect the canonical leaf.  A final symlink that resolves to a regular
  // file inside the workspace is intentionally treated like read_file treats
  // it; symlink escapes were already rejected by the policy recheck.
  let created = true;
  let mode: number | undefined;
  try {
    const targetStats = await lstat(rechecked.realPath);
    if (!targetStats.isFile()) {
      throw new FileToolError(
        "not_a_file",
        `target is not a regular file: ${rechecked.lexicalPath}`,
      );
    }
    created = false;
    mode = targetStats.mode & 0o777;
  } catch (error: unknown) {
    if (error instanceof FileToolError) {
      throw error;
    }
    if (!isNodeErrorCode(error, "ENOENT")) {
      throw new FileToolError(
        "write_failed",
        `unable to inspect the target: ${errorMessage(error)}`,
      );
    }
  }

  return {
    resolved: rechecked,
    targetPath: rechecked.realPath,
    created,
    ...(mode === undefined ? {} : { mode }),
  };
}

/**
 * Write a complete byte sequence through an exclusive same-directory temp
 * file and a final rename.  No abort check occurs after a successful rename:
 * once the commit is visible, a late cancellation cannot turn success into a
 * misleading failure.
 */
export async function writeAtomically(
  targetPath: string,
  content: Uint8Array,
  signal: AbortSignal,
  mode?: number,
): Promise<void> {
  throwIfToolAborted(signal);
  const parentPath = dirname(targetPath);
  const tempPath = join(
    parentPath,
    `.${basename(targetPath)}.pion-${randomUUID()}.tmp`,
  );
  let handle: import("node:fs/promises").FileHandle | undefined;
  let committed = false;

  try {
    throwIfToolAborted(signal);
    try {
      handle = await open(
        tempPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o666,
      );
    } catch (error: unknown) {
      if (signal.aborted) {
        throwIfToolAborted(signal);
      }
      throw new FileToolError(
        "write_failed",
        `unable to create the temporary file: ${errorMessage(error)}`,
      );
    }
    try {
      throwIfToolAborted(signal);
      await handle.writeFile(content);
      throwIfToolAborted(signal);
      if (mode !== undefined) {
        await handle.chmod(mode);
        throwIfToolAborted(signal);
      }
    } catch (error: unknown) {
      if (signal.aborted) {
        throwIfToolAborted(signal);
      }
      if (isAbortError(error) || signal.aborted) {
        throw error;
      }
      throw new FileToolError(
        "write_failed",
        `unable to write the temporary file: ${errorMessage(error)}`,
      );
    } finally {
      await handle.close();
      handle = undefined;
    }

    throwIfToolAborted(signal);
    try {
      await rename(tempPath, targetPath);
      committed = true;
    } catch (error: unknown) {
      if (signal.aborted) {
        throwIfToolAborted(signal);
      }
      throw new FileToolError(
        "write_failed",
        `unable to commit the temporary file: ${errorMessage(error)}`,
      );
    }
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {
        // The primary write/abort error is more useful than a cleanup error.
      }
    }
    if (!committed) {
      try {
        await unlink(tempPath);
      } catch (error: unknown) {
        if (!isNodeErrorCode(error, "ENOENT")) {
          // Cleanup is best effort.  Never mask the operation's primary error.
        }
      }
    }
  }
}

/** Read one authorized regular file with a finite byte bound and fatal UTF-8. */
export async function readBoundedUtf8File(
  targetPath: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ readonly content: string; readonly bytes: number; readonly mode: number }> {
  throwIfToolAborted(signal);
  let handle: import("node:fs/promises").FileHandle | undefined;
  try {
    // O_NONBLOCK prevents a FIFO from waiting for a writer before fstat.
    handle = await open(targetPath, constants.O_RDONLY | constants.O_NONBLOCK);
    throwIfToolAborted(signal);
    const stats = await handle.stat();
    throwIfToolAborted(signal);
    if (!stats.isFile()) {
      throw new FileToolError("not_a_file", `target is not a regular file: ${targetPath}`);
    }
    if (stats.size > maxBytes) {
      throw new FileToolError(
        "content_too_large",
        `file exceeds the ${maxBytes}-byte limit: ${targetPath}`,
      );
    }

    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let bytesRead = 0;
    let position = 0;
    while (bytesRead < buffer.byteLength) {
      throwIfToolAborted(signal);
      const result = await handle.read(
        buffer,
        bytesRead,
        buffer.byteLength - bytesRead,
        position,
      );
      throwIfToolAborted(signal);
      if (result.bytesRead === 0) {
        break;
      }
      bytesRead += result.bytesRead;
      position += result.bytesRead;
      if (bytesRead > maxBytes) {
        throw new FileToolError(
          "content_too_large",
          `file exceeds the ${maxBytes}-byte limit: ${targetPath}`,
        );
      }
    }

    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, bytesRead),
      );
    } catch (error: unknown) {
      throw new FileToolError(
        "invalid_utf8",
        `file is not valid UTF-8: ${errorMessage(error)}`,
      );
    }
    throwIfToolAborted(signal);
    return { content, bytes: bytesRead, mode: stats.mode & 0o777 };
  } catch (error: unknown) {
    if (signal.aborted) {
      throwIfToolAborted(signal);
    }
    if (error instanceof FileToolError || isAbortError(error)) {
      throw error;
    }
    throw new FileToolError("read_failed", `unable to read the file: ${errorMessage(error)}`);
  } finally {
    if (handle !== undefined) {
      await handle.close();
    }
  }
}

/** Validate a bounded positive file-content limit. */
export function normalizeFileContentMaxBytes(value: number | undefined): number {
  const maxBytes = value ?? DEFAULT_FILE_CONTENT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > DEFAULT_FILE_CONTENT_MAX_BYTES) {
    throw new RangeError(
      `file content maxBytes must be a positive safe integer <= ${DEFAULT_FILE_CONTENT_MAX_BYTES}`,
    );
  }
  return maxBytes;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === "AbortError"
    || error.name === "ToolAbortError"
  );
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

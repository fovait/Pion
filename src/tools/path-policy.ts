import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Errors raised before a file tool is allowed to touch a target path. */
export type WorkspacePathErrorCode =
  | "invalid_path"
  | "path_outside_workspace"
  | "path_denied"
  | "path_not_found"
  | "path_resolution_failed";

export class WorkspacePathError extends Error {
  readonly code: WorkspacePathErrorCode;
  readonly requestedPath: string | undefined;

  constructor(
    code: WorkspacePathErrorCode,
    message: string,
    requestedPath?: string,
  ) {
    super(message);
    this.name = "WorkspacePathError";
    this.code = code;
    this.requestedPath = requestedPath;
  }
}

export interface ResolvedWorkspacePath {
  /** The value supplied to `resolvePath`, retained for diagnostics only. */
  readonly requestedPath: string;
  /** The path after lexical normalization against the configured cwd. */
  readonly lexicalPath: string;
  /** The canonical path (or canonical existing ancestor plus a missing tail). */
  readonly realPath: string;
  /** The canonical path returned to a tool consumer. */
  readonly absolutePath: string;
  /** The canonical path relative to the canonical workspace root. */
  readonly relativePath: string;
}

export interface WorkspacePathPolicyOptions {
  readonly cwd?: string;
}

export interface ResolveWorkspacePathOptions {
  /** Permit a non-existent final path while still checking its full parent chain. */
  readonly allowMissing?: boolean;
}

/**
 * Resolve local tool paths inside one trusted workspace.
 *
 * This is a path policy, not an operating-system sandbox. It checks both the
 * lexical path and its realpath so a symlink cannot silently move a read into
 * another tree.
 */
export class WorkspacePathPolicy {
  readonly cwd: string;
  readonly realCwd: string;

  private constructor(cwd: string, realCwd: string) {
    this.cwd = cwd;
    this.realCwd = realCwd;
  }

  static async create(cwd = process.cwd()): Promise<WorkspacePathPolicy> {
    if (typeof cwd !== "string" || cwd.length === 0) {
      throw new WorkspacePathError("invalid_path", "workspace cwd must be a non-empty string");
    }

    const lexicalCwd = resolve(cwd);
    try {
      const canonicalCwd = await realpath(lexicalCwd);
      return new WorkspacePathPolicy(lexicalCwd, canonicalCwd);
    } catch (error: unknown) {
      throw new WorkspacePathError(
        "path_resolution_failed",
        `unable to resolve workspace cwd: ${errorMessage(error)}`,
        lexicalCwd,
      );
    }
  }

  /** Resolve and authorize an existing target path against the policy. */
  async resolvePath(
    requestedPath: string,
    signal?: AbortSignal,
    options?: ResolveWorkspacePathOptions,
  ): Promise<ResolvedWorkspacePath> {
    const allowMissing = options?.allowMissing === true;
    throwIfAborted(signal);
    if (typeof requestedPath !== "string" || requestedPath.length === 0) {
      throw new WorkspacePathError("invalid_path", "path must be a non-empty string", requestedPath);
    }

    const lexicalPath = resolve(this.cwd, requestedPath);
    if (!isWithin(this.cwd, lexicalPath)) {
      throw new WorkspacePathError(
        "path_outside_workspace",
        `path is outside the workspace: ${requestedPath}`,
        requestedPath,
      );
    }
    assertAllowedPath(relative(this.cwd, lexicalPath), requestedPath);

    const { path: realPath, exists } = await resolveRealPathWithMissingTail(lexicalPath, signal);
    throwIfAborted(signal);

    if (!isWithin(this.realCwd, realPath)) {
      throw new WorkspacePathError(
        "path_outside_workspace",
        `path resolves outside the workspace: ${requestedPath}`,
        requestedPath,
      );
    }
    assertAllowedPath(relative(this.realCwd, realPath), requestedPath);

    if (!exists && !allowMissing) {
      throw new WorkspacePathError(
        "path_not_found",
        `path does not exist: ${requestedPath}`,
        requestedPath,
      );
    }

    return {
      requestedPath,
      lexicalPath,
      realPath,
      absolutePath: realPath,
      relativePath: relative(this.realCwd, realPath),
    };
  }

  /** Explicit write-oriented spelling for callers that should allow a missing leaf. */
  async resolvePathForWrite(
    requestedPath: string,
    signal?: AbortSignal,
  ): Promise<ResolvedWorkspacePath> {
    return this.resolvePath(requestedPath, signal, { allowMissing: true });
  }

}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target);
  return relation.length === 0
    || (relation !== ".."
      && !relation.startsWith(`..${sep}`)
      && !isAbsolute(relation));
}

function assertAllowedPath(relativePath: string, requestedPath: string): void {
  if (isDeniedWorkspacePath(relativePath)) {
    throw new WorkspacePathError(
      "path_denied",
      `path is denied by the workspace policy: ${requestedPath}`,
      requestedPath,
    );
  }
}

/**
 * Central deny predicate shared by read, list, grep and future write tools.
 * The path must be relative to the relevant workspace root; its parent names
 * are intentionally not considered, so a workspace named `.git` is usable.
 */
export function isDeniedWorkspacePath(relativePath: string): boolean {
  if (typeof relativePath !== "string") {
    return true;
  }
  const segments = relativePath.split(/[\\/]+/u).filter((segment) => segment.length > 0);
  for (const segment of segments) {
    if (segment === ".git" || segment === ".env" || segment.startsWith(".env.")) {
      return true;
    }
  }
  return segments.some((segment, index) => segment === ".pion" && segments[index + 1] === "sessions");
}

interface RealPathResolution {
  readonly path: string;
  readonly exists: boolean;
}

/**
 * Resolve an existing path, while retaining enough information to reject a
 * symlinked ancestor even when the final leaf does not exist yet.
 */
async function resolveRealPathWithMissingTail(
  lexicalPath: string,
  signal?: AbortSignal,
): Promise<RealPathResolution> {
  let candidate = lexicalPath;
  const missingTail: string[] = [];

  while (true) {
    throwIfAborted(signal);
    try {
      const canonical = await realpath(candidate);
      return {
        path: missingTail.length === 0 ? canonical : join(canonical, ...missingTail),
        exists: missingTail.length === 0,
      };
    } catch (error: unknown) {
      if (!isNodeErrorCode(error, "ENOENT")) {
        throw new WorkspacePathError(
          "path_resolution_failed",
          `unable to resolve path: ${errorMessage(error)}`,
          lexicalPath,
        );
      }

      const parent = dirname(candidate);
      if (parent === candidate) {
        throw new WorkspacePathError(
          "path_not_found",
          `path does not exist: ${lexicalPath}`,
          lexicalPath,
        );
      }
      missingTail.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    signal.throwIfAborted();
  }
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

import { lstat, readdir, realpath } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, resolve } from "node:path";
import { SESSION_ID_PATTERN, SessionError } from "./types.ts";

export interface SessionCatalogOptions {
  /** Defaults to the process working directory. */
  readonly cwd?: string;
}

interface SessionCandidate {
  readonly id: string;
  readonly mtimeMs: number;
}

/**
 * Find the most recently modified safe session file without opening it.
 *
 * The catalog is intentionally read-only: missing `.pion/sessions` is an
 * empty catalog and is never created.  Invalid sibling entries are ignored,
 * while an unsafe `.pion` or `sessions` directory is a session error.
 */
export async function findLatestSessionId(
  options: SessionCatalogOptions = {},
): Promise<string | undefined> {
  const cwd = await resolveRealCwd(options);
  const pionPath = join(cwd, ".pion");
  const sessionsPath = join(pionPath, "sessions");

  const pionStats = await lstatOrMissing(pionPath);
  if (pionStats === undefined) {
    return undefined;
  }
  assertDirectory(pionStats);

  const sessionsStats = await lstatOrMissing(sessionsPath);
  if (sessionsStats === undefined) {
    return undefined;
  }
  assertDirectory(sessionsStats);

  let entries: readonly import("node:fs").Dirent[];
  try {
    entries = await readdir(sessionsPath, { withFileTypes: true });
  } catch {
    throw new SessionError("unable to inspect session storage");
  }

  const candidates: SessionCandidate[] = [];
  for (const entry of entries) {
    const id = sessionIdFromFilename(entry.name);
    if (id === undefined) {
      continue;
    }

    const filePath = join(sessionsPath, entry.name);
    const stats = await lstatOrMissing(filePath);
    if (stats === undefined || stats.isSymbolicLink() || !stats.isFile()) {
      continue;
    }
    candidates.push({ id, mtimeMs: stats.mtimeMs });
  }

  candidates.sort(compareCandidates);
  return candidates[0]?.id;
}

async function resolveRealCwd(options: unknown): Promise<string> {
  let requestedCwd: unknown = process.cwd();
  if (options !== undefined) {
    if (typeof options !== "object" || options === null || Array.isArray(options)) {
      throw new SessionError("session catalog options must be an object");
    }
    requestedCwd = (options as SessionCatalogOptions).cwd;
    if (requestedCwd === undefined) {
      requestedCwd = process.cwd();
    }
  }
  if (typeof requestedCwd !== "string" || requestedCwd.length === 0) {
    throw new SessionError("session cwd must be a non-empty string");
  }

  try {
    const canonicalCwd = await realpath(resolve(requestedCwd));
    const stats = await lstat(canonicalCwd);
    if (!stats.isDirectory()) {
      throw new Error("cwd is not a directory");
    }
    return canonicalCwd;
  } catch {
    throw new SessionError("unable to resolve the session workspace");
  }
}

async function lstatOrMissing(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error: unknown) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return undefined;
    }
    throw new SessionError("unable to inspect session storage");
  }
}

function assertDirectory(stats: Stats): void {
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new SessionError("session storage component must be a regular directory");
  }
}

function sessionIdFromFilename(filename: string): string | undefined {
  if (!filename.endsWith(".jsonl")) {
    return undefined;
  }
  const id = filename.slice(0, -".jsonl".length);
  return SESSION_ID_PATTERN.test(id) ? id : undefined;
}

function compareCandidates(left: SessionCandidate, right: SessionCandidate): number {
  if (left.mtimeMs > right.mtimeMs) {
    return -1;
  }
  if (left.mtimeMs < right.mtimeMs) {
    return 1;
  }
  return compareIds(left.id, right.id);
}

function compareIds(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

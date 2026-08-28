import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { AgentMessage } from "../agent/messages.ts";
import {
  MAX_SESSION_RECORD_BYTES,
  SESSION_ID_PATTERN,
  SessionError,
  type SessionStore,
  type SessionStoreOptions,
} from "./types.ts";
import {
  parseSessionRecordLine,
  redactAgentMessage,
  serializeSessionRecord,
  validateAgentMessage,
  validateMessageSequence,
} from "./validation.ts";

const SESSION_DIRECTORY_MODE = 0o700;
const SESSION_FILE_MODE = 0o600;
const NOFOLLOW_FLAG = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;

export {
  MAX_SESSION_RECORD_BYTES,
  SESSION_ID_PATTERN,
  SessionError,
} from "./types.ts";
export type {
  JsonlSessionStore,
  SessionRecord,
  SessionStore,
  SessionStoreOptions,
} from "./types.ts";
export {
  parseSessionRecordLine,
  redactAgentMessage,
  serializeSessionRecord,
  validateAgentMessage,
  validateMessageSequence,
  validateSessionRecord,
} from "./validation.ts";

/**
 * Create a project-local, versioned JSONL session store.
 *
 * Creation only resolves and validates the workspace.  In particular it does
 * not create `.pion/sessions`; `load()` on a missing session is side-effect
 * free, while the first non-empty append creates the private directories.
 */
export async function createJsonlSessionStore(
  options: SessionStoreOptions,
): Promise<SessionStore> {
  const input = asOptions(options);
  const redactor = input.secretRedactor;
  if (typeof redactor !== "function") {
    throw new SessionError("session store requires an explicit secretRedactor");
  }
  const sessionId = input.sessionId === undefined ? randomUUID() : input.sessionId;
  validateSessionId(sessionId);

  const requestedCwd = input.cwd === undefined ? process.cwd() : input.cwd;
  if (typeof requestedCwd !== "string" || requestedCwd.length === 0) {
    throw new SessionError("session cwd must be a non-empty string");
  }

  const cwd = resolve(requestedCwd);
  let realCwd: string;
  try {
    realCwd = await realpath(cwd);
    const stats = await lstat(realCwd);
    if (!stats.isDirectory()) {
      throw new Error("cwd is not a directory");
    }
  } catch (error: unknown) {
    throw new SessionError("unable to resolve the session workspace", { cause: error });
  }

  const filePath = join(realCwd, ".pion", "sessions", `${sessionId}.jsonl`);
  if (!isWithin(realCwd, filePath)) {
    throw new SessionError("session path escapes the workspace");
  }

  let loaded = false;
  let failed = false;
  let operationInFlight = false;
  let history: AgentMessage[] = [];

  const store: SessionStore = {
    sessionId,
    filePath,

    async load(): Promise<readonly AgentMessage[]> {
      assertUsable(failed, operationInFlight);
      operationInFlight = true;

      try {
        let messages: AgentMessage[];
        const targetState = await inspectSessionPath(realCwd, filePath);
        if (!targetState.exists) {
          messages = [];
        } else {
          await tightenExistingSessionPermissions(realCwd, filePath);
          messages = await readSessionFile(filePath);
        }
        validateMessageSequence(messages);
        history = messages;
        loaded = true;
        return cloneMessages(history);
      } catch (error: unknown) {
        failed = true;
        throw asSessionError(error, "unable to load the session");
      } finally {
        operationInFlight = false;
      }
    },

    async appendBatch(messages: readonly AgentMessage[]): Promise<void> {
      assertUsable(failed, operationInFlight);
      if (!loaded) {
        throw new SessionError("session must be loaded before appendBatch");
      }
      if (!Array.isArray(messages)) {
        throw new SessionError("appendBatch messages must be an array");
      }

      operationInFlight = true;
      let filesystemPhase = false;
      try {
        if (messages.length === 0) {
          return;
        }

        const redacted = messages.map((message) => redactAgentMessage(message, redactor));
        validateMessageSequence(redacted);
        validateMessageSequence(history);
        const combined = [...history, ...redacted];
        validateMessageSequence(combined);

        const payload = `${redacted.map((message) => serializeSessionRecord(message)).join("\n")}\n`;
        filesystemPhase = true;
        await ensureSessionDirectories(realCwd, filePath);
        await appendPayload(filePath, payload);

        history = combined;
      } catch (error: unknown) {
        // A failed filesystem append may have partially reached the file.  A
        // store with unknown durable state must not accept another append.
        if (filesystemPhase) {
          failed = true;
        }
        throw asSessionError(error, "unable to append the session");
      } finally {
        operationInFlight = false;
      }
    },
  };

  return store;
}

function asOptions(value: unknown): SessionStoreOptions {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new SessionError("session store options must be an object");
  }
  return value as SessionStoreOptions;
}

function validateSessionId(sessionId: unknown): asserts sessionId is string {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    throw new SessionError("session id must match the safe filename pattern");
  }
}

function assertUsable(failed: boolean, operationInFlight: boolean): void {
  if (failed) {
    throw new SessionError("session store is unavailable after a prior session error");
  }
  if (operationInFlight) {
    throw new SessionError("another session operation is already in flight");
  }
}

interface SessionPathState {
  readonly exists: boolean;
}

/** Inspect every existing path component without following a symlink. */
async function inspectSessionPath(root: string, filePath: string): Promise<SessionPathState> {
  if (!isWithin(root, filePath)) {
    throw new SessionError("session path escapes the workspace");
  }

  const pionPath = join(root, ".pion");
  const sessionsPath = join(pionPath, "sessions");
  const pion = await inspectDirectoryComponent(pionPath);
  if (!pion.exists) {
    return { exists: false };
  }
  const sessions = await inspectDirectoryComponent(sessionsPath);
  if (!sessions.exists) {
    return { exists: false };
  }

  const target = await inspectTarget(root, filePath);
  return { exists: target.exists };
}

async function inspectDirectoryComponent(path: string): Promise<SessionPathState> {
  const stats = await lstatOrMissing(path);
  if (!stats.exists) {
    return { exists: false };
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new SessionError("session directory contains an unsafe path component");
  }
  return { exists: true };
}

async function inspectTarget(root: string, path: string): Promise<SessionPathState> {
  const stats = await lstatOrMissing(path);
  if (!stats.exists) {
    return { exists: false };
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new SessionError("session file must be a regular non-symlink file");
  }
  let canonical: string;
  try {
    canonical = await realpath(path);
  } catch (error: unknown) {
    throw new SessionError("unable to resolve the session file", { cause: error });
  }
  if (!isWithin(root, canonical)) {
    throw new SessionError("session file resolves outside the workspace");
  }
  return { exists: true };
}

async function lstatOrMissing(path: string): Promise<import("node:fs").Stats & { exists: true } | { exists: false }> {
  try {
    return Object.assign(await lstat(path), { exists: true as const });
  } catch (error: unknown) {
    if (isNodeErrorCode(error, "ENOENT")) {
      return { exists: false };
    }
    throw new SessionError("unable to inspect the session path", { cause: error });
  }
}

async function ensureSessionDirectories(root: string, filePath: string): Promise<void> {
  const pionPath = join(root, ".pion");
  const sessionsPath = join(pionPath, "sessions");
  await ensureDirectory(pionPath);
  await ensureDirectory(sessionsPath);
  const targetState = await inspectSessionPath(root, filePath);
  if (targetState.exists) {
    await bestEffortChmod(filePath, SESSION_FILE_MODE);
  }
}

async function ensureDirectory(path: string): Promise<void> {
  const current = await lstatOrMissing(path);
  if (!current.exists) {
    try {
      await mkdir(path, { mode: SESSION_DIRECTORY_MODE });
    } catch (error: unknown) {
      if (!isNodeErrorCode(error, "EEXIST")) {
        throw new SessionError("unable to create the session directory", { cause: error });
      }
    }
  }
  const final = await lstatOrMissing(path);
  if (!final.exists || final.isSymbolicLink() || !final.isDirectory()) {
    throw new SessionError("session directory must be a regular directory");
  }
  await bestEffortChmod(path, SESSION_DIRECTORY_MODE);
}

async function appendPayload(filePath: string, payload: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let operationFailed = false;
  try {
    handle = await open(
      filePath,
      constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | NOFOLLOW_FLAG,
      SESSION_FILE_MODE,
    );
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new SessionError("session file must be a regular file");
    }
    let appendValue = payload;
    if (stats.size > 0) {
      const lastByte = Buffer.alloc(1);
      const readResult = await handle.read(lastByte, 0, 1, stats.size - 1);
      if (readResult.bytesRead !== 1) {
        throw new SessionError("unable to inspect the session file terminator");
      }
      if (lastByte[0] !== 0x0a) {
        appendValue = `\n${payload}`;
      }
    }
    await handle.writeFile(appendValue, { encoding: "utf8" });
    try {
      await handle.chmod(SESSION_FILE_MODE);
    } catch {
      // Permission tightening is best effort on platforms/filesystems that
      // do not expose chmod through the current user.
    }
  } catch (error: unknown) {
    operationFailed = true;
    if (error instanceof SessionError) {
      throw error;
    }
    throw new SessionError("unable to append the session file", { cause: error });
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (error: unknown) {
        if (!operationFailed) {
          throw new SessionError("unable to close the session file after append", { cause: error });
        }
        // Preserve the primary append error when close also fails.
      }
    }
  }
}

async function readSessionFile(filePath: string): Promise<AgentMessage[]> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  let operationFailed = false;
  try {
    handle = await open(filePath, constants.O_RDONLY | NOFOLLOW_FLAG);
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new SessionError("session file must be a regular file");
    }

    const stream = handle.createReadStream({ autoClose: false });
    return await parseJsonlStream(stream);
  } catch (error: unknown) {
    operationFailed = true;
    if (error instanceof SessionError) {
      throw error;
    }
    throw new SessionError("unable to read the session file", { cause: error });
  } finally {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch (error: unknown) {
        if (!operationFailed) {
          throw new SessionError("unable to close the session file after load", { cause: error });
        }
        // Preserve the read/parse error when close also fails.
      }
    }
  }
}

async function tightenExistingSessionPermissions(root: string, filePath: string): Promise<void> {
  await bestEffortChmod(join(root, ".pion"), SESSION_DIRECTORY_MODE);
  await bestEffortChmod(join(root, ".pion", "sessions"), SESSION_DIRECTORY_MODE);
  await bestEffortChmod(filePath, SESSION_FILE_MODE);
}

async function parseJsonlStream(stream: AsyncIterable<Buffer>): Promise<AgentMessage[]> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const messages: AgentMessage[] = [];
  let pending = "";
  let lineNumber = 0;

  try {
    for await (const chunk of stream) {
      pending += decoder.decode(chunk, { stream: true });
      let newlineIndex = pending.indexOf("\n");
      while (newlineIndex !== -1) {
        let line = pending.slice(0, newlineIndex);
        pending = pending.slice(newlineIndex + 1);
        if (line.endsWith("\r")) {
          line = line.slice(0, -1);
        }
        lineNumber += 1;
        messages.push(parseSessionRecordLine(line, lineNumber).message);
        newlineIndex = pending.indexOf("\n");
      }
      if (Buffer.byteLength(pending, "utf8") > MAX_SESSION_RECORD_BYTES) {
        throw new SessionError(`session line ${lineNumber + 1} exceeds ${MAX_SESSION_RECORD_BYTES} UTF-8 bytes`);
      }
    }
    pending += decoder.decode();
  } catch (error: unknown) {
    if (error instanceof SessionError) {
      throw error;
    }
    throw new SessionError("session file contains invalid UTF-8", { cause: error });
  }

  if (pending.length > 0) {
    lineNumber += 1;
    messages.push(parseSessionRecordLine(pending, lineNumber).message);
  }
  return messages;
}

async function bestEffortChmod(path: string, mode: number): Promise<void> {
  try {
    await chmod(path, mode);
  } catch {
    // Security tightening is requested but explicitly best effort.
  }
}

function cloneMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  return JSON.parse(JSON.stringify(messages)) as AgentMessage[];
}

function asSessionError(error: unknown, fallback: string): SessionError {
  if (error instanceof SessionError) {
    return error;
  }
  return new SessionError(fallback, { cause: error });
}

function isWithin(root: string, target: string): boolean {
  const relation = relative(root, target);
  return relation.length === 0
    || (relation !== ".."
      && !relation.startsWith(`..${sep}`)
      && !isAbsolute(relation));
}

function isNodeErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { code?: unknown }).code === code;
}

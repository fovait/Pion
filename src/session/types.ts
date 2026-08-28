import type { AgentMessage } from "../agent/messages.ts";
import type { SecretRedactor } from "../security/redaction.ts";

/** The only record version understood by the first session implementation. */
export const SESSION_RECORD_VERSION = 1 as const;
export const SESSION_RECORD_TYPE = "message" as const;

/** A session identifier is also the filename stem under `.pion/sessions/`. */
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u;

/** Maximum UTF-8 size of one serialized JSONL record, excluding its newline. */
export const MAX_SESSION_RECORD_BYTES = 2 * 1024 * 1024;

/** The versioned envelope written once per finalized internal message. */
export interface SessionRecord {
  readonly version: typeof SESSION_RECORD_VERSION;
  readonly type: typeof SESSION_RECORD_TYPE;
  readonly message: AgentMessage;
}

export type SessionErrorCode = "session_error";

/** All malformed, unsafe, or unavailable session operations use this error. */
export class SessionError extends Error {
  readonly code: SessionErrorCode = "session_error";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "SessionError";
  }
}

/** Options shared by the JSONL session store factory. */
export interface SessionStoreOptions {
  /** Defaults to the process working directory. */
  readonly cwd?: string;
  /** Defaults to a fresh random UUID. */
  readonly sessionId?: string;
  /** Required so the application can share one known-secret policy. */
  readonly secretRedactor: SecretRedactor;
}

/** The small interface the future Coordinator will own. */
export interface SessionStore {
  readonly sessionId: string;
  readonly filePath: string;
  load(): Promise<readonly AgentMessage[]>;
  appendBatch(messages: readonly AgentMessage[]): Promise<void>;
}

/** Descriptive alias for callers that want to name the concrete implementation. */
export type JsonlSessionStore = SessionStore;

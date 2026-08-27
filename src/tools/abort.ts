/**
 * Small, shared cancellation primitives for tool operations.
 *
 * A tool can be stopped by its caller or by its own deadline.  Both causes
 * use one AbortSignal so the lower-level fs/network APIs can consume it, but
 * the cause is retained on the abort error for the tool boundary to report
 * accurately.  The returned scope owns the listener and timer and must be
 * cleaned up by the caller.
 */

export type ToolAbortCause = "caller" | "deadline";
export const MAX_TOOL_DEADLINE_MS = 2_147_483_647;

export class ToolAbortError extends Error {
  readonly code: "aborted" | "timeout";
  readonly cause: ToolAbortCause;

  constructor(cause: ToolAbortCause, message?: string) {
    super(message ?? (cause === "deadline"
      ? "tool operation deadline exceeded"
      : "tool operation aborted by caller"));
    this.name = "ToolAbortError";
    this.cause = cause;
    this.code = cause === "deadline" ? "timeout" : "aborted";
  }
}

export interface ToolAbortOptions {
  /** The caller-owned cancellation signal, if any. */
  readonly signal?: AbortSignal;
  /** A non-negative millisecond deadline relative to this helper's creation. */
  readonly deadlineMs?: number;
}

export interface ToolAbortScope {
  readonly controller: AbortController;
  readonly callerSignal?: AbortSignal;
  readonly deadlineMs?: number;
  /** Signal to pass to fs, fetch, child-process and other cooperative APIs. */
  readonly signal: AbortSignal;
  /** The first cancellation cause, or undefined while the scope is active. */
  readonly getCause: () => ToolAbortCause | undefined;
  /** True only when the helper's own deadline won the race. */
  readonly isDeadlineExceeded: () => boolean;
  /** Remove the caller listener and cancel the deadline timer. Safe to repeat. */
  readonly cleanup: () => void;
}

/**
 * Combine a caller signal and a relative deadline into one signal.
 *
 * Caller cancellation wins ties because the listener is installed before the
 * timer.  A pre-aborted caller is observed synchronously and never schedules
 * a deadline timer.  cleanup() is intentionally explicit so helpers that do
 * not use a higher-level operation wrapper can still guarantee resource cleanup.
 */
export function createToolAbortScope(options: ToolAbortOptions = {}): ToolAbortScope {
  const deadlineMs = normalizeDeadlineMs(options.deadlineMs);
  const controller = new AbortController();
  let cause: ToolAbortCause | undefined;
  let cleaned = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const abort = (nextCause: ToolAbortCause): void => {
    if (cause !== undefined || controller.signal.aborted) {
      return;
    }
    cause = nextCause;
    controller.abort(new ToolAbortError(nextCause));
  };

  const onCallerAbort = (): void => abort("caller");
  const callerSignal = options.signal;
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      abort("caller");
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  if (!controller.signal.aborted && deadlineMs !== undefined) {
    if (deadlineMs === 0) {
      abort("deadline");
    } else {
      timer = setTimeout(() => abort("deadline"), deadlineMs);
    }
    // A pending tool operation owns its lifetime; this helper should not keep
    // an otherwise idle Node process alive after its caller has returned.
    timer?.unref?.();
  }

  const cleanup = (): void => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    if (callerSignal !== undefined) {
      callerSignal.removeEventListener("abort", onCallerAbort);
    }
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return {
    controller,
    callerSignal,
    deadlineMs,
    signal: controller.signal,
    getCause: () => cause,
    isDeadlineExceeded: () => cause === "deadline",
    cleanup,
  };
}

/** Throw the structured reason carried by a helper-created or caller signal. */
export function throwIfToolAborted(signal: AbortSignal): void {
  if (!signal.aborted) {
    return;
  }
  const reason = signal.reason;
  if (reason instanceof Error) {
    throw reason;
  }
  throw new ToolAbortError("caller");
}

/** Recover the semantic cause without depending on a provider-specific error. */
export function getToolAbortCause(signal: AbortSignal): ToolAbortCause | undefined {
  if (!signal.aborted) {
    return undefined;
  }
  return signal.reason instanceof ToolAbortError
    ? signal.reason.cause
    : "caller";
}

function normalizeDeadlineMs(value: number | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_TOOL_DEADLINE_MS) {
    throw new RangeError(
      `deadlineMs must be a non-negative safe integer <= ${MAX_TOOL_DEADLINE_MS}`,
    );
  }
  return value;
}

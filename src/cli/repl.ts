import { createInterface, type Interface } from "node:readline";

/** The text streams owned by a LineReader. */
export interface LineReaderOptions {
  readonly input?: NodeJS.ReadableStream;
  readonly output?: NodeJS.WritableStream;
  /** Defaults to Node's normal TTY detection when omitted. */
  readonly terminal?: boolean;
  /** Notified for terminal Ctrl+C; lifecycle/state decisions stay in the CLI. */
  readonly onSigint?: () => void;
}

/** A single owner for user input shared by the REPL and tool confirmations. */
export interface LineReader {
  /** Return null on EOF. An aborted pending read rejects with AbortError. */
  question(prompt: string, signal?: AbortSignal): Promise<string | null>;
  /** Close the underlying readline interface. Safe to call more than once. */
  close(): void;
}

/** An abort is intentionally distinguishable from EOF and an empty answer. */
export class LineReaderAbortError extends Error {
  readonly code = "ABORT_ERR" as const;

  constructor(message = "line reader question was aborted") {
    super(message);
    this.name = "AbortError";
  }
}

export function isLineReaderAbortError(error: unknown): boolean {
  return error instanceof LineReaderAbortError
    || (error instanceof Error && error.name === "AbortError");
}

class LineReaderClosedError extends Error {
  constructor() {
    super("line reader is closed");
    this.name = "LineReaderClosedError";
  }
}

interface PendingQuestion {
  readonly resolve: (answer: string | null) => void;
  readonly reject: (error: unknown) => void;
  readonly signal?: AbortSignal;
  readonly onAbort: () => void;
}

/**
 * Create the one readline owner used by a CLI invocation.
 *
 * The implementation uses the callback/event interface instead of
 * `readline/promises.question({ signal })`: Node closes that interface when
 * the signal aborts, which would make a REPL unable to continue after an
 * active-run Ctrl+C. A cancelled question therefore only rejects its own
 * promise and leaves the owner reusable.
 */
export function createLineReader(options: LineReaderOptions = {}): LineReader {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const readline = createInterface({
    input,
    output,
    ...(options.terminal === undefined ? {} : { terminal: options.terminal }),
    crlfDelay: Infinity,
    historySize: 0,
  });
  return new OwnedLineReader(readline, options.onSigint);
}

class OwnedLineReader implements LineReader {
  private pending: PendingQuestion | undefined;
  private closed = false;
  private readonly readline: Interface;
  private readonly onSigint: (() => void) | undefined;

  constructor(readline: Interface, onSigint: (() => void) | undefined) {
    this.readline = readline;
    this.onSigint = onSigint;
    readline.on("line", this.onLine);
    readline.on("close", this.onClose);
    readline.on("error", this.onError);
    // Keep readline from closing itself on a terminal Ctrl+C. The process
    // level signal owner lives in the CLI entry point and aborts the active
    // run or closes this reader while idle.
    readline.on("SIGINT", this.onReadlineSigint);
  }

  question(prompt: string, signal?: AbortSignal): Promise<string | null> {
    if (typeof prompt !== "string") {
      return Promise.reject(new TypeError("line reader prompt must be a string"));
    }
    if (signal?.aborted === true) {
      return Promise.reject(new LineReaderAbortError());
    }
    if (this.pending !== undefined) {
      return Promise.reject(new Error("line reader already has a pending question"));
    }
    if (this.closed) {
      return Promise.resolve(null);
    }

    return new Promise<string | null>((resolve, reject) => {
      const onAbort = (): void => {
        const pending = this.pending;
        if (pending === undefined || pending.onAbort !== onAbort) {
          return;
        }
        this.pending = undefined;
        signal?.removeEventListener("abort", onAbort);
        reject(new LineReaderAbortError());
      };
      this.pending = { resolve, reject, signal, onAbort };
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        this.readline.setPrompt(prompt);
        this.readline.prompt();
      } catch (error: unknown) {
        this.settleReject(error);
      }
    });
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.settleResolve(null);
    this.readline.close();
  }

  private readonly onLine = (answer: string): void => {
    this.settleResolve(answer);
  };

  private readonly onClose = (): void => {
    this.closed = true;
    this.settleResolve(null);
  };

  private readonly onError = (error: Error): void => {
    this.closed = true;
    this.settleReject(error);
  };

  private readonly onReadlineSigint = (): void => {
    // The callback is deliberately state-free here. The CLI decides whether
    // Ctrl+C closes an idle reader or aborts an active run. A callback error
    // must not escape through readline's EventEmitter dispatch.
    try {
      this.onSigint?.();
    } catch {
      // Signal handling is best-effort; the next CLI boundary remains the
      // owner of lifecycle and error policy.
    }
  };

  private settleResolve(answer: string | null): void {
    const pending = this.pending;
    if (pending === undefined) {
      return;
    }
    this.pending = undefined;
    pending.signal?.removeEventListener("abort", pending.onAbort);
    pending.resolve(answer);
  }

  private settleReject(error: unknown): void {
    const pending = this.pending;
    if (pending === undefined) {
      return;
    }
    this.pending = undefined;
    pending.signal?.removeEventListener("abort", pending.onAbort);
    pending.reject(error);
  }
}

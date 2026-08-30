import type { AssistantMessage } from "../agent/messages.ts";
import type { ApplicationRunEvent } from "../application/events.ts";
import type { SecretRedactor } from "../security/redaction.ts";
import { REDACTED_SECRET } from "../security/redaction.ts";

/** A minimal synchronous text sink, convenient for controlled CLI tests. */
export interface TextOutput {
  write(chunk: string): unknown;
}

export interface ApplicationOutputOptions {
  readonly stdout?: TextOutput;
  readonly stderr?: TextOutput;
  /** Required so UI output follows the same known-secret policy as the run. */
  readonly secretRedactor: SecretRedactor;
}

export interface ApplicationOutput {
  /** Render one non-terminal or terminal application event. */
  render(event: ApplicationRunEvent): void;
  /** Write the minimal help text to stdout. */
  renderHelp(): void;
  /** Flush the current run's complete assistant text and its stdout boundary. */
  finishRun(): void;
}

export const CLI_HELP_TEXT = [
  "Usage: pion [options] [prompt...]",
  "",
  "Start without a prompt to enter the interactive REPL.",
  "",
  "Options:",
  "  --continue          Continue the most recently modified session.",
  "  --session <id>      Use or create the specified session.",
  "  --no-session        Run without reading or writing a session.",
  "  --help              Show this help text.",
  "  --                  End option parsing; remaining tokens are prompt text.",
  "",
  "Safety:",
  "  read/list/grep run automatically within the workspace policy.",
  "  write/edit/command/web actions require an explicit y/N confirmation.",
  "  Pion is a trusted local tool, not an OS sandbox.",
  "",
].join("\n");

/** Create the event renderer shared by one-shot and all REPL runs. */
export function createApplicationOutput(
  options: ApplicationOutputOptions,
): ApplicationOutput {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  if (typeof options.secretRedactor !== "function") {
    throw new TypeError("application output requires an explicit secretRedactor");
  }
  return new EventOutput(stdout, stderr, options.secretRedactor);
}

/** Alias whose name emphasizes the application event boundary. */
export const createApplicationRunEventRenderer = createApplicationOutput;

class EventOutput implements ApplicationOutput {
  private activeRunId: string | undefined;
  private readonly finalizedTurns = new Set<number>();
  private readonly assistantTextParts: string[] = [];
  private stdoutLineOpen = false;
  private readonly stdout: TextOutput;
  private readonly stderr: TextOutput;
  private readonly secretRedactor: SecretRedactor;

  constructor(
    stdout: TextOutput,
    stderr: TextOutput,
    secretRedactor: SecretRedactor,
  ) {
    this.stdout = stdout;
    this.stderr = stderr;
    this.secretRedactor = secretRedactor;
  }

  render(event: ApplicationRunEvent): void {
    this.ensureRun(event.runId);

    switch (event.type) {
      case "run_started":
        this.writeStderr(`[run ${event.runId}] started`);
        return;
      case "assistant_delta":
        // Keep streaming deltas as an in-memory observation only. All
        // finalized parts stay buffered until the application run reaches a
        // terminal event (or finishRun()); the complete run text is this
        // implementation's redaction and stdout boundary.
        return;
      case "assistant_message_finalized":
        this.renderFinalizedAssistant(event.turn, event.message);
        return;
      case "tool_call_requested":
        this.writeStderr(`[tool ${event.name}] requested`);
        return;
      case "tool_confirmation_required":
        this.writeStderr(
          `[tool ${event.name}] confirmation required: ${event.target}`,
        );
        return;
      case "tool_started":
        this.writeStderr(`[tool ${event.name}] started`);
        return;
      case "tool_finished":
        this.writeStderr(`[tool ${event.name}] finished (${event.result.status})`);
        return;
      case "tool_denied":
        this.writeStderr(`[tool ${event.name}] denied`);
        return;
      case "run_completed":
        this.finishRun();
        this.writeStderr(`[run ${event.runId}] completed`);
        return;
      case "run_failed":
        this.finishRun();
        this.writeStderr(`[run ${event.runId}] failed: ${formatDiagnostic(event.error)}`);
        return;
      case "run_aborted":
        this.finishRun();
        this.writeStderr(
          event.reason === undefined
            ? `[run ${event.runId}] aborted`
            : `[run ${event.runId}] aborted: ${event.reason}`,
        );
        return;
    }
  }

  renderHelp(): void {
    this.finishRun();
    this.writeStdout(CLI_HELP_TEXT);
  }

  finishRun(): void {
    if (this.assistantTextParts.length > 0) {
      const assistantText = this.assistantTextParts.join("");
      this.assistantTextParts.length = 0;
      this.writeRedactedStdout(this.redact(assistantText));
    }
    if (!this.stdoutLineOpen) {
      return;
    }
    this.stdout.write("\n");
    this.stdoutLineOpen = false;
  }

  private ensureRun(runId: string): void {
    if (this.activeRunId === runId) {
      return;
    }
    this.finishRun();
    this.activeRunId = runId;
    this.finalizedTurns.clear();
  }

  private renderFinalizedAssistant(turn: number, message: AssistantMessage): void {
    if (this.finalizedTurns.has(turn)) {
      return;
    }
    this.finalizedTurns.add(turn);
    if (message.content.length > 0) {
      this.assistantTextParts.push(message.content);
    }
  }

  private writeStdout(text: string): void {
    this.writeRedactedStdout(this.redact(text));
  }

  private writeRedactedStdout(redacted: string): void {
    if (redacted.length === 0) {
      return;
    }
    this.stdout.write(redacted);
    this.stdoutLineOpen = !redacted.endsWith("\n");
  }

  private writeStderr(text: string): void {
    this.stderr.write(`${this.redact(text)}\n`);
  }

  private redact(text: string): string {
    try {
      const redacted = this.secretRedactor(text);
      return typeof redacted === "string" ? redacted : REDACTED_SECRET;
    } catch {
      return REDACTED_SECRET;
    }
  }
}

function formatDiagnostic(
  diagnostic: Extract<ApplicationRunEvent, { type: "run_failed" }>["error"],
): string {
  const cause = "causeCode" in diagnostic && diagnostic.causeCode !== undefined
    ? `, cause=${diagnostic.causeCode}`
    : "";
  return `${diagnostic.code}: ${diagnostic.message}${cause}`;
}

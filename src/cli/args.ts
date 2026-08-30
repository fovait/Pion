import { SESSION_ID_PATTERN } from "../session/types.ts";

/** The session source selected for a CLI run. */
export type CliSessionSelection =
  | { readonly kind: "new" }
  | { readonly kind: "continue" }
  | { readonly kind: "explicit"; readonly sessionId: string }
  | { readonly kind: "none" };

/** Parsed CLI input.  Help is deliberately a separate terminal mode. */
export type ParsedCliArgs =
  | { readonly mode: "help" }
  | {
    readonly mode: "repl" | "one-shot";
    readonly session: CliSessionSelection;
    readonly prompt?: string;
  };

/** A user-facing, non-process-exiting argument error. */
export class CliArgumentError extends Error {
  readonly code = "cli_arguments" as const;

  constructor(message: string) {
    super(message);
    this.name = "CliArgumentError";
  }
}

/**
 * Parse Pion's intentionally small command-line grammar.
 *
 * Options may be interspersed with prompt tokens.  `--` ends option parsing,
 * so a prompt can contain otherwise option-looking tokens.  This function
 * performs no I/O and never reads process state beyond its argument value.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  if (!Array.isArray(argv)) {
    throw new CliArgumentError("arguments must be an array");
  }
  for (const argument of argv) {
    if (typeof argument !== "string") {
      throw new CliArgumentError("arguments must contain only strings");
    }
  }

  if (argv.length === 1 && argv[0] === "--help") {
    return { mode: "help" };
  }

  let noSession = false;
  let continueSession = false;
  let explicitSessionId: string | undefined;
  let optionParsing = true;
  const promptTokens: string[] = [];

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (!optionParsing) {
      promptTokens.push(argument);
      continue;
    }

    if (argument === "--") {
      optionParsing = false;
      continue;
    }
    if (argument === "--help") {
      throw new CliArgumentError("--help must be used by itself");
    }
    if (argument === "--no-session") {
      if (noSession) {
        throw new CliArgumentError("--no-session may be used only once");
      }
      if (continueSession) {
        throw new CliArgumentError("--no-session conflicts with --continue");
      }
      if (explicitSessionId !== undefined) {
        throw new CliArgumentError("--no-session conflicts with --session");
      }
      noSession = true;
      continue;
    }
    if (argument === "--continue") {
      if (continueSession) {
        throw new CliArgumentError("--continue may be used only once");
      }
      if (explicitSessionId !== undefined) {
        throw new CliArgumentError("--continue conflicts with --session");
      }
      if (noSession) {
        throw new CliArgumentError("--continue conflicts with --no-session");
      }
      continueSession = true;
      continue;
    }
    if (argument === "--session") {
      if (explicitSessionId !== undefined) {
        throw new CliArgumentError("--session may be used only once");
      }
      if (continueSession) {
        throw new CliArgumentError("--session conflicts with --continue");
      }
      if (noSession) {
        throw new CliArgumentError("--session conflicts with --no-session");
      }

      const value = argv[index + 1];
      if (value === undefined || value === "--" || value.startsWith("--")) {
        throw new CliArgumentError("--session requires a session id");
      }
      if (!SESSION_ID_PATTERN.test(value)) {
        throw new CliArgumentError("session id must match the safe filename pattern");
      }
      explicitSessionId = value;
      index += 1;
      continue;
    }
    if (argument.startsWith("-")) {
      throw new CliArgumentError(`unknown option: ${argument}`);
    }

    promptTokens.push(argument);
  }

  const prompt = promptTokens.join(" ").trim();
  const session: CliSessionSelection = noSession
    ? { kind: "none" }
    : continueSession
      ? { kind: "continue" }
      : explicitSessionId === undefined
        ? { kind: "new" }
        : { kind: "explicit", sessionId: explicitSessionId };

  if (prompt.length === 0) {
    return { mode: "repl", session };
  }
  return { mode: "one-shot", session, prompt };
}

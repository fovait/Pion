import assert from "node:assert/strict";
import test from "node:test";
import { CliArgumentError, parseCliArgs } from "../../src/cli/args.ts";

function errorMessage(argv: readonly string[]): string {
  assert.throws(
    () => parseCliArgs(argv),
    (error: unknown) => error instanceof CliArgumentError,
  );
  try {
    parseCliArgs(argv);
  } catch (error: unknown) {
    return (error as Error).message;
  }
  throw new Error("expected parser error");
}

test("parses help, one-shot prompts, and a prompt-less REPL", () => {
  assert.deepEqual(parseCliArgs(["--help"]), { mode: "help" });
  assert.deepEqual(parseCliArgs([]), { mode: "repl", session: { kind: "new" } });
  assert.deepEqual(parseCliArgs(["inspect", "this"]), {
    mode: "one-shot",
    session: { kind: "new" },
    prompt: "inspect this",
  });
  assert.deepEqual(parseCliArgs(["--no-session", "inspect"]), {
    mode: "one-shot",
    session: { kind: "none" },
    prompt: "inspect",
  });
});

test("supports -- to preserve option-looking prompt tokens", () => {
  assert.deepEqual(parseCliArgs(["--", "--help", "-x"]), {
    mode: "one-shot",
    session: { kind: "new" },
    prompt: "--help -x",
  });
  assert.deepEqual(parseCliArgs(["--session", "named", "--", "--continue"]), {
    mode: "one-shot",
    session: { kind: "explicit", sessionId: "named" },
    prompt: "--continue",
  });
});

test("rejects unknown, duplicate, and malformed options", () => {
  assert.match(errorMessage(["--wat"]), /unknown option/u);
  assert.match(errorMessage(["--help", "prompt"]), /by itself/u);
  assert.match(errorMessage(["--continue", "--continue"]), /only once/u);
  assert.match(errorMessage(["--no-session", "--no-session"]), /only once/u);
  assert.match(errorMessage(["--session", "a", "--session", "b"]), /only once/u);
  assert.match(errorMessage(["--session"]), /requires a session id/u);
  assert.match(errorMessage(["--session", "--"]), /requires a session id/u);
  assert.match(errorMessage(["--session", "bad/id"]), /safe filename/u);
});

test("rejects all session-selection conflicts in either order", () => {
  for (const argv of [
    ["--continue", "--no-session"],
    ["--no-session", "--continue"],
    ["--continue", "--session", "one"],
    ["--session", "one", "--continue"],
    ["--no-session", "--session", "one"],
    ["--session", "one", "--no-session"],
  ]) {
    assert.match(errorMessage(argv), /conflicts with/u, argv.join(" "));
  }
});

test("validates untyped argv defensively", () => {
  assert.match(errorMessage([42] as never), /only strings/u);
  assert.match(errorMessage({ length: 0 } as never), /must be an array/u);
});

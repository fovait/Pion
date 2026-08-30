import assert from "node:assert/strict";
import test from "node:test";
import { createApplicationOutput, CLI_HELP_TEXT, type TextOutput } from "../../src/cli/output.ts";
import { createSecretRedactor, REDACTED_SECRET } from "../../src/security/redaction.ts";
import type { ApplicationRunEvent } from "../../src/application/events.ts";

class Sink implements TextOutput {
  value = "";
  write(chunk: string): void { this.value += chunk; }
}

function event(event: ApplicationRunEvent): ApplicationRunEvent { return event; }
function valueOf(sink: Sink): string { return sink.value; }

test("keeps deltas and finalized content off stdout until terminal output", () => {
  const stdout = new Sink();
  const stderr = new Sink();
  const output = createApplicationOutput({ stdout, stderr, secretRedactor: (text) => text });
  output.render(event({ type: "run_started", runId: "r" }));
  output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "hel" }));
  output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "lo" }));
  assert.equal(stdout.value, "");
  output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "hello" } }));
  output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "hello" } }));
  assert.equal(stdout.value, "");
  output.render(event({ type: "run_completed", runId: "r", turns: 1 }));
  assert.equal(stdout.value, "hello\n");
  assert.match(stderr.value, /started/u);
  assert.match(stderr.value, /completed/u);
});

test("redacts a known secret split across deltas only when finishRun flushes finalized content", () => {
  const stdout = new Sink();
  const output = createApplicationOutput({
    stdout,
    stderr: new Sink(),
    secretRedactor: createSecretRedactor("KNOWN_SECRET"),
  });
  output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "KNOWN_" }));
  output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "SEC" }));
  output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "RET" }));
  assert.equal(stdout.value, "");
  output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "before KNOWN_SECRET after" } }));
  assert.equal(stdout.value, "");
  output.finishRun();
  assert.equal(stdout.value.includes("KNOWN_SECRET"), false);
  assert.equal(stdout.value, `before ${REDACTED_SECRET} after\n`);
});

test("terminal handles finalized and unfinalized abort or failure without leaking secrets", () => {
  const terminals = [
    { type: "run_aborted", runId: "r", turns: 1, reason: "KNOWN_SECRET" },
    { type: "run_failed", runId: "r", turns: 1, error: { code: "llm_error" as const, message: "KNOWN_SECRET" } },
  ] as const;
  for (const finalized of [false, true]) {
    for (const terminal of terminals) {
      const stdout = new Sink();
      const stderr = new Sink();
      const output = createApplicationOutput({
        stdout,
        stderr,
        secretRedactor: createSecretRedactor("KNOWN_SECRET"),
      });
      output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "partial KNOWN_" }));
      output.render(event({ type: "assistant_delta", runId: "r", turn: 1, text: "SECRET" }));
      if (finalized) {
        output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "KNOWN_SECRET" } }));
      }
      output.render(event(terminal));
      assert.equal(stdout.value, finalized ? `${REDACTED_SECRET}\n` : "");
      assert.equal(stdout.value.includes("KNOWN_SECRET"), false);
      assert.equal(stderr.value.includes("KNOWN_SECRET"), false);
    }
  }
});

test("redacts a known secret split across two or three finalized turns and ignores duplicates", () => {
  for (const parts of [["KNOWN_", "SECRET"], ["KNOWN_", "SEC", "RET"]]) {
    const stdout = new Sink();
    const stderr = new Sink();
    const output = createApplicationOutput({
      stdout,
      stderr,
      secretRedactor: createSecretRedactor("KNOWN_SECRET"),
    });
    for (const [index, content] of parts.entries()) {
      output.render(event({
        type: "assistant_message_finalized",
        runId: "r",
        turn: index + 1,
        message: { role: "assistant", content },
      }));
    }
    output.render(event({
      type: "assistant_message_finalized",
      runId: "r",
      turn: 1,
      message: { role: "assistant", content: "duplicate" },
    }));
    assert.equal(valueOf(stdout), "");
    output.render(event({ type: "run_completed", runId: "r", turns: parts.length }));
    assert.equal(valueOf(stdout), `${REDACTED_SECRET}\n`);
    assert.equal(valueOf(stdout).includes("KNOWN_SECRET"), false);
    assert.equal(stderr.value.includes("KNOWN_SECRET"), false);
  }
});

test("buffers ordinary multi-turn text, then isolates each run after a safe flush", () => {
  const stdout = new Sink();
  const output = createApplicationOutput({ stdout, stderr: new Sink(), secretRedactor: (text) => text });
  output.render(event({ type: "assistant_delta", runId: "first", turn: 1, text: "hidden" }));
  output.render(event({ type: "assistant_message_finalized", runId: "first", turn: 1, message: { role: "assistant", content: "first" } }));
  output.render(event({ type: "assistant_message_finalized", runId: "first", turn: 1, message: { role: "assistant", content: "duplicate" } }));
  output.render(event({ type: "assistant_message_finalized", runId: "first", turn: 2, message: { role: "assistant", content: " second" } }));
  assert.equal(stdout.value, "");
  output.render(event({ type: "run_completed", runId: "first", turns: 2 }));
  output.render(event({ type: "assistant_message_finalized", runId: "second", turn: 1, message: { role: "assistant", content: "next" } }));
  assert.equal(stdout.value, "first second\n");
  output.render(event({ type: "run_completed", runId: "second", turns: 1 }));
  assert.equal(stdout.value, "first second\nnext\n");
});

test("a new run flushes the prior buffered text through redaction before changing state", () => {
  const stdout = new Sink();
  const output = createApplicationOutput({
    stdout,
    stderr: new Sink(),
    secretRedactor: createSecretRedactor("KNOWN_SECRET"),
  });
  output.render(event({ type: "assistant_message_finalized", runId: "first", turn: 1, message: { role: "assistant", content: "KNOWN_SECRET" } }));
  output.render(event({ type: "run_started", runId: "second" }));
  assert.equal(stdout.value, `${REDACTED_SECRET}\n`);
  output.render(event({ type: "assistant_message_finalized", runId: "second", turn: 1, message: { role: "assistant", content: "safe" } }));
  output.finishRun();
  assert.equal(stdout.value, `${REDACTED_SECRET}\nsafe\n`);
});

test("uses final content as fallback, ends a run line, and keeps tool contents off stdout", () => {
  const stdout = new Sink();
  const stderr = new Sink();
  const output = createApplicationOutput({ stdout, stderr, secretRedactor: (text) => text });
  output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "final" } }));
  output.render(event({ type: "tool_finished", runId: "r", turn: 1, toolCallId: "c", name: "read_file", result: { toolCallId: "c", name: "read_file", status: "success", isError: false, content: "TOP_SECRET_CONTENT", truncated: false } }));
  output.finishRun();
  assert.equal(stdout.value, "final\n");
  assert.equal(stdout.value.includes("TOP_SECRET_CONTENT"), false);
  assert.match(stderr.value, /finished \(success\)/u);
  assert.equal(stderr.value.includes("TOP_SECRET_CONTENT"), false);
});

test("redacts known secrets in user-visible event fields and renders help on stdout", () => {
  const stdout = new Sink();
  const stderr = new Sink();
  const output = createApplicationOutput({
    stdout,
    stderr,
    secretRedactor: createSecretRedactor("KNOWN_SECRET"),
  });
  output.render(event({ type: "assistant_message_finalized", runId: "r", turn: 1, message: { role: "assistant", content: "KNOWN_SECRET" } }));
  output.render(event({ type: "tool_confirmation_required", runId: "r", turn: 1, toolCallId: "c", name: "write_file", target: "KNOWN_SECRET.txt" }));
  output.renderHelp();
  assert.equal(stdout.value.includes("KNOWN_SECRET"), false);
  assert.equal(stdout.value, `${REDACTED_SECRET}\n${CLI_HELP_TEXT}`);
  assert.equal(stderr.value.includes("KNOWN_SECRET"), false);
  assert.match(stderr.value, new RegExp(REDACTED_SECRET.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")));
  assert.equal(stdout.value.endsWith(CLI_HELP_TEXT), true);
});

test("help states the tool confirmation boundary and the lack of an OS sandbox", () => {
  const stdout = new Sink();
  const output = createApplicationOutput({
    stdout,
    stderr: new Sink(),
    secretRedactor: (text) => text,
  });
  output.renderHelp();

  assert.match(CLI_HELP_TEXT, /read\/list\/grep run automatically/iu);
  assert.match(CLI_HELP_TEXT, /write\/edit\/command\/web actions require an explicit y\/N confirmation/iu);
  assert.match(CLI_HELP_TEXT, /not an OS sandbox/iu);
  assert.match(stdout.value, /read\/list\/grep run automatically/iu);
  assert.match(stdout.value, /write\/edit\/command\/web actions require an explicit y\/N confirmation/iu);
  assert.match(stdout.value, /not an OS sandbox/iu);
});

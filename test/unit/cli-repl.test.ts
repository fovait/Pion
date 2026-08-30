import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import {
  createLineReader,
  isLineReaderAbortError,
} from "../../src/cli/repl.ts";

test("LineReader serializes questions, reports EOF, and closes idempotently", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = createLineReader({ input, output, terminal: false });
  const first = reader.question("first> ");
  await assert.rejects(() => reader.question("second> "), /pending question/u);
  input.write("answer\n");
  assert.equal(await first, "answer");

  const eof = reader.question("eof> ");
  input.end();
  assert.equal(await eof, null);
  reader.close();
  reader.close();
  assert.equal(await reader.question("after-close> "), null);
});

test("an aborted question rejects only that question and leaves the reader reusable", async () => {
  const input = new PassThrough();
  const reader = createLineReader({ input, output: new PassThrough(), terminal: false });
  const controller = new AbortController();
  const pending = reader.question("confirm> ", controller.signal);
  controller.abort();
  await assert.rejects(pending, isLineReaderAbortError);

  const next = reader.question("again> ");
  input.write("yes\n");
  assert.equal(await next, "yes");
  reader.close();
});

test("an already-aborted signal fails without taking ownership of the reader", async () => {
  const input = new PassThrough();
  const reader = createLineReader({ input, output: new PassThrough(), terminal: false });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(reader.question("never> ", controller.signal), isLineReaderAbortError);
  const next = reader.question("usable> ");
  input.write("still usable\n");
  assert.equal(await next, "still usable");
  reader.close();
});

test("terminal Ctrl+C is forwarded to the state owner", async () => {
  class TtyInput extends PassThrough {
    isTTY = true;
    setRawMode(_enabled: boolean): this { return this; }
  }

  const input = new TtyInput();
  let signals = 0;
  const reader = createLineReader({
    input,
    output: new PassThrough(),
    terminal: true,
    onSigint: () => { signals += 1; },
  });
  const pending = reader.question("pion> ");
  input.write("\u0003");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(signals, 1);
  reader.close();
  assert.equal(await pending, null);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_MAX_SSE_BYTES,
  SseBodySizeLimitError,
  SseParseError,
  parseSse,
} from "../../src/llm/sse.ts";

async function* byteChunks(chunks: readonly Uint8Array[]): AsyncGenerator<Uint8Array> {
  yield* chunks;
}

async function collectEvents(
  chunks: AsyncIterable<Uint8Array>,
  options?: Parameters<typeof parseSse>[1],
): Promise<string[]> {
  const events: string[] = [];
  for await (const event of parseSse(chunks, options)) {
    events.push(event.data);
  }
  return events;
}

function splitBytes(value: string, boundaries: readonly number[]): Uint8Array[] {
  const bytes = new TextEncoder().encode(value);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const boundary of boundaries) {
    chunks.push(bytes.subarray(offset, boundary));
    offset = boundary;
  }
  chunks.push(bytes.subarray(offset));
  return chunks;
}

test("parseSse handles arbitrary UTF-8 chunks, CRLF, comments, and multi-data fields", async () => {
  const source = ": keep-alive\r\ndata: hello\r\ndata: 世界\r\n\r\n: another\n\ndata: [DONE]\n\n";
  const encoded = new TextEncoder().encode(source);
  const chineseStart = encoded.indexOf(0xe4);
  assert.ok(chineseStart > 0, "fixture must contain a three-byte Chinese code point");
  const events = await collectEvents(byteChunks(splitBytes(source, [
    1,
    7,
    chineseStart + 1,
    chineseStart + 2,
    encoded.byteLength - 1,
  ])));

  assert.deepEqual(events, ["hello\n世界", "[DONE]"]);
});

test("parseSse ignores non-data fields and accepts data without a space", async () => {
  const source = "event: ignored\nid: 1\ndata:one\ndata\n\n";
  const events = await collectEvents(byteChunks([new TextEncoder().encode(source)]));

  assert.deepEqual(events, ["one\n"]);
});

test("parseSse rejects an EOF-truncated event", async () => {
  await assert.rejects(
    collectEvents(byteChunks([new TextEncoder().encode("data: incomplete\n")])),
    (error: unknown) => error instanceof SseParseError && /truncated event/.test(error.message),
  );
});

test("parseSse enforces a raw byte limit and closes the upstream iterator", async () => {
  let returned = false;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          return { done: false, value: new Uint8Array(DEFAULT_MAX_SSE_BYTES + 1) };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          returned = true;
          return { done: true, value: undefined };
        },
      };
    },
  };

  await assert.rejects(
    collectEvents(source),
    (error: unknown) => error instanceof SseBodySizeLimitError,
  );
  assert.equal(returned, true);
});

test("parseSse rejects malformed UTF-8 instead of silently replacing it", async () => {
  await assert.rejects(
    collectEvents(byteChunks([new Uint8Array([0xe4, 0xb8])])),
    (error: unknown) => error instanceof SseParseError && /UTF-8/.test(error.message),
  );
});

test("parseSse closes the upstream iterator when a consumer stops early", async () => {
  let returned = false;
  const source: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      let nextCount = 0;
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          nextCount += 1;
          if (nextCount === 1) {
            return { done: false, value: new TextEncoder().encode("data: first\n\n") };
          }
          return { done: false, value: new TextEncoder().encode("data: second\n\n") };
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          returned = true;
          return { done: true, value: undefined };
        },
      };
    },
  };

  for await (const event of parseSse(source)) {
    assert.equal(event.data, "first");
    break;
  }

  assert.equal(returned, true);
});

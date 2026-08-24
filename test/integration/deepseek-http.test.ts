import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import test from "node:test";
import {
  DeepSeekAbortError,
  DeepSeekBodySizeLimitError,
  DeepSeekHttpError,
  DeepSeekPort,
  DeepSeekProtocolError,
  DeepSeekTimeoutError,
  DEFAULT_DEEPSEEK_MODEL,
} from "../../src/llm/deepseek.ts";

type RequestHandler = (request: IncomingMessage, response: ServerResponse) => void;

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function readRequestBody(request: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

async function withServer(
  handler: RequestHandler,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const sockets = new Set<Socket>();
  const server: Server = createServer(handler);
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("test server did not expose a TCP port");
  }

  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    const closePromise = new Promise<void>((resolve, reject) => {
      if (!server.listening) {
        resolve();
        return;
      }
      server.close((error) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (error !== undefined && code !== "ERR_SERVER_NOT_RUNNING") {
          reject(error);
          return;
        }
        resolve();
      });
    });
    server.closeAllConnections();
    server.closeIdleConnections();
    for (const socket of sockets) {
      socket.destroy();
    }
    await closePromise;
  }
}

function sseData(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function requestFor(
  baseUrl: string,
  apiKey: string,
  extra: Partial<ConstructorParameters<typeof DeepSeekPort>[0]> = {},
): DeepSeekPort {
  return new DeepSeekPort({ apiKey, baseUrl, ...extra });
}

test("DeepSeekPort sends the JSON wire request and parses UTF-8, keep-alive, usage, and DONE", async () => {
  const requestSeen = deferred<{ body: string; headers: IncomingMessage["headers"] }>();
  await withServer((request, response) => {
    void readRequestBody(request).then((body) => {
      requestSeen.resolve({ body, headers: request.headers });
      const stream = [
        sseData({ choices: [{ index: 0, delta: { content: "你好" }, finish_reason: null }] }),
        sseData({ choices: [{ index: 0, delta: { content: "，世界" }, finish_reason: "stop" }] }),
        sseData({ choices: [], usage: { prompt_tokens: 2, completion_tokens: 4, total_tokens: 6 } }),
        "data: [DONE]\n\n",
      ].join("");
      const bytes = Buffer.from(stream, "utf8");
      const splitAt = bytes.indexOf(0xe4);
      assert.ok(splitAt > 0, "fixture must contain a multi-byte UTF-8 code point");
      response.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        connection: "keep-alive",
      });
      response.write(bytes.subarray(0, splitAt + 1));
      const timer = setTimeout(() => response.end(bytes.subarray(splitAt + 1)), 5);
      response.once("close", () => clearTimeout(timer));
    }).catch((error: unknown) => {
      requestSeen.reject(error);
      response.destroy(error instanceof Error ? error : undefined);
    });
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    const events = [];
    for await (const event of port.stream({
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    })) {
      events.push(event);
    }

    const request = await requestSeen.promise;
    const wire = JSON.parse(request.body) as {
      model: string;
      messages: unknown;
      stream: boolean;
      stream_options: { include_usage: boolean };
      thinking: { type: string };
    };
    assert.equal(request.headers["content-type"], "application/json");
    assert.equal(request.headers.authorization, "Bearer integration-secret");
    assert.match(request.headers.accept ?? "", /text\/event-stream/);
    assert.equal(wire.model, DEFAULT_DEEPSEEK_MODEL);
    assert.deepEqual(wire.messages, [{ role: "user", content: "hello" }]);
    assert.equal(wire.stream, true);
    assert.deepEqual(wire.stream_options, { include_usage: true });
    assert.deepEqual(wire.thinking, { type: "disabled" });
    assert.deepEqual(events, [
      { type: "text_delta", text: "你好" },
      { type: "text_delta", text: "，世界" },
      { type: "usage", usage: { promptTokens: 2, completionTokens: 4, totalTokens: 6 } },
      { type: "done", finishReason: "stop", toolCalls: [] },
    ]);
  });
});

test("DeepSeekPort parses a real HTTP tool-call fixture and keeps registry fields out of the wire", async () => {
  const requestSeen = deferred<string>();
  await withServer((request, response) => {
    void readRequestBody(request).then((body) => {
      requestSeen.resolve(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        sseData({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read_", arguments: '{"path":' } }] },
            finish_reason: null,
          }],
        }),
        sseData({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { name: "file", arguments: '"README.md"}' } }] },
            finish_reason: "tool_calls",
          }],
        }),
        "data: [DONE]\n\n",
      ].join(""));
    }).catch((error: unknown) => {
      requestSeen.reject(error);
      response.destroy(error instanceof Error ? error : undefined);
    });
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    const tool = Object.assign(
      {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
      { confirmation: "always", maxResultBytes: 64 * 1024 },
    );
    const events = [];
    for await (const event of port.stream({
      messages: [{ role: "user", content: "Read README.md." }],
      tools: [tool],
    })) {
      events.push(event);
    }

    const wireText = await requestSeen.promise;
    const wire = JSON.parse(wireText) as { tools?: unknown[] };
    assert.deepEqual(wire.tools, [{
      type: "function",
      function: {
        name: "read_file",
        description: "Read a file",
        parameters: { type: "object", properties: { path: { type: "string" } } },
      },
    }]);
    assert.equal(wireText.includes("confirmation"), false);
    assert.equal(wireText.includes("maxResultBytes"), false);
    assert.deepEqual(events.at(-1), {
      type: "done",
      finishReason: "tool_calls",
      toolCalls: [{ toolCallId: "call-1", name: "read_file", argumentsJson: '{"path":"README.md"}' }],
    });
  });
});

test("DeepSeekPort aborts a slow real response body when the caller aborts", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    response.write(sseData({ choices: [{ index: 0, delta: { content: "first" }, finish_reason: null }] }));
  }, async (baseUrl) => {
    const caller = new AbortController();
    const port = requestFor(baseUrl, "integration-secret");
    const run = (async () => {
      for await (const event of port.stream({
        messages: [{ role: "user", content: "hello" }],
        tools: [],
        signal: caller.signal,
      })) {
        if (event.type === "text_delta") {
          caller.abort(new Error("caller cancelled"));
        }
      }
    })();
    await assert.rejects(run, (error: unknown) => error instanceof DeepSeekAbortError);
  });
});

test("DeepSeekPort times out while reading a slow real response body", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    response.write(sseData({ choices: [{ index: 0, delta: { content: "first" }, finish_reason: null }] }));
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret", { timeoutMs: 30 });
    await assert.rejects(
      (async () => {
        for await (const _event of port.stream({
          messages: [{ role: "user", content: "hello" }],
          tools: [],
        })) {
          // The server intentionally keeps the response body open.
        }
      })(),
      (error: unknown) => error instanceof DeepSeekTimeoutError,
    );
  });
});

test("DeepSeekPort cancels a real response when the raw body limit is exceeded", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${"x".repeat(128)}\n\n`);
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret", { maxBodyBytes: 32 });
    await assert.rejects(
      (async () => {
        for await (const _event of port.stream({
          messages: [{ role: "user", content: "hello" }],
          tools: [],
        })) {
          // The response must fail before a parsed event is emitted.
        }
      })(),
      (error: unknown) => error instanceof DeepSeekBodySizeLimitError,
    );
  });
});

test("DeepSeekPort reports clean real HTTP EOF without DONE", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sseData({ choices: [{ index: 0, delta: { content: "incomplete" }, finish_reason: null }] }));
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    await assert.rejects(
      (async () => {
        for await (const _event of port.stream({
          messages: [{ role: "user", content: "hello" }],
          tools: [],
        })) {
          // The stream is expected to fail after the clean HTTP EOF.
        }
      })(),
      (error: unknown) => error instanceof DeepSeekProtocolError && /before \[DONE\]/.test(error.message),
    );
  });
});

test("DeepSeekPort stops consuming a real response after DONE when the consumer exits early", async () => {
  let wroteAfterDone = false;
  let lateWriteTimer: ReturnType<typeof setTimeout> | undefined;
  await withServer((request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    response.write("data: [DONE]\n\n");
    lateWriteTimer = setTimeout(() => {
      wroteAfterDone = true;
      response.end(sseData({ choices: [{ index: 0, delta: { content: "must not be read" }, finish_reason: null }] }));
    }, 50);
    const clearLateWrite = (): void => {
      if (lateWriteTimer !== undefined) clearTimeout(lateWriteTimer);
    };
    request.once("aborted", clearLateWrite);
    response.once("close", clearLateWrite);
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    const events = [];
    for await (const event of port.stream({
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    })) {
      events.push(event);
    }
    assert.deepEqual(events, [{ type: "done", finishReason: null, toolCalls: [] }]);
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    assert.equal(wroteAfterDone, false);
  });
});

test("DeepSeekPort leaves a real HTTP response clean when the consumer exits before DONE", async () => {
  await withServer((_request, response) => {
    response.writeHead(200, {
      "content-type": "text/event-stream",
      connection: "keep-alive",
    });
    response.write(sseData({ choices: [{ index: 0, delta: { content: "first" }, finish_reason: null }] }));
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    const events = [];
    for await (const event of port.stream({
      messages: [{ role: "user", content: "hello" }],
      tools: [],
    })) {
      events.push(event);
      break;
    }
    assert.deepEqual(events, [{ type: "text_delta", text: "first" }]);
  });
});

test("DeepSeekPort redacts an API key from real HTTP status and body diagnostics", async () => {
  await withServer((_request, response) => {
    response.writeHead(401, "integration-secret", { "content-type": "text/plain" });
    response.end("bad integration-secret");
  }, async (baseUrl) => {
    const port = requestFor(baseUrl, "integration-secret");
    await assert.rejects(
      (async () => {
        for await (const _event of port.stream({
          messages: [{ role: "user", content: "hello" }],
          tools: [],
        })) {
          // The request is expected to fail before a stream event exists.
        }
      })(),
      (error: unknown) => {
        assert.equal(error instanceof DeepSeekHttpError, true);
        if (!(error instanceof DeepSeekHttpError)) return false;
        assert.equal(error.message.includes("integration-secret"), false);
        assert.equal(error.statusText.includes("integration-secret"), false);
        assert.equal(error.bodyPreview.includes("integration-secret"), false);
        return true;
      },
    );
  });
});

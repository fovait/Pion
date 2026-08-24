import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runAgentLoop, type RunEvent } from "../../src/agent/loop.ts";
import { DeepSeekPort } from "../../src/llm/deepseek.ts";
import { createReadFileTool } from "../../src/tools/read-file.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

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

function sse(value: unknown): string {
  return `data: ${JSON.stringify(value)}\n\n`;
}

function readBody(request: import("node:http").IncomingMessage): Promise<string> {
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
  handler: (body: string, response: import("node:http").ServerResponse) => void,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server: Server = createServer((request, response) => {
    void readBody(request)
      .then((body) => handler(body, response))
      .catch((error: unknown) => response.destroy(error instanceof Error ? error : undefined));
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
    throw new Error("local fixture server did not expose an address");
  }
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error !== undefined && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

test("real DeepSeekPort + local read_file closes a two-turn tool continuation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-agent-loop-http-"));
  const firstRequest = deferred<Record<string, unknown>>();
  const secondRequest = deferred<Record<string, unknown>>();
  let requestCount = 0;

  try {
    await writeFile(join(cwd, "fixture.txt"), "local fixture content\n", "utf8");
    await withServer((body, response) => {
      requestCount += 1;
      const parsed = JSON.parse(body) as Record<string, unknown>;
      if (requestCount === 1) {
        firstRequest.resolve(parsed);
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end([
          sse({
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  id: "call-local-read",
                  function: { name: "read_", arguments: '{"path":' },
                }],
              },
              finish_reason: null,
            }],
          }),
          sse({
            choices: [{
              index: 0,
              delta: {
                tool_calls: [{
                  index: 0,
                  function: { name: "file", arguments: '"fixture.txt"}' },
                }],
              },
              finish_reason: "tool_calls",
            }],
          }),
          "data: [DONE]\n\n",
        ].join(""));
        return;
      }

      secondRequest.resolve(parsed);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end([
        sse({ choices: [{ index: 0, delta: { content: "The file says: " }, finish_reason: null }] }),
        sse({ choices: [{ index: 0, delta: { content: "local fixture content" }, finish_reason: "stop" }] }),
        sse({ choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }),
        "data: [DONE]\n\n",
      ].join(""));
    }, async (baseUrl) => {
      const llm = new DeepSeekPort({
        apiKey: "local-fixture-key",
        baseUrl,
        model: "local-fixture-model",
      });
      const registry = new ToolRegistry([createReadFileTool({ cwd })]);
      const events: RunEvent[] = [];
      const result = await runAgentLoop({
        llm,
        registry,
        messages: [{ role: "user", content: "Read fixture.txt." }],
        runId: "run-http-local",
        onEvent: (event) => events.push(event),
      });

      assert.equal(result.status, "completed");
      assert.equal(requestCount, 2);
      assert.equal(events.some((event) => event.type === "tool_started"), true);
      assert.equal(events.some((event) => event.type === "tool_finished"), true);
      assert.deepEqual(result.messages.map((message) => message.role), [
        "user",
        "assistant",
        "tool",
        "assistant",
      ]);

      const firstWire = await firstRequest.promise;
      const secondWire = await secondRequest.promise;
      assert.deepEqual(firstWire.messages, [{ role: "user", content: "Read fixture.txt." }]);
      const secondMessages = secondWire.messages as Array<Record<string, unknown>>;
      assert.equal(secondMessages[1]?.role, "assistant");
      const toolWireMessage = secondMessages[2];
      assert.equal(toolWireMessage?.role, "tool");
      assert.equal(toolWireMessage?.tool_call_id, "call-local-read");
      assert.deepEqual(JSON.parse(String(toolWireMessage?.content)), {
        toolCallId: "call-local-read",
        name: "read_file",
        status: "success",
        isError: false,
        content: JSON.stringify({
          path: await realpath(join(cwd, "fixture.txt")),
          bytes: Buffer.byteLength("local fixture content\n", "utf8"),
          content: "local fixture content\n",
        }),
        truncated: false,
      });
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  assert.equal(await readFile(join(cwd, "missing-after-cleanup.txt")).catch(() => "missing"), "missing");
});

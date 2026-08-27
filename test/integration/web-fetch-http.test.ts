import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWebFetchTool } from "../../src/tools/web-fetch.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type { ToolCall } from "../../src/agent/messages.ts";

function call(url: string, id: string): ToolCall {
  return {
    toolCallId: id,
    name: "web_fetch",
    argumentsJson: JSON.stringify({ url }),
  };
}

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    await close(server);
    throw new Error("local HTTP fixture did not expose an address");
  }
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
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

test("real Node fetch follows same-origin redirects with manual redirect policy", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-m3-web-http-"));
  let requests = 0;
  const server = createServer((request, response) => {
    requests += 1;
    if (request.url === "/start") {
      response.writeHead(302, { location: "/final" });
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("local final body");
  });
  try {
    const baseUrl = await listen(server);
    const registry = new ToolRegistry([createWebFetchTool()], { cwd, confirmation: () => "y" });
    for (const [id, url] of [
      ["fragment", `${baseUrl}/start#fragment`],
      ["empty-fragment", `${baseUrl}/start#`],
    ] as const) {
      const invalid = await registry.execute(call(url, id));
      assert.equal(invalid.status, "error");
      assert.equal(invalid.code, "invalid_arguments");
    }
    assert.equal(requests, 0);

    const result = await registry.execute(call(`${baseUrl}/start`, "local"));
    assert.equal(result.status, "success");
    assert.deepEqual(JSON.parse(result.content), {
      kind: "response",
      requestedUrl: `${baseUrl}/start`,
      finalUrl: `${baseUrl}/final`,
      status: 200,
      contentType: "text/plain",
      bytes: Buffer.byteLength("local final body", "utf8"),
      body: "local final body",
      bodyTruncated: false,
      redirectsFollowed: 1,
    });
    assert.equal(requests, 2);
  } finally {
    await close(server);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("real Node fetch pauses before a cross-origin redirect target", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-m3-web-http-cross-"));
  let targetRequests = 0;
  const targetServer = createServer((_request, response) => {
    targetRequests += 1;
    response.end("must not be requested");
  });
  let sourceServer: Server | undefined;
  try {
    const targetUrl = await listen(targetServer);
    sourceServer = createServer((_request, response) => {
      response.writeHead(302, { location: `${targetUrl}/target` });
      response.end();
    });
    const sourceUrl = await listen(sourceServer);
    const registry = new ToolRegistry([createWebFetchTool()], { cwd, confirmation: () => "y" });
    const result = await registry.execute(call(`${sourceUrl}/start`, "cross"));
    assert.equal(result.status, "success");
    const output = JSON.parse(result.content) as Record<string, unknown>;
    assert.equal(output.kind, "redirect");
    assert.equal(output.reason, "cross_origin");
    assert.equal(output.targetUrl, `${targetUrl}/target`);
    assert.equal(output.requiresNewConfirmation, true);
    assert.equal(targetRequests, 0);
  } finally {
    if (sourceServer !== undefined) await close(sourceServer);
    await close(targetServer);
    await rm(cwd, { recursive: true, force: true });
  }
});

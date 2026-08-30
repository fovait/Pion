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
  const requestedPaths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requestedPaths.push(path);
    const stepMatch = path.match(/^\/step(\d+)$/u);
    const step = Number(stepMatch?.[1]);
    if (step < 5) {
      response.writeHead(302, { location: `/step${step + 1}` });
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
    assert.equal(requestedPaths.length, 0);

    const result = await registry.execute(call(`${baseUrl}/step0`, "local"));
    assert.equal(result.status, "success");
    assert.deepEqual(JSON.parse(result.content), {
      kind: "response",
      requestedUrl: `${baseUrl}/step0`,
      finalUrl: `${baseUrl}/step5`,
      status: 200,
      contentType: "text/plain",
      bytes: Buffer.byteLength("local final body", "utf8"),
      body: "local final body",
      bodyTruncated: false,
      redirectsFollowed: 5,
    });
    assert.equal(requestedPaths.length, 6);
    assert.deepEqual(requestedPaths, [
      "/step0",
      "/step1",
      "/step2",
      "/step3",
      "/step4",
      "/step5",
    ]);
  } finally {
    await close(server);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("real Node fetch rejects the sixth same-origin redirect without fetching its target", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-m3-web-http-too-many-"));
  const requestedPaths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requestedPaths.push(path);
    const stepMatch = path.match(/^\/step(\d+)$/u);
    const step = Number(stepMatch?.[1]);
    response.writeHead(302, { location: `/step${step + 1}` });
    response.end();
  });
  try {
    const baseUrl = await listen(server);
    const registry = new ToolRegistry([createWebFetchTool()], { cwd, confirmation: () => "y" });
    const result = await registry.execute(call(`${baseUrl}/step0`, "too-many"));
    assert.equal(result.status, "error");
    assert.equal(result.code, "too_many_redirects");
    const output = JSON.parse(result.content) as {
      readonly details?: {
        readonly requestedUrl?: string;
        readonly targetUrl?: string;
        readonly redirectsFollowed?: number;
      };
    };
    assert.equal(output.details?.requestedUrl, `${baseUrl}/step0`);
    assert.equal(output.details?.targetUrl, `${baseUrl}/step6`);
    assert.equal(output.details?.redirectsFollowed, 5);
    assert.deepEqual(requestedPaths, [
      "/step0",
      "/step1",
      "/step2",
      "/step3",
      "/step4",
      "/step5",
    ]);
    assert.equal(requestedPaths.length, 6);
  } finally {
    await close(server);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("real Node fetch detects a finite same-origin redirect loop", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pion-m3-web-http-loop-"));
  const requestedPaths: string[] = [];
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    requestedPaths.push(path);
    const location = path === "/start" ? "/middle" : "/start";
    response.writeHead(302, { location });
    response.end();
  });
  try {
    const baseUrl = await listen(server);
    const registry = new ToolRegistry([createWebFetchTool()], { cwd, confirmation: () => "y" });
    const result = await registry.execute(call(`${baseUrl}/start`, "loop"));
    assert.equal(result.status, "error");
    assert.equal(result.code, "redirect_loop");
    const output = JSON.parse(result.content) as {
      readonly details?: {
        readonly fromUrl?: string;
        readonly targetUrl?: string;
        readonly redirectsFollowed?: number;
      };
    };
    assert.equal(output.details?.fromUrl, `${baseUrl}/middle`);
    assert.equal(output.details?.targetUrl, `${baseUrl}/start`);
    assert.equal(output.details?.redirectsFollowed, 1);
    assert.deepEqual(requestedPaths, ["/start", "/middle"]);
    assert.equal(requestedPaths.length, 2);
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

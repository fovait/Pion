import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createWebFetchTool,
  describeWebFetchTarget,
  validateWebFetchArgs,
  type WebFetchFunction,
  type WebFetchLimits,
} from "../../src/tools/web-fetch.ts";
import { createSecretRedactor } from "../../src/security/redaction.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import type { ToolCall } from "../../src/agent/messages.ts";

function call(argumentsValue: unknown, toolCallId = "web-1"): ToolCall {
  return {
    toolCallId,
    name: "web_fetch",
    argumentsJson: JSON.stringify(argumentsValue),
  };
}

function parseContent(result: { readonly content: string }): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

async function workspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-web-fetch-"));
}

function registry(
  cwd: string,
  fetchImpl: WebFetchFunction,
  limits: WebFetchLimits = {},
  confirmation: () => string = () => "y",
  secret?: string,
): ToolRegistry {
  return new ToolRegistry([createWebFetchTool({ fetchImpl, limits })], {
    cwd,
    confirmation,
    secretRedactor: secret === undefined ? undefined : createSecretRedactor(secret),
  });
}

test("web_fetch validates only url and normalizes its initial URL", () => {
  assert.deepEqual(validateWebFetchArgs({ url: "HTTP://Example.com/a" }), {
    url: "http://example.com/a",
  });
  assert.equal(describeWebFetchTarget({ url: "http://example.com/a" }), "GET http://example.com/a");
  assert.throws(() => validateWebFetchArgs({}), /url/iu);
  assert.throws(() => validateWebFetchArgs({ url: "http://example.com", extra: true }), /exactly/iu);
  assert.throws(() => validateWebFetchArgs({ url: "https://user:pass@example.com" }), /username|password/iu);
  assert.throws(() => validateWebFetchArgs({ url: "http://example.com/a#fragment" }), /fragment/iu);
  assert.throws(() => validateWebFetchArgs({ url: "http://example.com/a#" }), /fragment/iu);
  assert.deepEqual(validateWebFetchArgs({ url: "http://example.com/a%23b" }), {
    url: "http://example.com/a%23b",
  });
  assert.throws(() => validateWebFetchArgs({ url: "file:///tmp/secret" }), /protocol/iu);
  assert.throws(() => validateWebFetchArgs({ url: "x".repeat(8193) }), /8192/iu);
});

test("confirmation target is normalized and denial never calls fetch", async () => {
  const cwd = await workspace();
  try {
    let requests = 0;
    let target = "";
    const fetchImpl: WebFetchFunction = async () => {
      requests += 1;
      return new Response("must not run");
    };
    const result = await registry(cwd, fetchImpl, {}, () => "n").execute(
      call({ url: "HTTP://Example.com/path" }),
      { onConfirmationRequired: (request) => { target = request.target; } },
    );
    assert.equal(result.status, "denied");
    assert.equal(requests, 0);
    assert.equal(target, "GET http://example.com/path");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("initial URL fragments, including an empty fragment, fail before confirmation and fetch", async () => {
  const cwd = await workspace();
  try {
    let confirmations = 0;
    let requests = 0;
    const webRegistry = registry(
      cwd,
      async () => {
        requests += 1;
        return new Response("must not run");
      },
      {},
      () => {
        confirmations += 1;
        return "y";
      },
    );
    for (const [index, url] of [
      "http://example.com/path#fragment",
      "http://example.com/path#",
    ].entries()) {
      const result = await webRegistry.execute(call({ url }, `web-fragment-${index}`));
      assert.equal(result.status, "error");
      assert.equal(result.code, "invalid_arguments");
      assert.match(result.content, /fragment/iu);
    }
    assert.equal(confirmations, 0);
    assert.equal(requests, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("successful response exposes only bounded response metadata", async () => {
  const cwd = await workspace();
  try {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl: WebFetchFunction = async (url, init) => {
      seen.push({ url, init });
      return new Response("hello", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8", "x-private": "do not expose" },
      });
    };
    const result = await registry(cwd, fetchImpl).execute(call({ url: "http://example.com/hello" }));
    assert.equal(result.status, "success");
    assert.deepEqual(parseContent(result), {
      kind: "response",
      requestedUrl: "http://example.com/hello",
      finalUrl: "http://example.com/hello",
      status: 200,
      contentType: "text/plain; charset=utf-8",
      bytes: 5,
      body: "hello",
      bodyTruncated: false,
      redirectsFollowed: 0,
    });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, "http://example.com/hello");
    assert.equal(seen[0]?.init.method, "GET");
    assert.equal(seen[0]?.init.redirect, "manual");
    assert.equal(seen[0]?.init.signal instanceof AbortSignal, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("empty and null response bodies are valid", async () => {
  const cwd = await workspace();
  try {
    let index = 0;
    const fetchImpl: WebFetchFunction = async () => {
      index += 1;
      return index === 1
        ? new Response(null, { status: 204 })
        : new Response(new Uint8Array(0), { status: 200 });
    };
    const tool = registry(cwd, fetchImpl);
    const first = await tool.execute(call({ url: "http://example.com/empty" }, "empty"));
    const second = await tool.execute(call({ url: "http://example.com/zero" }, "zero"));
    assert.equal(first.status, "success");
    assert.equal(second.status, "success");
    assert.equal(parseContent(first).bytes, 0);
    assert.equal(parseContent(second).body, "");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("relative same-origin redirects are followed and exactly five are allowed", async () => {
  const cwd = await workspace();
  try {
    const requested: string[] = [];
    const fetchImpl: WebFetchFunction = async (url) => {
      requested.push(url);
      const stepMatch = new URL(url).pathname.match(/step(\d+)$/u);
      const step = Number(stepMatch?.[1]);
      return step < 5
        ? new Response(null, { status: 302, headers: { location: `../step${step + 1}` } })
        : new Response("final", { status: 200 });
    };
    const result = await registry(cwd, fetchImpl).execute(call({ url: "http://same.test/base/step0" }));
    assert.equal(result.status, "success");
    const output = parseContent(result);
    assert.equal(output.finalUrl, "http://same.test/step5");
    assert.equal(output.redirectsFollowed, 5);
    assert.deepEqual(requested, [
      "http://same.test/base/step0",
      "http://same.test/step1",
      "http://same.test/step2",
      "http://same.test/step3",
      "http://same.test/step4",
      "http://same.test/step5",
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("cross-origin, protocol-changing, and unsupported redirects pause without fetching target", async () => {
  const cwd = await workspace();
  try {
    for (const [location, reason] of [
      ["http://other.test/next", "cross_origin"],
      ["https://same.test/next", "protocol_change"],
      ["file:///tmp/nope", "unsupported_protocol"],
    ] as const) {
      const requested: string[] = [];
      const fetchImpl: WebFetchFunction = async (url) => {
        requested.push(url);
        return new Response(null, { status: 301, headers: { location } });
      };
      const result = await registry(cwd, fetchImpl).execute(call({ url: "http://same.test/start" }, reason));
      assert.equal(result.status, "success");
      assert.deepEqual(parseContent(result), {
        kind: "redirect",
        requestedUrl: "http://same.test/start",
        fromUrl: "http://same.test/start",
        targetUrl: location,
        status: 301,
        reason,
        redirectsFollowed: 0,
        requiresNewConfirmation: true,
      });
      assert.deepEqual(requested, ["http://same.test/start"]);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("invalid, looping, and excessive redirects become stable errors", async () => {
  const cwd = await workspace();
  try {
    const missing = await registry(cwd, async () => new Response(null, { status: 302 }))
      .execute(call({ url: "http://same.test/start" }, "missing"));
    assert.equal(missing.status, "error");
    assert.equal((missing as { readonly code?: string }).code, "invalid_redirect");

    const invalid = await registry(cwd, async () => new Response(null, {
      status: 302,
      headers: { location: "http://[invalid" },
    })).execute(call({ url: "http://same.test/start" }, "invalid"));
    assert.equal((invalid as { readonly code?: string }).code, "invalid_redirect");

    const loop = await registry(cwd, async () => new Response(null, {
      status: 302,
      headers: { location: "/start" },
    })).execute(call({ url: "http://same.test/start" }, "loop"));
    assert.equal((loop as { readonly code?: string }).code, "redirect_loop");

    let count = 0;
    const excessive = await registry(cwd, async (url) => {
      count += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `/step${count}` },
      });
    }).execute(call({ url: "http://same.test/start" }, "excessive"));
    assert.equal((excessive as { readonly code?: string }).code, "too_many_redirects");
    assert.equal(count, 6);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("non-2xx, network, timeout, and caller abort are classified without raw exceptions", async () => {
  const cwd = await workspace();
  try {
    const httpError = await registry(cwd, async () => new Response("not found", {
      status: 404,
      statusText: "Not Found",
      headers: { "content-type": "text/plain" },
    })).execute(call({ url: "http://same.test/missing" }, "http"));
    assert.equal(httpError.status, "error");
    assert.equal((httpError as { readonly code?: string }).code, "http_error");
    assert.equal((parseContent(httpError).details as Record<string, unknown>).status, 404);
    assert.equal(httpError.content.includes("Not Found"), false);

    const network = await registry(cwd, async () => { throw new Error("secret network stack"); })
      .execute(call({ url: "http://same.test/network" }, "network"));
    assert.equal((network as { readonly code?: string }).code, "network_error");
    assert.equal(network.content.includes("secret network stack"), false);

    const hanging: WebFetchFunction = async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
    const timeout = await registry(cwd, hanging, { timeoutMs: 10 }).execute(
      call({ url: "http://same.test/timeout" }, "timeout"),
    );
    assert.equal(timeout.status, "error");
    assert.equal((timeout as { readonly code?: string }).code, "timeout");

    const controller = new AbortController();
    const abortedPromise = registry(cwd, hanging, { timeoutMs: 1_000 }).execute(
      call({ url: "http://same.test/abort" }, "abort"),
      { signal: controller.signal },
    );
    controller.abort();
    const aborted = await abortedPromise;
    assert.equal(aborted.status, "aborted");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("body cap cancels the reader immediately and payload clipping keeps JSON valid", async () => {
  const cwd = await workspace();
  try {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode("12345")); },
      cancel() { canceled = true; },
    });
    const tooLarge = await registry(cwd, async () => new Response(stream), { maxBodyBytes: 4 })
      .execute(call({ url: "http://same.test/large" }, "large"));
    assert.equal(tooLarge.status, "error");
    assert.equal((tooLarge as { readonly code?: string }).code, "response_too_large");
    assert.equal(canceled, true);

    const clipped = await registry(cwd, async () => new Response("界".repeat(2_000)), {
      maxPayloadBytes: 1_024,
    }).execute(call({ url: "http://same.test/clipped" }, "clipped"));
    assert.equal(clipped.status, "success");
    const clippedOutput = parseContent(clipped);
    assert.equal(clippedOutput.bodyTruncated, true);
    assert.equal(clippedOutput.bytes, Buffer.byteLength("界".repeat(2_000), "utf8"));
    assert.doesNotThrow(() => JSON.parse(clipped.content));
    assert.equal(Buffer.byteLength(clipped.content, "utf8") <= 1_024, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("abort while a response reader is pending cancels before releasing it", async () => {
  const cwd = await workspace();
  try {
    for (const mode of ["caller", "deadline"] as const) {
      let canceled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise<void>(() => undefined);
        },
        cancel() {
          canceled = true;
        },
      });
      const controller = new AbortController();
      const tool = registry(cwd, async () => new Response(stream), {
        timeoutMs: mode === "deadline" ? 10 : 1_000,
      });
      const pending = tool.execute(call({ url: `http://same.test/pending-${mode}` }, mode), {
        signal: controller.signal,
      });
      if (mode === "caller") {
        setTimeout(() => controller.abort(), 5);
      }
      const result = await pending;
      assert.equal(result.status, mode === "caller" ? "aborted" : "error");
      assert.equal(
        (result as { readonly code?: string }).code,
        mode === "caller" ? "aborted" : "timeout",
      );
      assert.equal(canceled, true);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("known secrets are redacted at the Registry result boundary", async () => {
  const cwd = await workspace();
  try {
    const result = await registry(
      cwd,
      async () => new Response("token=known-secret"),
      {},
      () => "y",
      "known-secret",
    ).execute(call({ url: "http://same.test/secret" }));
    assert.equal(result.status, "success");
    assert.equal(result.content.includes("known-secret"), false);
    assert.equal(result.content.includes("[REDACTED]"), true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

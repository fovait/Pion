import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  DEFAULT_GREP_MAX_LINE_BYTES,
  createGrepTool,
  validateGrepArgs,
} from "../../src/tools/grep.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-grep-"));
}

function call(
  argumentsValue: unknown,
  toolCallId = "grep-1",
): { toolCallId: string; name: "grep"; argumentsJson: string } {
  return {
    toolCallId,
    name: "grep",
    argumentsJson: JSON.stringify(argumentsValue),
  };
}

test("grep returns one stable match per line with literal, regex, case, and column semantics", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "sample.txt"), "zero Foo foo\n你好 foo\nnone\n", "utf8");
    const registry = new ToolRegistry([createGrepTool({ cwd })]);

    const literal = await registry.execute(call({
      pattern: "foo",
      mode: "literal",
      case_sensitive: false,
      path: "sample.txt",
    }, "grep-literal"));
    assert.equal(literal.status, "success");
    const literalOutput = JSON.parse(literal.content) as {
      path: string;
      pattern: string;
      mode: string;
      caseSensitive: boolean;
      recursive: boolean;
      matches: Array<{
        path: string;
        line: number;
        column: number;
        text: string;
        textTruncated: boolean;
      }>;
      filesScanned: number;
      filesSkipped: number;
      truncated: boolean;
      truncationReason: string | null;
    };
    assert.deepEqual(literalOutput, {
      path: await realpath(join(cwd, "sample.txt")),
      pattern: "foo",
      mode: "literal",
      caseSensitive: false,
      recursive: true,
      matches: [
        {
          path: "sample.txt",
          line: 1,
          column: 6,
          text: "zero Foo foo",
          textTruncated: false,
        },
        {
          path: "sample.txt",
          line: 2,
          column: 4,
          text: "你好 foo",
          textTruncated: false,
        },
      ],
      filesScanned: 1,
      filesSkipped: 0,
      truncated: false,
      truncationReason: null,
    });

    const regex = await registry.execute(call({
      pattern: "F.o",
      mode: "regex",
      path: "sample.txt",
    }, "grep-regex"));
    assert.equal(regex.status, "success");
    const regexOutput = JSON.parse(regex.content) as {
      matches: Array<{ line: number; column: number }>;
    };
    assert.deepEqual(regexOutput.matches, [{
      line: 1,
      column: 6,
    }].map((match) => ({
      ...match,
      path: "sample.txt",
      text: "zero Foo foo",
      textTruncated: false,
    })));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("grep recursively sorts files, skips denied entries and symlinks, and reports skipped files", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await mkdir(join(cwd, "a", "nested"), { recursive: true });
    await mkdir(join(cwd, "node_modules"));
    await writeFile(join(cwd, "a", "z.txt"), "needle\n", "utf8");
    await writeFile(join(cwd, "a", "nested", "a.txt"), "needle nested\n", "utf8");
    await writeFile(join(cwd, "a", "invalid.bin"), Uint8Array.from([0xff, 0xfe]));
    await writeFile(join(cwd, "node_modules", "ignored.txt"), "needle ignored\n", "utf8");
    await writeFile(join(cwd, ".env.local"), "needle secret\n", "utf8");
    await symlink(join(cwd, "a"), join(cwd, "link"));
    const registry = new ToolRegistry([createGrepTool({ cwd })]);

    const recursive = await registry.execute(call({ pattern: "needle" }, "grep-recursive"));
    assert.equal(recursive.status, "success");
    const output = JSON.parse(recursive.content) as {
      matches: Array<{ path: string }>;
      filesScanned: number;
      filesSkipped: number;
    };
    assert.deepEqual(output.matches.map((match) => match.path), [
      "a/nested/a.txt",
      "a/z.txt",
    ]);
    assert.equal(output.filesScanned, 3);
    assert.equal(output.filesSkipped >= 3, true);

    const direct = await registry.execute(call({ pattern: "needle", recursive: false }, "grep-direct"));
    assert.equal(direct.status, "success");
    const directOutput = JSON.parse(direct.content) as {
      matches: Array<{ path: string }>;
    };
    assert.deepEqual(directOutput.matches, []);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("grep reports explicit file errors and path-policy failures", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "invalid.bin"), Uint8Array.from([0xff, 0xfe]));
    await writeFile(join(cwd, "large.txt"), "123456");
    await writeFile(join(outside, "outside.txt"), "needle");
    await symlink(join(outside, "outside.txt"), join(cwd, "escape.txt"));
    await mkdir(join(cwd, "directory"));
    const registry = new ToolRegistry([createGrepTool({ cwd, maxFileBytes: 5 })]);

    const invalid = await registry.execute(call({ pattern: "x", path: "invalid.bin" }, "grep-invalid"));
    assert.equal(invalid.status, "error");
    assert.equal(invalid.code, "invalid_utf8");

    const large = await registry.execute(call({ pattern: "x", path: "large.txt" }, "grep-large"));
    assert.equal(large.status, "error");
    assert.equal(large.code, "file_too_large");

    const directory = await registry.execute(call({ pattern: "x", path: "directory" }, "grep-directory"));
    assert.equal(directory.status, "success");

    const escape = await registry.execute(call({ pattern: "needle", path: "escape.txt" }, "grep-escape"));
    assert.equal(escape.status, "error");
    assert.equal(escape.code, "path_outside_workspace");

    const denied = await registry.execute(call({ pattern: "x", path: ".env" }, "grep-denied"));
    assert.equal(denied.status, "error");
    assert.equal(denied.code, "path_denied");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("grep enforces file, match, output, timeout, and caller-abort limits", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "a.txt"), "needle\nneedle\n", "utf8");
    await writeFile(join(cwd, "b.txt"), "needle\n", "utf8");
    await writeFile(join(cwd, "c.txt"), "needle\n", "utf8");
    const limited = new ToolRegistry([createGrepTool({
      cwd,
      maxFiles: 2,
      maxMatches: 1,
      maxPayloadBytes: 512,
    })]);
    const limitedResult = await limited.execute(call({ pattern: "needle" }, "grep-limit"));
    assert.equal(limitedResult.status, "success");
    const limitedOutput = JSON.parse(limitedResult.content) as {
      filesScanned: number;
      truncated: boolean;
      truncationReason: string | null;
      matches: unknown[];
    };
    assert.equal(limitedOutput.filesScanned, 1);
    assert.equal(limitedOutput.truncated, true);
    assert.equal(limitedOutput.truncationReason, "match_limit");
    assert.equal(limitedOutput.matches.length, 1);
    assert.equal(Buffer.byteLength(limitedResult.content, "utf8") <= 512, true);
    assert.doesNotThrow(() => JSON.parse(limitedResult.content));

    const fileLimited = new ToolRegistry([createGrepTool({
      cwd,
      maxFiles: 2,
      maxMatches: 200,
    })]);
    const fileLimitedResult = await fileLimited.execute(call({ pattern: "needle" }, "grep-file-limit"));
    assert.equal(fileLimitedResult.status, "success");
    const fileLimitedOutput = JSON.parse(fileLimitedResult.content) as {
      filesScanned: number;
      truncated: boolean;
      truncationReason: string | null;
    };
    assert.equal(fileLimitedOutput.filesScanned, 2);
    assert.equal(fileLimitedOutput.truncated, true);
    assert.equal(fileLimitedOutput.truncationReason, "file_limit");

    const longMatches = Array.from({ length: 20 }, (_, index) => `${"x".repeat(100)} needle ${index}`).join("\n");
    await writeFile(join(cwd, "long-matches.txt"), longMatches, "utf8");
    const outputLimited = new ToolRegistry([createGrepTool({
      cwd,
      maxFiles: 1,
      maxMatches: 200,
      maxPayloadBytes: 512,
    })]);
    const outputLimitedResult = await outputLimited.execute(call({
      pattern: "needle",
      path: "long-matches.txt",
    }, "grep-output-limit"));
    assert.equal(outputLimitedResult.status, "success");
    const outputLimitedValue = JSON.parse(outputLimitedResult.content) as {
      matches: unknown[];
      truncated: boolean;
      truncationReason: string | null;
    };
    assert.equal(outputLimitedValue.matches.length < 20, true);
    assert.equal(outputLimitedValue.truncated, true);
    assert.equal(outputLimitedValue.truncationReason, "output_limit");
    assert.equal(Buffer.byteLength(outputLimitedResult.content, "utf8") <= 512, true);
    assert.doesNotThrow(() => JSON.parse(outputLimitedResult.content));

    await writeFile(join(cwd, "catastrophic.txt"), `${"a".repeat(5_000)}!`, "utf8");
    const timed = new ToolRegistry([createGrepTool({ cwd, deadlineMs: 50 })]);
    const timeout = await timed.execute(call({
      pattern: "^(a+)+$",
      path: "catastrophic.txt",
    }, "grep-timeout"));
    assert.equal(timeout.status, "error");
    assert.equal(timeout.code, "timeout");

    const controller = new AbortController();
    const tool = createGrepTool({ cwd, deadlineMs: 2_000 });
    const pending = Promise.resolve(tool.execute({
      pattern: "^(a+)+$",
      path: "catastrophic.txt",
      mode: "regex",
      case_sensitive: true,
      recursive: true,
    }, {
      cwd,
      signal: controller.signal,
      redact: (value) => value,
    }));
    setTimeout(() => controller.abort(), 10).unref();
    await assert.rejects(
      pending,
      (error: unknown) => error instanceof Error && error.name === "ToolAbortError",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("grep validates strict arguments, invalid regex, and UTF-8 line display limits", async () => {
  assert.deepEqual(validateGrepArgs({ pattern: "x" }), {
    pattern: "x",
    path: ".",
    mode: "regex",
    case_sensitive: true,
    recursive: true,
  });
  assert.throws(() => validateGrepArgs({}), /pattern/);
  assert.throws(() => validateGrepArgs({ pattern: "x", extra: true }), /unknown/);
  assert.throws(() => validateGrepArgs({ pattern: "" }), /non-empty/);
  assert.throws(() => validateGrepArgs({ pattern: "x", mode: "bad" }), /mode/);
  assert.throws(() => validateGrepArgs({ pattern: "🙂".repeat(400) }), /1024/);

  const cwd = await temporaryWorkspace();
  try {
    const longLine = `${"🙂".repeat(2_000)}needle`;
    await writeFile(join(cwd, "long.txt"), longLine, "utf8");
    const registry = new ToolRegistry([createGrepTool({ cwd })], {
      confirmation: () => {
        throw new Error("grep should not prompt");
      },
    });
    const invalidPattern = await registry.execute(call({ pattern: "[" }, "grep-pattern"));
    assert.equal(invalidPattern.status, "error");
    assert.equal(invalidPattern.code, "invalid_pattern");

    const result = await registry.execute(call({ pattern: "needle", path: "long.txt" }, "grep-long"));
    assert.equal(result.status, "success");
    const output = JSON.parse(result.content) as {
      matches: Array<{ text: string; textTruncated: boolean }>;
    };
    assert.equal(output.matches[0].textTruncated, true);
    assert.equal(Buffer.byteLength(output.matches[0].text, "utf8") <= DEFAULT_GREP_MAX_LINE_BYTES, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

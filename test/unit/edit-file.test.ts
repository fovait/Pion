import assert from "node:assert/strict";
import {
  execFile,
} from "node:child_process";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  countOverlappingMatches,
  createEditFileTool,
  describeEditTarget,
  validateEditFileArgs,
} from "../../src/tools/edit-file.ts";
import { FileToolError } from "../../src/tools/atomic-write.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";
import { WorkspacePathPolicy } from "../../src/tools/path-policy.ts";

const execFileAsync = promisify(execFile);

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-edit-file-"));
}

function call(toolCallId: string, path: string, oldText: string, newText: string) {
  return {
    toolCallId,
    name: "edit_file",
    argumentsJson: JSON.stringify({ path, old_text: oldText, new_text: newText }),
  } as const;
}

test("edit_file requires exact arguments and a non-empty old_text", () => {
  assert.deepEqual(validateEditFileArgs({ path: "a.txt", old_text: "a", new_text: "b" }), {
    path: "a.txt",
    old_text: "a",
    new_text: "b",
  });
  assert.throws(() => validateEditFileArgs({ path: "a.txt", old_text: "a", new_text: "b", extra: true }), /exactly/);
  assert.throws(() => validateEditFileArgs({ path: "a.txt", old_text: "", new_text: "b" }), /non-empty/);
  assert.throws(() => validateEditFileArgs({ path: "a.txt", old_text: "a", new_text: 1 }), /string/);
  assert.throws(
    () => validateEditFileArgs({ path: "a.txt", old_text: "a", new_text: "12345" }, 4),
    (error: unknown) => error instanceof FileToolError && error.code === "content_too_large",
  );
});

test("edit target is synchronous and contains only lexical path plus old/new byte counts", () => {
  assert.equal(
    describeEditTarget(
      { path: "a.txt", old_text: "你好", new_text: "x" },
      { cwd: "/tmp/workspace" },
    ),
    "/tmp/workspace/a.txt (old 6 bytes, new 1 bytes)",
  );
});

test("overlapping exact matches are counted", () => {
  assert.equal(countOverlappingMatches("aaaa", "aa"), 3);
  assert.equal(countOverlappingMatches("abcabc", "abc"), 2);
  assert.equal(countOverlappingMatches("abc", "z"), 0);
});

test("edit_file confirmation happens before read and abort leaves file unchanged", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "file.txt"), "before", "utf8");
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    const denied = await registry.execute(call("denied", "file.txt", "before", "after"), {
      confirmation: () => "n",
    });
    assert.equal(denied.status, "denied");
    assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "before");

    const controller = new AbortController();
    const aborted = await registry.execute(call("aborted", "file.txt", "before", "after"), {
      signal: controller.signal,
      confirmation: async () => {
        controller.abort();
        return "y";
      },
    });
    assert.equal(aborted.status, "aborted");
    assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "before");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_file defaults to denied without a confirmation callback", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "file.txt"), "before", "utf8");
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    const result = await registry.execute(call("no-callback", "file.txt", "before", "after"));
    assert.equal(result.status, "denied");
    assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "before");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_file performs one unique exact replacement atomically", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "file.txt"), "hello old world", "utf8");
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    const result = await registry.execute(call("edit", "file.txt", "old", "new"), {
      confirmation: () => "y",
    });
    assert.equal(result.status, "success");
    assert.equal(await readFile(join(cwd, "file.txt"), "utf8"), "hello new world");
    assert.deepEqual(JSON.parse(result.content), {
      path: await realpath(join(cwd, "file.txt")),
      bytes: 15,
      replacements: 1,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_file preserves an existing POSIX mode", {
  skip: process.platform === "win32",
}, async () => {
  const cwd = await temporaryWorkspace();
  try {
    const target = join(cwd, "mode.txt");
    await writeFile(target, "before", { mode: 0o750 });
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    const result = await registry.execute(call("mode", "mode.txt", "before", "after"), {
      confirmation: () => "y",
    });
    assert.equal(result.status, "success");
    assert.equal((await stat(target)).mode & 0o7777, 0o750);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_file rejects zero, multiple, and overlapping matches before writing", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "zero.txt"), "abc", "utf8");
    await writeFile(join(cwd, "multiple.txt"), "x x", "utf8");
    await writeFile(join(cwd, "overlap.txt"), "aaaa", "utf8");
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    for (const [id, path, oldText] of [
      ["zero", "zero.txt", "z"],
      ["multiple", "multiple.txt", "x"],
      ["overlap", "overlap.txt", "aa"],
    ] as const) {
      const result = await registry.execute(call(id, path, oldText, "changed"), {
        confirmation: () => "y",
      });
      assert.equal(result.status, "error");
      assert.equal(result.code, id === "zero" ? "match_not_found" : "match_not_unique");
    }
    assert.equal(await readFile(join(cwd, "zero.txt"), "utf8"), "abc");
    assert.equal(await readFile(join(cwd, "multiple.txt"), "utf8"), "x x");
    assert.equal(await readFile(join(cwd, "overlap.txt"), "utf8"), "aaaa");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("edit_file enforces path policy, regular targets, fatal UTF-8, and file/final limits", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "invalid.bin"), Uint8Array.from([0xff, 0xfe]));
    await writeFile(join(cwd, "large.txt"), "123456");
    await mkdir(join(cwd, "directory"));
    await symlink(outside, join(cwd, "escape"));
    const policy = await WorkspacePathPolicy.create(cwd);
    const registry = new ToolRegistry([createEditFileTool({ policy, maxBytes: 5 })]);

    const invalid = await registry.execute(call("invalid", "invalid.bin", "x", "y"), { confirmation: () => "y" });
    assert.equal(invalid.status, "error");
    assert.equal(invalid.code, "invalid_utf8");
    const large = await registry.execute(call("large", "large.txt", "x", "y"), { confirmation: () => "y" });
    assert.equal(large.status, "error");
    assert.equal(large.code, "content_too_large");
    const directory = await registry.execute(call("directory", "directory", "x", "y"), { confirmation: () => "y" });
    assert.equal(directory.status, "error");
    assert.equal(directory.code, "not_a_file");
    const escape = await registry.execute(call("escape", "escape/new.txt", "x", "y"), { confirmation: () => "y" });
    assert.equal(escape.status, "error");
    assert.equal(escape.code, "path_outside_workspace");

    await writeFile(join(cwd, "final.txt"), "1234a", "utf8");
    const finalTooLarge = await registry.execute(call("final", "final.txt", "a", "12345"), { confirmation: () => "y" });
    assert.equal(finalTooLarge.status, "error");
    assert.equal(finalTooLarge.code, "final_content_too_large");
    assert.equal(await readFile(join(cwd, "final.txt"), "utf8"), "1234a");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("edit_file rejects a FIFO without waiting for a writer", { skip: process.platform === "win32" }, async () => {
  const cwd = await temporaryWorkspace();
  let timer: NodeJS.Timeout | undefined;
  try {
    const fifo = join(cwd, "pipe");
    await execFileAsync("mkfifo", [fifo]);
    const registry = new ToolRegistry([createEditFileTool({ cwd })]);
    const result = await Promise.race([
      registry.execute(call("fifo", "pipe", "x", "y"), { confirmation: () => "y" }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("FIFO edit waited for a writer")), 1_000);
      }),
    ]);
    assert.equal(result.status, "error");
    assert.equal(result.code, "not_a_file");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await rm(cwd, { recursive: true, force: true });
  }
});

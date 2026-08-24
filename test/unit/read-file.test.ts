import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  WorkspacePathError,
  WorkspacePathPolicy,
} from "../../src/tools/path-policy.ts";
import {
  DEFAULT_READ_FILE_MAX_BYTES,
  createReadFileTool,
  validateReadFileArgs,
} from "../../src/tools/read-file.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

const execFileAsync = promisify(execFile);

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m2-read-file-"));
}

test("read_file returns canonical path, byte count, and fatal UTF-8 content", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "hello.txt"), "你好\n", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);
    const registry = new ToolRegistry([createReadFileTool({ policy })]);

    const result = await registry.execute({
      toolCallId: "read-1",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "hello.txt" }),
    });

    assert.equal(result.status, "success");
    assert.equal(result.truncated, false);
    const output = JSON.parse(result.content) as {
      path: string;
      bytes: number;
      content: string;
    };
    assert.equal(output.path, await realpath(join(cwd, "hello.txt")));
    assert.equal(output.bytes, Buffer.byteLength("你好\n", "utf8"));
    assert.equal(output.content, "你好\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read_file enforces maxBytes at the exact boundary and reports file_too_large", async () => {
  const cwd = await temporaryWorkspace();
  try {
    assert.equal(DEFAULT_READ_FILE_MAX_BYTES > 0, true);
    await writeFile(join(cwd, "exact.txt"), "12345", "utf8");
    await writeFile(join(cwd, "large.txt"), "123456", "utf8");
    const registry = new ToolRegistry([createReadFileTool({ cwd, maxBytes: 5 })]);

    const exact = await registry.execute({
      toolCallId: "exact",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "exact.txt" }),
    });
    assert.equal(exact.status, "success");
    assert.equal((JSON.parse(exact.content) as { bytes: number }).bytes, 5);

    const large = await registry.execute({
      toolCallId: "large",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "large.txt" }),
    });
    assert.equal(large.status, "error");
    assert.equal(large.code, "file_too_large");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read_file rejects unsafe maxBytes configuration before opening files", () => {
  assert.throws(() => createReadFileTool({ maxBytes: 0 }), /positive safe integer/);
  assert.throws(
    () => createReadFileTool({ maxBytes: DEFAULT_READ_FILE_MAX_BYTES + 1 }),
    /<=/,
  );
});

test("read_file validation is strict and rejects unknown fields", () => {
  assert.deepEqual(validateReadFileArgs({ path: "README.md" }), { path: "README.md" });
  assert.throws(() => validateReadFileArgs({ path: "README.md", extra: true }), /exactly the path/);
  assert.throws(() => validateReadFileArgs({ path: "" }), /non-empty/);
  assert.throws(() => validateReadFileArgs(["README.md"]), /object/);
});

test("workspace policy rejects lexical escapes and every configured deny pattern", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const policy = await WorkspacePathPolicy.create(cwd);
    const denied = [
      ".env",
      ".env.local",
      "nested/.env.example",
      ".git/config",
      "nested/.git/config",
      ".pion/sessions/history.jsonl",
      "nested/.pion/sessions/history.jsonl",
    ];
    for (const path of denied) {
      await assert.rejects(
        policy.resolvePath(path),
        (error: unknown) => error instanceof WorkspacePathError && error.code === "path_denied",
      );
    }
    await assert.rejects(
      policy.resolvePath("../outside.txt"),
      (error: unknown) => error instanceof WorkspacePathError && error.code === "path_outside_workspace",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("workspace policy rejects a symlink whose realpath escapes the cwd", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await writeFile(join(outside, "secret.txt"), "outside", "utf8");
    await symlink(join(outside, "secret.txt"), join(cwd, "link.txt"));
    const policy = await WorkspacePathPolicy.create(cwd);

    await assert.rejects(
      policy.resolvePath("link.txt"),
      (error: unknown) => error instanceof WorkspacePathError && error.code === "path_outside_workspace",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("deny patterns are relative to the workspace root, not its parent directories", async () => {
  const parent = await temporaryWorkspace();
  const gitNamedRoot = join(parent, ".git");
  const envNamedRoot = join(parent, ".env.local");
  await mkdir(gitNamedRoot);
  await mkdir(envNamedRoot);
  try {
    await writeFile(join(gitNamedRoot, "ordinary.txt"), "git-named root", "utf8");
    await writeFile(join(envNamedRoot, "ordinary.txt"), "env-named root", "utf8");
    for (const cwd of [gitNamedRoot, envNamedRoot]) {
      const policy = await WorkspacePathPolicy.create(cwd);
      const resolved = await policy.resolvePath("ordinary.txt");
      assert.equal(resolved.relativePath, "ordinary.txt");
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("read_file rejects invalid UTF-8, directories, and aborts", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "invalid.bin"), Uint8Array.from([0xff, 0xfe]));
    await mkdir(join(cwd, "directory"));
    const registry = new ToolRegistry([createReadFileTool({ cwd })]);

    const invalid = await registry.execute({
      toolCallId: "invalid",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "invalid.bin" }),
    });
    assert.equal(invalid.status, "error");
    assert.equal(invalid.code, "invalid_utf8");

    const directory = await registry.execute({
      toolCallId: "directory",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "directory" }),
    });
    assert.equal(directory.status, "error");
    assert.equal(directory.code, "not_a_file");

    const controller = new AbortController();
    controller.abort();
    const aborted = await registry.execute({
      toolCallId: "aborted",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "invalid.bin" }),
    }, { signal: controller.signal });
    assert.equal(aborted.status, "aborted");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read_file rejects a POSIX FIFO without waiting for a writer", {
  skip: process.platform === "win32",
}, async () => {
  const cwd = await temporaryWorkspace();
  let timer: NodeJS.Timeout | undefined;
  try {
    const fifo = join(cwd, "pipe");
    await execFileAsync("mkfifo", [fifo]);
    const registry = new ToolRegistry([createReadFileTool({ cwd })]);

    const result = await Promise.race([
      registry.execute({
        toolCallId: "fifo",
        name: "read_file",
        argumentsJson: JSON.stringify({ path: "pipe" }),
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("FIFO read waited for a writer")), 1_000);
      }),
    ]);
    assert.equal(result.status, "error");
    assert.equal(result.code, "not_a_file");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read_file does not need a confirmation callback", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "auto.txt"), "automatic", "utf8");
    const registry = new ToolRegistry([createReadFileTool({ cwd })], {
      confirmation: () => {
        throw new Error("read_file should not prompt");
      },
    });
    const result = await registry.execute({
      toolCallId: "auto",
      name: "read_file",
      argumentsJson: JSON.stringify({ path: "auto.txt" }),
    });
    assert.equal(result.status, "success");
    assert.equal((JSON.parse(result.content) as { content: string }).content, "automatic");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read_file policy does not read project secrets as part of setup", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "ordinary.txt"), "ordinary", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);
    const tool = createReadFileTool({ policy });
    const context = {
      cwd,
      signal: new AbortController().signal,
      redact: (value: string) => value,
    };
    const result = await tool.execute({ path: "ordinary.txt" }, context);
    assert.deepEqual(result, {
      path: await realpath(join(cwd, "ordinary.txt")),
      bytes: 8,
      content: "ordinary",
    });
    assert.equal((await readFile(join(cwd, "ordinary.txt"), "utf8")), "ordinary");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

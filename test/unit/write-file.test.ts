import assert from "node:assert/strict";
import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FileToolError,
  writeAtomically,
} from "../../src/tools/atomic-write.ts";
import {
  createWriteFileTool,
  describeWriteTarget,
  validateWriteFileArgs,
} from "../../src/tools/write-file.ts";
import { WorkspacePathPolicy } from "../../src/tools/path-policy.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-write-file-"));
}

function call(toolCallId: string, path: string, content: string) {
  return {
    toolCallId,
    name: "write_file",
    argumentsJson: JSON.stringify({ path, content }),
  } as const;
}

test("write_file requires exact arguments and bounds content", () => {
  assert.deepEqual(validateWriteFileArgs({ path: "a.txt", content: "ok" }), {
    path: "a.txt",
    content: "ok",
  });
  assert.throws(() => validateWriteFileArgs({ path: "a.txt", content: "ok", extra: true }), /exactly/);
  assert.throws(() => validateWriteFileArgs({ path: "", content: "ok" }), /non-empty/);
  assert.throws(() => validateWriteFileArgs({ path: "a.txt", content: 1 }), /string/);
  assert.throws(
    () => validateWriteFileArgs({ path: "a.txt", content: "12345" }, 4),
    (error: unknown) => error instanceof FileToolError && error.code === "content_too_large",
  );
});

test("write confirmation is synchronous, generic, and existence-blind", () => {
  const target = describeWriteTarget(
    { path: "missing/created.txt", content: "你好" },
    { cwd: "/tmp/workspace" },
  );
  assert.equal(target, "create-or-overwrite /tmp/workspace/missing/created.txt (6 bytes)");
});

test("write_file denial and confirmation abort do not create parents or touch the target", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const tool = createWriteFileTool({ cwd });
    const registry = new ToolRegistry([tool]);
    const denied = await registry.execute(call("denied", "missing/denied.txt", "no"), {
      confirmation: () => "n",
    });
    assert.equal(denied.status, "denied");
    await assert.rejects(lstat(join(cwd, "missing")), { code: "ENOENT" });

    const controller = new AbortController();
    const aborted = await registry.execute(call("aborted", "missing/aborted.txt", "no"), {
      signal: controller.signal,
      confirmation: async () => {
        controller.abort();
        return "y";
      },
    });
    assert.equal(aborted.status, "aborted");
    await assert.rejects(lstat(join(cwd, "missing")), { code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file defaults to denied without a confirmation callback", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const registry = new ToolRegistry([createWriteFileTool({ cwd })]);
    const result = await registry.execute(call("no-callback", "created.txt", "no"));
    assert.equal(result.status, "denied");
    await assert.rejects(lstat(join(cwd, "created.txt")), { code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file reports an oversized payload with a stable code before filesystem work", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const registry = new ToolRegistry([createWriteFileTool({ cwd, maxBytes: 4 })]);
    const result = await registry.execute(call("large", "missing/file.txt", "12345"), {
      confirmation: () => "y",
    });
    assert.equal(result.status, "error");
    assert.equal(result.code, "content_too_large");
    await assert.rejects(lstat(join(cwd, "missing")), { code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file creates missing parents, atomically writes, and overwrites regular files", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const registry = new ToolRegistry([createWriteFileTool({ cwd })]);
    const created = await registry.execute(call("create", "nested/new.txt", "first"), {
      confirmation: () => "Y",
    });
    assert.equal(created.status, "success");
    assert.equal(JSON.parse(created.content).created, true);
    assert.equal(await readFile(join(cwd, "nested/new.txt"), "utf8"), "first");

    await writeFile(join(cwd, "nested/new.txt"), "old", "utf8");
    const overwritten = await registry.execute(call("overwrite", "nested/new.txt", "second"), {
      confirmation: () => "y",
    });
    assert.equal(overwritten.status, "success");
    assert.equal(JSON.parse(overwritten.content).created, false);
    assert.equal(await readFile(join(cwd, "nested/new.txt"), "utf8"), "second");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file preserves an existing POSIX mode and new files honor 0666 plus umask", {
  skip: process.platform === "win32",
}, async () => {
  const cwd = await temporaryWorkspace();
  try {
    const existing = join(cwd, "existing.txt");
    await writeFile(existing, "before", { mode: 0o640 });
    const registry = new ToolRegistry([createWriteFileTool({ cwd })]);
    const overwritten = await registry.execute(call("mode-overwrite", "existing.txt", "after"), {
      confirmation: () => "y",
    });
    assert.equal(overwritten.status, "success");
    assert.equal(JSON.parse(overwritten.content).created, false);
    assert.equal((await stat(existing)).mode & 0o7777, 0o640);

    const createdPath = join(cwd, "new.txt");
    const created = await registry.execute(call("mode-create", "new.txt", "new"), {
      confirmation: () => "y",
    });
    assert.equal(created.status, "success");
    assert.equal(JSON.parse(created.content).created, true);
    const expectedMode = 0o666 & ~process.umask() & 0o777;
    assert.equal((await stat(createdPath)).mode & 0o777, expectedMode);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write_file rejects deny paths, lexical escapes, symlink escapes, and non-regular targets", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await symlink(outside, join(cwd, "escape"));
    await mkdir(join(cwd, "directory"));
    const policy = await WorkspacePathPolicy.create(cwd);
    const registry = new ToolRegistry([createWriteFileTool({ policy })]);
    for (const [id, path] of [
      ["deny-env", ".env.local"],
      ["deny-git", ".git/config"],
      ["deny-session", ".pion/sessions/a.jsonl"],
      ["escape", "../outside.txt"],
      ["symlink", "escape/new.txt"],
      ["directory", "directory"],
    ] as const) {
      const result = await registry.execute(call(id, path, "blocked"), { confirmation: () => "y" });
      assert.equal(result.status, "error");
      assert.equal(result.code === "path_denied"
        || result.code === "path_outside_workspace"
        || result.code === "not_a_file", true);
    }
    await assert.rejects(lstat(join(outside, "new.txt")), { code: "ENOENT" });
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("atomic write cleans its temp file when commit fails", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await mkdir(join(cwd, "destination"));
    const controller = new AbortController();
    await assert.rejects(
      writeAtomically(join(cwd, "destination"), Buffer.from("x"), controller.signal),
      (error: unknown) => error instanceof FileToolError && error.code === "write_failed",
    );
    const entries = await readdir(cwd);
    assert.deepEqual(entries, ["destination"]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

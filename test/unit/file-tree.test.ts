import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { walkFileTree } from "../../src/tools/file-tree.ts";
import { WorkspacePathPolicy } from "../../src/tools/path-policy.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-file-tree-"));
}

test("file tree traversal is deterministic, bounded, and does not follow symlinks", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await mkdir(join(cwd, "z"));
    await mkdir(join(cwd, "node_modules"));
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, "z", "b.txt"), "b", "utf8");
    await writeFile(join(cwd, "z", "a.txt"), "a", "utf8");
    await writeFile(join(cwd, "node_modules", "ignored.js"), "ignored", "utf8");
    await symlink(join(cwd, "z"), join(cwd, "link"));
    await writeFile(join(cwd, ".env.local"), "secret", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);

    const result = await walkFileTree(".", { policy });
    assert.deepEqual(result.entries.map((entry) => [entry.relativePath, entry.type]), [
      ["link", "symlink"],
      ["z", "directory"],
      ["z/a.txt", "file"],
      ["z/b.txt", "file"],
    ]);
    assert.equal(result.truncated, false);

    const direct = await walkFileTree(".", { policy, recursive: false });
    assert.deepEqual(direct.entries.map((entry) => [entry.relativePath, entry.type]), [
      ["link", "symlink"],
      ["z", "directory"],
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file tree entry limit is finite and reports truncation", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "a.txt"), "a", "utf8");
    await writeFile(join(cwd, "b.txt"), "b", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);
    const result = await walkFileTree(".", { policy, maxEntries: 1 });
    assert.equal(result.entries.length, 1);
    assert.equal(result.truncated, true);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("file tree checks cooperative caller abort before touching a directory", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "a.txt"), "a", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      walkFileTree(".", { policy, signal: controller.signal }),
      (error: unknown) => error instanceof Error && error.name === "ToolAbortError",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

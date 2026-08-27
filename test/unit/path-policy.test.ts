import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isDeniedWorkspacePath,
  WorkspacePathError,
  WorkspacePathPolicy,
} from "../../src/tools/path-policy.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-path-policy-"));
}

test("path policy authorizes a complete missing tail for future writes", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const policy = await WorkspacePathPolicy.create(cwd);
    const resolved = await policy.resolvePath("nested/new/file.txt", undefined, { allowMissing: true });
    assert.equal(resolved.relativePath, "nested/new/file.txt");
    assert.equal(resolved.absolutePath.endsWith(join("nested", "new", "file.txt")), true);
    await assert.rejects(
      policy.resolvePath("nested/new/file.txt"),
      (error: unknown) => error instanceof WorkspacePathError && error.code === "path_not_found",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("missing write tail still rejects a symlinked parent escaping the workspace", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await symlink(outside, join(cwd, "escape"));
    const policy = await WorkspacePathPolicy.create(cwd);
    await assert.rejects(
      policy.resolvePath("escape/new.txt", undefined, { allowMissing: true }),
      (error: unknown) => error instanceof WorkspacePathError && error.code === "path_outside_workspace",
    );
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("deny predicate is centralized and remains relative to the workspace root", () => {
  assert.equal(isDeniedWorkspacePath(".env"), true);
  assert.equal(isDeniedWorkspacePath("src/.env.local"), true);
  assert.equal(isDeniedWorkspacePath(".git/config"), true);
  assert.equal(isDeniedWorkspacePath(".pion/sessions/history.jsonl"), true);
  assert.equal(isDeniedWorkspacePath("ordinary/.env-file"), false);
  assert.equal(isDeniedWorkspacePath("ordinary/node_modules/file.js"), false);
});

test("a workspace whose own name matches a deny basename remains usable", async () => {
  const parent = await temporaryWorkspace();
  const cwd = join(parent, ".git");
  await mkdir(cwd);
  try {
    await writeFile(join(cwd, "ordinary.txt"), "ordinary", "utf8");
    const policy = await WorkspacePathPolicy.create(cwd);
    const resolved = await policy.resolvePath("ordinary.txt");
    assert.equal(resolved.relativePath, "ordinary.txt");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

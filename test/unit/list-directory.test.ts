import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  createListDirectoryTool,
  validateListDirectoryArgs,
} from "../../src/tools/list-directory.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-list-directory-"));
}

const execFileAsync = promisify(execFile);

function call(
  argumentsValue: unknown,
  toolCallId = "list-1",
): { toolCallId: string; name: "list_directory"; argumentsJson: string } {
  return {
    toolCallId,
    name: "list_directory",
    argumentsJson: JSON.stringify(argumentsValue),
  };
}

test("list_directory is deterministic, bounded, and does not follow symlinks", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await mkdir(join(cwd, "alpha", "nested"), { recursive: true });
    await mkdir(join(cwd, "node_modules"));
    await mkdir(join(cwd, ".git"));
    await writeFile(join(cwd, "alpha", "z.txt"), "z", "utf8");
    await writeFile(join(cwd, "alpha", "a.txt"), "a", "utf8");
    await writeFile(join(cwd, "alpha", "nested", "deep.txt"), "deep", "utf8");
    await writeFile(join(cwd, "node_modules", "ignored.js"), "ignored", "utf8");
    await writeFile(join(cwd, ".git", "config"), "ignored", "utf8");
    await writeFile(join(cwd, ".env.local"), "secret", "utf8");
    await symlink(join(cwd, "alpha"), join(cwd, "link"));

    const registry = new ToolRegistry([createListDirectoryTool({ cwd })]);
    const direct = await registry.execute(call({}));
    assert.equal(direct.status, "success");
    const directOutput = JSON.parse(direct.content) as {
      path: string;
      entries: Array<{ path: string; type: string; size?: number }>;
      truncated: boolean;
    };
    assert.equal(directOutput.path, await realpath(cwd));
    assert.deepEqual(directOutput.entries, [
      { path: "alpha", type: "directory" },
      { path: "link", type: "symlink" },
    ]);
    assert.equal(directOutput.truncated, false);

    const recursive = await registry.execute(call({ recursive: true }, "list-recursive"));
    assert.equal(recursive.status, "success");
    const recursiveOutput = JSON.parse(recursive.content) as {
      entries: Array<{ path: string; type: string; size?: number }>;
    };
    assert.deepEqual(recursiveOutput.entries, [
      { path: "alpha", type: "directory" },
      { path: "alpha/a.txt", type: "file", size: 1 },
      { path: "alpha/nested", type: "directory" },
      { path: "alpha/nested/deep.txt", type: "file", size: 4 },
      { path: "alpha/z.txt", type: "file", size: 1 },
      { path: "link", type: "symlink" },
    ]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("list_directory rejects unsafe roots, files, and symlink roots", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    await mkdir(join(cwd, "directory"));
    await writeFile(join(cwd, "file.txt"), "file", "utf8");
    await mkdir(join(outside, "outside"));
    await symlink(join(outside, "outside"), join(cwd, "escape"));
    await symlink(join(cwd, "directory"), join(cwd, "inside-link"));
    const registry = new ToolRegistry([createListDirectoryTool({ cwd })]);

    const file = await registry.execute(call({ path: "file.txt" }, "list-file"));
    assert.equal(file.status, "error");
    assert.equal(file.code, "not_a_directory");

    const escape = await registry.execute(call({ path: "escape" }, "list-escape"));
    assert.equal(escape.status, "error");
    assert.equal(escape.code, "path_outside_workspace");

    const symlinkRoot = await registry.execute(call({ path: "inside-link" }, "list-link"));
    assert.equal(symlinkRoot.status, "error");
    assert.equal(symlinkRoot.code, "not_a_directory");

    const denied = await registry.execute(call({ path: ".env" }, "list-denied"));
    assert.equal(denied.status, "error");
    assert.equal(denied.code, "path_denied");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("list_directory enforces entry, payload, deadline, and caller abort limits", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "a.txt"), "a", "utf8");
    await writeFile(join(cwd, "b.txt"), "b", "utf8");
    await writeFile(join(cwd, "c.txt"), "c", "utf8");

    const limited = new ToolRegistry([createListDirectoryTool({
      cwd,
      maxEntries: 2,
      maxPayloadBytes: 512,
    })]);
    const result = await limited.execute(call({}, "list-limit"));
    assert.equal(result.status, "success");
    assert.equal(result.truncated, false);
    const output = JSON.parse(result.content) as { entries: unknown[]; truncated: boolean };
    assert.equal(output.entries.length, 2);
    assert.equal(output.truncated, true);
    assert.equal(Buffer.byteLength(result.content, "utf8") > 0, true);
    assert.doesNotThrow(() => JSON.parse(result.content));

    const timedOut = new ToolRegistry([createListDirectoryTool({ cwd, deadlineMs: 0 })]);
    const timeout = await timedOut.execute(call({}, "list-timeout"));
    assert.equal(timeout.status, "error");
    assert.equal(timeout.code, "timeout");

    const controller = new AbortController();
    controller.abort();
    const aborted = await limited.execute(call({}, "list-abort"), { signal: controller.signal });
    assert.equal(aborted.status, "aborted");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("list_directory validates only its declared arguments and runs without confirmation", async () => {
  assert.deepEqual(validateListDirectoryArgs({}), { path: ".", recursive: false });
  assert.deepEqual(validateListDirectoryArgs({ path: "src", recursive: true }), {
    path: "src",
    recursive: true,
  });
  assert.throws(() => validateListDirectoryArgs(undefined), /object/);
  assert.throws(() => validateListDirectoryArgs({ extra: true }), /unknown/);
  assert.throws(() => validateListDirectoryArgs({ path: "" }), /non-empty/);
  assert.throws(() => validateListDirectoryArgs({ recursive: "yes" }), /boolean/);

  const cwd = await temporaryWorkspace();
  try {
    const registry = new ToolRegistry([createListDirectoryTool({ cwd })], {
      confirmation: () => {
        throw new Error("list_directory should not prompt");
      },
    });
    const result = await registry.execute(call({}, "list-auto"));
    assert.equal(result.status, "success");
    assert.deepEqual(JSON.parse(result.content), {
      path: await realpath(cwd),
      recursive: false,
      entries: [],
      skipped: 0,
      truncated: false,
      truncationReason: null,
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("list_directory reports a special filesystem entry as other without opening it", {
  skip: process.platform === "win32",
}, async () => {
  const cwd = await temporaryWorkspace();
  try {
    await execFileAsync("mkfifo", [join(cwd, "pipe")]);
    const registry = new ToolRegistry([createListDirectoryTool({ cwd })]);
    const result = await registry.execute(call({}, "list-special"));
    assert.equal(result.status, "success");
    const output = JSON.parse(result.content) as {
      entries: Array<{ path: string; type: string }>;
    };
    assert.deepEqual(output.entries, [{ path: "pipe", type: "other" }]);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

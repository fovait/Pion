import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ToolCall, ToolResult } from "../../src/agent/messages.ts";
import { createCodingToolDefinitions } from "../../src/tools/coding-tools.ts";
import { ToolRegistry } from "../../src/tools/registry.ts";

async function temporaryWorkspace(): Promise<string> {
  return mkdtemp(join(tmpdir(), "pion-m3-coding-tools-"));
}

function call(name: string, argumentsValue: unknown, toolCallId = `${name}-1`): ToolCall {
  return {
    toolCallId,
    name,
    argumentsJson: JSON.stringify(argumentsValue),
  };
}

function parseContent(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content) as Record<string, unknown>;
}

async function registryFor(
  cwd: string,
  confirmation?: () => string,
): Promise<ToolRegistry> {
  const definitions = await createCodingToolDefinitions({ cwd });
  return new ToolRegistry(definitions, { cwd, confirmation });
}

test("coding-tool assembly exposes exactly seven projected specs in stable order", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const registry = await registryFor(cwd);
    const specs = registry.getToolSpecs();

    assert.deepEqual(
      specs.map((spec) => spec.name),
      [
        "read_file",
        "list_directory",
        "grep",
        "write_file",
        "edit_file",
        "run_command",
        "web_fetch",
      ],
    );
    assert.equal(specs.length, 7);
    for (const spec of specs) {
      assert.deepEqual(Object.keys(spec).sort(), ["description", "name", "parameters"]);
      assert.equal("execute" in spec, false);
      assert.equal("validate" in spec, false);
      assert.equal("confirmation" in spec, false);
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("read/list/grep execute without asking for confirmation", async () => {
  const cwd = await temporaryWorkspace();
  try {
    await writeFile(join(cwd, "hello.txt"), "hello from Pion\n", "utf8");
    const registry = await registryFor(cwd, () => {
      throw new Error("readonly tools must not request confirmation");
    });

    const read = await registry.execute(call("read_file", { path: "hello.txt" }));
    const list = await registry.execute(call("list_directory", { path: "." }, "list-1"));
    const grep = await registry.execute(call("grep", {
      pattern: "hello",
      path: "hello.txt",
      mode: "literal",
      case_sensitive: true,
      recursive: false,
    }, "grep-1"));

    assert.equal(read.status, "success");
    assert.equal(parseContent(read).content, "hello from Pion\n");
    assert.equal(list.status, "success");
    assert.equal(grep.status, "success");
    assert.equal((parseContent(grep).matches as unknown[]).length, 1);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("confirmed tools default to denied and leave every side-effect target unchanged", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const editablePath = join(cwd, "editable.txt");
    await writeFile(editablePath, "before\n", "utf8");
    const registry = await registryFor(cwd);

    const write = await registry.execute(call("write_file", {
      path: "nested/new.txt",
      content: "must not be written",
    }));
    const edit = await registry.execute(call("edit_file", {
      path: "editable.txt",
      old_text: "before",
      new_text: "must not be applied",
    }, "edit-1"));
    const run = await registry.execute(call("run_command", {
      command: "printf denied > run-marker.txt",
    }, "run-1"));
    const web = await registry.execute(call("web_fetch", {
      url: "http://127.0.0.1:1/should-not-request",
    }, "web-1"));

    for (const result of [write, edit, run, web]) {
      assert.equal(result.status, "denied");
      assert.equal(result.code, "confirmation_denied");
    }
    await assert.rejects(access(join(cwd, "nested", "new.txt")));
    await assert.rejects(access(join(cwd, "run-marker.txt")));
    assert.equal(await readFile(editablePath, "utf8"), "before\n");
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("write, edit, and a safe command form the smallest approved execution loop", async () => {
  const cwd = await temporaryWorkspace();
  try {
    const registry = await registryFor(cwd, () => "y");
    const write = await registry.execute(call("write_file", {
      path: "nested/file.txt",
      content: "before\n",
    }));
    assert.equal(write.status, "success");
    assert.equal(parseContent(write).created, true);

    const edit = await registry.execute(call("edit_file", {
      path: "nested/file.txt",
      old_text: "before",
      new_text: "after",
    }, "edit-approved"));
    assert.equal(edit.status, "success");
    assert.equal(parseContent(edit).replacements, 1);
    assert.equal(await readFile(join(cwd, "nested", "file.txt"), "utf8"), "after\n");

    const run = await registry.execute(call("run_command", {
      command: "printf approved",
    }, "run-approved"));
    assert.equal(run.status, "success");
    assert.equal(parseContent(run).stdout, "approved");
    assert.equal(parseContent(run).exitCode, 0);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("all local search tools share the workspace deny and escape policy", async () => {
  const cwd = await temporaryWorkspace();
  const outside = await temporaryWorkspace();
  try {
    const registry = await registryFor(cwd);
    const denied = await registry.execute(call("read_file", { path: ".env" }, "read-denied"));
    const escaped = await registry.execute(call("list_directory", {
      path: outside,
    }, "list-escaped"));
    const nestedDenied = await registry.execute(call("grep", {
      pattern: "secret",
      path: ".git",
    }, "grep-denied"));

    assert.equal(denied.status, "error");
    assert.equal(denied.code, "path_denied");
    assert.equal(escaped.status, "error");
    assert.equal(escaped.code, "path_outside_workspace");
    assert.equal(nestedDenied.status, "error");
    assert.equal(nestedDenied.code, "path_denied");
  } finally {
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

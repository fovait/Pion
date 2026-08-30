import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { findLatestSessionId } from "../../src/session/catalog.ts";
import { SessionError } from "../../src/session/types.ts";

async function workspace(t: TestContext): Promise<string> {
  const cwd = await mkdtemp(join(tmpdir(), "pion-catalog-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

async function sessions(cwd: string): Promise<string> {
  const directory = join(cwd, ".pion", "sessions");
  await mkdir(directory, { recursive: true });
  return directory;
}

function isSessionError(error: unknown): boolean {
  return error instanceof SessionError && error.code === "session_error";
}

test("missing storage is an empty catalog and does not create directories", async (t) => {
  const cwd = await workspace(t);
  assert.equal(await findLatestSessionId({ cwd }), undefined);
  await assert.rejects(() => lstat(join(cwd, ".pion")), { code: "ENOENT" });
});

test("selects newest session, then lexically smallest id on equal mtime", async (t) => {
  const cwd = await workspace(t);
  const directory = await sessions(cwd);
  const early = join(directory, "z-last.jsonl");
  const firstTie = join(directory, "a-first.jsonl");
  const latest = join(directory, "m-latest.jsonl");
  await Promise.all([writeFile(early, ""), writeFile(firstTie, ""), writeFile(latest, "")]);
  await utimes(early, 100, 100);
  await utimes(firstTie, 200, 200);
  await utimes(latest, 300, 300);
  assert.equal(await findLatestSessionId({ cwd }), "m-latest");
  await utimes(latest, 200, 200);
  assert.equal(await findLatestSessionId({ cwd }), "a-first");
});

test("ignores invalid names, extensions, directories, and symlink entries", async (t) => {
  const cwd = await workspace(t);
  const directory = await sessions(cwd);
  await writeFile(join(directory, "good.jsonl"), "");
  await Promise.all([
    writeFile(join(directory, "invalid!.jsonl"), ""),
    writeFile(join(directory, "wrong.txt"), ""),
    mkdir(join(directory, "folder.jsonl")),
  ]);
  if (process.platform !== "win32") {
    await symlink(join(directory, "good.jsonl"), join(directory, "link.jsonl"));
  }
  assert.equal(await findLatestSessionId({ cwd }), "good");
});

test("rejects symlink or non-directory storage components", async (t) => {
  const pionLinkCwd = await workspace(t);
  const target = await workspace(t);
  await mkdir(join(target, "pion-target"));
  if (process.platform !== "win32") {
    await symlink(join(target, "pion-target"), join(pionLinkCwd, ".pion"));
    await assert.rejects(() => findLatestSessionId({ cwd: pionLinkCwd }), isSessionError);
  }

  const fileCwd = await workspace(t);
  await writeFile(join(fileCwd, ".pion"), "not a directory");
  await assert.rejects(() => findLatestSessionId({ cwd: fileCwd }), isSessionError);

  const sessionsLinkCwd = await workspace(t);
  await mkdir(join(sessionsLinkCwd, ".pion"));
  if (process.platform !== "win32") {
    await symlink(join(target, "pion-target"), join(sessionsLinkCwd, ".pion", "sessions"));
    await assert.rejects(() => findLatestSessionId({ cwd: sessionsLinkCwd }), isSessionError);
  }
});

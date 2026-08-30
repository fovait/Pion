#!/usr/bin/env node

import { resolve } from "node:path";
import { runCli } from "./cli/main.ts";

async function main(): Promise<void> {
  try {
    process.loadEnvFile(resolve(process.cwd(), ".env"));
  } catch (error: unknown) {
    if (!isMissingEnvFileError(error)) {
      process.stderr.write("configuration error: unable to load .env\n");
      process.exitCode = 2;
      return;
    }
  }

  const exitCode = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    apiKey: process.env.DEEPSEEK_API_KEY,
    model: process.env.DEEPSEEK_MODEL,
    streams: {
      stdin: process.stdin,
      stdout: process.stdout,
      stderr: process.stderr,
    },
    terminal: process.stdin.isTTY,
  });
  process.exitCode = exitCode;
}

function isMissingEnvFileError(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error as { readonly code?: unknown }).code === "ENOENT";
}

void main().catch(() => {
  process.stderr.write("internal error\n");
  process.exitCode = 1;
});

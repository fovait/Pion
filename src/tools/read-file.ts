import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { WorkspacePathPolicy, type ResolvedWorkspacePath } from "./path-policy.ts";
import type { ToolDefinition, ToolExecutionContext } from "./registry.ts";
import type { JsonSchema } from "../llm/types.ts";

export interface ReadFileArgs {
  readonly path: string;
}

export interface ReadFileOutput {
  readonly path: string;
  readonly bytes: number;
  readonly content: string;
}

export interface ReadFileToolOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly maxBytes?: number;
}

export const DEFAULT_READ_FILE_MAX_BYTES = 256 * 1024;

export class ReadFileError extends Error {
  readonly code: "not_a_file" | "invalid_utf8" | "file_too_large";

  constructor(
    code: "not_a_file" | "invalid_utf8" | "file_too_large",
    message: string,
  ) {
    super(message);
    this.name = "ReadFileError";
    this.code = code;
  }
}

const READ_FILE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Workspace-relative or absolute file path." },
  },
  required: ["path"],
  additionalProperties: false,
};

export const READ_FILE_SPEC = {
  name: "read_file",
  description: "Read a UTF-8 text file inside the trusted workspace.",
  parameters: READ_FILE_PARAMETERS,
};

/**
 * Construct the M2 minimal read-only tool. The policy is represented as a
 * promise so callers can construct a registry synchronously while cwd is still
 * canonicalized with fs.realpath before the first read.
 */
export function createReadFileTool(
  options: ReadFileToolOptions = {},
): ToolDefinition<ReadFileArgs> {
  const maxBytes = normalizeReadFileMaxBytes(options.maxBytes);
  let policyPromise: Promise<WorkspacePathPolicy> | undefined;
  const getPolicy = (contextCwd: string): Promise<WorkspacePathPolicy> => {
    policyPromise ??= options.policy === undefined
      ? WorkspacePathPolicy.create(options.cwd ?? contextCwd)
      : Promise.resolve(options.policy);
    return policyPromise;
  };

  return {
    ...READ_FILE_SPEC,
    confirmation: { type: "never" },
    validate: validateReadFileArgs,
    execute: async (args: ReadFileArgs, context: ToolExecutionContext): Promise<ReadFileOutput> => {
      context.signal.throwIfAborted();
      const policy = await getPolicy(context.cwd);
      const resolved = await policy.resolvePath(args.path, context.signal);
      context.signal.throwIfAborted();
      return readResolvedFile(resolved, context, maxBytes);
    },
  };
}

export function validateReadFileArgs(value: unknown): ReadFileArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "path") {
    throw new TypeError("arguments must contain exactly the path field");
  }
  if (typeof value.path !== "string" || value.path.length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  return { path: value.path };
}

async function readResolvedFile(
  resolved: ResolvedWorkspacePath,
  context: ToolExecutionContext,
  maxBytes: number,
): Promise<ReadFileOutput> {
  context.signal.throwIfAborted();
  // O_NONBLOCK prevents opening a POSIX FIFO from waiting for a writer. The
  // same handle is then fstat'ed before any read so only regular files enter
  // the bounded read loop.
  const handle = await open(
    resolved.realPath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    context.signal.throwIfAborted();
    const fileStats = await handle.stat();
    context.signal.throwIfAborted();
    if (!fileStats.isFile()) {
      throw new ReadFileError("not_a_file", `target is not a regular file: ${resolved.realPath}`);
    }

    if (fileStats.size > maxBytes) {
      throw new ReadFileError(
        "file_too_large",
        `file exceeds the ${maxBytes}-byte read limit: ${resolved.realPath}`,
      );
    }

    // The extra byte detects growth after stat without ever allocating based
    // on an untrusted current file size or reading without a finite bound.
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let bytesReadTotal = 0;
    let position = 0;
    while (bytesReadTotal < buffer.byteLength) {
      context.signal.throwIfAborted();
      const read = await handle.read(
        buffer,
        bytesReadTotal,
        buffer.byteLength - bytesReadTotal,
        position,
      );
      context.signal.throwIfAborted();
      if (read.bytesRead === 0) {
        break;
      }
      bytesReadTotal += read.bytesRead;
      position += read.bytesRead;
      if (bytesReadTotal > maxBytes) {
        throw new ReadFileError(
          "file_too_large",
          `file exceeds the ${maxBytes}-byte read limit: ${resolved.realPath}`,
        );
      }
    }

    context.signal.throwIfAborted();
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(
        buffer.subarray(0, bytesReadTotal),
      );
    } catch (error: unknown) {
      throw new ReadFileError(
        "invalid_utf8",
        `file is not valid UTF-8: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    context.signal.throwIfAborted();

    return {
      path: resolved.absolutePath,
      bytes: bytesReadTotal,
      content,
    };
  } finally {
    await handle.close();
  }
}

function normalizeReadFileMaxBytes(value: number | undefined): number {
  const maxBytes = value ?? DEFAULT_READ_FILE_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > DEFAULT_READ_FILE_MAX_BYTES) {
    throw new RangeError(
      `read_file maxBytes must be a positive safe integer <= ${DEFAULT_READ_FILE_MAX_BYTES}`,
    );
  }
  return maxBytes;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

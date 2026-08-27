import { resolve } from "node:path";
import type { JsonSchema } from "../llm/types.ts";
import {
  FileToolError,
  normalizeFileContentMaxBytes,
  prepareWriteTarget,
  writeAtomically,
  DEFAULT_FILE_CONTENT_MAX_BYTES,
} from "./atomic-write.ts";
import { WorkspacePathPolicy } from "./path-policy.ts";
import type { ToolDefinition, ToolExecutionContext } from "./registry.ts";

export interface WriteFileArgs {
  readonly path: string;
  readonly content: string;
}

export interface WriteFileOutput {
  readonly path: string;
  readonly bytes: number;
  readonly created: boolean;
}

export interface WriteFileToolOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly maxBytes?: number;
}

const WRITE_FILE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Workspace-relative or absolute file path." },
    content: { type: "string", description: "Complete UTF-8 text to create or overwrite." },
  },
  required: ["path", "content"],
  additionalProperties: false,
};

export const WRITE_FILE_SPEC = {
  name: "write_file",
  description: "Create or overwrite a UTF-8 text file inside the trusted workspace.",
  parameters: WRITE_FILE_PARAMETERS,
};

/** Construct the confirmed, atomic file creation/overwrite tool. */
export function createWriteFileTool(
  options: WriteFileToolOptions = {},
): ToolDefinition<WriteFileArgs> {
  const maxBytes = normalizeFileContentMaxBytes(options.maxBytes);
  let policyPromise: Promise<WorkspacePathPolicy> | undefined;
  const getPolicy = (contextCwd: string): Promise<WorkspacePathPolicy> => {
    policyPromise ??= options.policy === undefined
      ? WorkspacePathPolicy.create(options.cwd ?? contextCwd)
      : Promise.resolve(options.policy);
    return policyPromise;
  };

  return {
    ...WRITE_FILE_SPEC,
    confirmation: {
      type: "always",
      describeTarget: describeWriteTarget,
    },
    // Keep size enforcement in execute so an oversized payload has the
    // stable content_too_large operation code rather than being flattened
    // into the Registry's generic invalid_arguments result.
    validate: (value: unknown): WriteFileArgs => validateWriteFileArgs(value),
    execute: async (
      args: WriteFileArgs,
      context: ToolExecutionContext,
    ): Promise<WriteFileOutput> => {
      context.signal.throwIfAborted();
      const content = Buffer.from(args.content, "utf8");
      if (content.byteLength > maxBytes) {
        throw new FileToolError(
          "content_too_large",
          `content exceeds the ${maxBytes}-byte limit`,
        );
      }
      const policy = await getPolicy(context.cwd);
      const prepared = await prepareWriteTarget(policy, args.path, context.signal);
      await writeAtomically(prepared.targetPath, content, context.signal, prepared.mode);
      return {
        path: prepared.resolved.absolutePath,
        bytes: content.byteLength,
        created: prepared.created,
      };
    },
  };
}

export function validateWriteFileArgs(
  value: unknown,
  maxBytes = DEFAULT_FILE_CONTENT_MAX_BYTES,
): WriteFileArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "content" || keys[1] !== "path") {
    throw new TypeError("arguments must contain exactly path and content fields");
  }
  if (typeof value.path !== "string" || value.path.length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  if (typeof value.content !== "string") {
    throw new TypeError("content must be a string");
  }
  const normalizedMaxBytes = normalizeFileContentMaxBytes(maxBytes);
  if (Buffer.byteLength(value.content, "utf8") > normalizedMaxBytes) {
    throw new FileToolError(
      "content_too_large",
      `content exceeds the ${normalizedMaxBytes}-byte limit`,
    );
  }
  return { path: value.path, content: value.content };
}

/** Synchronous and deliberately existence-blind confirmation text. */
export function describeWriteTarget(
  args: WriteFileArgs,
  context: Pick<ToolExecutionContext, "cwd">,
): string {
  const lexicalPath = resolve(context.cwd, args.path);
  return `create-or-overwrite ${lexicalPath} (${Buffer.byteLength(args.content, "utf8")} bytes)`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

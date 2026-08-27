import { resolve } from "node:path";
import type { JsonSchema } from "../llm/types.ts";
import {
  DEFAULT_FILE_CONTENT_MAX_BYTES,
  FileToolError,
  normalizeFileContentMaxBytes,
  readBoundedUtf8File,
  writeAtomically,
} from "./atomic-write.ts";
import { WorkspacePathPolicy } from "./path-policy.ts";
import type { ToolDefinition, ToolExecutionContext } from "./registry.ts";

export interface EditFileArgs {
  readonly path: string;
  readonly old_text: string;
  readonly new_text: string;
}

export interface EditFileOutput {
  readonly path: string;
  readonly bytes: number;
  readonly replacements: 1;
}

export interface EditFileToolOptions {
  readonly cwd?: string;
  readonly policy?: WorkspacePathPolicy;
  readonly maxBytes?: number;
}

const EDIT_FILE_PARAMETERS: JsonSchema = {
  type: "object",
  properties: {
    path: { type: "string", description: "Workspace-relative or absolute file path." },
    old_text: { type: "string", description: "The unique exact text to replace." },
    new_text: { type: "string", description: "Replacement UTF-8 text." },
  },
  required: ["path", "old_text", "new_text"],
  additionalProperties: false,
};

export const EDIT_FILE_SPEC = {
  name: "edit_file",
  description: "Replace one unique exact text match in a UTF-8 text file.",
  parameters: EDIT_FILE_PARAMETERS,
};

/** Construct the confirmed, unique-match, atomic edit tool. */
export function createEditFileTool(
  options: EditFileToolOptions = {},
): ToolDefinition<EditFileArgs> {
  const maxBytes = normalizeFileContentMaxBytes(options.maxBytes);
  let policyPromise: Promise<WorkspacePathPolicy> | undefined;
  const getPolicy = (contextCwd: string): Promise<WorkspacePathPolicy> => {
    policyPromise ??= options.policy === undefined
      ? WorkspacePathPolicy.create(options.cwd ?? contextCwd)
      : Promise.resolve(options.policy);
    return policyPromise;
  };

  return {
    ...EDIT_FILE_SPEC,
    confirmation: {
      type: "always",
      describeTarget: describeEditTarget,
    },
    // Size errors are operation errors and are therefore checked after the
    // Registry confirmation gate, before any path lookup or file read.
    validate: (value: unknown): EditFileArgs => validateEditFileArgs(value),
    execute: async (
      args: EditFileArgs,
      context: ToolExecutionContext,
    ): Promise<EditFileOutput> => {
      context.signal.throwIfAborted();
      if (Buffer.byteLength(args.old_text, "utf8") > maxBytes) {
        throw new FileToolError(
          "content_too_large",
          `old_text exceeds the ${maxBytes}-byte limit`,
        );
      }
      if (Buffer.byteLength(args.new_text, "utf8") > maxBytes) {
        throw new FileToolError(
          "content_too_large",
          `new_text exceeds the ${maxBytes}-byte limit`,
        );
      }
      const policy = await getPolicy(context.cwd);
      const resolved = await policy.resolvePath(args.path, context.signal);
      context.signal.throwIfAborted();

      const original = await readBoundedUtf8File(
        resolved.realPath,
        maxBytes,
        context.signal,
      );
      const firstMatch = original.content.indexOf(args.old_text);
      const matches = countOverlappingMatches(original.content, args.old_text);
      if (matches === 0 || firstMatch < 0) {
        throw new FileToolError(
          "match_not_found",
          "old_text did not match the file exactly",
        );
      }
      if (matches !== 1) {
        throw new FileToolError(
          "match_not_unique",
          `old_text matched ${matches} times; exactly one match is required`,
        );
      }

      const finalContent = `${original.content.slice(0, firstMatch)}${args.new_text}${original.content.slice(firstMatch + args.old_text.length)}`;
      const finalBytes = Buffer.byteLength(finalContent, "utf8");
      if (finalBytes > maxBytes) {
        throw new FileToolError(
          "final_content_too_large",
          `edited content exceeds the ${maxBytes}-byte limit`,
        );
      }
      context.signal.throwIfAborted();
      await writeAtomically(
        resolved.realPath,
        Buffer.from(finalContent, "utf8"),
        context.signal,
        original.mode,
      );
      return {
        path: resolved.absolutePath,
        bytes: finalBytes,
        replacements: 1,
      };
    },
  };
}

export function validateEditFileArgs(
  value: unknown,
  maxBytes = DEFAULT_FILE_CONTENT_MAX_BYTES,
): EditFileArgs {
  if (!isRecord(value)) {
    throw new TypeError("arguments must be an object");
  }
  const keys = Object.keys(value).sort();
  if (keys.length !== 3
    || keys[0] !== "new_text"
    || keys[1] !== "old_text"
    || keys[2] !== "path") {
    throw new TypeError("arguments must contain exactly path, old_text, and new_text fields");
  }
  if (typeof value.path !== "string" || value.path.length === 0) {
    throw new TypeError("path must be a non-empty string");
  }
  if (typeof value.old_text !== "string" || value.old_text.length === 0) {
    throw new TypeError("old_text must be a non-empty string");
  }
  if (typeof value.new_text !== "string") {
    throw new TypeError("new_text must be a string");
  }
  const normalizedMaxBytes = normalizeFileContentMaxBytes(maxBytes);
  if (Buffer.byteLength(value.old_text, "utf8") > normalizedMaxBytes) {
    throw new FileToolError(
      "content_too_large",
      `old_text exceeds the ${normalizedMaxBytes}-byte limit`,
    );
  }
  if (Buffer.byteLength(value.new_text, "utf8") > normalizedMaxBytes) {
    throw new FileToolError(
      "content_too_large",
      `new_text exceeds the ${normalizedMaxBytes}-byte limit`,
    );
  }
  return {
    path: value.path,
    old_text: value.old_text,
    new_text: value.new_text,
  };
}

/** Synchronous target text: no file existence or match claim is made. */
export function describeEditTarget(
  args: EditFileArgs,
  context: Pick<ToolExecutionContext, "cwd">,
): string {
  const lexicalPath = resolve(context.cwd, args.path);
  return `${lexicalPath} (old ${Buffer.byteLength(args.old_text, "utf8")} bytes, new ${Buffer.byteLength(args.new_text, "utf8")} bytes)`;
}

/** Count exact substring matches while advancing one code unit for overlap. */
export function countOverlappingMatches(content: string, needle: string): number {
  if (needle.length === 0) {
    return 0;
  }
  let count = 0;
  let offset = 0;
  while (offset <= content.length - needle.length) {
    const match = content.indexOf(needle, offset);
    if (match < 0) {
      break;
    }
    count += 1;
    offset = match + 1;
  }
  return count;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

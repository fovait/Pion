import { createEditFileTool } from "./edit-file.ts";
import { createGrepTool } from "./grep.ts";
import { createListDirectoryTool } from "./list-directory.ts";
import { WorkspacePathPolicy } from "./path-policy.ts";
import { createReadFileTool } from "./read-file.ts";
import { createRunCommandTool } from "./run-command.ts";
import { createWebFetchTool } from "./web-fetch.ts";
import { createWriteFileTool } from "./write-file.ts";
import type { ToolDefinition, ToolExecutionContext } from "./registry.ts";

export interface CodingToolsOptions {
  readonly cwd?: string;
}

/**
 * Assemble the complete M3 coding-tool set around one path policy.
 *
 * The returned order is part of the provider-facing contract. The policy is
 * created once here so every local file/search tool applies the same
 * canonical workspace and deny rules.
 */
export async function createCodingToolDefinitions(
  options: CodingToolsOptions = {},
): Promise<readonly ToolDefinition<unknown>[]> {
  const cwd = options.cwd ?? process.cwd();
  const policy = await WorkspacePathPolicy.create(cwd);

  return [
    eraseToolDefinition(createReadFileTool({ cwd, policy })),
    eraseToolDefinition(createListDirectoryTool({ cwd, policy })),
    eraseToolDefinition(createGrepTool({ cwd, policy })),
    eraseToolDefinition(createWriteFileTool({ cwd, policy })),
    eraseToolDefinition(createEditFileTool({ cwd, policy })),
    eraseToolDefinition(createRunCommandTool()),
    eraseToolDefinition(createWebFetchTool()),
  ];
}

/**
 * ToolRegistry deliberately erases argument types at its registration
 * boundary. Keep that erasure local to the assembly layer while retaining
 * strongly typed constructors for each individual tool.
 */
function eraseToolDefinition<TArgs>(
  definition: ToolDefinition<TArgs>,
): ToolDefinition<unknown> {
  if (definition.confirmation.type === "always") {
    const describeTarget = definition.confirmation.describeTarget;
    return {
      ...definition,
      validate: (value: unknown): unknown => definition.validate(value),
      execute: (args: unknown, context: ToolExecutionContext): unknown | Promise<unknown> =>
        definition.execute(args as TArgs, context),
      confirmation: {
        type: "always",
        describeTarget: (args: unknown, context: ToolExecutionContext): string =>
          describeTarget(args as TArgs, context),
      },
    };
  }

  return {
    ...definition,
    validate: (value: unknown): unknown => definition.validate(value),
    execute: (args: unknown, context: ToolExecutionContext): unknown | Promise<unknown> =>
      definition.execute(args as TArgs, context),
    confirmation: { type: "never" },
  };
}

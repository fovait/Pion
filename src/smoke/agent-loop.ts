import { createSecretRedactor } from "../security/redaction.ts";
import { runAgentLoop } from "../agent/loop.ts";
import { createDeepSeekPort } from "../llm/deepseek.ts";
import {
  createReadFileTool,
  type ReadFileArgs,
} from "../tools/read-file.ts";
import {
  ToolRegistry,
  type ToolDefinition,
} from "../tools/registry.ts";

const startupCwd = process.cwd();
const apiKey = process.env.DEEPSEEK_API_KEY;
const secretRedactor = createSecretRedactor(apiKey);
const defaultPrompt = [
  "Before answering, you MUST first call the read_file tool with exactly the path package.json.",
  "Then answer with the package name and version found in that file.",
  "Do not guess and do not call any other tool.",
].join(" ");

/**
 * Run an explicitly requested live Agent Loop smoke without creating a session.
 * The output deliberately contains only redacted model text and tool
 * name/status observations; tool contents and request credentials stay local.
 */
export async function runAgentLoopSmoke(prompt: string): Promise<void> {
  if (apiKey === undefined || apiKey.length === 0) {
    console.error("DEEPSEEK_API_KEY is not configured; refusing to start live agent smoke");
    process.exitCode = 1;
    return;
  }

  const controller = new AbortController();
  const onSigint = (): void => controller.abort();
  let successfulReadFileCount = 0;
  let wroteText = false;

  process.once("SIGINT", onSigint);
  try {
    const readFile = createReadFileTool({ cwd: startupCwd });
    const smokeReadFile: ToolDefinition<ReadFileArgs> = {
      ...readFile,
      validate: (value: unknown): ReadFileArgs => {
        const args = readFile.validate(value);
        if (args.path !== "package.json") {
          throw new TypeError("smoke read_file only permits package.json");
        }
        return args;
      },
    };
    const registry = new ToolRegistry([smokeReadFile], {
      cwd: startupCwd,
      secretRedactor,
    });
    const configuredModel = process.env.DEEPSEEK_MODEL;
    const port = createDeepSeekPort({
      apiKey,
      ...(configuredModel === undefined ? {} : { model: configuredModel }),
    });

    const result = await runAgentLoop({
      llm: port,
      registry,
      userMessage: prompt,
      signal: controller.signal,
      secretRedactor,
      onEvent: (event) => {
        if (event.type === "assistant_delta") {
          process.stdout.write(secretRedactor(event.text));
          wroteText = true;
        }
        if (event.type === "tool_finished") {
          process.stdout.write(`\n[tool ${secretRedactor(event.name)} ${event.result.status}]\n`);
          if (event.name === "read_file" && event.result.status === "success") {
            successfulReadFileCount += 1;
          }
        }
      },
    });

    if (wroteText) {
      process.stdout.write("\n");
    }

    if (result.status !== "completed") {
      console.error(`run: ${secretRedactor(result.status)}`);
      if (result.status === "failed") {
        console.error(`error: ${secretRedactor(result.error.message)}`);
      }
      process.exitCode = 1;
      return;
    }

    if (successfulReadFileCount === 0) {
      console.error("run: failed (no successful read_file result observed)");
      process.exitCode = 1;
      return;
    }

    console.error("run: completed");
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`run: failed (${secretRedactor(message)})`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

const prompt = process.argv.slice(2).join(" ").trim() || defaultPrompt;
await runAgentLoopSmoke(prompt);

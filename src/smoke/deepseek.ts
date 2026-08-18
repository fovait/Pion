import { createDeepSeekPort } from "../llm/deepseek.ts";
import type { AgentMessage } from "../agent/messages.ts";
import type { ToolSpec } from "../llm/types.ts";

const versionTool: ToolSpec = {
  name: "get_version",
  description: "Return the Pion version. This smoke test only observes the call and never executes it.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

export async function runDeepSeekSmoke(prompt: string, toolMode = false): Promise<void> {
  if (process.env.DEEPSEEK_API_KEY === undefined || process.env.DEEPSEEK_API_KEY.length === 0) {
    console.error("DEEPSEEK_API_KEY is not configured; refusing to start live smoke");
    process.exitCode = 1;
    return;
  }

  const message: AgentMessage = { role: "user", content: prompt };
  const controller = new AbortController();
  let sawText = false;
  let sawDone = false;
  let toolCallCount = 0;
  let totalTokens: number | undefined;
  let finishReason: string | null = null;
  let toolCalls: readonly { readonly name: string; readonly argumentsJson: string }[] = [];
  const onSigint = (): void => controller.abort();
  process.once("SIGINT", onSigint);

  try {
    const port = createDeepSeekPort();
    for await (const event of port.stream({
      messages: [message],
      tools: toolMode ? [versionTool] : [],
      signal: controller.signal,
    })) {
      if (event.type === "text_delta") {
        sawText = true;
        process.stdout.write(event.text);
      }
      if (event.type === "usage") {
        totalTokens = event.usage.totalTokens;
      }
      if (event.type === "done") {
        sawDone = true;
        toolCallCount = event.toolCalls.length;
        finishReason = event.finishReason;
        toolCalls = event.toolCalls;
      }
    }
    process.stdout.write("\n");
    if (totalTokens !== undefined) {
      console.error(`usage: ${totalTokens} total tokens`);
    }
    console.error(`finish reason: ${finishReason ?? "unknown"}`);
    for (const toolCall of toolCalls) {
      console.error(`tool call (not executed): ${toolCall.name} ${toolCall.argumentsJson}`);
    }
    if (!sawDone || (!toolMode && !sawText) || (toolMode && toolCallCount === 0)) {
      throw new Error("DeepSeek smoke completed without the expected streamed structure");
    }
  } catch (error) {
    const messageText = error instanceof Error ? error.message : "Unknown DeepSeek error";
    console.error(`DeepSeek live smoke failed: ${messageText}`);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

const args = process.argv.slice(2);
const toolMode = args.includes("--tool");
const prompt = args.filter((arg) => arg !== "--tool").join(" ").trim() || (toolMode
  ? "Call get_version now. Do not answer with text."
  : "Reply with one short sentence about TypeScript.");
await runDeepSeekSmoke(prompt, toolMode);

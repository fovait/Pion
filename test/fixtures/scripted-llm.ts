import type { AgentMessage } from "../../src/agent/messages.ts";
import type {
  LLMEvent,
  LLMPort,
  LLMStreamRequest,
} from "../../src/llm/types.ts";

export interface ScriptedEventsStep {
  readonly events: readonly LLMEvent[];
  /** Optional cooperative delay between events for abort tests. */
  readonly delayMs?: number;
}

export interface ScriptedThrowStep {
  readonly throw: unknown;
}

export type ScriptedLLMStep =
  | readonly LLMEvent[]
  | ScriptedEventsStep
  | ScriptedThrowStep;

/**
 * Deterministic LLMPort fixture.  It records a detached request snapshot for
 * every attempted turn, then replays one scripted stream step.  The fixture
 * checks the AbortSignal before and during replay so tests exercise the same
 * cancellation boundary as a real streaming adapter.
 */
export class ScriptedLLM implements LLMPort {
  readonly requests: LLMStreamRequest[] = [];

  private readonly steps: readonly ScriptedLLMStep[];
  private nextStep = 0;

  constructor(steps: readonly ScriptedLLMStep[]) {
    this.steps = steps;
  }

  async *stream(request: LLMStreamRequest): AsyncGenerator<LLMEvent> {
    const snapshot = snapshotRequest(request);
    this.requests.push(snapshot);

    throwIfAborted(request.signal);
    const step = this.steps[this.nextStep];
    this.nextStep += 1;
    if (step === undefined) {
      throw new Error(`scripted LLM has no step for turn ${this.nextStep}`);
    }
    if (isThrowStep(step)) {
      throw throwValue(step.throw);
    }

    const events = isEventList(step) ? step : step.events;
    const delayMs = isEventList(step) ? 0 : step.delayMs ?? 0;
    for (const event of events) {
      throwIfAborted(request.signal);
      if (delayMs > 0) {
        await delay(delayMs, request.signal);
      } else {
        // Give an AbortController changed by an observer a chance to run
        // between events without introducing a real timing dependency.
        await Promise.resolve();
        throwIfAborted(request.signal);
      }
      yield cloneEvent(event);
    }
  }
}

function snapshotRequest(request: LLMStreamRequest): LLMStreamRequest {
  return {
    messages: request.messages.map((message) => cloneMessage(message)),
    tools: request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: JSON.parse(JSON.stringify(tool.parameters)) as typeof tool.parameters,
    })),
  };
}

function cloneMessage(message: AgentMessage): AgentMessage {
  return JSON.parse(JSON.stringify(message)) as AgentMessage;
}

function cloneEvent(event: LLMEvent): LLMEvent {
  return JSON.parse(JSON.stringify(event)) as LLMEvent;
}

function isThrowStep(step: ScriptedLLMStep): step is ScriptedThrowStep {
  return !Array.isArray(step)
    && typeof step === "object"
    && step !== null
    && "throw" in step;
}

function isEventList(value: ScriptedLLMStep): value is readonly LLMEvent[] {
  return Array.isArray(value);
}

function throwValue(value: unknown): never {
  throw value;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new DOMException("The operation was aborted", "AbortError");
  }
}

async function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(signal?.reason instanceof Error
        ? signal.reason
        : new DOMException("The operation was aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }
  });
}

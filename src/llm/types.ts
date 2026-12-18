import type Anthropic from "@anthropic-ai/sdk";

export interface LLMRequest {
  system: Anthropic.TextBlockParam[];
  messages: Anthropic.MessageParam[];
  tools: Anthropic.Tool[];
  signal: AbortSignal;
}

/**
 * One streamed model call. `onText` receives text deltas as they arrive;
 * the promise resolves with the complete message (text + tool_use blocks)
 * or rejects if `signal` aborts (barge-in) or the API fails.
 */
export interface LLM {
  readonly name: string;
  /** Whether the model accepts `role: "system"` entries inside `messages`. */
  readonly supportsMidConversationSystem: boolean;
  stream(req: LLMRequest, onText: (delta: string) => void): Promise<Anthropic.Message>;
}

export class AbortedError extends Error {
  constructor() {
    super("aborted");
    this.name = "AbortedError";
  }
}

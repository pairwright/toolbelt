// Claude via the official Anthropic TypeScript SDK, streaming.
//
// Latency choices for a phone call:
// - default model claude-haiku-5-5 (fastest current Claude), effort "low"
// - thinking disabled by default (allowed on Haiku 5.5 at effort <= high);
//   set LLM_THINKING=adaptive to trade latency for reasoning
// - top-level automatic prompt caching: the system prompt + tools are stable
//   within a call and the history is append-only, so each turn re-reads the
//   cached prefix instead of re-processing it
// - one retry, short timeout: a caller can't wait through three retries

import Anthropic from "@anthropic-ai/sdk";
import type { LLM, LLMRequest } from "./types.ts";
import { AbortedError } from "./types.ts";
import type { Effort, ThinkingMode } from "../config.ts";

export interface AnthropicLLMOptions {
  apiKey?: string;
  model: string;
  effort: Effort;
  thinking: ThinkingMode;
  maxTokens: number;
  /** Injected in tests to replay recorded SSE without network access. */
  fetch?: typeof fetch;
  baseURL?: string;
  timeoutMs?: number;
}

const MID_CONVERSATION_SYSTEM_MODELS = /(haiku-5-5|opus-5-5|opus-5$|opus-4-8|sonnet-5-5|fable-|mythos-)/;

export class AnthropicLLM implements LLM {
  readonly name: string;
  readonly supportsMidConversationSystem: boolean;
  private readonly client: Anthropic;
  private readonly opts: AnthropicLLMOptions;

  constructor(opts: AnthropicLLMOptions) {
    this.opts = opts;
    this.name = `anthropic:${opts.model}`;
    this.supportsMidConversationSystem = MID_CONVERSATION_SYSTEM_MODELS.test(opts.model);
    this.client = new Anthropic({
      ...(opts.apiKey ? { apiKey: opts.apiKey } : {}),
      ...(opts.baseURL ? { baseURL: opts.baseURL } : {}),
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      maxRetries: 1,
      timeout: opts.timeoutMs ?? 20_000,
    });
  }

  async stream(req: LLMRequest, onText: (delta: string) => void): Promise<Anthropic.Message> {
    const stream = this.client.messages.stream(
      {
        model: this.opts.model,
        max_tokens: this.opts.maxTokens,
        system: req.system,
        messages: req.messages,
        // Tool inputs are small, but eager streaming means the input is ready
        // the moment the block closes. We validate every input ourselves.
        tools: req.tools.map((t) => ({ ...t, eager_input_streaming: true })),
        cache_control: { type: "ephemeral" },
        output_config: { effort: this.opts.effort },
        thinking: this.opts.thinking === "disabled" ? { type: "disabled" } : { type: "adaptive" },
      },
      { signal: req.signal },
    );
    stream.on("text", (delta) => {
      if (!req.signal.aborted) onText(delta);
    });
    try {
      return await stream.finalMessage();
    } catch (err) {
      if (req.signal.aborted || err instanceof Anthropic.APIUserAbortError) throw new AbortedError();
      throw err;
    }
  }
}

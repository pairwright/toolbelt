// A scripted stand-in for Claude, used by the tests and the offline demo.
// Each call to stream() consumes the next scripted step and replays it as a
// token stream (with optional delays), honouring the abort signal exactly
// like the real client does.

import type Anthropic from "@anthropic-ai/sdk";
import type { LLM, LLMRequest } from "./types.ts";
import { AbortedError } from "./types.ts";

export type ScriptPart =
  | string
  | { tool: string; input: Record<string, unknown> }
  | { delayMs: number }
  | { error: string };
export type ScriptStep = ScriptPart[] | ((req: LLMRequest) => ScriptPart[]);

export interface RecordedRequest {
  system: string;
  messages: Anthropic.MessageParam[];
  tools: string[];
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new AbortedError());
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new AbortedError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class ScriptedLLM implements LLM {
  readonly name = "mock";
  readonly supportsMidConversationSystem: boolean;
  readonly requests: RecordedRequest[] = [];
  private readonly steps: ScriptStep[];
  private readonly chunkDelayMs: number;
  private toolCounter = 0;
  /** Number of streams that were aborted mid-flight (barge-in). */
  aborted = 0;

  constructor(steps: ScriptStep[] = [], opts: { chunkDelayMs?: number; supportsMidConversationSystem?: boolean } = {}) {
    this.steps = [...steps];
    this.chunkDelayMs = opts.chunkDelayMs ?? 0;
    this.supportsMidConversationSystem = opts.supportsMidConversationSystem ?? true;
  }

  push(...steps: ScriptStep[]): void {
    this.steps.push(...steps);
  }

  get remaining(): number {
    return this.steps.length;
  }

  async stream(req: LLMRequest, onText: (delta: string) => void): Promise<Anthropic.Message> {
    this.requests.push({
      system: req.system.map((b) => b.text).join("\n"),
      messages: structuredClone(req.messages),
      tools: req.tools.map((t) => t.name),
    });
    const step = this.steps.shift() ?? ["Sorry, the mock has nothing scripted for that."];
    const parts = typeof step === "function" ? step(req) : step;
    const content: (Anthropic.TextBlock | Anthropic.ToolUseBlock)[] = [];
    try {
      for (const part of parts) {
        if (typeof part === "string") {
          let block = content.at(-1);
          if (!block || block.type !== "text") {
            block = { type: "text", text: "", citations: null } as Anthropic.TextBlock;
            content.push(block);
          }
          for (const tok of part.match(/\S+\s*|\s+/g) ?? []) {
            if (this.chunkDelayMs) await sleep(this.chunkDelayMs, req.signal);
            if (req.signal.aborted) throw new AbortedError();
            (block as Anthropic.TextBlock).text += tok;
            onText(tok);
          }
        } else if ("tool" in part) {
          content.push({ type: "tool_use", id: `toolu_mock_${++this.toolCounter}`, name: part.tool, input: part.input } as Anthropic.ToolUseBlock);
        } else if ("delayMs" in part) {
          await sleep(part.delayMs, req.signal);
        } else if ("error" in part) {
          throw new Error(part.error);
        }
      }
    } catch (e) {
      if (e instanceof AbortedError) this.aborted++;
      throw e;
    }
    if (req.signal.aborted) {
      this.aborted++;
      throw new AbortedError();
    }
    const hasTool = content.some((b) => b.type === "tool_use");
    return {
      id: `msg_mock_${this.requests.length}`,
      type: "message",
      role: "assistant",
      model: "mock",
      content,
      stop_reason: hasTool ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    } as unknown as Anthropic.Message;
  }
}

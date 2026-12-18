// The conversation engine: one instance per call (or SMS thread).
//
// It streams Claude's reply into a SpeechSink token by token, runs tool calls
// between model rounds, and keeps the message history honest about what the
// caller actually heard:
//
//  - Barge-in (Twilio `interrupt`): abort the model stream, then rewrite this
//    turn's assistant messages so they contain only the text the caller heard
//    (aligned against `utteranceUntilInterrupt`). Tool calls that already ran
//    stay in the history (their side effects happened); unexecuted ones are
//    dropped. A short note tells the model it was cut off.
//  - Preemption (new caller speech arrives while we are still generating but
//    before anything was played): abort and fold the new words into the same
//    user turn, so the model answers both at once.
//
// History is append-only except for that one rewrite of the turn in progress
// (or the one just finished), which keeps prompt caching effective.

import type Anthropic from "@anthropic-ai/sdk";
import type { LLM } from "../llm/types.ts";
import { AbortedError } from "../llm/types.ts";
import { heardPrefix } from "../voice/speech.ts";
import { validateInput } from "./validate.ts";

export interface ToolOutcome {
  result: unknown;
  isError?: boolean;
  /** Ask the session to end the call once the current speech has played. */
  endCall?: { handoff?: Record<string, unknown> };
}

export interface ToolSpec {
  def: Anthropic.Tool;
  run(input: Record<string, unknown>): Promise<ToolOutcome> | ToolOutcome;
}

export interface SpeechSink {
  /** Raw model text in; returns the text actually sent to the caller ("" if buffered). */
  write(raw: string): string;
  /** Release anything buffered (end of a model round); returns the text sent. */
  flush(): string;
  /** The reply is complete (ConversationRelay `last: true`). */
  end(): void;
}

export type TurnStatus = "completed" | "aborted" | "error" | "refusal";

export interface TurnOutcome {
  status: TurnStatus;
  spoken: string;
  endCall?: { handoff?: Record<string, unknown> };
  firstTextMs: number | null;
  toolCalls: { name: string; input: unknown; isError: boolean }[];
  error?: unknown;
}

interface Round {
  final: Anthropic.Message | null; // null while streaming / if aborted mid-stream
  spoken: string;
  toolResults: Anthropic.ToolResultBlockParam[] | null; // set once tools have executed
}

interface Turn {
  baseLen: number; // history length after the user message; assistant output starts here
  rounds: Round[];
  controller: AbortController;
  done: Promise<TurnOutcome>;
  finished: boolean;
  closed: boolean; // a later user turn has started; history no longer rewritable
  rewritten: boolean;
}

export interface ConversationOptions {
  llm: LLM;
  system: Anthropic.TextBlockParam[];
  tools: ToolSpec[];
  maxRounds?: number;
  /** Spoken when the model call fails (network, rate limit, refusal...). */
  fallbackLine?: string;
  now?: () => number;
  log?: (event: string, data?: Record<string, unknown>) => void;
}

export interface TurnHandle {
  done: Promise<TurnOutcome>;
}

export class Conversation {
  readonly history: Anthropic.MessageParam[] = [];
  private readonly opts: ConversationOptions;
  private readonly toolMap: Map<string, ToolSpec>;
  private turn: Turn | null = null;
  private pendingNote: string | null = null;

  constructor(opts: ConversationOptions) {
    this.opts = opts;
    this.toolMap = new Map(opts.tools.map((t) => [t.def.name, t]));
  }

  get busy(): boolean {
    return Boolean(this.turn && !this.turn.finished);
  }

  /** Did the current/last turn already send any audio text? */
  get hasSpokenThisTurn(): boolean {
    return Boolean(this.turn && this.turn.rounds.some((r) => r.spoken.length > 0));
  }

  private log(event: string, data?: Record<string, unknown>): void {
    this.opts.log?.(event, data);
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /**
   * Start a turn for new caller input. Resolves once the turn has been set up
   * (any in-flight turn has been preempted); `handle.done` resolves when the
   * reply is finished.
   */
  async startTurn(userText: string, sink: SpeechSink): Promise<TurnHandle> {
    const prev = this.turn;
    if (prev && !prev.finished) {
      // Caller spoke again before we finished. If audio had started, Twilio
      // would have sent `interrupt` first; so everything sent so far was heard.
      prev.controller.abort();
      await prev.done;
      if (!prev.rewritten) this.rewrite(prev, prev.rounds.map((r) => r.spoken).join(""));
      this.log("turn.preempted", { spoken: prev.rounds.map((r) => r.spoken).join("") });
    }
    if (prev) prev.closed = true;

    this.appendUser([{ type: "text", text: userText }]);
    if (this.pendingNote) {
      this.appendNote(this.pendingNote);
      this.pendingNote = null;
    }
    const turn: Turn = {
      baseLen: this.history.length,
      rounds: [],
      controller: new AbortController(),
      done: Promise.resolve(null as unknown as TurnOutcome),
      finished: false,
      closed: false,
      rewritten: false,
    };
    this.turn = turn;
    turn.done = this.loop(turn, sink).finally(() => {
      turn.finished = true;
    });
    return { done: turn.done };
  }

  /**
   * Twilio told us the caller talked over playback. `utterance` is the text
   * that had been spoken when they interrupted.
   */
  async interrupt(utterance: string, durationMs?: number): Promise<{ heard: string; spoken: string } | null> {
    const t = this.turn;
    if (!t || t.closed || t.rewritten) return null;
    if (!t.finished) {
      t.controller.abort();
      await t.done;
    }
    const spoken = t.rounds.map((r) => r.spoken).join("");
    const heard = heardPrefix(spoken, utterance, durationMs);
    this.rewrite(t, heard);
    if (heard.trim().length < spoken.trim().length) {
      const tail = heard.trim().split(/\s+/).slice(-12).join(" ");
      this.pendingNote = tail
        ? `The caller cut in while you were speaking. They heard you up to: "${tail}" and nothing after that. Respond to what they just said; repeat anything important they missed only if it is still relevant.`
        : "The caller cut in before hearing any of your last reply. Respond to what they just said.";
    }
    this.log("turn.interrupted", { heard, spokenChars: spoken.length, heardChars: heard.length });
    return { heard, spoken };
  }

  /** Stop whatever is in flight (call ended). */
  abort(): void {
    this.turn?.controller.abort();
  }

  /** Append an operator/system note before the next model call (e.g. silence). */
  addNote(note: string): void {
    this.pendingNote = this.pendingNote ? `${this.pendingNote}\n${note}` : note;
  }

  // ---------------------------------------------------------------- internals

  private async loop(turn: Turn, sink: SpeechSink): Promise<TurnOutcome> {
    const t0 = this.now();
    let firstTextMs: number | null = null;
    const toolCalls: TurnOutcome["toolCalls"] = [];
    let endCall: TurnOutcome["endCall"];
    const signal = turn.controller.signal;
    const maxRounds = this.opts.maxRounds ?? 6;
    const spokenSoFar = () => turn.rounds.map((r) => r.spoken).join("");

    for (let i = 0; i < maxRounds; i++) {
      const round: Round = { final: null, spoken: "", toolResults: null };
      turn.rounds.push(round);
      const emit = (out: string) => {
        if (!out) return;
        round.spoken += out;
        if (firstTextMs === null) firstTextMs = this.now() - t0;
      };
      let msg: Anthropic.Message;
      try {
        msg = await this.opts.llm.stream(
          { system: this.opts.system, messages: this.history.slice(), tools: this.opts.tools.map((t) => t.def), signal },
          (delta) => {
            if (signal.aborted) return;
            // keep a space between rounds ("Let me check." + "Yep...")
            const before = spokenSoFar();
            if (!round.spoken && before && !/\s$/.test(before) && !/^\s/.test(delta)) emit(sink.write(" "));
            emit(sink.write(delta));
          },
        );
      } catch (err) {
        if (err instanceof AbortedError || signal.aborted) {
          return { status: "aborted", spoken: spokenSoFar(), firstTextMs, toolCalls };
        }
        this.log("llm.error", { error: String((err as Error)?.message ?? err) });
        emit(sink.flush());
        emit(sink.write(this.opts.fallbackLine ?? "Sorry, I'm having trouble on my end. Could you say that again?"));
        emit(sink.flush());
        sink.end();
        // History: record what was actually said so the next turn is coherent.
        this.commitRound(round, null);
        return { status: "error", spoken: spokenSoFar(), firstTextMs, toolCalls, error: err };
      }
      if (signal.aborted) return { status: "aborted", spoken: spokenSoFar(), firstTextMs, toolCalls };
      emit(sink.flush());
      round.final = msg;
      this.commitRound(round, msg);

      if (msg.stop_reason === "refusal") {
        emit(sink.write(this.opts.fallbackLine ?? "Sorry, I can't help with that one."));
        emit(sink.flush());
        sink.end();
        return { status: "refusal", spoken: spokenSoFar(), firstTextMs, toolCalls };
      }

      const uses = msg.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
      if (!uses.length || msg.stop_reason === "max_tokens") {
        if (uses.length) this.log("llm.truncated_tool_call", { names: uses.map((u) => u.name) });
        sink.end();
        return { status: "completed", spoken: spokenSoFar(), firstTextMs, toolCalls };
      }

      // Run tools in order. Tool execution is never aborted half-way: a text
      // that's been sent is sent. Barge-in only stops what comes after.
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const use of uses) {
        const outcome = await this.runTool(use);
        toolCalls.push({ name: use.name, input: use.input, isError: Boolean(outcome.isError) });
        if (outcome.endCall) endCall = outcome.endCall;
        results.push({
          type: "tool_result",
          tool_use_id: use.id,
          content: typeof outcome.result === "string" ? outcome.result : JSON.stringify(outcome.result),
          ...(outcome.isError ? { is_error: true } : {}),
        });
      }
      round.toolResults = results;
      this.history.push({ role: "user", content: results });

      if (signal.aborted) return { status: "aborted", spoken: spokenSoFar(), firstTextMs, toolCalls, endCall };
      if (endCall) {
        sink.end();
        return { status: "completed", spoken: spokenSoFar(), firstTextMs, toolCalls, endCall };
      }
    }
    this.log("turn.max_rounds");
    sink.end();
    return { status: "completed", spoken: spokenSoFar(), firstTextMs, toolCalls, endCall };
  }

  private async runTool(use: Anthropic.ToolUseBlock): Promise<ToolOutcome> {
    const spec = this.toolMap.get(use.name);
    if (!spec) return { result: { error: `Unknown tool ${use.name}` }, isError: true };
    const input = (use.input ?? {}) as Record<string, unknown>;
    const problems = validateInput(spec.def.input_schema as unknown as Record<string, unknown>, input);
    if (problems.length) {
      this.log("tool.invalid_input", { tool: use.name, problems });
      return { result: { error: "INVALID_INPUT", problems }, isError: true };
    }
    try {
      const out = await spec.run(input);
      this.log("tool.ok", { tool: use.name, input, isError: Boolean(out.isError) });
      return out;
    } catch (err) {
      this.log("tool.error", { tool: use.name, error: String((err as Error)?.message ?? err) });
      return { result: { error: String((err as Error)?.message ?? err) }, isError: true };
    }
  }

  /** Assistant content as stored: model blocks, but text replaced by what was actually spoken. */
  private assistantContent(msg: Anthropic.Message | null, spoken: string, keepThinking: boolean): Anthropic.ContentBlockParam[] {
    const out: Anthropic.ContentBlockParam[] = [];
    if (msg && keepThinking) {
      for (const b of msg.content) {
        if (b.type === "thinking" || b.type === "redacted_thinking") out.push(b as Anthropic.ContentBlockParam);
      }
    }
    const text = spoken.trim();
    if (text) out.push({ type: "text", text });
    if (msg) {
      for (const b of msg.content) {
        if (b.type === "tool_use") out.push({ type: "tool_use", id: b.id, name: b.name, input: b.input });
      }
    }
    return out;
  }

  private commitRound(round: Round, msg: Anthropic.Message | null): void {
    const content = this.assistantContent(msg, round.spoken, true);
    if (content.length) this.history.push({ role: "assistant", content });
  }

  /**
   * Replace this turn's assistant output with what the caller heard. `heard`
   * is a prefix of the concatenated spoken text.
   */
  private rewrite(turn: Turn, heard: string): void {
    turn.rewritten = true;
    let remaining = heard.length;
    const msgs: Anthropic.MessageParam[] = [];
    for (const round of turn.rounds) {
      const take = Math.min(remaining, round.spoken.length);
      remaining -= take;
      const cut = take < round.spoken.length;
      const executed = round.toolResults !== null;
      const text = round.spoken.slice(0, take);
      const shownText = cut && text.trim() ? `${text.trimEnd()}...` : text;
      // Thinking blocks are only valid on an unedited turn; drop them where we cut.
      const content = this.assistantContent(executed ? round.final : null, shownText, !cut);
      if (content.length) msgs.push({ role: "assistant", content });
      if (executed) msgs.push({ role: "user", content: round.toolResults! });
      if (cut && !executed) break; // nothing after the cut was heard or done
    }
    this.history.splice(turn.baseLen, this.history.length - turn.baseLen, ...msgs);
  }

  private appendUser(blocks: Anthropic.ContentBlockParam[]): void {
    let last = this.history.at(-1);
    if (last && last.role === "system") {
      // A note that never got a reply (the model call failed); drop it.
      this.history.pop();
      last = this.history.at(-1);
    }
    if (last && last.role === "user") {
      const prev = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
      last.content = [...prev, ...blocks];
    } else {
      this.history.push({ role: "user", content: blocks });
    }
  }

  private appendNote(note: string): void {
    if (this.opts.llm.supportsMidConversationSystem) {
      this.history.push({ role: "system", content: note } as Anthropic.MessageParam);
    } else {
      const last = this.history.at(-1)!;
      const prev = typeof last.content === "string" ? [{ type: "text" as const, text: last.content }] : last.content;
      // separate block, before the caller's words, so it reads as context not speech
      const userBlocks = prev.filter((b) => b.type !== "tool_result");
      const toolBlocks = prev.filter((b) => b.type === "tool_result");
      last.content = [...toolBlocks, { type: "text", text: `[Call note: ${note}]` }, ...userBlocks];
    }
  }
}

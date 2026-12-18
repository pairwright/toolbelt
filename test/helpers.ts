import type Anthropic from "@anthropic-ai/sdk";
import { loadConfig, type Config } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { createApp, type App } from "../src/app.ts";
import { ScriptedLLM, type ScriptStep } from "../src/llm/mock.ts";
import { LoggingSmsSender } from "../src/sms/sender.ts";
import { seedDemo } from "../src/seed.ts";
import { TwilioSim } from "../sim/twilioSim.ts";
import type { LLMRequest } from "../src/llm/types.ts";

// Tuesday 12 January 2027, 10:00 in New York.
export const NOW = new Date("2027-01-12T15:00:00Z");
export const AUTH_TOKEN = "test_auth_token_0123456789abcdef";
export const PUBLIC_URL = "https://toolbelt.example.com";
export const TWILIO_NUMBER = "+15550109999";
export const TRADIE = "+15551230001";
export const SARAH = "+15550100201";

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({
    PUBLIC_URL,
    TWILIO_ACCOUNT_SID: "",
    TWILIO_AUTH_TOKEN: AUTH_TOKEN,
    TWILIO_VALIDATE_SIGNATURES: "true",
    TWILIO_PHONE_NUMBER: TWILIO_NUMBER,
    TRADIE_PHONE: TRADIE,
    DATABASE_PATH: ":memory:",
    SMS_MODE: "log",
    LLM_PROVIDER: "mock",
    ADMIN_TOKEN: "admintoken",
    ...env,
  } as NodeJS.ProcessEnv);
}

export interface Harness {
  app: App;
  sim: TwilioSim;
  llm: ScriptedLLM;
  sms: LoggingSmsSender;
  store: Store;
  logs: { event: string; data?: Record<string, unknown> }[];
  close(): Promise<void>;
}

export async function startHarness(
  steps: ScriptStep[] = [],
  opts: { env?: Record<string, string>; seed?: boolean; chunkDelayMs?: number; ttsCps?: number; now?: Date } = {},
): Promise<Harness> {
  const config = testConfig(opts.env);
  const now = opts.now ?? NOW;
  const store = new Store(":memory:", () => now);
  const llm = new ScriptedLLM(steps, { chunkDelayMs: opts.chunkDelayMs ?? 0 });
  const sms = new LoggingSmsSender(store, config.twilio.phoneNumber);
  const logs: Harness["logs"] = [];
  const app = createApp({ config, store, llm, sms, now: () => now, log: (event, data) => logs.push({ event, data }), charsPerSecond: 400 });
  if (opts.seed !== false) seedDemo(store, app.bo);
  const port = await app.listen(0);
  const sim = new TwilioSim({ baseUrl: `http://127.0.0.1:${port}`, publicUrl: PUBLIC_URL, authToken: AUTH_TOKEN, twilioNumber: TWILIO_NUMBER, ttsCharsPerSecond: opts.ttsCps ?? 2000 });
  return {
    app,
    sim,
    llm,
    sms,
    store,
    logs,
    close: async () => {
      await app.close();
      store.close();
    },
  };
}

/** Parsed content of the most recent tool_result in a request. */
export function lastToolResult(req: LLMRequest): Record<string, unknown> {
  for (let i = req.messages.length - 1; i >= 0; i--) {
    const m = req.messages[i]!;
    if (m.role !== "user" || typeof m.content === "string") continue;
    const tr = [...m.content].reverse().find((b) => b.type === "tool_result") as Anthropic.ToolResultBlockParam | undefined;
    if (tr) return JSON.parse(String(tr.content));
  }
  throw new Error("no tool_result in request");
}

export function textOf(m: Anthropic.MessageParam): string {
  if (typeof m.content === "string") return m.content;
  return m.content
    .filter((b) => b.type === "text")
    .map((b) => (b as Anthropic.TextBlockParam).text)
    .join(" ");
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Boot the real app in-process on a random port, wired to the simulator.
// Texts are never really sent from here (SMS is always logged), whatever
// credentials are in the environment.

import { loadConfig } from "../src/config.ts";
import { Store } from "../src/db/store.ts";
import { createApp } from "../src/app.ts";
import type { LLM } from "../src/llm/types.ts";
import { LoggingSmsSender } from "../src/sms/sender.ts";
import { seedDemo } from "../src/seed.ts";
import { TwilioSim } from "./twilioSim.ts";

export async function bootInProcess(llm: LLM, opts: { log?: (e: string, d?: Record<string, unknown>) => void; ttsCps?: number; now?: () => Date } = {}) {
  const authToken = process.env.TWILIO_AUTH_TOKEN || "sim-auth-token";
  const env = { ...process.env, TWILIO_AUTH_TOKEN: authToken, TWILIO_VALIDATE_SIGNATURES: "true", SMS_MODE: "log", DATABASE_PATH: ":memory:" };
  // PUBLIC_URL only matters for signatures and links; keep the configured one so links look real.
  const config = loadConfig(env);
  const store = new Store(":memory:", opts.now);
  const sms = new LoggingSmsSender(store, config.twilio.phoneNumber);
  const app = createApp({ config, store, llm, sms, now: opts.now, log: opts.log ?? (() => {}), charsPerSecond: opts.ttsCps ?? 15 });
  seedDemo(store, app.bo);
  const port = await app.listen(0);
  const sim = new TwilioSim({ baseUrl: `http://127.0.0.1:${port}`, publicUrl: config.publicUrl, authToken, twilioNumber: config.twilio.phoneNumber, ttsCharsPerSecond: opts.ttsCps ?? 15 });
  return {
    app,
    sim,
    sms,
    store,
    config,
    close: async () => {
      await app.close();
      store.close();
    },
  };
}

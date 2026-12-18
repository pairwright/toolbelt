import { loadConfig } from "./config.ts";
import { Store } from "./db/store.ts";
import { createApp } from "./app.ts";
import { AnthropicLLM } from "./llm/anthropic.ts";
import { ScriptedLLM } from "./llm/mock.ts";
import type { LLM } from "./llm/types.ts";
import { LoggingSmsSender, TwilioSmsSender, type SmsSender } from "./sms/sender.ts";
import { seedDemo } from "./seed.ts";

const config = loadConfig();
const store = new Store(config.databasePath);

const llm: LLM =
  config.llm.provider === "anthropic"
    ? new AnthropicLLM({
        apiKey: process.env.ANTHROPIC_API_KEY,
        model: config.llm.model,
        effort: config.llm.effort,
        thinking: config.llm.thinking,
        maxTokens: config.llm.maxTokens,
      })
    : new ScriptedLLM([], { supportsMidConversationSystem: true });

const sms: SmsSender =
  config.smsMode === "twilio"
    ? new TwilioSmsSender({
        accountSid: config.twilio.accountSid,
        authToken: config.twilio.authToken,
        from: config.twilio.phoneNumber,
        store,
        statusCallback: config.publicUrl.startsWith("https://") ? `${config.publicUrl}/sms/status` : undefined,
      })
    : new LoggingSmsSender(store, config.twilio.phoneNumber);

const app = createApp({ config, store, llm, sms });
if (config.demoSeed && seedDemo(store, app.bo)) console.log("Seeded demo data.");

const warnings: string[] = [];
if (config.llm.provider === "mock") warnings.push("No ANTHROPIC_API_KEY: using the scripted mock model (calls will not be useful).");
if (config.smsMode === "log") warnings.push("No Twilio credentials: texts are logged to the database, not sent.");
if (!config.twilio.validateSignatures) warnings.push("Twilio signature validation is OFF.");
if (!config.publicUrl.startsWith("https://")) warnings.push(`PUBLIC_URL is ${config.publicUrl}; Twilio needs a public https URL.`);

const port = await app.listen(config.port);
console.log(
  JSON.stringify({
    event: "server.started",
    port,
    publicUrl: config.publicUrl,
    voiceWebhook: `${config.publicUrl}/voice`,
    smsWebhook: `${config.publicUrl}/sms`,
    llm: llm.name,
    sms: config.smsMode,
    warnings,
  }),
);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    await app.close();
    store.close();
    process.exit(0);
  });
}

// All runtime configuration comes from environment variables (see .env.example).
// Nothing here has a secret default; missing credentials switch the app into
// offline modes (mock LLM, logged SMS) rather than crashing, so the simulator
// and tests run without any accounts.

export type TaxBase = "materials" | "all" | "none";
export type ThinkingMode = "disabled" | "adaptive";
export type Effort = "low" | "medium" | "high";

export interface BusinessConfig {
  tradieName: string; // first name the assistant uses, e.g. "Dave"
  tradieFullName: string;
  businessName: string;
  trade: string; // "electrician", "plumber", "handyman"...
  tradiePhone: string; // E.164; calls from this number get the tradie agent
  timezone: string; // IANA zone
  locale: string; // BCP-47, drives TTS/STT language and number formatting
  currency: string; // ISO 4217
  labourRateCents: number; // per hour
  calloutFeeCents: number; // 0 = none
  materialsMarkupPct: number; // applied to materials cost the tradie dictates
  taxRatePct: number; // e.g. 6.25
  taxLabel: string; // "Sales tax", "GST", "VAT"
  taxBase: TaxBase;
  labourWord: string; // "Labor" (US) / "Labour"
  workDays: number[]; // ISO weekday numbers 1=Mon..7=Sun
  workStart: string; // "08:00"
  workEnd: string; // "17:00"
  travelBufferMin: number;
  quoteValidDays: number;
  chaseAfterDays: number; // a sent quote older than this is "needs chasing"
  emergencyNumber: string;
  countryCallingCode: string; // for normalising spoken phone numbers
}

export interface VoiceConfig {
  ttsProvider: string;
  voice: string;
  transcriptionProvider: string;
  speechModel: string;
  turnDetection: boolean;
  extraHints: string;
}

export interface Config {
  port: number;
  publicUrl: string; // https://your-app.example.com (no trailing slash)
  assistantName: string;
  twilio: {
    accountSid: string;
    authToken: string;
    phoneNumber: string; // the number callers dial / texts come from
    validateSignatures: boolean; // HTTP webhooks
    enforceWsSignature: boolean; // websocket upgrade; token check always applies
  };
  llm: {
    provider: "anthropic" | "mock";
    model: string;
    effort: Effort;
    thinking: ThinkingMode;
    maxTokens: number;
  };
  smsMode: "twilio" | "log";
  business: BusinessConfig;
  voice: VoiceConfig;
  tradiePin: string; // optional; "" disables
  databasePath: string;
  demoSeed: boolean;
  adminToken: string;
  silenceMs: number;
}

function str(env: NodeJS.ProcessEnv, key: string, def: string): string {
  const v = env[key];
  return v === undefined || v.trim() === "" ? def : v.trim();
}
function num(env: NodeJS.ProcessEnv, key: string, def: number): number {
  const v = env[key];
  if (v === undefined || v.trim() === "") return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Config ${key} must be a number, got "${v}"`);
  return n;
}
function bool(env: NodeJS.ProcessEnv, key: string, def: boolean): boolean {
  const v = env[key];
  if (v === undefined || v.trim() === "") return def;
  return /^(1|true|yes|on)$/i.test(v.trim());
}
function dollarsToCents(n: number): number {
  return Math.round(n * 100);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const locale = str(env, "LOCALE", "en-US");
  const isUS = locale === "en-US";
  const anthropicKey = str(env, "ANTHROPIC_API_KEY", "");
  const twilioSid = str(env, "TWILIO_ACCOUNT_SID", "");
  const twilioToken = str(env, "TWILIO_AUTH_TOKEN", "");
  const llmProvider = str(env, "LLM_PROVIDER", anthropicKey ? "anthropic" : "mock");
  const smsMode = str(env, "SMS_MODE", twilioSid && twilioToken ? "twilio" : "log");
  const tradieName = str(env, "TRADIE_NAME", "Dave");
  const effort = str(env, "LLM_EFFORT", "low");
  const thinking = str(env, "LLM_THINKING", "disabled");
  const taxBase = str(env, "TAX_BASE", "materials");
  if (!["low", "medium", "high"].includes(effort)) throw new Error("LLM_EFFORT must be low|medium|high");
  if (!["disabled", "adaptive"].includes(thinking)) throw new Error("LLM_THINKING must be disabled|adaptive");
  if (!["materials", "all", "none"].includes(taxBase)) throw new Error("TAX_BASE must be materials|all|none");
  if (llmProvider !== "anthropic" && llmProvider !== "mock") throw new Error("LLM_PROVIDER must be anthropic|mock");
  if (smsMode !== "twilio" && smsMode !== "log") throw new Error("SMS_MODE must be twilio|log");

  return {
    port: num(env, "PORT", 8080),
    publicUrl: str(env, "PUBLIC_URL", "http://localhost:8080").replace(/\/+$/, ""),
    assistantName: str(env, "ASSISTANT_NAME", "Toolbelt"),
    twilio: {
      accountSid: twilioSid,
      authToken: twilioToken,
      phoneNumber: str(env, "TWILIO_PHONE_NUMBER", "+15550000000"),
      validateSignatures: bool(env, "TWILIO_VALIDATE_SIGNATURES", Boolean(twilioToken)),
      enforceWsSignature: bool(env, "TWILIO_ENFORCE_WS_SIGNATURE", false),
    },
    llm: {
      provider: llmProvider,
      // Fastest current Claude model; override with LLM_MODEL (e.g. claude-sonnet-5-5).
      model: str(env, "LLM_MODEL", "claude-haiku-5-5"),
      effort: effort as Effort,
      thinking: thinking as ThinkingMode,
      maxTokens: num(env, "LLM_MAX_TOKENS", 1024),
    },
    smsMode,
    business: {
      tradieName,
      tradieFullName: str(env, "TRADIE_FULL_NAME", `${tradieName} Rossi`),
      businessName: str(env, "BUSINESS_NAME", "Rossi Electric"),
      trade: str(env, "TRADE", "electrician"),
      tradiePhone: str(env, "TRADIE_PHONE", "+15551230001"),
      timezone: str(env, "BUSINESS_TIMEZONE", "America/New_York"),
      locale,
      currency: str(env, "CURRENCY", "USD"),
      labourRateCents: dollarsToCents(num(env, "LABOR_RATE", 95)),
      calloutFeeCents: dollarsToCents(num(env, "CALLOUT_FEE", 0)),
      materialsMarkupPct: num(env, "MATERIALS_MARKUP_PCT", 15),
      taxRatePct: num(env, "TAX_RATE_PCT", 6.25),
      taxLabel: str(env, "TAX_LABEL", "Sales tax"),
      taxBase: taxBase as TaxBase,
      labourWord: str(env, "LABOR_WORD", isUS ? "Labor" : "Labour"),
      workDays: str(env, "WORK_DAYS", "1,2,3,4,5").split(",").map((d) => Number(d.trim())),
      workStart: str(env, "WORK_START", "08:00"),
      workEnd: str(env, "WORK_END", "17:00"),
      travelBufferMin: num(env, "TRAVEL_BUFFER_MIN", 30),
      quoteValidDays: num(env, "QUOTE_VALID_DAYS", 30),
      chaseAfterDays: num(env, "CHASE_AFTER_DAYS", 3),
      emergencyNumber: str(env, "EMERGENCY_NUMBER", "911"),
      countryCallingCode: str(env, "COUNTRY_CALLING_CODE", "1"),
    },
    voice: {
      ttsProvider: str(env, "TTS_PROVIDER", "ElevenLabs"),
      // Set TTS_VOICE= (empty) to use the provider default voice.
      voice: env.TTS_VOICE !== undefined ? env.TTS_VOICE.trim() : "UgBBYS2sOqTuMpoF3BR0-v4",
      transcriptionProvider: str(env, "STT_PROVIDER", "Deepgram"),
      speechModel: str(env, "STT_MODEL", "nova-3-general"),
      turnDetection: bool(env, "TURN_DETECTION", true),
      extraHints: str(env, "STT_HINTS", ""),
    },
    tradiePin: str(env, "TRADIE_PIN", ""),
    databasePath: str(env, "DATABASE_PATH", "./data/toolbelt.db"),
    demoSeed: bool(env, "DEMO_SEED", true),
    adminToken: str(env, "ADMIN_TOKEN", ""),
    silenceMs: num(env, "SILENCE_TIMEOUT_MS", 9000),
  };
}

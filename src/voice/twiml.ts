// TwiML builders. Attribute names follow the <ConversationRelay> reference
// (twilio.com/docs/voice/twiml/connect/conversationrelay, checked Dec 2026).

import type { VoiceConfig } from "../config.ts";

export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}

function attrs(a: Record<string, string | number | boolean | undefined>): string {
  return Object.entries(a)
    .filter(([, v]) => v !== undefined && v !== "")
    .map(([k, v]) => `${k}="${xmlEscape(String(v))}"`)
    .join(" ");
}

export interface RelayTwimlOptions {
  wsUrl: string;
  actionUrl: string;
  greeting: string;
  language: string;
  voice: VoiceConfig;
  hints: string[];
  parameters: Record<string, string>;
}

export function conversationRelayTwiml(o: RelayTwimlOptions): string {
  const relayAttrs = attrs({
    url: o.wsUrl,
    welcomeGreeting: o.greeting,
    welcomeGreetingInterruptible: "any",
    language: o.language,
    ttsProvider: o.voice.ttsProvider,
    voice: o.voice.voice,
    transcriptionProvider: o.voice.transcriptionProvider,
    speechModel: o.voice.speechModel,
    // Semantic end-of-turn detection: people dictating a quote pause to think.
    turnDetection: o.voice.turnDetection ? "true" : undefined,
    interruptible: "any",
    interruptSensitivity: "medium",
    // "yep... yep..." while the quote is read back should not cut the readback off.
    ignoreBackchannel: "true",
    // Speakerphone in a van: don't let our own TTS echo trigger barge-in.
    echoPromptFiltering: "true",
    dtmfDetection: "true",
    // We normalise numbers/currency ourselves (lower latency than provider normalisation).
    elevenlabsTextNormalization: o.voice.ttsProvider.toLowerCase() === "elevenlabs" ? "off" : undefined,
    hints: o.hints.join(","),
    // Survive a websocket drop (redeploy, proxy recycle) without losing the call.
    applicationReconnect: "true",
  });
  const params = Object.entries(o.parameters)
    .map(([name, value]) => `<Parameter ${attrs({ name, value })}/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect ${attrs({ action: o.actionUrl })}><ConversationRelay ${relayAttrs}>${params}</ConversationRelay></Connect></Response>`;
}

export function sayTwiml(text: string, language: string, hangup = true): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Say ${attrs({ language })}>${xmlEscape(text)}</Say>${hangup ? "<Hangup/>" : ""}</Response>`;
}

export function dialTwiml(o: { number: string; callerId: string; actionUrl: string; timeoutSec: number; announce?: string; language: string }): string {
  const say = o.announce ? `<Say ${attrs({ language: o.language })}>${xmlEscape(o.announce)}</Say>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${say}<Dial ${attrs({ callerId: o.callerId, timeout: o.timeoutSec, action: o.actionUrl })}>${xmlEscape(o.number)}</Dial></Response>`;
}

export function hangupTwiml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>`;
}

export function messageTwiml(body: string | null): string {
  return body
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${xmlEscape(body)}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response></Response>`;
}

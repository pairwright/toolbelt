// HTTP + WebSocket server.
//
//   POST /voice             Twilio voice webhook -> <Connect><ConversationRelay>
//   WS   /relay             ConversationRelay websocket (one LiveCall per call)
//   POST /voice/after       <Connect action>: hang up, or transfer to the tradie
//   POST /voice/dial-status <Dial action>: transfer not answered -> message
//   POST /sms               Twilio messaging webhook -> <Message> reply
//   GET  /q/:token          customer's quote page (linked from the SMS)
//   POST /q/:token/accept   accept from the web page
//   GET  /admin?token=...   read-only back-office view
//   GET  /healthz

import http from "node:http";
import { URL } from "node:url";
import twilio from "twilio";
import { WebSocketServer, type WebSocket } from "ws";
import type { Config } from "./config.ts";
import type { Store } from "./db/store.ts";
import { BackOffice } from "./domain/backoffice.ts";
import type { LLM } from "./llm/types.ts";
import type { SmsSender } from "./sms/sender.ts";
import { CallRegistry, LiveCall } from "./voice/call.ts";
import { conversationRelayTwiml, dialTwiml, hangupTwiml, messageTwiml, sayTwiml } from "./voice/twiml.ts";
import { identifyCaller, strongCallerId } from "./agent/identify.ts";
import { greetingFor, type CallContext } from "./agent/roles.ts";
import { handleInboundSms } from "./sms/inbound.ts";
import { adminPage, quotePage } from "./web/pages.ts";

export interface AppDeps {
  config: Config;
  store: Store;
  llm: LLM;
  sms: SmsSender;
  now?: () => Date;
  log?: (event: string, data?: Record<string, unknown>) => void;
  charsPerSecond?: number;
}

export interface App {
  server: http.Server;
  bo: BackOffice;
  registry: CallRegistry;
  calls: LiveCall[];
  listen(port?: number): Promise<number>;
  close(): Promise<void>;
}

const TRADE_HINTS = [
  "downlight", "downlights", "GFCI", "GFCI outlet", "breaker", "panel upgrade", "sub-panel", "200 amp", "EV charger", "ceiling fan",
  "dimmer", "LED", "conduit", "romex", "junction box", "water heater", "garbage disposal", "P-trap", "shutoff valve", "drywall",
  "materials", "labor", "quote", "Rossi Electric",
];

function readBody(req: http.IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      data += chunk;
      if (data.length > limit) {
        reject(new Error("body too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export function createApp(deps: AppDeps): App {
  const { config, store, llm } = deps;
  const log = deps.log ?? ((event, data) => console.log(JSON.stringify({ t: new Date().toISOString(), event, ...data })));
  const bo = new BackOffice({ store, config, sms: deps.sms, now: deps.now, countryCode: config.business.countryCallingCode });
  const registry = new CallRegistry();
  const calls: LiveCall[] = [];
  const language = config.business.locale;

  function signatureOk(req: http.IncomingMessage, params: Record<string, string>): boolean {
    if (!config.twilio.validateSignatures) return true;
    const sig = req.headers["x-twilio-signature"];
    if (typeof sig !== "string") return false;
    const url = config.publicUrl + (req.url ?? "");
    return twilio.validateRequest(config.twilio.authToken, sig, url, params);
  }

  function send(res: http.ServerResponse, status: number, body: string, type = "text/xml"): void {
    res.writeHead(status, { "content-type": `${type}; charset=utf-8`, "cache-control": "no-store" });
    res.end(body);
  }

  function hints(): string[] {
    const names = (store.db.prepare("SELECT name, address FROM customers ORDER BY id DESC LIMIT 40").all() as { name: string; address: string | null }[])
      .flatMap((r) => [r.name, ...(r.address ? [r.address.replace(/^\d+\s*/, "")] : [])]);
    const extra = config.voice.extraHints ? config.voice.extraHints.split(",").map((s) => s.trim()) : [];
    return [...new Set([config.business.tradieName, config.business.businessName, ...TRADE_HINTS, ...names, ...extra])].slice(0, 100);
  }

  async function onVoice(params: Record<string, string>, res: http.ServerResponse): Promise<void> {
    const from = params.From ?? "";
    const callSid = params.CallSid ?? "";
    const who = identifyCaller(from, bo);
    const pinRequired = who.role === "tradie" && Boolean(config.tradiePin) && !strongCallerId(params.StirVerstat);
    const ctx: CallContext = { ...who, channel: "voice" };
    ctx.greeting = pinRequired ? `Hi, it's ${config.assistantName}. What's your PIN?` : greetingFor(ctx, bo);
    const pending = registry.issue({ callSid, ctx, pinRequired });
    const wsUrl = config.publicUrl.replace(/^http/, "ws") + "/relay";
    log("voice.incoming", { callSid, role: who.role, stir: params.StirVerstat ?? null, pinRequired });
    send(
      res,
      200,
      conversationRelayTwiml({
        wsUrl,
        actionUrl: `${config.publicUrl}/voice/after`,
        greeting: ctx.greeting,
        language,
        voice: config.voice,
        hints: hints(),
        parameters: { token: pending.token },
      }),
    );
  }

  function onVoiceAfter(params: Record<string, string>, res: http.ServerResponse): void {
    let handoff: { action?: string; reason?: string } = {};
    try {
      handoff = params.HandoffData ? JSON.parse(params.HandoffData) : {};
    } catch {
      /* not ours */
    }
    log("voice.after", { callSid: params.CallSid, sessionStatus: params.SessionStatus, error: params.ErrorCode ?? null, errorMessage: params.ErrorMessage ?? null, handoff });
    if (handoff.action === "transfer") {
      send(
        res,
        200,
        dialTwiml({
          number: config.business.tradiePhone,
          callerId: config.twilio.phoneNumber,
          actionUrl: `${config.publicUrl}/voice/dial-status?from=${encodeURIComponent(params.From ?? "")}`,
          timeoutSec: 20,
          language,
        }),
      );
      return;
    }
    if (params.SessionStatus === "failed") {
      send(res, 200, sayTwiml(`Sorry, we're having technical trouble. ${config.business.tradieName} will call you back shortly.`, language));
      void bo.sms.send(config.business.tradiePhone, `Missed call from ${params.From ?? "unknown"} (assistant error). Please call back.`);
      return;
    }
    send(res, 200, hangupTwiml());
  }

  async function onDialStatus(params: Record<string, string>, query: URLSearchParams, res: http.ServerResponse): Promise<void> {
    const status = params.DialCallStatus;
    log("voice.dial_status", { status });
    if (status === "completed" || status === "answered") return send(res, 200, hangupTwiml());
    const from = query.get("from") ?? params.From ?? "";
    await bo.sms.send(config.business.tradiePhone, `Missed transfer from ${from}. They wanted to talk to you; please call back.`);
    send(res, 200, sayTwiml(`${config.business.tradieName} couldn't pick up right now. I've texted to say you called, and you'll get a call back as soon as possible. Goodbye.`, language));
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://local");
      const path = url.pathname;
      if (req.method === "GET" && path === "/healthz") return send(res, 200, JSON.stringify({ ok: true, liveCalls: registry.liveCount, llm: llm.name }), "application/json");

      if (req.method === "POST" && ["/voice", "/voice/after", "/voice/dial-status", "/sms", "/sms/status"].includes(path)) {
        const params = Object.fromEntries(new URLSearchParams(await readBody(req)));
        if (!signatureOk(req, params)) {
          log("twilio.bad_signature", { path });
          return send(res, 403, "invalid signature", "text/plain");
        }
        if (path === "/voice") return await onVoice(params, res);
        if (path === "/voice/after") return onVoiceAfter(params, res);
        if (path === "/voice/dial-status") return await onDialStatus(params, url.searchParams, res);
        if (path === "/sms/status") {
          log("sms.status", { sid: params.MessageSid, status: params.MessageStatus, error: params.ErrorCode ?? null });
          if (params.MessageSid && params.MessageStatus) store.updateSmsStatus(params.MessageSid, params.MessageStatus, params.ErrorCode ? `Twilio error ${params.ErrorCode}` : null);
          return send(res, 204, "", "text/plain");
        }
        const reply = await handleInboundSms({ from: params.From ?? "", to: params.To ?? "", body: params.Body ?? "" }, { bo, llm, log });
        if (reply) store.logSms({ direction: "out", toPhone: params.From ?? "", fromPhone: params.To ?? "", body: reply, status: "twiml-reply", providerSid: null, error: null });
        return send(res, 200, messageTwiml(reply));
      }

      const qm = path.match(/^\/q\/([A-Za-z0-9_-]{6,})(\/accept)?$/);
      if (qm) {
        const q = store.getQuoteByToken(qm[1]!);
        if (!q) return send(res, 404, "Quote not found", "text/plain");
        if (req.method === "POST" && qm[2]) {
          const r = await bo.acceptQuote(q.id, "web");
          const flash = r.ok ? `Thanks! Quote accepted. Call or text ${config.twilio.phoneNumber} to pick a time, or ${config.business.tradieName} will be in touch.` : r.message;
          return send(res, 200, quotePage(bo, store.getQuote(q.id)!, flash), "text/html");
        }
        if (req.method === "GET" && !qm[2]) return send(res, 200, quotePage(bo, q), "text/html");
      }

      if (req.method === "GET" && path === "/admin") {
        if (!config.adminToken || url.searchParams.get("token") !== config.adminToken) return send(res, 401, "Set ADMIN_TOKEN and pass ?token=", "text/plain");
        return send(res, 200, adminPage(bo), "text/html");
      }
      if (req.method === "GET" && path === "/") {
        return send(res, 200, `${config.assistantName} is running. Call ${config.twilio.phoneNumber}.`, "text/plain");
      }
      send(res, 404, "not found", "text/plain");
    } catch (err) {
      log("http.error", { error: String((err as Error)?.stack ?? err) });
      if (!res.headersSent) send(res, 500, "error", "text/plain");
    }
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const path = new URL(req.url ?? "/", "http://local").pathname;
    if (path !== "/relay") {
      socket.destroy();
      return;
    }
    // ConversationRelay signs the websocket handshake like a webhook. We log
    // the result and (optionally) enforce it; the per-call token below is the
    // primary check either way.
    const sig = req.headers["x-twilio-signature"];
    let sigValid: boolean | null = null;
    if (config.twilio.authToken && typeof sig === "string") {
      const candidates = [config.publicUrl.replace(/^http/, "ws") + req.url, config.publicUrl + req.url];
      sigValid = candidates.some((u) => twilio.validateRequest(config.twilio.authToken, sig, u, {}));
    }
    log("relay.upgrade", { signature: sigValid });
    if (config.twilio.enforceWsSignature && sigValid !== true) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket) => {
    let call: LiveCall | null = null;
    let token = "";
    const early: string[] = [];
    ws.on("message", (data) => {
      const raw = data.toString();
      if (call) {
        void call.onMessage(raw);
        return;
      }
      let msg: { type?: string; callSid?: string; customParameters?: Record<string, string> };
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (msg.type !== "setup") {
        early.push(raw);
        return;
      }
      token = msg.customParameters?.token ?? "";
      const existing = token ? registry.liveByToken(token) : undefined;
      if (existing && existing.pending.callSid === msg.callSid) {
        call = existing; // ConversationRelay reconnect after a drop
      } else {
        const pending = registry.claim(token, msg.callSid);
        if (!pending) {
          log("relay.rejected", { callSid: msg.callSid ?? null });
          ws.send(JSON.stringify({ type: "end" }));
          ws.close(1008, "unknown call");
          return;
        }
        call = new LiveCall(pending, { config, bo, llm, registry, log, charsPerSecond: deps.charsPerSecond });
        registry.setLive(token, call);
        calls.push(call);
      }
      call.attach(ws);
      void call.onMessage(raw);
      for (const m of early.splice(0)) void call.onMessage(m);
    });
    ws.on("close", (code) => {
      if (!call) return;
      // 1000 = normal end. Other codes may be followed by a ConversationRelay reconnect.
      if (code === 1000 || code === 1005) {
        call.close("completed");
        registry.finish(token);
      } else {
        const c = call;
        const gen = c.attachCount;
        log("relay.closed_abnormally", { code });
        // Give Twilio ~15s to reconnect before we write the call off.
        setTimeout(() => {
          if (registry.liveByToken(token) === c && c.attachCount === gen) {
            c.close(`dropped:${code}`);
            registry.finish(token);
          }
        }, 15_000).unref();
      }
    });
  });

  return {
    server,
    bo,
    registry,
    calls,
    listen: (port = config.port) =>
      new Promise((resolve) => {
        server.listen(port, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : port);
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const c of calls) c.close("server-shutdown");
        for (const c of wss.clients) c.terminate();
        wss.close();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

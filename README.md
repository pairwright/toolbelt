# Toolbelt: a voice back office for solo tradespeople

One phone number that answers for a one-person trade business and knows who is calling.

- **The tradie (from the van, hands busy):** "Quote for Sarah Chen, 12 Smith Street, swap three downlights for LEDs, two hours, ninety in materials." Toolbelt asks only for what's missing ("Sarah's new, what's her mobile?"), reads back the itemised quote with the total spoken properly, and texts it to the customer once the tradie says yes.
- **The customer (calls or texts the same number):** asks what the materials line is for, says "let's go ahead", and books one of two times taken from the tradie's real calendar. Both sides get a confirmation text. Texting `YES` and then `1` does the same without a call.
- **The tradie again, first thing:** "What's on today?" gets a spoken brief: today's jobs, quotes waiting and which ones to chase, accepted jobs not yet booked, and new messages. "Yeah, chase Mike" sends the follow-up text.
- **Anyone else:** gets an assistant that takes the enquiry and texts it to the tradie, or puts the call through live when it's urgent.

Built for the [Twilio Voice AI Hackathon](https://twilio.devpost.com), Track 1 (The Voice AI Agent), on **Twilio ConversationRelay** and **Claude** (`claude-haiku-5-5` by default).

## Why voice is essential here

A tradie's working day is up ladders, under houses and driving between jobs. Quotes go out late because writing them means sitting down at night with a laptop, and every quote that goes out late loses jobs. The tradie can't type at those moments, but they can talk. Their customers mostly phone too, and when a one-person business doesn't answer, the customer rings the next number on the list. Voice is how both sides already work. Text is the receipt, not the interface.

## What's in the box

| | |
|---|---|
| Real-time voice | ConversationRelay websocket; Claude's tokens stream straight into TTS as they arrive |
| Barge-in | Generation stops the moment the caller cuts in; history is trimmed to the words the caller actually heard (aligned with Twilio's `utteranceUntilInterrupt`), so the model knows what was and wasn't said |
| Turn-taking | Semantic turn detection, backchannel ignoring ("yep... yep..." doesn't stop a readback), echo filtering for speakerphones, keypad input, a silence check-in |
| Three callers, one number | Caller ID picks the agent: tradie, known customer, or new caller. Each gets its own tools; a customer's agent can only touch that customer's quotes |
| Correct money | Prices are computed in code, never by the model. The model gets a ready-made spoken readback ("two hundred ninety-nine dollars and ninety-seven cents") |
| Tools | `draft_quote`, `send_quote`, `daily_brief`, `chase_quote`, `find_customer`, `block_time`, `accept_quote`, `find_times`, `book_time`, `decline_quote`, `message_tradie`, `take_enquiry`, `transfer_to_tradie`, `end_call` |
| SMS | Twilio Messaging for quotes and confirmations; inbound texts go through fast deterministic paths (`YES`, `1`/`2`) or the same agent in text mode |
| Graceful failure | Model errors produce a spoken recovery line and the call carries on; SMS failures forward the message to the tradie; a missed transfer texts the tradie; websocket drops reconnect |
| Security | Twilio signatures checked on every webhook; the websocket needs a one-time token we issued for that call; optional tradie PIN, skipped when STIR/SHAKEN says the caller ID is verified |
| Persistence | SQLite (Node's built-in `node:sqlite`) |
| Configurable locale | Currency, tax name/rate/base, "Labor"/"Labour", timezone, working hours, emergency number. US defaults |
| Offline simulator | Speaks the ConversationRelay websocket protocol and signs webhooks like Twilio; a scripted model stands in for Claude, so all tests run offline |
| Admin view | `/admin?token=...`: quotes, calendar, inbox, texts, and recent calls with transcripts and time-to-first-word |

## Architecture

```mermaid
flowchart LR
  subgraph Phones
    T[Tradie's mobile]
    C[Customer's phone]
  end
  subgraph Twilio
    N[Twilio number]
    CR[ConversationRelay<br/>Deepgram STT · ElevenLabs TTS<br/>turn detection · barge-in]
    MSG[Messaging]
  end
  subgraph Toolbelt["Toolbelt (Node 26, one process)"]
    V["POST /voice<br/>identify caller · issue token · TwiML"]
    WS["WS /relay<br/>LiveCall"]
    CONV["Conversation<br/>streaming loop · barge-in truncation"]
    BO["BackOffice<br/>pricing · slots · quotes · brief"]
    SMSIN["POST /sms<br/>fast paths · text agent"]
    WEB["/q/:token quote page<br/>/admin"]
    DB[(SQLite)]
  end
  CL[Claude API<br/>claude-haiku-5-5]

  T & C -- call --> N --> V
  N --> CR <-- "prompt / interrupt / dtmf ⇄ text tokens / end" --> WS
  WS --> CONV <-- "stream + tools" --> CL
  CONV --> BO --> DB
  T & C -- text --> MSG --> SMSIN --> BO
  BO -- "quote / booking texts" --> MSG --> C & T
  C -- link in text --> WEB --> BO
```

A call, step by step:

1. Twilio POSTs `/voice`. We check the signature, look up the caller ID (tradie / customer / new caller), choose a greeting, and issue a one-time token. We return `<Connect><ConversationRelay>` with the token as a `<Parameter>`.
2. ConversationRelay opens `wss://<host>/relay` and sends `setup`. We match the token, then load the caller's context: their quotes, or for the tradie the day's jobs and open quotes.
3. Each `prompt` (final transcript) starts a turn. Claude streams its reply. Each text delta passes through a speech normaliser (it says "$1,234.50" as words and strips markdown) and goes out at once as a `text` token, so the caller hears the first words while the model is still writing. Tool calls run in code and the results go back to the model in the same turn.
4. On `interrupt` we abort the stream and record how much of the reply the caller heard. The stored reply is cut to that point ("...") and a note goes to the model, so its next answer follows on correctly.
5. `end_call` or `transfer_to_tradie` sends `end` once the last sentence has played. For a transfer, `/voice/after` dials the tradie. If they don't answer, the caller hears a message and the tradie gets a text.

### Code map

```
src/
  server.ts            boot: config, DB, model, SMS, seed
  app.ts               HTTP routes, websocket upgrade, signature checks
  config.ts            every setting, from env vars
  voice/twiml.ts       ConversationRelay TwiML
  voice/call.ts        LiveCall: one call's websocket session, PIN, silence, DTMF, hang-up
  voice/speech.ts      speech normaliser + "what did the caller hear" alignment
  agent/conversation.ts  streaming tool loop, barge-in truncation, preemption
  agent/roles.ts       per-caller system prompts and tools
  agent/identify.ts    caller ID -> role; STIR/SHAKEN
  domain/pricing.ts    quote maths and spoken readback
  domain/schedule.ts   availability and slot finding (Temporal, business timezone)
  domain/backoffice.ts quotes, bookings, brief, chasing, enquiries
  domain/money.ts      currency formatting and number-to-words
  db/store.ts          SQLite schema and queries
  sms/                 sending, and inbound SMS handling
  llm/anthropic.ts     Claude via @anthropic-ai/sdk (streaming, caching, abort)
  llm/mock.ts          scripted model for tests and the demo
  web/pages.ts         quote page, admin page
sim/
  twilioSim.ts         local stand-in for Twilio (webhooks + ConversationRelay protocol)
  cli.ts               talk to the agent in your terminal (real Claude)
  demo.ts              the demo storyline, fully offline
test/                  35 tests: unit, conversation engine, and end-to-end over the simulator
```

## Choosing ConversationRelay over Agent Connect

Twilio offers two ways to put an LLM on a call. **Agent Connect** (Twilio Agent Connect, `twilio-agent-connect`) wraps ConversationRelay with Conversation Orchestrator, Conversation Memory and managed channels. We chose plain **ConversationRelay**, for these reasons:

- The two features this project depends on are token streaming into TTS and truncating history to what the caller heard on barge-in. Agent Connect's message callback returns a complete reply, and its docs don't mention token streaming or the interrupt payload. ConversationRelay gives both directly: `text` tokens with `last`, and `interrupt` with `utteranceUntilInterrupt` and `durationUntilInterruptMs`.
- Agent Connect needs extra Twilio products set up first (Orchestrator, a Memory store and API keys). That is more for a non-expert to configure and more to go wrong on demo day.
- Our state is small and domain-specific (quotes, a calendar, an inbox), and SQLite holds it fine.

If this grows into a multi-channel product (WhatsApp, web chat, handoff to a human agent desk), Agent Connect's orchestration is the natural next step, with ConversationRelay still underneath.

## Run it locally (no accounts needed)

Needs **Node.js 26** or newer (it runs the TypeScript directly; nothing to build).

```bash
npm install
npm test            # 35 tests, all offline
npm run typecheck
npm run sim:demo    # plays the full demo story over the real websocket protocol, scripted model
```

With an Anthropic API key you can talk to the real agent in your terminal. This costs a few cents, and no texts are actually sent:

```bash
cp .env.example .env          # set ANTHROPIC_API_KEY
npm run sim -- --as tradie    # you are Dave
npm run sim -- --as +15550100102   # you are Mike, a customer with a quote
npm run sim -- --as new       # an unknown caller
```

Type what the caller says. If you type while the agent is still "speaking" (replies play at roughly real TTS speed), that counts as a barge-in. `/sms <text>` texts the number, `/press 1` sends keypad digits, `/texts` shows outgoing texts, and `/quit` hangs up.

## Go live (about 30 minutes)

You need: a Twilio account, an Anthropic API key, a GitHub account, and a free Render account.

### 1. Get the keys

1. **Anthropic:** at console.anthropic.com, go to **API keys** and create a key (`sk-ant-...`). Add a few dollars of credit. A demo call costs about a cent with Haiku.
2. **Twilio:** sign up at twilio.com. In the Console:
   - copy the **Account SID** and **Auth Token** from the Account Info panel;
   - **Phone Numbers > Manage > Buy a number**: buy a US local number with **Voice** and **SMS**.
   - A trial account can only call and text **verified** numbers, and plays a trial message first. Upgrade the account (add a card) before the judges call.
3. **Turn on the AI features:** go to **Console > Voice > Settings > General**, find "Predictive and Generative AI/ML Features Addendum", and turn it **on**. Without this, ConversationRelay calls fail.

### 2. Deploy to Render (free)

1. Push this repo to GitHub (public, since the hackathon needs an open-source repo).
2. On render.com: **New + > Blueprint**, pick the repo. Render reads `render.yaml` and creates a free web service called `toolbelt`.
3. When it asks for environment values, fill them in:

   | Variable | Value |
   |---|---|
   | `PUBLIC_URL` | `https://toolbelt-xxxx.onrender.com`, the URL Render shows for the service, no trailing slash. If you don't know it yet, deploy first, then set it and redeploy. |
   | `TWILIO_ACCOUNT_SID` | `AC...` |
   | `TWILIO_AUTH_TOKEN` | your auth token |
   | `TWILIO_PHONE_NUMBER` | the number you bought, `+1...` |
   | `ANTHROPIC_API_KEY` | `sk-ant-...` |
   | `TRADIE_PHONE` | the mobile that plays the tradie, `+1...` |

   `ADMIN_TOKEN` is generated for you; find it under **Environment**. Every other setting has a sensible default; see `.env.example`.
4. Open `https://<your-service>.onrender.com/healthz`. It should show `{"ok":true,...,"llm":"claude-haiku-5-5"}`. The **Logs** tab shows a `server.started` line with any warnings.

(Not using Render? The `Dockerfile` runs anywhere that runs containers, e.g. Fly.io, Railway or Cloud Run. Expose port 8080 and set the same variables.)

### 3. Point the Twilio number at it

In **Phone Numbers > Manage > Active numbers**, click your number:

- **Voice Configuration > A call comes in:** Webhook, `https://<your-service>.onrender.com/voice`, **HTTP POST**.
- **Messaging Configuration > A message comes in:** Webhook, `https://<your-service>.onrender.com/sms`, **HTTP POST**.
- Save.

### 4. Texting from a US number: register it

US carriers block application-to-person texts from local (10DLC) numbers unless they are registered. Unregistered texts fail with error **30034**. Calls work regardless; quote and booking texts don't. Choose one:

- **A2P 10DLC "Sole Proprietor" registration** (Console > Messaging > Regulatory Compliance). This is cheap but takes days or more for approval, so **start this first**.
- **A toll-free number** with toll-free verification. This also takes days; use the toll-free number as `TWILIO_PHONE_NUMBER`.
- **For filming before approval:** the app logs every text it sends on `/admin` (status `failed` with the error code if Twilio refused it), and the quote page link still works. Be upfront about this in the video if texts aren't being delivered yet.

### 5. Keeping it awake (free tier)

Render's free services sleep after 15 minutes idle and take about a minute to wake. Twilio gives up on a webhook after 15 seconds, so the first call to a sleeping service fails. To prevent this:

- create a free job at **cron-job.org** that GETs `https://<your-service>.onrender.com/healthz` **every 5 minutes**;
- optionally, as a backup, set the GitHub repository variable `KEEPALIVE_URL` to the same URL to enable `.github/workflows/keepalive.yml`.

750 free instance hours a month covers one service running non-stop.

### 6. Data

The free tier has no persistent disk, so the SQLite database resets on every deploy or restart. With `DEMO_SEED=true` (the default), each fresh start loads the demo business: Rossi Electric, two jobs today, a quote to chase, two messages. For real use, add a Render disk (paid) mounted at `/app/data`, or run the container somewhere with a volume.

### 7. Try it

- Call the number from `TRADIE_PHONE`: "What's on today?"
- Call from any other phone: you're a new caller. Ask for a quote for some work.
- Have the tradie dictate a quote for the second phone's number, say "send it", then call back from that phone.
- Watch everything on `https://<your-service>.onrender.com/admin?token=<ADMIN_TOKEN>`.

Optional settings:

- `TRADIE_PIN=4321` makes the tradie's line ask for a PIN, unless the carrier vouches for the caller ID (STIR/SHAKEN attestation A).
- `TWILIO_ENFORCE_WS_SIGNATURE=true` also rejects websocket connections without a Twilio signature. Turn it on once logs show `relay.upgrade` with `"signature":true`.

## Configuration

Everything is set with environment variables, listed with their defaults in [`.env.example`](.env.example). Highlights:

- **Model:** `LLM_MODEL=claude-haiku-5-5` (default; the fastest model), `LLM_EFFORT=low`, `LLM_THINKING=disabled`. `claude-sonnet-5-5` is smarter but slower.
- **Business:** `TRADIE_NAME`, `BUSINESS_NAME`, `TRADE`, `TRADIE_PHONE`, `BUSINESS_TIMEZONE`, `WORK_DAYS`, `WORK_START`, `WORK_END`.
- **Money:** `LABOR_RATE`, `MATERIALS_MARKUP_PCT`, `CALLOUT_FEE`, `TAX_RATE_PCT`, `TAX_LABEL`, `TAX_BASE` (`materials` / `all` / `none`), `CURRENCY`, `LOCALE`.
- **Voice:** `TTS_VOICE` (ElevenLabs voice ID; leave empty for Twilio's default), `STT_MODEL`, `TURN_DETECTION`, `STT_HINTS`, `SILENCE_TIMEOUT_MS`.

## Tests

`npm test` runs 35 tests, all offline, in about 7 seconds:

- **domain:** money in words, quote maths and readback, tax modes, phone normalisation, slot finding, input validation;
- **speech:** the normaliser (currency split across tokens, markdown, `[tags]`) and heard-prefix alignment;
- **conversation engine:** the tool loop; barge-in mid-stream, after streaming, and after a tool ran; preemption; invalid tool input; API failure; models without mid-conversation system messages;
- **Anthropic adapter:** SSE streaming through an injected `fetch`, with the request shape checked (tools, `eager_input_streaming`, caching, effort, thinking); abort;
- **end to end over the simulator (real HTTP server and websocket):**
  - the tradie dictates, fills in what's missing, hears the readback and sends;
  - the customer accepts and books;
  - a live barge-in;
  - the brief and chasing a quote;
  - an enquiry, a transfer and a missed transfer;
  - cross-customer access refused;
  - forged webhooks and websocket tokens refused;
  - the PIN with and without STIR/SHAKEN;
  - the silence timeout;
  - a model outage mid-call;
- **SMS and web:** the `YES`/`1` fast path, the text agent keeping thread history, opt-out keywords, model failure, the quote page, admin auth.

## Limitations and honest notes

- Built and tested against our own simulator of the ConversationRelay protocol, written from Twilio's documentation. Real calls depend on Twilio behaving as documented, and that has to be checked live before the demo.
- One business per deployment. Multiple businesses (each tradie with their own number) would mean adding a business id to every table and looking it up from the called number.
- The calendar is local. Syncing with Google Calendar is the obvious next integration.
- This project was built with AI coding assistance (Claude).

## License

MIT, see [LICENSE](LICENSE).

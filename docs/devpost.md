# Devpost submission: Toolbelt

> Before submitting, fill in the `[brackets]` and check every claim against what you actually ran live. Delete this note.

**Tagline:** A voice back office for one-person trade businesses. Dictate a quote from the van, and your customer can accept and book it by phone or text.

**Track:** 1, The Voice AI Agent
**Try it:** call or text [+1 XXX XXX XXXX]. You'll reach it as a new customer. The tradie's side of the demo is shown in the video.
**Repo:** [github.com/...] (MIT)

## Inspiration

Most electricians, plumbers and handymen work alone, and their office is the van. Quotes get written at 9 pm on a laptop, days after the site visit, and by then the customer has often gone with someone else. Missed calls go the same way: the customer rings the next number on the list. The work these businesses lose isn't lost on the job. It's lost on the admin.

The tradie can't type when the admin needs doing: they're driving, up a ladder, or holding a drill. But they can talk. Their customers phone, too. So we built the back office as a phone number.

## What it does

One Twilio number. Caller ID decides who you're talking to.

- **Tradie from the van:** "Quote for Sarah Chen, 12 Smith Street, swap three downlights for LEDs, two hours, ninety in materials."
  - It asks only for what's missing ("Sarah's new, what's her mobile?").
  - It reads the itemised quote back with the total spoken as words, and the tradie can cut in with a change ("make it two and a half hours").
  - Once the tradie says "send it", the customer gets a text with an itemised quote and a link.
- **Customer calls or texts the same number:**
  - "What's the materials line for?", then "Okay, let's go ahead."
  - It offers two real times from the tradie's calendar, with travel time allowed between jobs, and books one.
  - Both sides get a confirmation text.
  - By text, it's as simple as `YES`, then `1`.
- **Tradie's morning brief:** "What's on today?" gets today's jobs, the quotes still waiting (and which to chase), accepted jobs that aren't booked yet, and new messages. "Yeah, chase Mike" sends the nudge.
- **Anyone else:** it takes the enquiry and texts it to the tradie. If it's urgent (sparks, water), it transfers the call live. If the tradie doesn't pick up, the caller hears so and the tradie gets a text.

## How we built it

- **Twilio ConversationRelay** handles speech-to-text (Deepgram), text-to-speech (ElevenLabs), semantic turn detection, backchannel filtering (so "yep... yep..." during a readback doesn't cut it off) and echo filtering (for speakerphone in a van). Our Node server speaks its websocket protocol directly.
- **Claude** (`claude-haiku-5-5`, the fastest current model, at low effort) streams through the official Anthropic SDK. Every text delta goes through a small speech normaliser (currency to words, markdown stripped) and out to ConversationRelay as a token, so the caller hears the start of the reply while the rest is still being generated. Tool inputs stream eagerly and are validated before running, and the system prompt is prompt-cached.
- **Barge-in done properly.** When the caller cuts in, we abort the model stream immediately. We then line up Twilio's `utteranceUntilInterrupt` against the text we sent, to find the exact words the caller heard. The stored reply is cut at that point, and the model gets a note saying where it was interrupted. Any tool that already ran stays recorded. So if the tradie interrupts the readback to change the hours, the model knows the old total was never heard.
- **The model never does arithmetic.** Quote pricing (hours × rate, materials markup, tax on materials or on everything, call-out fee) is plain code. The tool returns a ready-to-speak readback sentence, so the spoken total and the texted total always match.
- **Tools by role:** the tradie has quote / send / brief / chase / block time; a customer has accept / find times / book / decline / message the tradie, and can only touch their own quotes (enforced in code, not the prompt); a new caller has take enquiry / transfer.
- **Real phone-system edge cases:**
  - Twilio signature checks on every webhook.
  - A one-time token in `<Parameter>` so nobody can open the websocket without a real call.
  - An optional tradie PIN that's skipped when STIR/SHAKEN marks the caller ID as verified.
  - A silence check-in.
  - Keypad input.
  - Websocket reconnects (`applicationReconnect`).
  - A spoken recovery line if the model API errors mid-call.
- **SQLite** (Node's built-in `node:sqlite`), a quote web page with an Accept button, and an admin page showing calls with transcripts and time-to-first-word.
- **Locale-configurable:** currency, tax label/rate/base, "Labor" vs "Labour", timezone and working hours. US defaults; one env block switches it to, say, Australia with GST.

### Why ConversationRelay, not Agent Connect

We read both sets of docs. Agent Connect adds orchestration and memory, which we didn't need. Its callback hands over a complete reply, and its docs don't mention token streaming or the interrupt payload. Streaming and barge-in truncation are the heart of this project, so we used ConversationRelay directly.

### Testing without a phone bill

We wrote a local simulator that acts as Twilio:

- it signs webhooks with the same algorithm;
- it parses our TwiML;
- it opens the ConversationRelay websocket and sends `setup` / `prompt` / `interrupt` / `dtmf`;
- it simulates playback at TTS speed, so barge-in tests produce a realistic "heard so far".

A scripted model stands in for Claude. 35 automated tests cover the whole flow end to end, offline: dictation, readback, sending, accepting, booking, barge-in, the brief, transfers, security, silence and outages. `npm run sim:demo` plays this video's storyline in a terminal.

## Challenges we ran into

- **Knowing what the caller actually heard.** Tokens go out faster than speech plays, so "what we sent" isn't "what they heard". Twilio tells us the heard text on interrupt; we align it word by word against our output, allowing for transcription differences, and fall back to timing.
- **Money out loud.** "$1,174.22" has to become "one thousand one hundred seventy-four dollars and twenty-two cents", even when the model's tokens split it as `$1,` + `174.22`. The normaliser holds back partial words and numbers until they're complete.
- **Turn-taking for dictation.** People pause mid-quote to think. Semantic turn detection, plus merging two quick utterances into one turn (we abort and re-answer if the caller keeps talking before we've spoken), stops it from jumping in.
- **SMS in the US.** Sending texts from a local number requires A2P 10DLC registration. [Say what you did: registered / used toll-free / showed texts in the admin page.]

## Accomplishments that we're proud of

- A complete loop from quote to booking across two people, voice and text, on one number.
- Barge-in that changes what the model remembers, not just what it says.
- Totals that are always right, because the model never calculates them.

## What we learned

The voice part is mostly about the timing between the words: when to speak, when to stop, and what the other person has really heard. Treating the LLM as the conversational layer over a deterministic back office (pricing, calendar, permissions in code) made the agent both more natural and more trustworthy.

## What's next

- Calendar sync (Google/Outlook) and invoicing once the job is done.
- Multiple businesses per deployment (look up the business from the number called).
- Photos by MMS ("send me a photo of the panel") attached to the quote.
- Spanish and other languages: ConversationRelay switches language mid-call, and the prompts and money words are already locale-driven.

## Built with

Twilio ConversationRelay · Twilio Programmable Voice · Twilio Messaging · Anthropic Claude (Haiku 5.5) · Node.js 26 · TypeScript · SQLite · WebSockets · Render

## How this was built

This project was built with AI coding assistance: an AI coding agent (Claude) wrote most of the code, tests and docs under our direction. We reviewed it, ran it, and tested it on real calls. [Describe your own part honestly: what you configured, tested, changed and filmed.]

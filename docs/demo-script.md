# Demo video script (target 2:45, hard limit under 3:00)

The video must show a **live call**. Everything below is real: two phones, the deployed app, nothing staged in an editor except cuts and captions.

## What you need

- **Phone A, "Dave" the tradie.** Its number goes in `TRADIE_PHONE`.
- **Phone B, "Sarah" the customer.** Any phone that can call and text. It must be a *different* number not in the demo data.
- A laptop showing the admin page: `https://<host>/admin?token=<ADMIN_TOKEN>`.
- A second camera, or a friend with a phone, to film the two handsets. Put both phones on **speakerphone** and side by side so the audio is captured. Alternatively, use each phone's screen recorder with microphone audio on, and cut between them.
- Quiet room. Speakerphone echo is filtered, but background noise still hurts recognition.

## Before you film (10 minutes)

1. **Fresh data:** redeploy, or restart the Render service. This reseeds Rossi Electric's demo day: two jobs today, Mike's quote is 5 days old, and Priya and Jake have left messages.
2. **Wake the service:** open `/healthz` and make one throwaway call. The first call after a cold start can be slow.
3. **Test texts:** check that Phone B can receive a text from the Twilio number (A2P/toll-free registration must be approved). If it isn't yet, film the text arriving on the admin page instead, and say so in a caption.
4. **Rehearse:** run through the script once, then reseed (step 1) before the real take.
5. **Dave's lines:** write Phone B's number on a card so Dave can read it out naturally.

## Shot list

| # | Time | Shot | Audio / action | Caption on screen |
|---|---|---|---|---|
| 1 | 0:00–0:12 | Dave in or by a van/truck (or a garage with tools), Phone A in hand | Voice-over: "Dave's an electrician. He works alone. Every quote he doesn't send tonight is a job he might lose. So his back office is now a phone number." | **Toolbelt**: a voice back office for solo trades |
| 2 | 0:12–0:20 | Phone A screen: dialling the Twilio number, speaker on | Agent: "Hey Dave. Two jobs today, two new messages. What do you need?" | *Live call: Twilio ConversationRelay + Claude* |
| 3 | 0:20–0:38 | Dave talking, walking to the van | Dave: "Quote for Sarah Chen, 12 Smith Street. Swap three downlights for LEDs, two hours, ninety in materials." Agent: "Got it. Sarah's new, what's her mobile?" Dave reads Phone B's number. | *It only asks for what's missing* |
| 4 | 0:38–0:55 | Close on Phone A | Agent starts the readback: "Quote for Sarah: Swap three downlights for LEDs. Labor, two hours…". **Dave cuts in mid-sentence:** "Actually make it two and a half, the ceiling's high." Agent stops at once, then: "No problem… new total … Send it?" | *Barge-in: it stops, and it knows what Dave didn't hear* |
| 5 | 0:55–1:05 | Dave: "Yep, send it." Cut to **Phone B** lighting up with the text | Agent: "Done, it's on Sarah's phone." Show the itemised text: labor, materials, tax, total, link. | *Prices are calculated in code, never by the AI* |
| 6 | 1:05–1:15 | Phone B: Sarah taps the link | Quote page with line items and an **Accept** button (don't tap it). | |
| 7 | 1:15–1:50 | Sarah calls the same number from Phone B, speaker on | Agent: "Hi Sarah, thanks for calling Rossi Electric… Is this about the quote Dave sent you?" Sarah: "What's the materials line for?" (agent answers). Sarah: "Great, let's go ahead." Agent: "…Dave can come tomorrow at 8 AM, or Thursday at 8 AM. Which suits?" Sarah: "Tomorrow morning." Agent confirms. | *Same number. It knows who's calling.* |
| 8 | 1:50–2:00 | Split screen or quick cuts: both phones buzz | Sarah gets the booking confirmation; Dave gets "Booked: Sarah Chen…". | *Both sides confirmed by text* |
| 9 | 2:00–2:30 | Dave, next morning (change shirt or lighting) | Dave calls: "What's on today?" Agent gives the brief: jobs, Sarah's booking, "Mike Johnson's panel upgrade quote has been sitting 5 days… want me to nudge Mike?" Dave: "Yeah, chase Mike." Agent: "Done." | *Tells Dave who to chase, then does it* |
| 10 | 2:30–2:40 | Laptop: admin page | Scroll: Sarah's quote **booked**, the calendar, the texts, a call transcript with "first words after ___ ms". | *Every call logged with latency* |
| 11 | 2:40–2:48 | Title card | Voice-over: "Toolbelt. Built on Twilio ConversationRelay and Claude. Open source." | Repo URL · phone number · "Built with AI coding assistance" |

**Timing tips:**
- If the brief runs long, Dave can barge in ("Just the quotes") to show barge-in again and save time.
- Drop shot 6 first if you're over time, then shorten shot 10.

## If something goes wrong on the day

- **Recognition gets the phone number wrong:** Dave says "no, it's …" and the agent re-asks. This is fine to keep; it shows the error handling. Or press keypad digits.
- **The agent talks over Dave or waits too long:** the next fallback is `TURN_DETECTION=false` in Render's environment, then redeploy.
- **No text arrives:** check `/admin`. A status of `undelivered` with `Twilio error 30034` means the number isn't registered for A2P yet.
- **The call drops straight after the greeting:** the AI/ML addendum isn't accepted (Console > Voice > Settings), or `TTS_VOICE` isn't valid. Set `TTS_VOICE=` (empty) to use Twilio's default voice.
- **No answer, or a long delay on the first ring:** the service was asleep. Hit `/healthz`, wait for it to respond, and call again.

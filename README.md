# Grace Health Hub Voice Hotline

A real-time voice AI agent for the **Twilio Voice AI Hackathon 2027, Track 1 — The Voice AI Agent**. Callers ring a phone number and talk to Grace, the voice of Grace Health Hub, a Nigerian health brand. She answers prostate-health questions, takes supplement orders, and books consultations — over a live phone call.

Built on **Twilio Conversation Relay** (Twilio handles speech recognition, text-to-speech and barge-in over a persistent WebSocket) with **Google Gemini** for the conversation. A pure-HTTP Say/Gather fallback keeps the number answering on serverless hosting while the Relay host is provisioned — see `RESEARCH-ITERATION.md` for the honest status and why Relay must be the submitted stack.

**Voice:** primary is ElevenLabs **Jessica** inside ConversationRelay (`ttsProvider=ElevenLabs`, en-GB; no ElevenLabs account/credits needed — TTS is included in Twilio's flat Relay fee). Fallback, if Twilio blocks ElevenLabs (error 64101), is Amazon Polly **Amy** (en-GB): set `RELAY_TTS_PROVIDER=Amazon` and `RELAY_VOICE=Amy`. The Say/Gather fallback likewise speaks with `Polly.Amy`. No Google voice is used as an alternative — see `VOICE-RESEARCH.md`.

## How it works

1. A caller rings the hotline number.
2. Twilio calls `POST /incoming-call` on this server.
3. The server answers with TwiML that hands the caller to `<ConversationRelay>`, pointed at the WebSocket `/relay` endpoint.
4. Twilio opens the WebSocket, sends a `setup` frame, then `prompt` frames with the caller's transcribed speech.
5. Each final prompt goes to Gemini with the Grace Health Hub instructions (`system-prompt.md`).
6. Gemini's reply is sent back as a `text` frame; Twilio speaks it.

## The offer

- **Prostate Care Support Pack** — all five products, **₦75,000** (the lead offer).
- Singles at **₦15,000** each: Proslick (prostate/urinary), Faforon (blood/immunity), Salud (stem cell/inflammation), Spidex 21 (male vitality), Spidex 19 (infection).
- Delivery fee is separate, paid by the customer. Dosage and quantities are given only after purchase. No refunds.

## Run it

```bash
cp .env.example .env   # fill in GEMINI_API_KEY and PUBLIC_WS_URL
npm install
npm start
```

Get a free Gemini API key at https://aistudio.google.com/apikey

## Wire up the Twilio number

In the Twilio Console, on the phone number's Voice Configuration, set **"A call comes in"** to Webhook `https://<your-server>/incoming-call`, HTTP POST. The server must be reachable on a public `wss://` URL — deploy it (Render, Railway, Fly.io all work; the server is a plain Node process) and set `PUBLIC_WS_URL` to `wss://<your-host>/relay`.

## Files

- `server.js` — Express webhook + Conversation Relay WebSocket server + Gemini.
- `system-prompt.md` — what Grace says and how she handles orders, questions, and serious symptoms.
- `package.json`, `.env.example`, `LICENSE` (MIT).

## Notes

- Conversation Relay is not available on a Twilio trial account — the account must be upgraded (the hackathon's $25 promo code covers the upgrade). The trial gives 75 free voice minutes.
- Replies are kept to one or two sentences: long answers are painful on a phone call.
- The agent never diagnoses and never claims a product cures a disease. Serious symptoms get an urgent "see a doctor" and a human handover.

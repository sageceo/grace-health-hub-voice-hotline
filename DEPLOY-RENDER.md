# Deploy runbook — Samuel's free stack (Render + UptimeRobot + Supabase)

Decision (Samuel, 2026-12-12 21:50 WAT): Render hosts it, UptimeRobot pings
it so free tier never sleeps, Supabase stores data so restarts don't forget.
All free until it makes money. Voice (21:53): ElevenLabs if free, pick best.

## Voice verdict
ElevenLabs via Twilio ConversationRelay needs NO ElevenLabs account, API
key, card, or credits — TTS is included in Twilio's flat ConversationRelay
fee ($0.07/min + voice minutes, same price for Google/Amazon/ElevenLabs;
paid from existing Twilio promo balance, ~$24.95). Direct ElevenLabs free
tier (10,000 credits/mo, non-commercial, attribution) is NOT used.
Picked: Jessica `cgSgspJ2msm6clMCkdW9-v4` (warm, professional female),
ttsProvider=ElevenLabs, language en-GB, Deepgram STT.
Fallback if Twilio returns 64101 block_elevenlabs (account enablement):
set Render env RELAY_TTS_PROVIDER=Amazon, RELAY_VOICE=Amy
(Amazon Polly Amy, en-GB — Samuel: no Google voice alternative,
2026-12-12; see VOICE-RESEARCH.md). Say/Gather fallback voice in
server.js is likewise Polly.Amy.

## Already done in code (tested twice locally 2026-12-12)
- server.js: Relay mode, Jessica voice, RENDER_EXTERNAL_URL auto-derives
  wss URL + base URL, /health endpoint, Supabase persistence (fail-open).
- render.yaml: free web service blueprint, secrets sync:false.
- supabase/voice-migration.sql: voice_call_sessions + voice_orders,
  RLS on, service-role only. Project wpabklnjkmcjvxgonnnb (WhatsApp CRM
  project; tables verified absent 2026-12-12, migration not yet run).

## Browser steps for parent (Google first, one window, announce sign-ins)
1. GitHub: push this folder to sageceo/grace-health-hub-voice-hotline
   (gh CLI not logged in on VM; local folder is not a git repo).
2. Render (Samuel's account; n8n-m31a.onrender.com already his):
   New Web Service from that GitHub repo, Free plan, or Blueprint from
   render.yaml. Name: grace-health-hub-voice-hotline.
   Env in dashboard only: GEMINI_API_KEY (same key as Vercel),
   SUPABASE_SERVICE_ROLE_KEY (from Supabase dashboard API settings),
   TWILIO_AUTH_TOKEN (optional, enables signature check).
   USE_CONVERSATION_RELAY/GEMINI_MODEL/SUPABASE_URL come from render.yaml.
3. Supabase dashboard -> SQL Editor: run supabase/voice-migration.sql.
4. Verify: GET https://<service>.onrender.com/health
   -> {"ok":true,"mode":"relay","persist":true,...}
   POST /incoming-call -> ConversationRelay TwiML with ElevenLabs Jessica.
5. UptimeRobot (Samuel's account): new HTTP(s) monitor,
   URL https://<service>.onrender.com/health, interval 5 minutes.
6. Samuel test-calls ONLY after preview: switch Twilio number
   +1 806-615-3211 voice webhook from Vercel Gather to
   https://<service>.onrender.com/incoming-call (POST), call, check
   Debugger for 64101; if block_elevenlabs, flip env fallback above.
   Keep Vercel Gather as instant rollback.

## Costs
Render free $0, UptimeRobot free $0, Supabase free $0, Gemini free tier,
Twilio Relay $0.07/min + ~$0.0085/min inbound from promo balance.
No payment methods anywhere. Hackathon submit before 2027-01-25 17:00 PT.

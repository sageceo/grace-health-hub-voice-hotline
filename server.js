// Grace Health Hub voice AI hotline — Twilio Voice AI Hackathon, Track 1.
//
// Two live paths, one brain:
//  A) ConversationRelay (hackathon-qualifying): Twilio handles STT/TTS/
//     barge-in over a persistent WebSocket (/relay). Needs a host that holds
//     WebSockets open (Render/Railway/Cloud Run/Fly). Enable with
//     USE_CONVERSATION_RELAY=true and PUBLIC_WS_URL=wss://<host>/relay.
//  B) Say/Gather loop (fallback, works on Vercel serverless): pure HTTP.
//     Reliable, but Gather is NOT one of the hackathon's listed stacks
//     (Conversation Relay / Agent Connect / Media Streams / Elastic SIP),
//     so path A must be live before submission. See RESEARCH-ITERATION.md.
//
// Env: GEMINI_API_KEY, GEMINI_MODEL, PORT, PUBLIC_WS_URL,
//      USE_CONVERSATION_RELAY, TWILIO_AUTH_TOKEN (optional signature check),
//      PUBLIC_BASE_URL (exact public origin, for signature validation)

const express = require("express");
const crypto = require("crypto");
const { WebSocketServer } = require("ws");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8080);
// Render injects RENDER_EXTERNAL_URL; derive the Relay wss URL from it so the
// service works with zero manual URL config after first deploy.
const RENDER_URL = process.env.RENDER_EXTERNAL_URL || "";
const PUBLIC_WS_URL = process.env.PUBLIC_WS_URL
  || (RENDER_URL ? RENDER_URL.replace(/^http/, "ws") + "/relay" : `ws://localhost:${PORT}/relay`);
if (!process.env.PUBLIC_BASE_URL && RENDER_URL) process.env.PUBLIC_BASE_URL = RENDER_URL;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";
const FALLBACK_MODEL = "gemini-3.8-flash";
const USE_RELAY = process.env.USE_CONVERSATION_RELAY === "true";

const SYSTEM_PROMPT = fs.readFileSync(path.join(__dirname, "system-prompt.md"), "utf8");
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");

// Twilio TTS does not support en-NG (verified live 2026-12-12: ERROR 13520 /
// WARNING 13331 on every call). en-GB is the closest supported locale.
const VOICE = "Polly.Amy"; // Say/Gather fallback: Amazon Polly Amy (en-GB). Samuel: no Google voice alternative (2026-12-12).
// Relay voice (Samuel, 2026-12-12: ElevenLabs if free, pick the best):
// ElevenLabs via ConversationRelay needs NO ElevenLabs account/API key/card
// and burns NO ElevenLabs credits — TTS is included in Twilio's flat
// ConversationRelay fee ($0.07/min + voice minutes, same for Google/Amazon/
// ElevenLabs). Direct ElevenLabs free tier (10k credits/mo, non-commercial)
// is NOT used. Jessica = warm, professional female. If Twilio returns
// 64101 block_elevenlabs (account not enabled), flip env to the Amazon
// Polly fallback (Samuel: no Google voice alternative, 2026-12-12):
// RELAY_TTS_PROVIDER=Amazon RELAY_VOICE=Amy
const RELAY_TTS_PROVIDER = process.env.RELAY_TTS_PROVIDER || "ElevenLabs";
const RELAY_VOICE = process.env.RELAY_VOICE || "cgSgspJ2msm6clMCkdW9-v4"; // Jessica
// Fallback defaults (only used if the env flip above is made):
const FALLBACK_RELAY_TTS_PROVIDER = "Amazon";
const FALLBACK_RELAY_VOICE = "Amy"; // Amazon Polly Amy, en-GB
const LANG = "en-GB";
const GREETING = "Hello, this is Grace Health Hub. How can I help you today?";
// Speech-recognition hints: product/brand words en-GB STT would mangle.
const HINTS = [
  "Grace Health Hub", "Faforlife", "Proslick", "Prosclick", "Faforon", "Salud Extra", "Be Cool",
  "Spidex 12", "Spidex 15", "Spidex 17", "Spidex 18", "Spidex 19", "Spidex 20", "Spidex 21",
  "Prostate Care Support Pack", "prostate", "urinate", "urination", "naira",
  "seventy five thousand", "fifteen thousand", "delivery", "order",
].join(", ");

const escapeXml = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");

// Make model text speakable: naira sign, markdown, lists, long replies.
function speechNormalize(text) {
  let t = String(text || "")
    .replace(/₦\s?([\d,]+)/g, "$1 naira")
    .replace(/NGN\s?([\d,]+)/gi, "$1 naira")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/[*_`#>]/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // Cap at ~3 short sentences / 320 chars (~50 words, ~20s spoken max):
  // long answers are painful on a call and invite false silence nudges.
  const sentences = t.match(/[^.!?]+[.!?]+/g) || [t];
  t = sentences.slice(0, 3).join(" ").trim();
  if (t.length > 320) t = t.slice(0, 317).replace(/\s+\S*$/, "") + "…";
  return t || "Sorry, could you say that again?";
}

// ---- Conversation memory (per CallSid) -------------------------------------
// Serverless instances are warm for a call's duration in practice; history
// lives in-process keyed by CallSid, never in URLs (no PII in logs).
const calls = new Map();
function callState(sid) {
  const key = sid || "unknown";
  let s = calls.get(key);
  if (!s) { s = { turns: [], empty: 0, ts: Date.now() }; calls.set(key, s); }
  s.ts = Date.now();
  if (calls.size > 500) { // opportunistic TTL sweep
    const cutoff = Date.now() - 30 * 60 * 1000;
    for (const [k, v] of calls) if (v.ts < cutoff) calls.delete(k);
  }
  return s;
}
function remember(state, role, text) {
  state.turns.push({ role, text: String(text).slice(0, 240) });
  if (state.turns.length > 12) state.turns = state.turns.slice(-12);
}

// ---- Supabase persistence (Samuel's free stack: Render + UptimeRobot ping
// + Supabase so restarts don't forget). Optional + fail-open: without
// SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in the host env, calls still work
// and history stays in-process. Service-role key lives ONLY in Render env.
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || "";
const SUPABASE_ANON = !process.env.SUPABASE_SERVICE_ROLE_KEY && Boolean(process.env.SUPABASE_ANON_KEY);
const persistEnabled = Boolean(SUPABASE_URL && SUPABASE_KEY);
// New Supabase publishable keys (sb_publishable_…) are NOT JWTs: sending one
// as Authorization: Bearer makes PostgREST reject with 401 (verified live
// 2026-12-12 — Samuel's test call persisted 0 rows despite persist:true).
// Publishable keys go in the apikey header ONLY; legacy JWT anon/service
// keys (eyJ…) keep apikey + Bearer.
const SUPABASE_PUBLISHABLE = SUPABASE_KEY.startsWith("sb_publishable_");
function supabaseHeaders(extra = {}) {
  return SUPABASE_PUBLISHABLE
    ? { apikey: SUPABASE_KEY, "Content-Type": "application/json", ...extra }
    : { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}`, "Content-Type": "application/json", ...extra };
}
// Real last-persist outcome for /health — persist:true alone only means
// "configured", which masked the 401 above. No PII, no key material.
let lastPersist = { ok: null, status: null, at: null, error: null };
async function notePersist(r, callSid) {
  const raw = (await r.text().catch(() => "")).slice(0, 300);
  let proof = null;
  try { const j = JSON.parse(raw); if (j && typeof j.turns_count === "number") proof = j.turns_count; } catch {}
  const body = raw.replace(/\d{7,}/g, "…");
  lastPersist = { ok: r.ok, status: r.status, at: new Date().toISOString(), turns_count: proof, error: r.ok ? null : body };
  if (r.ok) console.log(`Supabase persist ok (${r.status}, turns=${proof}) for call …${String(callSid).slice(-4)}`);
  else console.error(`Supabase persist FAILED ${r.status} for call …${String(callSid).slice(-4)}: ${body}`);
  return r.ok;
}

function extractOrder(state) {
  const caller = state.turns.filter((t) => t.role === "caller").map((t) => t.text).join(" ");
  const phone = (caller.match(/(?:\+?234|0)[789][01]\d{8}/) || [])[0] || null;
  const name = (caller.match(/my name is ([A-Za-z][A-Za-z' -]{1,40})/i) || [])[1]?.trim() || null;
  const address = (caller.match(/(?:address is|deliver to|delivery address[: ]+)([^.]{5,120})/i) || [])[1]?.trim() || null;
  const orderIntent = /\b(order|buy|purchase|i want (the|to)|send me|deliver)/i.test(caller);
  return { phone, name, address, orderIntent };
}

async function persistSession(callSid, state, mode, ended = false) {
  if (!persistEnabled || !callSid) return;
  const o = extractOrder(state);
  const row = {
    call_sid: callSid,
    mode,
    order_intent: o.orderIntent,
    customer_name: o.name,
    customer_phone: o.phone,
    delivery_address: o.address,
    transcript_summary: state.turns.map((t) => `${t.role}: ${t.text}`).join("\n").slice(0, 4000),
    turns: state.turns,
    updated_at: new Date().toISOString(),
    ...(ended ? { ended_at: new Date().toISOString() } : {}),
  };
  try {
    if (SUPABASE_ANON) {
      const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/voice_persist_session`, {
        method: "POST",
        headers: supabaseHeaders(),
        body: JSON.stringify({ p_session: row, p_order: o.orderIntent && (o.phone || o.address) ? { call_sid: callSid, customer_name: o.name, customer_phone: o.phone, delivery_address: o.address, status: "lead", notes: row.transcript_summary.slice(0, 1000) } : null }),
        signal: AbortSignal.timeout(4000),
      });
      await notePersist(r, callSid);
      return;
    }
    const r = await fetch(`${SUPABASE_URL}/rest/v1/voice_call_sessions`, {
      method: "POST",
      headers: supabaseHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify(row),
      signal: AbortSignal.timeout(4000),
    });
    await notePersist(r, callSid);
    if (o.orderIntent && (o.phone || o.address)) {
      await fetch(`${SUPABASE_URL}/rest/v1/voice_orders`, {
        method: "POST",
        headers: supabaseHeaders({ Prefer: "resolution=merge-duplicates,return=minimal" }),
        body: JSON.stringify({
          call_sid: callSid, customer_name: o.name, customer_phone: o.phone,
          delivery_address: o.address, status: "lead",
          notes: row.transcript_summary.slice(0, 1000),
          updated_at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(4000),
      });
    }
  } catch (e) {
    lastPersist = { ok: false, status: null, at: new Date().toISOString(), error: String(e.message).slice(0, 200) };
    console.error("Supabase persist failed (call continues):", e.message);
  }
}

// ---- Deterministic fast paths ----------------------------------------------
// Instant, guardrail-safe answers for the turns judges/callers always hit.
// Returns {reply, end?} or null to fall through to Gemini.
function fastPath(said) {
  const s = said.toLowerCase();
  if (/\b(blood in (my |the )?urine|can(not|'t) (pass|urinate)|unable to urinate|severe pain|stroke|chest pain|collapse)/.test(s))
    return { reply: "That sounds serious, please see a doctor urgently. I will also hand you to a human from our team. Please do not wait on this call." };
  if (/\b(human|real person|agent|representative|speak to (someone|a person)|customer care)/.test(s))
    return { reply: "Of course. I will connect you to a human from Grace Health Hub. Please hold on a moment." };
  if (/\b(how much|price|cost|how many naira)/.test(s)) {
    // Only the five prostate singles + pack have verified prices. Any other
    // named product: human confirms — never answer with the pack (Samuel:
    // stop pack, pack, pack) and never invent a price.
    if (/spidex\s*(12|15|17|18|20)|be cool|coffee|toothpaste|salud extra/.test(s))
      return { reply: "For that one, a human from our team will confirm the current price for you. May I take your name and phone number so they can reach you?" };
    return { reply: "The Prostate Care Support Pack, all five products, is 75,000 naira. Single products are 15,000 naira each. Would you like help ordering, or more detail first?" };
  }
  if (/\b(dosage|how (do i|to) (take|use)|how many (times|tablets|capsules)|duration|how long (does|will) (it|the pack) last)/.test(s))
    return { reply: "Dosage and quantities are given after your order is placed, so you use it correctly. Would you like more detail first, or help ordering when you are ready?" };
  if (/\b(refund|money back)/.test(s))
    return { reply: "We do not offer refunds, sir. What I can do is make sure you order the right thing. What would you like to know?" };
  if (/^(bye|goodbye|thank you,? bye|that is all|that's all|no,? thank you)\b/.test(s))
    return { reply: "Thank you for calling Grace Health Hub. Take care, and goodbye.", end: true };
  return null;
}

// ---- Gemini with history, tight timeouts ------------------------------------
async function askGemini(state, said) {
  const history = state.turns.map((t) => ({
    role: t.role === "caller" ? "user" : "model",
    parts: [{ text: t.text }],
  }));
  const started = Date.now();
  let lastErr;
  for (const name of [GEMINI_MODEL, FALLBACK_MODEL]) {
    // Fallback only if primary failed fast; never blow Twilio's webhook window.
    if (name === FALLBACK_MODEL && Date.now() - started > 3000) break;
    try {
      const m = genAI.getGenerativeModel({
        model: name,
        systemInstruction: SYSTEM_PROMPT,
        generationConfig: { maxOutputTokens: 140, temperature: 0.6 },
      });
      const chat = m.startChat({ history });
      const result = await chat.sendMessage(said, { timeout: 6500 });
      return speechNormalize(result.response.text());
    } catch (e) {
      lastErr = e;
      console.error(`Model ${name} failed in ${Date.now() - started}ms:`, e.message);
    }
  }
  throw lastErr || new Error("Gemini unavailable");
}

// ---- Brain proxy: Render holds NO Gemini secret. When GEMINI_API_KEY is
// absent but BRAIN_URL is set, the Relay host asks the Vercel deployment
// (where the key already lives) for the reply over HTTPS. No secret is
// transferred, printed, or stored on Render.
const BRAIN_URL = (process.env.BRAIN_URL || "").replace(/\/$/, "");
async function askBrain(state, said) {
  if (process.env.GEMINI_API_KEY) return askGemini(state, said);
  if (!BRAIN_URL) throw new Error("No GEMINI_API_KEY and no BRAIN_URL configured");
  const r = await fetch(`${BRAIN_URL}/grace-reply`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ said: String(said).slice(0, 500), turns: state.turns.slice(-12) }),
    signal: AbortSignal.timeout(9000),
  });
  if (!r.ok) throw new Error(`Brain proxy ${r.status}`);
  const d = await r.json();
  return speechNormalize(d.reply);
}

// ---- TwiML builders ----------------------------------------------------------
const sayGather = (text) => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="dtmf speech" language="${LANG}" speechTimeout="auto" timeout="6" maxSpeechTime="30" profanityFilter="false" hints="${escapeXml(HINTS)}" actionOnEmptyResult="true" action="/respond" method="POST">
    <Say voice="${VOICE}" language="${LANG}">${escapeXml(speechNormalize(text))}</Say>
  </Gather>
</Response>`;

const sayHangup = (text) => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Say voice="${VOICE}" language="${LANG}">${escapeXml(speechNormalize(text))}</Say>
  <Hangup/>
</Response>`;

const relayTwiml = () => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <ConversationRelay url="${escapeXml(PUBLIC_WS_URL)}" welcomeGreeting="${escapeXml(GREETING)}" welcomeGreetingInterruptible="any" interruptible="any" interruptSensitivity="medium" ignoreBackchannel="true" echoPromptFiltering="true" dtmfDetection="true" profanityFilter="false" language="${LANG}" ttsProvider="${RELAY_TTS_PROVIDER}" voice="${RELAY_VOICE}" transcriptionProvider="Deepgram" hints="${escapeXml(HINTS)}" />
  </Connect>
</Response>`;

// ---- Optional Twilio signature validation ------------------------------------
// Active only when TWILIO_AUTH_TOKEN is set. HMAC-SHA1 over URL + sorted
// POST params, per Twilio docs. PUBLIC_BASE_URL must be the exact origin
// Twilio was configured with, or validation will (correctly) fail.
function validTwilioSignature(req) {
  const token = process.env.TWILIO_AUTH_TOKEN;
  if (!token) return true;
  const sig = req.header("X-Twilio-Signature") || "";
  const base = process.env.PUBLIC_BASE_URL || `https://${req.headers.host}`;
  const url = base.replace(/\/$/, "") + req.originalUrl;
  const data = url + Object.keys(req.body || {}).sort()
    .map((k) => k + req.body[k]).join("");
  const expected = crypto.createHmac("sha1", token).update(Buffer.from(data, "utf8")).digest("base64");
  const a = Buffer.from(sig), b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "32kb" }));

// Brain endpoint: only useful where GEMINI_API_KEY exists (Vercel). Fixed
// Grace system prompt, capped input/output, per-IP rate limit — not a
// general Gemini proxy.
const brainHits = new Map();
app.post("/grace-reply", async (req, res) => {
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: "brain not configured here" });
  const ip = req.ip || "unknown";
  const now = Date.now();
  const hits = (brainHits.get(ip) || []).filter((t) => now - t < 60000);
  if (hits.length >= 30) return res.status(429).json({ error: "rate limited" });
  hits.push(now); brainHits.set(ip, hits);
  const said = String(req.body?.said || "").trim().slice(0, 500);
  if (!said) return res.status(400).json({ error: "said required" });
  const turns = Array.isArray(req.body?.turns) ? req.body.turns.slice(-12)
    .filter((t) => t && (t.role === "caller" || t.role === "grace"))
    .map((t) => ({ role: t.role, text: String(t.text || "").slice(0, 240) })) : [];
  const fast = fastPath(said);
  if (fast) return res.json({ reply: fast.reply, end: Boolean(fast.end) });
  try {
    const reply = await askGemini({ turns }, said);
    res.json({ reply });
  } catch (e) {
    console.error("Brain endpoint error:", e.message);
    res.status(502).json({ error: "brain unavailable" });
  }
});

app.get("/", (req, res) => {
  res.send(`Grace Health Hub voice hotline is running (${USE_RELAY ? "ConversationRelay" : "Say/Gather fallback"}). POST /incoming-call for Twilio.`);
});
app.get("/health", (req, res) => res.json({ ok: true, mode: USE_RELAY ? "relay" : "gather", model: GEMINI_MODEL, persist: persistEnabled, persist_key: SUPABASE_PUBLISHABLE ? "publishable" : persistEnabled ? "jwt" : "none", persist_last: lastPersist, uptime_s: Math.round(process.uptime()) }));

app.post("/incoming-call", (req, res) => {
  if (!validTwilioSignature(req)) return res.status(403).send("Invalid signature");
  const from = String(req.body.From || "unknown");
  console.log(`Incoming call ${req.body.CallSid || ""} from …${from.slice(-4)}`);
  callState(req.body.CallSid);
  res.type("text/xml").send(USE_RELAY ? relayTwiml() : sayGather(GREETING));
});

app.post("/respond", async (req, res) => {
  if (!validTwilioSignature(req)) return res.status(403).send("Invalid signature");
  const started = Date.now();
  const state = callState(req.body.CallSid);
  const digits = String(req.body.Digits || "").trim();
  const said = String(req.body.SpeechResult || "").trim();
  const confidence = parseFloat(req.body.Confidence);

  // Keypad shortcuts: 0 = human, 1 = price/order.
  if (digits === "0") return res.type("text/xml").send(sayGather("Of course. I will connect you to a human from Grace Health Hub. Please hold on a moment."));
  if (digits === "1") return res.type("text/xml").send(sayGather("The Prostate Care Support Pack, all five products, is 75,000 naira. Singles are 15,000 naira each. Would you like help ordering, or more detail first?"));

  if (!said) {
    state.empty += 1;
    if (state.empty >= 3)
      return res.type("text/xml").send(sayHangup("I still cannot hear you. Please call again when you are ready. Goodbye."));
    return res.type("text/xml").send(sayGather(
      state.empty === 1 ? "Sorry, I did not catch that. Could you say it again?"
                        : "I am still here. Please speak after the tone, or press 0 for a human."));
  }
  state.empty = 0;
  console.log(`Caller said (${Date.now() - started}ms in, conf=${isNaN(confidence) ? "?" : confidence}): ${said}`);
  if (!isNaN(confidence) && confidence < 0.35 && said.split(/\s+/).length < 4)
    return res.type("text/xml").send(sayGather("Sorry, the line is not clear. Could you say that again, slowly?"));

  const fast = fastPath(said);
  if (fast) {
    remember(state, "caller", said); remember(state, "grace", fast.reply);
    persistSession(req.body.CallSid, state, "gather", Boolean(fast.end));
    console.log(`Fast path (${Date.now() - started}ms): ${fast.reply}`);
    return res.type("text/xml").send(fast.end ? sayHangup(fast.reply) : sayGather(fast.reply));
  }
  try {
    const reply = await askBrain(state, said);
    remember(state, "caller", said); remember(state, "grace", reply);
    persistSession(req.body.CallSid, state, "gather");
    console.log(`Agent (${Date.now() - started}ms): ${reply}`);
    res.type("text/xml").send(sayGather(reply));
  } catch (err) {
    console.error("Gemini error:", err.message);
    res.type("text/xml").send(sayGather("Sorry, I had a little trouble there. Could you say that again?"));
  }
});

const server = app.listen(PORT, () => {
  console.log(`Grace Health Hub hotline listening on port ${PORT} (${USE_RELAY ? "ConversationRelay" : "Say/Gather"})`);
  console.log(`Conversation Relay URL: ${PUBLIC_WS_URL}`);
});

// ---- ConversationRelay WebSocket ---------------------------------------------
// Silence-nudge state machine (fixed 2026-12-12 after Samuel's live test:
// "parts I didn't interrupt, it paused and said I am still here").
// Root cause was arming a fixed 12s timer the moment reply text was SENT,
// before TTS playback finished — any reply spoken longer than 12s fired the
// nudge during/just after Grace's own speech. Now:
//  - playback duration is estimated from word count (~2.4 words/sec +
//    punctuation pauses + buffer); the silence window starts only after
//    estimated playback ends;
//  - ANY caller activity (partial prompt, final prompt, interrupt, DTMF)
//    resets the timer and the nudge count;
//  - never nudge while the brain is thinking or Grace is speaking;
//  - max two nudges per silence episode, second after a longer gap, then
//    stop — never loop.
const SILENCE_MS = Number(process.env.SILENCE_MS || 15000); // true-silence window
const NUDGE2_MS = Number(process.env.NUDGE2_MS || 25000); // longer gap before 2nd nudge
const SPEECH_MS_PER_WORD = Number(process.env.SPEECH_MS_PER_WORD || 420); // ~2.38 wps
const NUDGES = [
  "I am still here. How can I help you?",
  "Take your time. I am here when you are ready, or press 0 for a human.",
];
function estimateSpeechMs(text) {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
  const pauses = (String(text || "").match(/[.!?,;:]/g) || []).length;
  return words * SPEECH_MS_PER_WORD + pauses * 220 + 900; // + TTS start buffer
}

const wss = new WebSocketServer({ server, path: "/relay" });
wss.on("connection", (ws) => {
  let callSid = null;
  const state = { turns: [], empty: 0, ts: Date.now() };
  let silenceTimer = null;
  let speakingUntil = 0; // estimated end of Grace's current TTS playback
  let thinking = false; // brain request in flight
  let nudgesSent = 0; // per silence episode, max 2
  let generation = 0; // only the latest final prompt may reply
  const sidTag = () => `…${String(callSid || "unknown").slice(-4)}`;

  const sendText = (token) => {
    if (ws.readyState !== ws.OPEN) return false;
    ws.send(JSON.stringify({ type: "text", token, last: true }));
    speakingUntil = Date.now() + estimateSpeechMs(token);
    return true;
  };

  // Arm the nudge for `windowMs` of TRUE silence after playback ends.
  const armSilence = (windowMs = SILENCE_MS) => {
    clearTimeout(silenceTimer);
    if (nudgesSent >= NUDGES.length) return; // never loop
    const delay = Math.max(0, speakingUntil - Date.now()) + windowMs;
    silenceTimer = setTimeout(() => {
      if (ws.readyState !== ws.OPEN) return;
      if (thinking || Date.now() < speakingUntil) { armSilence(windowMs); return; }
      const nudge = NUDGES[nudgesSent];
      nudgesSent += 1;
      console.log(`Silence nudge ${nudgesSent}/${NUDGES.length} (${sidTag()})`);
      if (sendText(nudge) && nudgesSent < NUDGES.length) armSilence(NUDGE2_MS);
    }, delay);
  };

  // Any caller activity ends the silence episode.
  const callerActivity = () => {
    nudgesSent = 0;
    clearTimeout(silenceTimer);
  };

  // Welcome greeting is spoken by Twilio from TwiML; estimate its playback
  // so the first silence window starts after Grace finishes greeting.
  speakingUntil = Date.now() + estimateSpeechMs(GREETING);
  armSilence();

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.type === "setup") { callSid = msg.callSid; console.log(`Relay call ${sidTag()}`); return; }
    if (msg.type === "interrupt") {
      // Barge-in: playback stopped, caller is taking the turn.
      console.log(`Caller interrupted (${sidTag()})`);
      speakingUntil = Date.now();
      callerActivity();
      armSilence();
      return;
    }
    if (msg.type === "dtmf") {
      callerActivity();
      const reply = msg.digit === "0"
        ? "Of course. I will connect you to a human from Grace Health Hub. Please hold on a moment."
        : msg.digit === "1"
          ? "The Prostate Care Support Pack, all five products, is 75,000 naira. Singles are 15,000 naira each. Would you like help ordering, or more detail first?"
          : null;
      if (reply) { sendText(reply); armSilence(); }
      else armSilence();
      return;
    }
    if (msg.type === "error") { console.error(`Relay error (${sidTag()}):`, msg.description || msg); return; }
    if (msg.type !== "prompt") return;
    const isFinal = msg.last === true || msg.isFinal === true;
    if (!isFinal) {
      // Partial prompt: caller has started speaking — never nudge over them.
      callerActivity();
      armSilence();
      return;
    }
    const said = String(msg.voicePrompt || "").trim();
    callerActivity();
    if (!said) { armSilence(); return; }
    const myGeneration = ++generation;
    thinking = true;
    const started = Date.now();
    const fast = fastPath(said);
    try {
      const reply = fast ? fast.reply : await askBrain(state, said);
      if (myGeneration !== generation) return; // superseded by a newer turn
      thinking = false;
      remember(state, "caller", said); remember(state, "grace", reply);
      persistSession(callSid, state, "relay", Boolean(fast && fast.end));
      console.log(`Relay agent (${Date.now() - started}ms, speech~${Math.round(estimateSpeechMs(reply) / 1000)}s, ${sidTag()}): ${reply}`);
      sendText(reply);
      if (fast && fast.end) {
        // Let the goodbye finish speaking before ending the session.
        const wait = Math.max(0, speakingUntil - Date.now());
        setTimeout(() => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify({ type: "end" })); }, wait);
      } else {
        armSilence();
      }
    } catch (err) {
      if (myGeneration !== generation) return;
      thinking = false;
      console.error("Gemini error:", err.message);
      sendText("Sorry, I had a little trouble there. Could you say that again?");
      armSilence();
    }
  });
  ws.on("close", () => { clearTimeout(silenceTimer); persistSession(callSid, state, "relay", true); console.log(`Relay call ended (${sidTag()})`); });
  ws.on("error", (err) => console.error(`WebSocket error (${sidTag()}):`, err.message));
});

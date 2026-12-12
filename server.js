// Grace Health Hub voice AI hotline.
// Twilio Conversation Relay agent for the Twilio Voice AI Hackathon 2027, Track 1.
// Twilio handles speech recognition, text-to-speech and turn-taking.
// This server only exchanges JSON text frames over WebSocket, and calls Gemini
// for the conversation. No audio is processed here.
//
// Flow:
//   1. Twilio calls POST /incoming-call when someone rings the hotline number.
//   2. We answer with TwiML that hands the caller to <ConversationRelay>,
//      pointed at our WebSocket /relay endpoint.
//   3. Twilio opens the WebSocket, sends a `setup` frame, then `prompt` frames
//      with the caller's transcribed speech.
//   4. Each final prompt goes to Gemini with the Grace Health Hub instructions.
//   5. Gemini's reply is sent back as a `text` frame; Twilio speaks it.
//
// Env vars (see .env.example):
//   GEMINI_API_KEY   Google AI Studio API key (free tier works)
//   GEMINI_MODEL     default gemini-2.0-flash
//   PORT             default 8080
//   PUBLIC_WS_URL    wss:// URL of this server, used in the TwiML

const express = require("express");
const { WebSocketServer } = require("ws");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_WS_URL = process.env.PUBLIC_WS_URL || `ws://localhost:${PORT}/relay`;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash-lite";

const SYSTEM_PROMPT = fs.readFileSync(
  path.join(__dirname, "system-prompt.md"),
  "utf8"
);

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || "");
const model = genAI.getGenerativeModel({
  model: GEMINI_MODEL,
  systemInstruction: SYSTEM_PROMPT,
});

const app = express();
app.use(express.urlencoded({ extended: false }));

// Health check (also proves the server is up for the deploy host).
app.get("/", (req, res) => {
  res.send("Grace Health Hub voice hotline is running. POST /incoming-call for Twilio.");
});

// Vercel serverless cannot hold the ConversationRelay WebSocket open, which
// made live calls fail with Twilio's "application error". The live route is
// therefore a pure-HTTP Say/Gather loop; /relay below stays for a host that
// supports persistent WebSockets.
// Twilio TTS does not support en-NG: voice Google.en-NG-Standard-A /
// language en-NG made every live call fail with ERROR 13520 "Say: Invalid
// text" + WARNING 13331 "language not supported by TTS engine" (verified in
// Twilio Console 2026-12-12). en-GB is the closest supported locale for
// Nigerian English callers; Google.en-GB-Standard-A is a listed Twilio voice.
const VOICE = "Google.en-GB-Standard-A";
const LANG = "en-GB";
const escapeXml = (s) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
const sayGather = (text) => `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Gather input="speech" language="${LANG}" speechTimeout="auto" action="/respond" method="POST">
    <Say voice="${VOICE}" language="${LANG}">${escapeXml(text)}</Say>
  </Gather>
  <Say voice="${VOICE}" language="${LANG}">I did not hear anything. Please call again when you are ready. Goodbye.</Say>
</Response>`;

app.post("/incoming-call", (req, res) => {
  console.log(`Incoming call from ${req.body.From || "unknown"}`);
  res.type("text/xml").send(
    sayGather("Hello, this is Grace Health Hub. How can I help you today?")
  );
});

app.post("/respond", async (req, res) => {
  const said = (req.body.SpeechResult || "").trim();
  console.log(`Caller said: ${said}`);
  if (!said) {
    return res.type("text/xml").send(sayGather("Sorry, I did not catch that. Could you say it again?"));
  }
  try {
    let result;
    const models = [GEMINI_MODEL, "gemini-3.8-flash"];
    let lastErr;
    for (const name of models) {
      try {
        const m = genAI.getGenerativeModel({ model: name, systemInstruction: SYSTEM_PROMPT });
        result = await m.generateContent(said, { timeout: 10000 });
        break;
      } catch (e) {
        lastErr = e;
        console.error(`Model ${name} failed:`, e.message);
      }
    }
    if (!result) throw lastErr;
    const reply = result.response.text().trim();
    console.log(`Agent: ${reply}`);
    res.type("text/xml").send(sayGather(reply));
  } catch (err) {
    console.error("Gemini error:", err.message);
    res.type("text/xml").send(sayGather("Sorry, I had a little trouble there. Could you say that again?"));
  }
});

const server = app.listen(PORT, () => {
  console.log(`Grace Health Hub hotline listening on port ${PORT}`);
  console.log(`Conversation Relay URL: ${PUBLIC_WS_URL}`);
});

const wss = new WebSocketServer({ server, path: "/relay" });

wss.on("connection", (ws) => {
  console.log("Conversation Relay connected");
  let callSid = null;
  let from = null;
  // One Gemini chat session per call, so the agent remembers the conversation.
  const chat = model.startChat({
    history: [],
    generationConfig: { maxOutputTokens: 200, temperature: 0.7 },
  });

  ws.on("message", async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "setup") {
      callSid = msg.callSid;
      from = msg.from;
      console.log(`Call ${callSid} from ${from}`);
      return;
    }

    if (msg.type === "prompt") {
      // Twilio sends interim transcripts; only answer the final one.
      // The field is `last` in the current protocol; older samples use `isFinal`.
      const isFinal = msg.last === true || msg.isFinal === true;
      if (!isFinal) return;
      const callerSaid = (msg.voicePrompt || "").trim();
      if (!callerSaid) return;
      console.log(`Caller (${callSid}): ${callerSaid}`);
      try {
        const result = await chat.sendMessage(callerSaid);
        const reply = result.response.text().trim();
        console.log(`Agent: ${reply}`);
        ws.send(JSON.stringify({ type: "text", token: reply, last: true }));
      } catch (err) {
        console.error("Gemini error:", err.message);
        ws.send(JSON.stringify({
          type: "text",
          token: "Sorry, I had a little trouble there. Could you say that again?",
          last: true,
        }));
      }
      return;
    }

    if (msg.type === "interrupt") {
      console.log(`Caller interrupted (${callSid})`);
      return;
    }

    if (msg.type === "dtmf") {
      console.log(`DTMF ${msg.digit} (${callSid})`);
      return;
    }

    if (msg.type === "error") {
      console.error(`Relay error (${callSid}):`, msg.description || msg);
      return;
    }
  });

  ws.on("close", () => {
    console.log(`Call ended (${callSid})`);
  });

  ws.on("error", (err) => {
    console.error(`WebSocket error (${callSid}):`, err.message);
  });
});

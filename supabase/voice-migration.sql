-- Grace Health Hub voice hotline persistence (Twilio ConversationRelay on Render)
-- Run in Supabase SQL Editor (Dashboard -> SQL Editor -> New Query -> Run).
-- Project: wpabklnjkmcjvxgonnnb (same project as WhatsApp/Messenger CRM).
-- Idempotent: safe to run twice. Only ADDS tables; touches nothing existing.
-- Access: service-role only (Render server env). RLS on, no public policies,
-- so anon/authenticated keys cannot read caller names/phones/addresses.

CREATE TABLE IF NOT EXISTS voice_call_sessions (
    call_sid         TEXT PRIMARY KEY,
    mode             TEXT NOT NULL DEFAULT 'relay' CHECK (mode IN ('relay', 'gather')),
    order_intent     BOOLEAN NOT NULL DEFAULT FALSE,
    customer_name    TEXT,
    customer_phone   TEXT,
    delivery_address TEXT,
    transcript_summary TEXT,
    turns            JSONB NOT NULL DEFAULT '[]'::jsonb,
    started_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    ended_at         TIMESTAMPTZ,
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_updated ON voice_call_sessions(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_intent ON voice_call_sessions(order_intent) WHERE order_intent;

CREATE TABLE IF NOT EXISTS voice_orders (
    call_sid         TEXT PRIMARY KEY REFERENCES voice_call_sessions(call_sid),
    customer_name    TEXT,
    customer_phone   TEXT,
    delivery_address TEXT,
    status           TEXT NOT NULL DEFAULT 'lead' CHECK (status IN ('lead', 'confirmed', 'delivered', 'cancelled')),
    notes            TEXT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE voice_call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE voice_orders ENABLE ROW LEVEL SECURITY;
-- No policies on purpose: only the service-role key (Render env) can access.

-- Write-only persistence for Render Relay host WITHOUT service-role secret.
-- Render uses the public anon/publishable key; this SECURITY DEFINER RPC is
-- the only write path. Tables keep RLS on with no anon select/update/delete
-- policies, so caller PII cannot be read back with the public key.
-- Returns proof-of-write {ok, turns_count} in the same transaction: voice
-- tables have RLS with no anon policies, so rows cannot be read back with
-- the publishable key to verify — the return value is the verification.
DROP FUNCTION IF EXISTS public.voice_persist_session(jsonb, jsonb);
CREATE FUNCTION public.voice_persist_session(p_session jsonb, p_order jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF p_session->>'call_sid' IS NULL OR length(p_session->>'call_sid') > 64 THEN
    RAISE EXCEPTION 'invalid call_sid';
  END IF;
  INSERT INTO voice_call_sessions (call_sid, mode, order_intent, customer_name, customer_phone, delivery_address, transcript_summary, turns, updated_at, ended_at)
  VALUES (p_session->>'call_sid', COALESCE(p_session->>'mode','relay'), COALESCE((p_session->>'order_intent')::boolean,false),
    left(p_session->>'customer_name',120), left(p_session->>'customer_phone',32), left(p_session->>'delivery_address',300),
    left(p_session->>'transcript_summary',4000), COALESCE(p_session->'turns','[]'::jsonb), now(),
    CASE WHEN p_session ? 'ended_at' THEN now() ELSE NULL END)
  ON CONFLICT (call_sid) DO UPDATE SET order_intent=EXCLUDED.order_intent,
    customer_name=COALESCE(EXCLUDED.customer_name, voice_call_sessions.customer_name),
    customer_phone=COALESCE(EXCLUDED.customer_phone, voice_call_sessions.customer_phone),
    delivery_address=COALESCE(EXCLUDED.delivery_address, voice_call_sessions.delivery_address),
    transcript_summary=EXCLUDED.transcript_summary, turns=EXCLUDED.turns,
    updated_at=now(), ended_at=COALESCE(EXCLUDED.ended_at, voice_call_sessions.ended_at);
  IF p_order IS NOT NULL THEN
    INSERT INTO voice_orders (call_sid, customer_name, customer_phone, delivery_address, status, notes, updated_at)
    VALUES (p_order->>'call_sid', left(p_order->>'customer_name',120), left(p_order->>'customer_phone',32),
      left(p_order->>'delivery_address',300), 'lead', left(p_order->>'notes',1000), now())
    ON CONFLICT (call_sid) DO UPDATE SET customer_name=COALESCE(EXCLUDED.customer_name, voice_orders.customer_name),
      customer_phone=COALESCE(EXCLUDED.customer_phone, voice_orders.customer_phone),
      delivery_address=COALESCE(EXCLUDED.delivery_address, voice_orders.delivery_address),
      notes=EXCLUDED.notes, updated_at=now();
  END IF;
  RETURN jsonb_build_object('ok', true, 'call_sid', p_session->>'call_sid',
    'turns_count', jsonb_array_length(COALESCE(p_session->'turns','[]'::jsonb)),
    'order_written', p_order IS NOT NULL);
END $$;
REVOKE ALL ON FUNCTION public.voice_persist_session(jsonb, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.voice_persist_session(jsonb, jsonb) TO anon;

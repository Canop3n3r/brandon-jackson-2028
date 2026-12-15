-- Realtime broadcasts the full row of new portal_messages to subscribed chat users.
-- Limit the published columns so the Discord IDs are not sent to browsers.
-- Applied as migration "discord_bridge_realtime_columns".
alter publication supabase_realtime set table public.portal_messages
  (id, created_at, author, body, status, attachments, source);

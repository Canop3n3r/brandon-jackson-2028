-- Discord bridge: Brandon can send /ask from his private Discord server; the message
-- lands in public.portal_messages exactly like a portal chat message.
-- Applied as migration "discord_bridge". Reference copy only; no secrets here.
-- See supabase/discord/README.md.

-- 1. Which Discord servers may use the bot. No client access at all (RLS on, no policies,
--    no grants to anon/authenticated). Managed with SQL by the project owner.
create table if not exists public.discord_allowed_guilds (
  guild_id text primary key check (guild_id ~ '^[0-9]{5,25}$'),
  note text,
  added_at timestamptz not null default now()
);
alter table public.discord_allowed_guilds enable row level security;
revoke all on table public.discord_allowed_guilds from public, anon, authenticated;

-- 2. Where a message came from, and how to answer it on Discord.
--    source                  'portal' (default) or 'discord'
--    discord_guild_id        server the /ask came from
--    discord_channel_id      channel to post the reply in
--    discord_user_id         Discord user who ran /ask
--    discord_username        their display name (global name or username)
--    discord_interaction_id  Discord interaction id (unique; stops retry duplicates)
alter table public.portal_messages
  add column if not exists source text not null default 'portal',
  add column if not exists discord_guild_id text,
  add column if not exists discord_channel_id text,
  add column if not exists discord_user_id text,
  add column if not exists discord_username text,
  add column if not exists discord_interaction_id text;
alter table public.portal_messages
  add constraint portal_messages_source_check check (source in ('portal', 'discord'));
create unique index if not exists portal_messages_discord_interaction_uidx
  on public.portal_messages (discord_interaction_id) where discord_interaction_id is not null;

-- 3. Keep the new columns away from browser keys. Table-wide SELECT would include new
--    columns automatically, so switch authenticated to column-level SELECT and list only
--    the columns the portal needs (plus "source", used for the "via Discord" label).
revoke select on table public.portal_messages from anon, authenticated;
grant select (id, created_at, author, body, status, attachments, source)
  on table public.portal_messages to authenticated;
-- Inserts stay limited to the columns the portal already uses (source defaults to 'portal').
revoke insert on table public.portal_messages from anon, authenticated;
grant insert (author, body, attachments) on table public.portal_messages to authenticated;

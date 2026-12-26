# Discord bridge (Jackson for Liberty Bot)

Brandon can talk to the campaign assistant from his private Discord server as well as from
the web portal (https://jacksonforliberty.com/portal/). Both end up in the same queue,
`public.portal_messages`.

## How it works

1. Brandon runs `/ask message:<text>` in his server, optionally adding up to three photos
   (`photo`, `photo2`, `photo3`).
2. Discord sends the interaction to the Edge Function
   `https://jhduhnrtvbvfsgdfpymx.supabase.co/functions/v1/discord-interactions`
   (source: `supabase/functions/discord-interactions/index.ts`, deployed with JWT verification off).
3. The function checks Discord's Ed25519 signature (`X-Signature-Ed25519` + `X-Signature-Timestamp`)
   against the app's public key, answers Discord's PING with PONG, and rejects bad signatures with 401.
4. It only accepts `/ask` from a server listed in `public.discord_allowed_guilds`. Anywhere else it
   replies (only visible to the sender) "This bot isn't set up in this server."
5. For an allowed `/ask` it copies any photos into the private `portal-photos` bucket at
   `chat/discord/<YYYY-MM-DD>/<uuid>.<ext>` (same bucket and `chat/` folder style as portal photos),
   then inserts a row: `author='brandon'`, `status='new'`, `body` = the message, `source='discord'`,
   plus the Discord server, channel, user id, username and interaction id. The existing
   `portal_messages_webhook` trigger (AFTER INSERT, only when `author = 'brandon'`) fires the same
   webhook as a portal message. Bot replies (`author='bot'`) don't fire it.
6. It answers in Discord within 3 seconds, echoing the message and saying the bot is on it.
7. The portal chat shows the message in the thread, labeled "Team via Discord".

The assistant's reply is posted to the portal thread as usual, and, when the message came from
Discord, also to the Discord channel with `post_reply.py`.

## Columns added to `public.portal_messages`

| column | holds |
| --- | --- |
| `source` | `'portal'` (default) or `'discord'` |
| `discord_guild_id` | Discord server ID the /ask came from |
| `discord_channel_id` | Discord channel ID to post the reply in |
| `discord_user_id` | Discord user ID of the person who ran /ask |
| `discord_username` | their Discord display name |
| `discord_interaction_id` | Discord interaction ID; unique, so a Discord retry can't double-post |

Browser keys can't read the `discord_*` columns (column-level grants), and Realtime only
publishes `id, created_at, author, body, status, attachments, source`.
`public.discord_allowed_guilds` has RLS on, no policies, and no anon/authenticated grants.

## Allow a Discord server (after Brandon adds the bot)

Find the server ID (in Discord: User Settings > Advanced > Developer Mode on, then right-click the
server icon > Copy Server ID), or list the servers the bot is in:

```bash
curl -s -H "Authorization: Bot $DISCORD_BOT_TOKEN" https://discord.com/api/v10/users/@me/guilds
```

Then, in the Supabase SQL editor (project jhduhnrtvbvfsgdfpymx) or with the Supabase connector:

```sql
insert into public.discord_allowed_guilds (guild_id, note)
values ('<SERVER_ID>', 'Brandon private server')
on conflict (guild_id) do nothing;
```

Remove a server: `delete from public.discord_allowed_guilds where guild_id = '<SERVER_ID>';`

## Post a reply to Discord

```bash
# by channel ID
python3 supabase/discord/post_reply.py <channel_id> "Done! The change is live."
python3 supabase/discord/post_reply.py <channel_id> --file reply.txt      # '-' = stdin

# by the portal message being answered (looks up its discord_channel_id; needs SUPABASE_SERVICE_ROLE_KEY)
python3 supabase/discord/post_reply.py --for-message <portal_messages.id> --file reply.txt

# preview the chunks without posting
python3 supabase/discord/post_reply.py <channel_id> --file reply.txt --dry-run
```

The bot token is read from `DISCORD_BOT_TOKEN` only. Long replies are split under 2000 characters,
and mentions are never triggered. Add `--image file.png` (repeatable) to attach images.

Discord requires a bot to connect to the Gateway at least once before it can post messages.
That was done once on 2026-12-14. If posting ever fails saying the bot must connect to the gateway:

```bash
deno run --allow-net --allow-env supabase/discord/gateway_identify.ts
```

## Discord app settings

- App: "Jackson for Liberty Bot", Application ID 1582246703694614710.
- Interactions Endpoint URL: the function URL above (Discord checks it with a PING).
- Global command `/ask` registered with PUT /applications/1582246703694614710/commands.
- Install link for Brandon (scopes `bot applications.commands`, permission Send Messages = 2048):
  `https://discord.com/oauth2/authorize?client_id=1582246703694614710&scope=bot%20applications.commands&permissions=2048`
- The bot needs "Send Messages" (and "Attach Files" for images) in the channel he uses.
- No secrets are stored in this repo.

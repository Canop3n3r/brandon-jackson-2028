// discord-interactions: Discord Interactions Endpoint for "Jackson for Liberty Bot".
// Deployed with JWT verification OFF (Discord calls it without a Supabase JWT); every
// request is authenticated by Discord's Ed25519 signature instead.
//
// Flow: Brandon types  /ask message:<text> [photo] [photo2] [photo3]  in his private server.
// If the server (guild) is listed in public.discord_allowed_guilds, the message is saved to
// public.portal_messages as author='brandon', status='new', source='discord'. That insert
// fires the existing portal_messages_webhook trigger, exactly like a portal chat message.
// Photos are copied into the private "portal-photos" bucket under chat/discord/<date>/.
//
// Secrets: none in this file. It uses the SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY that
// Supabase injects into every Edge Function. The Discord public key below is not secret.

const DISCORD_PUBLIC_KEY = "6d8e7747b2f33d59322cdc8a65639cad3557de84dd22d998d085c9f82ea5c921";
const BUCKET = "portal-photos";
const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const MAX_BODY = 4000;
const MIME_EXT: Record<string, string> = {
  "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp",
  "image/gif": "gif", "image/heic": "heic", "image/heif": "heif",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
function serviceKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  try {
    const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
    return keys.default ?? Object.values(keys)[0] as string ?? "";
  } catch { return ""; }
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> | null {
  if (!/^[0-9a-fA-F]*$/.test(hex) || hex.length % 2) return null;
  const out = new Uint8Array(new ArrayBuffer(hex.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

let verifyKey: Promise<CryptoKey> | null = null;
async function verifySignature(req: Request, body: string): Promise<boolean> {
  const sig = req.headers.get("X-Signature-Ed25519") ?? "";
  const ts = req.headers.get("X-Signature-Timestamp") ?? "";
  if (!sig || !ts) return false;
  const sigBytes = hexToBytes(sig);
  if (!sigBytes || sigBytes.length !== 64) return false;
  try {
    verifyKey ??= crypto.subtle.importKey("raw", hexToBytes(DISCORD_PUBLIC_KEY)!, { name: "Ed25519" }, false, ["verify"]);
    const msg = new TextEncoder().encode(ts + body);
    return await crypto.subtle.verify({ name: "Ed25519" }, await verifyKey, sigBytes, msg);
  } catch {
    return false;
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
// Interaction response types: 1 PONG, 4 CHANNEL_MESSAGE_WITH_SOURCE. flags 64 = ephemeral.
function reply(content: string, ephemeral = false): Response {
  return json({ type: 4, data: { content, flags: ephemeral ? 64 : 0, allowed_mentions: { parse: [] } } });
}

function sbHeaders(extra: Record<string, string> = {}): Record<string, string> {
  const key = serviceKey();
  const h: Record<string, string> = { apikey: key, ...extra };
  // Legacy service_role keys are JWTs and also go in Authorization; new sb_secret_ keys do not.
  if (key.startsWith("eyJ")) h.Authorization = "Bearer " + key;
  return h;
}

async function guildAllowed(guildId: string): Promise<boolean> {
  if (!/^[0-9]{5,25}$/.test(guildId)) return false;
  const r = await fetch(
    SUPABASE_URL + "/rest/v1/discord_allowed_guilds?select=guild_id&guild_id=eq." + guildId,
    { headers: sbHeaders() },
  );
  if (!r.ok) throw new Error("allowlist lookup failed: " + r.status);
  const rows = await r.json();
  return Array.isArray(rows) && rows.length > 0;
}

type DiscordAttachment = { id: string; filename?: string; content_type?: string; size?: number; url?: string };

async function copyPhoto(att: DiscordAttachment, folder: string): Promise<string | null> {
  const mime = (att.content_type ?? "").split(";")[0].trim().toLowerCase();
  const ext = MIME_EXT[mime];
  if (!ext || !att.url || (att.size ?? 0) > MAX_PHOTO_BYTES) return null;
  // Only fetch from Discord's own CDN.
  const u = new URL(att.url);
  if (u.protocol !== "https:" || !/(^|\.)discordapp\.(com|net)$/.test(u.hostname)) return null;
  const dl = await fetch(u, { signal: AbortSignal.timeout(8000) });
  if (!dl.ok) return null;
  const bytes = new Uint8Array(await dl.arrayBuffer());
  if (bytes.length > MAX_PHOTO_BYTES) return null;
  const path = folder + "/" + crypto.randomUUID() + "." + ext;
  const up = await fetch(SUPABASE_URL + "/storage/v1/object/" + BUCKET + "/" + path, {
    method: "POST",
    headers: sbHeaders({ "Content-Type": mime, "x-upsert": "false" }),
    body: bytes,
    signal: AbortSignal.timeout(8000),
  });
  return up.ok ? path : null;
}

async function insertMessage(row: Record<string, unknown>): Promise<"ok" | "duplicate" | "error"> {
  const r = await fetch(SUPABASE_URL + "/rest/v1/portal_messages", {
    method: "POST",
    headers: sbHeaders({ "Content-Type": "application/json", Prefer: "return=minimal" }),
    body: JSON.stringify(row),
  });
  if (r.ok) return "ok";
  const text = await r.text();
  if (r.status === 409 || text.includes("23505")) return "duplicate";
  console.error("portal_messages insert failed", r.status, text.slice(0, 300));
  return "error";
}

async function handleAsk(i: any): Promise<Response> {
  const guildId = String(i.guild_id ?? "");
  if (!guildId || !(await guildAllowed(guildId))) {
    return reply("This bot isn't set up in this server.", true);
  }

  const opts: any[] = Array.isArray(i.data?.options) ? i.data.options : [];
  const resolved: Record<string, DiscordAttachment> = i.data?.resolved?.attachments ?? {};
  let message = String(opts.find((o) => o.name === "message")?.value ?? "").trim();
  const photoOpts = opts.filter((o) => o.type === 11);

  const user = i.member?.user ?? i.user ?? {};
  const username = String(user.global_name || user.username || "").slice(0, 100) || null;
  const interactionId = String(i.id ?? "");

  // Copy photos first, so the row (and the webhook it fires) already includes them.
  const day = new Date().toISOString().slice(0, 10);
  const folder = "chat/discord/" + day;
  const paths: string[] = [];
  let skipped = 0;
  const results = await Promise.all(photoOpts.slice(0, 3).map((o) => {
    const att = resolved[String(o.value)];
    return att ? copyPhoto(att, folder).catch(() => null) : Promise.resolve(null);
  }));
  for (const p of results) p ? paths.push(p) : skipped++;

  if (!message && paths.length) message = "(" + paths.length + (paths.length === 1 ? " photo" : " photos") + " attached)";
  if (!message) return reply("Please include a message.", true);
  if (message.length > MAX_BODY) message = message.slice(0, MAX_BODY - 1) + "…";

  const result = await insertMessage({
    author: "brandon",
    status: "new",
    body: message,
    attachments: paths,
    source: "discord",
    discord_guild_id: guildId,
    discord_channel_id: i.channel_id ? String(i.channel_id) : null,
    discord_user_id: user.id ? String(user.id) : null,
    discord_username: username,
    discord_interaction_id: interactionId || null,
  });
  if (result === "error") return reply("Sorry, that didn't go through. Please try again in a minute.", true);

  const shown = message.length > 1500 ? message.slice(0, 1500) + "…" : message;
  let text = "Got it, the bot is on it. You said:\n> " + shown.replace(/\n/g, "\n> ");
  if (paths.length) text += "\n(" + paths.length + (paths.length === 1 ? " photo" : " photos") + " attached)";
  if (skipped) text += "\n(" + skipped + (skipped === 1 ? " attachment was" : " attachments were") + " skipped: only JPG, PNG, WEBP, GIF or HEIC photos up to 20 MB work)";
  text += "\nThe reply will be posted here.";
  return reply(text.slice(0, 2000));
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const body = await req.text();
  if (!(await verifySignature(req, body))) return new Response("invalid request signature", { status: 401 });

  let i: any;
  try { i = JSON.parse(body); } catch { return new Response("bad request", { status: 400 }); }

  if (i.type === 1) return json({ type: 1 }); // PING -> PONG
  if (i.type === 2 && i.data?.name === "ask") {
    try {
      return await handleAsk(i);
    } catch (e) {
      console.error("ask failed", String(e));
      return reply("Sorry, something went wrong. Please try again in a minute.", true);
    }
  }
  return reply("Unknown command.", true);
});

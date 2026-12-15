#!/usr/bin/env -S deno run --allow-net --allow-env
// One-shot Discord Gateway identify for "Jackson for Liberty Bot".
//
// Discord requires a bot to connect to and identify with the Gateway at least once before
// it may post with POST /channels/{id}/messages. Run this once (and again only if posting
// fails with an error saying the bot must connect to the gateway):
//
//   DISCORD_BOT_TOKEN=... deno run --allow-net --allow-env supabase/discord/gateway_identify.ts
//   (on this box: /workspace/discord-bridge/bin/deno run --allow-net --allow-env supabase/discord/gateway_identify.ts)
//
// It opens the Gateway, sends Identify with no privileged intents (intents: 0), waits for
// READY, prints the bot's username and the servers it is in, then closes. The token is read
// from the environment and never printed.
// Needs Deno (built-in WebSocket); no packages to install.

const token = Deno.env.get("DISCORD_BOT_TOKEN");
if (!token) {
  console.error("DISCORD_BOT_TOKEN is not set");
  Deno.exit(2);
}

const gw = await fetch("https://discord.com/api/v10/gateway").then((r) => r.json());
const ws = new WebSocket(gw.url + "/?v=10&encoding=json");
let heartbeat: ReturnType<typeof setInterval> | undefined;
let done = false;

function finish(code: number, msg: string) {
  if (done) return;
  done = true;
  if (heartbeat !== undefined) clearInterval(heartbeat);
  try { ws.close(1000); } catch { /* ignore */ }
  (code === 0 ? console.log : console.error)(msg);
  Deno.exit(code);
}

const timeout = setTimeout(() => finish(1, "Timed out waiting for READY"), 30000);

ws.onmessage = (ev) => {
  const p = JSON.parse(typeof ev.data === "string" ? ev.data : "{}");
  if (p.op === 10) {
    heartbeat = setInterval(() => ws.send(JSON.stringify({ op: 1, d: null })), p.d.heartbeat_interval);
    ws.send(JSON.stringify({
      op: 2,
      d: {
        token,
        intents: 0,
        properties: { os: "linux", browser: "jackson-for-liberty-bridge", device: "jackson-for-liberty-bridge" },
      },
    }));
  } else if (p.op === 9) {
    clearTimeout(timeout);
    finish(1, "Gateway rejected the session (invalid session)");
  } else if (p.t === "READY") {
    clearTimeout(timeout);
    const guilds = (p.d.guilds ?? []).map((g: { id: string }) => g.id);
    finish(0, "Gateway identify OK as " + p.d.user?.username + ". Servers: " + (guilds.length ? guilds.join(", ") : "(none yet)"));
  }
};
ws.onclose = (ev) => {
  clearTimeout(timeout);
  if (!done) finish(1, "Gateway closed before READY (code " + ev.code + (ev.code === 4004 ? ", authentication failed" : "") + ")");
};
ws.onerror = () => { /* onclose reports it */ };

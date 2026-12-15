#!/usr/bin/env python3
"""Post a reply from the campaign assistant into a Discord channel.

Usage:
  # text as an argument
  python3 supabase/discord/post_reply.py <channel_id> "Done! The change is live."

  # text from a file (use - for stdin), handy for long replies
  python3 supabase/discord/post_reply.py <channel_id> --file reply.txt
  echo "Thanks!" | python3 supabase/discord/post_reply.py <channel_id> --file -

  # find the channel for a Discord-sourced portal message (needs SUPABASE_SERVICE_ROLE_KEY)
  python3 supabase/discord/post_reply.py --for-message <portal_messages.id> --file reply.txt

  # attach image files (repeat --image)
  python3 supabase/discord/post_reply.py <channel_id> "Here it is" --image shot.png

Environment:
  DISCORD_BOT_TOKEN          required. Read from the environment only; never pass it on the
                             command line and never commit it.
  SUPABASE_SERVICE_ROLE_KEY  only for --for-message.

Long replies are split into chunks under 2000 characters (Discord's limit), preferring
paragraph, line, then word breaks. Mentions (@everyone, roles, users) are never triggered.
Exit code 0 on success, non-zero on failure.
"""
import argparse
import json
import mimetypes
import os
import sys
import time
import urllib.error
import urllib.request
import uuid

API = "https://discord.com/api/v10"
LIMIT = 1990  # stay safely under Discord's 2000-character message limit
SUPABASE_URL = "https://jhduhnrtvbvfsgdfpymx.supabase.co"
UA = "DiscordBot (https://jacksonforliberty.com, 1.0)"


def split_message(text, limit=LIMIT):
    text = text.replace("\r\n", "\n").strip()
    chunks = []
    while len(text) > limit:
        window = text[:limit]
        cut = window.rfind("\n\n")
        if cut < limit // 2:
            cut = window.rfind("\n")
        if cut < limit // 2:
            cut = window.rfind(" ")
        if cut < limit // 2:
            cut = limit
        chunks.append(text[:cut].rstrip())
        text = text[cut:].lstrip()
    if text:
        chunks.append(text)
    return chunks


def request(method, url, token, data=None, headers=None, retries=3):
    h = {"Authorization": "Bot " + token, "User-Agent": UA}
    h.update(headers or {})
    for attempt in range(retries + 1):
        req = urllib.request.Request(url, data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                body = r.read()
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as e:
            body = e.read().decode("utf-8", "replace")
            if e.code == 429 and attempt < retries:
                try:
                    wait = float(json.loads(body).get("retry_after", 1))
                except Exception:
                    wait = 1.0
                time.sleep(min(wait, 30) + 0.2)
                continue
            hint = ""
            if e.code in (401,):
                hint = " (bot token rejected)"
            elif e.code == 403:
                hint = " (bot lacks access: is it in the server and allowed to Send Messages / Attach Files in this channel?)"
            elif e.code == 404:
                hint = " (channel not found, or bot not in that server)"
            raise SystemExit(f"Discord API error {e.code}{hint}: {body[:300]}")
        except urllib.error.URLError as e:
            raise SystemExit(f"Network error talking to Discord: {e.reason}")


def post_text(channel_id, content, token):
    data = json.dumps({"content": content, "allowed_mentions": {"parse": []}}).encode()
    return request("POST", f"{API}/channels/{channel_id}/messages", token, data,
                   {"Content-Type": "application/json"})


def post_files(channel_id, content, paths, token):
    boundary = uuid.uuid4().hex
    payload = {"content": content, "allowed_mentions": {"parse": []},
               "attachments": [{"id": i, "filename": os.path.basename(p)} for i, p in enumerate(paths)]}
    parts = [f'--{boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\n'
             f'Content-Type: application/json\r\n\r\n{json.dumps(payload)}\r\n'.encode()]
    for i, p in enumerate(paths):
        ctype = mimetypes.guess_type(p)[0] or "application/octet-stream"
        with open(p, "rb") as f:
            blob = f.read()
        parts.append(f'--{boundary}\r\nContent-Disposition: form-data; name="files[{i}]"; '
                     f'filename="{os.path.basename(p)}"\r\nContent-Type: {ctype}\r\n\r\n'.encode()
                     + blob + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode())
    return request("POST", f"{API}/channels/{channel_id}/messages", token, b"".join(parts),
                   {"Content-Type": "multipart/form-data; boundary=" + boundary})


def channel_for_message(message_id):
    key = os.environ.get("SUPABASE_SERVICE_ROLE_KEY", "")
    if not key:
        raise SystemExit("--for-message needs SUPABASE_SERVICE_ROLE_KEY in the environment")
    url = (SUPABASE_URL + "/rest/v1/portal_messages?select=source,discord_channel_id&id=eq."
           + urllib.parse.quote(message_id))
    h = {"apikey": key}
    if key.startswith("eyJ"):
        h["Authorization"] = "Bearer " + key
    req = urllib.request.Request(url, headers=h)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            rows = json.loads(r.read())
    except urllib.error.HTTPError as e:
        raise SystemExit(f"Supabase lookup failed: {e.code}")
    if not rows:
        raise SystemExit("No portal message with that id")
    if rows[0].get("source") != "discord" or not rows[0].get("discord_channel_id"):
        raise SystemExit("That message did not come from Discord; reply in the portal instead")
    return rows[0]["discord_channel_id"]


def main():
    import urllib.parse  # noqa: F401  (used by channel_for_message)
    ap = argparse.ArgumentParser(description="Post a campaign-assistant reply to a Discord channel.")
    ap.add_argument("args", nargs="*", help="<channel_id> [text]  or  [text] with --for-message")
    ap.add_argument("--for-message", help="portal_messages.id of the Discord message being answered")
    ap.add_argument("--file", help="read the reply text from this file ('-' = stdin)")
    ap.add_argument("--image", action="append", default=[], help="image file to attach (repeatable)")
    ap.add_argument("--dry-run", action="store_true", help="print the chunks, post nothing")
    a = ap.parse_args()

    args = list(a.args)
    channel_id = None
    if a.for_message:
        channel_id = None if a.dry_run and not os.environ.get("SUPABASE_SERVICE_ROLE_KEY") else channel_for_message(a.for_message)
    else:
        if not args:
            ap.error("channel_id is required (or use --for-message)")
        channel_id = args.pop(0)
        if not channel_id.isdigit():
            ap.error("channel_id must be a numeric Discord ID")

    if a.file:
        text = sys.stdin.read() if a.file == "-" else open(a.file, encoding="utf-8").read()
    elif args:
        text = " ".join(args)
    else:
        text = ""
    if not text.strip() and not a.image:
        ap.error("nothing to post")
    for p in a.image:
        if not os.path.isfile(p):
            ap.error("no such file: " + p)

    chunks = split_message(text) if text.strip() else [""]
    if a.dry_run:
        for i, c in enumerate(chunks, 1):
            print(f"--- chunk {i} ({len(c)} chars) ---")
            print(c)
        return

    token = os.environ.get("DISCORD_BOT_TOKEN", "")
    if not token:
        raise SystemExit("DISCORD_BOT_TOKEN is not set")

    ids = []
    for i, c in enumerate(chunks):
        last = i == len(chunks) - 1
        res = post_files(channel_id, c, a.image, token) if (last and a.image) else post_text(channel_id, c, token)
        ids.append(res.get("id"))
    print(f"posted {len(ids)} message(s) to channel {channel_id}: " + ", ".join(map(str, ids)))


if __name__ == "__main__":
    import urllib.parse
    main()

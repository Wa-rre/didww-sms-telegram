# DIDWW SMS → Telegram

A small Cloudflare Worker that receives the SMS messages sent to your DIDWW number and forwards each one to you on Telegram.

```
Someone texts your DIDWW number
  → DIDWW "SMS to HTTP IN" trunk
  → https://didww-sms-telegram.<you>.workers.dev/<WEBHOOK_TOKEN>
  → Telegram bot → your phone
```

It's free on Cloudflare's free plan (100,000 requests/day), and you don't need Node installed: Cloudflare builds it from GitHub.

---

## 1. Create the Telegram bot

1. In Telegram, open **@BotFather** → `/newbot` → pick a name. Copy the **bot token** (looks like `123456789:AA...`).
2. Open your new bot and send it any message (e.g. `hi`). Bots can't message you until you do this.
3. In a browser, open `https://api.telegram.org/bot<BOT_TOKEN>/getUpdates`.
   Find `"chat":{"id":123456789,...}`. That number is your **chat id**.

## 2. Put the code on GitHub

Create an empty **private** repo on github.com (e.g. `didww-sms-telegram`), then in this folder:

```powershell
git init
git add .
git commit -m "DIDWW SMS to Telegram worker"
git branch -M main
git remote add origin https://github.com/<your-username>/didww-sms-telegram.git
git push -u origin main
```

## 3. Deploy on Cloudflare

1. Sign up / log in at dash.cloudflare.com.
2. **Workers & Pages → Create → Import a repository** → connect GitHub → pick the repo.
   Leave the deploy command as `npx wrangler deploy` and deploy.
3. Open the Worker → **Settings → Variables and Secrets** → add three entries of type **Secret**:

   | Name | Value |
   |---|---|
   | `WEBHOOK_TOKEN` | a long random string (generate one below) |
   | `TELEGRAM_BOT_TOKEN` | the token from BotFather |
   | `TELEGRAM_CHAT_ID` | the chat id from step 1 |

   Generate a token in PowerShell:
   ```powershell
   -join ((48..57)+(65..90)+(97..122) | Get-Random -Count 40 | ForEach-Object {[char]$_})
   ```
4. Note the Worker URL, e.g. `https://didww-sms-telegram.<you>.workers.dev`.
   Open `https://…workers.dev/<WEBHOOK_TOKEN>` in your browser. It should say **"SMS receiver is running."**
   (Any other path returns 404.)

From now on, every `git push` to `main` redeploys automatically.

## 4. Point DIDWW at it

In the DIDWW panel: **Trunks → SMS → create → HTTP IN**.

| Setting | Value |
|---|---|
| Request URL | `https://didww-sms-telegram.<you>.workers.dev/<WEBHOOK_TOKEN>` |
| Method | `POST` |
| Body type | `HTML URL Encoded` |
| Validate HTTPS certificate | on |

Key/Value pairs (the keys must match exactly):

| Key | Value |
|---|---|
| `from` | `{SMS_SRC_ADDR}` |
| `to` | `{SMS_DST_ADDR}` |
| `text_b64` | `{SMS_TEXT_BASE64_ENCODED}` |
| `time` | `{SMS_TIME}` |
| `uuid` | `{SMS_UUID}` |

Then **Phone Numbers → My Numbers** → in the Trunk column click **"SMS: none"** → select this trunk.

> The Worker also accepts the same keys as query parameters (GET) or in a JSON body. The Base64 text is preferred because the raw `{SMS_TEXT}` isn't escaped and can break on quotes or line breaks.

## 5. Test

Text your DIDWW number from your phone. You should get a Telegram message within a few seconds.

To test without sending an SMS, temporarily set `ALLOWED_IPS` to empty (Settings → Variables), then run:

```powershell
Invoke-RestMethod -Method Post -Uri "https://didww-sms-telegram.<you>.workers.dev/<WEBHOOK_TOKEN>" -Body @{ from = "15551234567"; to = "32470000000"; text_b64 = "SGVsbG8gV29ybGQh"; time = "test" }
```

(`SGVsbG8gV29ybGQh` is "Hello World!".) Put `ALLOWED_IPS` back afterwards.

**If nothing arrives:**
- Open `https://…workers.dev/<WEBHOOK_TOKEN>?test=1` in your browser. It checks the deployed bot token and chat id against Telegram, sends a test message and tells you what to fix.
- DIDWW panel → **Inbound SMS logs** shows whether DIDWW delivered it and the status code it got back.
- Cloudflare → your Worker → **Logs** shows Telegram errors (e.g. wrong chat id, or you never messaged the bot).
- `403` means the request came from an IP that isn't DIDWW's. `404` means the token in the URL doesn't match.

## How it behaves

- Returns `200 OK` once the message is on Telegram. If Telegram fails, it returns `502`, and DIDWW retries for up to 1 hour.
- A retry can occasionally produce a duplicate Telegram message. The `uuid` is the same on duplicates.
- Only DIDWW's published sender IPs (`46.19.209.214`, `185.238.173.74`) are accepted, set in `wrangler.toml`.
- Problems are reported to the same Telegram chat: an SMS blocked by the IP check (with the IP it came from), or a request whose fields it can't read (with the keys and body it got). Key names are matched case-insensitively.
- Long messages are split into several Telegram messages (Telegram's limit is 4096 characters).

## Optional: use sms.northwind-digital.com

This needs northwind-digital.com on Cloudflare nameservers. Check your existing DNS and email records carry over before switching. Then uncomment the `routes` block in `wrangler.toml`, push, and use `https://sms.northwind-digital.com/<WEBHOOK_TOKEN>` as the DIDWW Request URL. The workers.dev URL works just as well.

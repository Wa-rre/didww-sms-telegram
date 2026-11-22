/**
 * DIDWW inbound SMS -> Telegram forwarder (Cloudflare Worker).
 *
 * DIDWW's "SMS to HTTP IN" trunk sends each received SMS to:
 *   https://<worker-host>/<WEBHOOK_TOKEN>
 * and this Worker forwards it to a Telegram chat via a bot.
 *
 * Fields it reads (configure these keys on the DIDWW trunk, see README):
 *   from      <- {SMS_SRC_ADDR}
 *   to        <- {SMS_DST_ADDR}
 *   text_b64  <- {SMS_TEXT_BASE64_ENCODED}   (preferred)
 *   text      <- {SMS_TEXT}                  (fallback, raw text)
 *   time      <- {SMS_TIME}
 *   uuid      <- {SMS_UUID}
 * They may arrive as query parameters (GET) or as a form / JSON body (POST/PUT).
 *
 * Secrets (set with `wrangler secret put` or in the Cloudflare dashboard):
 *   WEBHOOK_TOKEN        random string, part of the URL DIDWW calls
 *   TELEGRAM_BOT_TOKEN   from @BotFather
 *   TELEGRAM_CHAT_ID     your chat id (see README)
 * Optional variable:
 *   ALLOWED_IPS          comma-separated source IPs; empty = no IP check
 */

const TELEGRAM_LIMIT = 4096; // max characters per Telegram message

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 1. Secret path check. Anything else looks like a plain 404.
    const token = url.pathname.replace(/^\/+|\/+$/g, "");
    if (!env.WEBHOOK_TOKEN || !timingSafeEqual(token, env.WEBHOOK_TOKEN)) {
      return new Response("Not found", { status: 404 });
    }

    if (!["GET", "POST", "PUT"].includes(request.method)) {
      return new Response("Method not allowed", { status: 405 });
    }

    // 2. Collect fields from the query string and the body.
    let fields;
    try {
      fields = await readFields(request, url);
    } catch (err) {
      return new Response(`Bad request: ${err.message}`, { status: 400 });
    }

    const sms = toSms(fields);

    // A request with no SMS data (e.g. opening the URL in a browser) is a health check.
    if (!sms.from && !sms.text) {
      return new Response("SMS receiver is running.\n", { status: 200 });
    }

    // 3. Optional source IP allowlist (DIDWW publishes its sender IPs).
    //    Applied only to requests that carry an SMS, so the health check works from a browser.
    const allowed = (env.ALLOWED_IPS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const clientIp = request.headers.get("CF-Connecting-IP") || "";
    if (allowed.length && !allowed.includes(clientIp)) {
      return new Response("Forbidden", { status: 403 });
    }

    // 4. Forward to Telegram. A failure returns 502 so DIDWW retries (for up to 1 hour).
    try {
      await sendToTelegram(env, formatMessage(sms));
    } catch (err) {
      console.error("Telegram send failed:", err.message);
      return new Response("Upstream error", { status: 502 });
    }

    return new Response("OK", { status: 200 });
  },
};

/** Merge query parameters and body fields into one plain object. */
async function readFields(request, url) {
  const fields = Object.fromEntries(url.searchParams);
  if (request.method === "GET") return fields;

  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  if (type.includes("application/json")) {
    const body = await request.json();
    if (body && typeof body === "object") Object.assign(fields, body);
  } else if (
    type.includes("application/x-www-form-urlencoded") ||
    type.includes("multipart/form-data")
  ) {
    const form = await request.formData();
    for (const [key, value] of form) {
      if (typeof value === "string") fields[key] = value;
    }
  } else {
    // RAW body: try JSON, then urlencoded; ignore if neither.
    const raw = (await request.text()).trim();
    if (raw.startsWith("{")) {
      Object.assign(fields, JSON.parse(raw));
    } else if (raw.includes("=")) {
      Object.assign(fields, Object.fromEntries(new URLSearchParams(raw)));
    }
  }
  return fields;
}

/** Pick the SMS fields out of whatever arrived. */
function toSms(f) {
  const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
  let text = "";
  if (str(f.text_b64)) {
    text = decodeBase64Utf8(str(f.text_b64));
  } else {
    text = str(f.text);
  }
  return {
    from: str(f.from),
    to: str(f.to),
    text,
    time: str(f.time),
    uuid: str(f.uuid),
  };
}

/** Decode Base64 to a UTF-8 string; fall back to Latin-1 if it is not valid UTF-8. */
function decodeBase64Utf8(b64) {
  const cleaned = b64
    .replace(/ /g, "+") // a "+" sent unescaped in a URL/form decodes as a space
    .replace(/\s+/g, "") // drop line breaks
    .replace(/-/g, "+") // accept URL-safe Base64 too
    .replace(/_/g, "/");
  const binary = atob(cleaned);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return binary;
  }
}

/** Phone numbers arrive without "+"; add it back for readability. Leave sender IDs alone. */
function prettyNumber(n) {
  return /^\d{6,15}$/.test(n) ? `+${n}` : n;
}

function formatMessage(sms) {
  const lines = [
    `📩 SMS from ${prettyNumber(sms.from) || "unknown"}`,
    sms.to ? `To: ${prettyNumber(sms.to)}` : null,
    sms.time ? `Time: ${sms.time}` : null,
    "",
    sms.text || "(empty message)",
  ];
  return lines.filter((l) => l !== null).join("\n");
}

async function sendToTelegram(env, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
    throw new Error("TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID is not set");
  }
  const api = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;

  // Long SMS (up to 64 KB) are split into Telegram-sized chunks.
  for (let i = 0; i < text.length; i += TELEGRAM_LIMIT) {
    const res = await fetch(api, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID,
        text: text.slice(i, i + TELEGRAM_LIMIT),
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      throw new Error(`Telegram API ${res.status}: ${await res.text()}`);
    }
  }
}

/** Constant-time string comparison so the token can't be guessed by timing. */
function timingSafeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    diff |= (x[i] || 0) ^ (y[i] || 0);
  }
  return diff === 0;
}

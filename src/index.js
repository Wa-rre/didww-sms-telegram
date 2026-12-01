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
    const { fields, raw, error } = await readFields(request, url);
    const clientIp = request.headers.get("CF-Connecting-IP") || "";
    const contentType = request.headers.get("Content-Type") || "(none)";
    // Shows up in the Worker's Logs tab in the Cloudflare dashboard.
    console.log(JSON.stringify({ method: request.method, ip: clientIp, contentType, keys: Object.keys(fields), error }));

    // Self-test: open https://<worker>/<WEBHOOK_TOKEN>?test=1 in a browser.
    // Checks the deployed secrets against Telegram and sends a test message.
    if (request.method === "GET" && url.searchParams.has("test")) {
      return new Response(await selfTest(env), {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    // A plain browser visit (GET with nothing in it) is a health check.
    if (request.method === "GET" && Object.keys(fields).length === 0) {
      return new Response("SMS receiver is running.\n", { status: 200 });
    }

    const sms = toSms(fields);

    // Something reached the secret link but carried no SMS we can read: usually the
    // key names or body type on the DIDWW trunk don't match. Say so in Telegram.
    // Answers 200 because retrying the same request can't fix it.
    if (!sms.from && !sms.text) {
      await warn(
        env,
        [
          "⚠️ SMS receiver: got a request but couldn't find the SMS in it.",
          `Method: ${request.method}`,
          `Content-Type: ${contentType}`,
          `Keys received: ${Object.keys(fields).join(", ") || "(none)"}`,
          error ? `Parse error: ${error}` : null,
          `Body start: ${raw.slice(0, 300) || "(empty)"}`,
          "",
          "Expected keys on the DIDWW trunk: from, to, text_b64, time.",
        ]
          .filter((l) => l !== null)
          .join("\n")
      );
      return new Response("No SMS fields found", { status: 200 });
    }

    // 3. Optional source IP allowlist (DIDWW publishes its sender IPs).
    //    Applied only to requests that carry an SMS, so the health check works from a browser.
    const allowed = (env.ALLOWED_IPS || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (allowed.length && !allowed.includes(clientIp)) {
      // 403 makes DIDWW retry for up to an hour, so the SMS still arrives once the IP is allowed.
      await warn(
        env,
        `⚠️ SMS receiver: blocked an SMS from ${prettyNumber(sms.from) || "unknown"} because it came from IP ${clientIp || "(unknown)"}, ` +
          `which isn't in ALLOWED_IPS (${allowed.join(", ")}). If that's DIDWW, add the IP to ALLOWED_IPS.`
      );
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

/**
 * Merge query parameters and body fields into one plain object.
 * Never throws: returns the raw body and any parse error so problems can be reported.
 */
async function readFields(request, url) {
  const fields = Object.fromEntries(url.searchParams);
  if (request.method === "GET") return { fields, raw: "", error: "" };

  const header = request.headers.get("Content-Type") || "";
  const type = header.toLowerCase();
  let raw = "";
  try {
    raw = await request.text();
    const trimmed = raw.trim();
    if (!trimmed) return { fields, raw, error: "" };

    if (type.includes("multipart/form-data")) {
      const form = await new Response(raw, { headers: { "Content-Type": header } }).formData();
      for (const [key, value] of form) {
        if (typeof value === "string") fields[key] = value;
      }
    } else if (type.includes("application/json") || trimmed.startsWith("{")) {
      const body = JSON.parse(trimmed);
      if (body && typeof body === "object") Object.assign(fields, body);
    } else if (trimmed.includes("=")) {
      // URL-encoded form, or a RAW body that looks like one.
      for (const [key, value] of new URLSearchParams(trimmed)) fields[key] = value;
    }
    return { fields, raw, error: "" };
  } catch (err) {
    return { fields, raw, error: err.message };
  }
}

/** Pick the SMS fields out of whatever arrived. Key names are matched case-insensitively. */
function toSms(input) {
  const f = {};
  for (const [key, value] of Object.entries(input)) f[key.trim().toLowerCase()] = value;
  const str = (v) => (v === undefined || v === null ? "" : String(v).trim());
  let text = str(f.text);
  if (str(f.text_b64)) {
    try {
      text = decodeBase64Utf8(str(f.text_b64));
    } catch {
      // Not valid Base64: keep the raw text if there is one, otherwise show what arrived.
      text = text || `(couldn't decode text_b64: ${str(f.text_b64).slice(0, 500)})`;
    }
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
  // trim(): a space or line break pasted along with a secret breaks the Telegram call.
  const api = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}/sendMessage`;

  // Long SMS (up to 64 KB) are split into Telegram-sized chunks.
  for (let i = 0; i < text.length; i += TELEGRAM_LIMIT) {
    const res = await fetch(api, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: env.TELEGRAM_CHAT_ID.trim(),
        text: text.slice(i, i + TELEGRAM_LIMIT),
        disable_web_page_preview: true,
      }),
    });
    if (!res.ok) {
      throw new Error(`Telegram API ${res.status}: ${await res.text()}`);
    }
  }
}

/** Send a problem report to Telegram; never throws, so it can't hide the original error. */
async function warn(env, text) {
  try {
    await sendToTelegram(env, text);
  } catch (err) {
    console.error("Warning not delivered:", err.message, "|", text);
  }
}

/** Plain-text report of what works and what doesn't. Never prints secret values. */
async function selfTest(env) {
  const out = ["SMS receiver self-test", ""];
  const tokenSet = Boolean(env.TELEGRAM_BOT_TOKEN);
  const chatSet = Boolean(env.TELEGRAM_CHAT_ID);
  out.push(`TELEGRAM_BOT_TOKEN set: ${tokenSet ? "yes" : "NO"}`);
  out.push(`TELEGRAM_CHAT_ID set:   ${chatSet ? "yes" : "NO"}`);
  out.push(`ALLOWED_IPS: ${env.ALLOWED_IPS ? env.ALLOWED_IPS : "(empty, no IP check)"}`);
  out.push("");
  if (!tokenSet || !chatSet) {
    out.push("FIX: add the missing secret under Worker > Settings > Variables and Secrets, then redeploy.");
    return out.join("\n");
  }

  const api = `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}`;

  const me = await fetch(`${api}/getMe`).then((r) => r.json()).catch((e) => ({ ok: false, description: e.message }));
  if (!me.ok) {
    out.push(`Bot token: FAILED (${me.description})`);
    out.push("FIX: get the current token from @BotFather (/mybots > your bot > API Token) and replace TELEGRAM_BOT_TOKEN.");
    return out.join("\n");
  }
  out.push(`Bot token: OK (bot is @${me.result.username})`);

  const sent = await fetch(`${api}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID.trim(), text: "✅ SMS receiver self-test: Telegram works." }),
  }).then((r) => r.json()).catch((e) => ({ ok: false, description: e.message }));
  if (!sent.ok) {
    out.push(`Send to chat: FAILED (${sent.description})`);
    out.push(
      `FIX: open @${me.result.username} in Telegram and press Start / send "hi", then check TELEGRAM_CHAT_ID ` +
        `(open https://api.telegram.org/bot<TOKEN>/getUpdates and copy "chat":{"id":...}).`
    );
    return out.join("\n");
  }
  out.push("Send to chat: OK, check Telegram for the test message.");
  out.push("");
  out.push("Telegram side works. If real SMS still don't arrive, check DIDWW > Inbound SMS logs for the status code DIDWW got.");
  return out.join("\n");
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

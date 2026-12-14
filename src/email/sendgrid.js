// SendGrid (Twilio SendGrid) Mail Send API v3.
//   POST https://api.sendgrid.com/v3/mail/send   → 202 Accepted, X-Message-Id header
// Needs an API key with the "Mail Send" permission, and a sender on a domain authenticated in
// that SendGrid account.

/**
 * Why a send failed, so the sender knows what to do next:
 *   'auth'      the API key is wrong or lacks permission: stop the run, retry nothing yet
 *   'rejected'  SendGrid refused this message (e.g. a bad address): don't retry it
 *   'transient' rate limit, SendGrid error or network problem: retry later
 */
export class EmailSendError extends Error {
  constructor(message, { kind, status = null } = {}) {
    super(message);
    this.name = "EmailSendError";
    this.kind = kind;
    this.status = status;
  }
}

/**
 * @param {{ apiKey: string, baseUrl?: string, fetch?: typeof fetch, sandbox?: boolean, timeoutMs?: number }} options
 *   sandbox: SendGrid checks the request but delivers nothing (to test the key and settings)
 */
export function createSendGridClient({
  apiKey, baseUrl = "https://api.sendgrid.com", fetch: fetchFn = globalThis.fetch, sandbox = false, timeoutMs = 30_000,
}) {
  if (!apiKey) throw new Error("SendGrid apiKey is required");
  baseUrl = String(baseUrl).replace(/\/+$/, "");

  /**
   * Send one email.
   * @param {{ to: string[], from: { email: string, name?: string }, replyTo?: string|null,
   *           subject: string, text: string, html: string, categories?: string[],
   *           customArgs?: Record<string, string|number> }} message
   * @returns {Promise<{ messageId: string|null, status: number }>}
   */
  async function send(message) {
    let res;
    try {
      res = await fetchFn(`${baseUrl}/v3/mail/send`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify(mailBody(message, sandbox)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new EmailSendError(`Cannot reach SendGrid: ${err.message}`, { kind: "transient" });
    }
    if (res.ok) return { messageId: res.headers?.get?.("x-message-id") ?? null, status: res.status };

    const detail = await errorText(res);
    const kind = res.status === 401 || res.status === 403 ? "auth"
      : res.status === 429 || res.status >= 500 ? "transient"
        : "rejected";
    const what = kind === "auth" ? "SendGrid refused the API key" : "SendGrid did not accept the email";
    throw new EmailSendError(`${what} (HTTP ${res.status}): ${detail}`, { kind, status: res.status });
  }

  return { send };
}

/** The JSON body SendGrid expects. Plain text must come before HTML. */
export function mailBody(m, sandbox = false) {
  const body = {
    personalizations: [{ to: m.to.map(email => ({ email })) }],
    from: m.from.name ? { email: m.from.email, name: m.from.name } : { email: m.from.email },
    subject: m.subject,
    content: [{ type: "text/plain", value: m.text }, { type: "text/html", value: m.html }],
    // No click or open tracking: links go straight to FedEx, and there is no tracking pixel.
    tracking_settings: {
      click_tracking: { enable: false, enable_text: false },
      open_tracking: { enable: false },
      subscription_tracking: { enable: false },
    },
    mail_settings: { sandbox_mode: { enable: !!sandbox } },
  };
  if (m.replyTo) body.reply_to = { email: m.replyTo };
  if (m.categories?.length) body.categories = m.categories.slice(0, 10).map(String);
  if (m.customArgs) {
    body.custom_args = Object.fromEntries(Object.entries(m.customArgs).map(([k, v]) => [k, String(v)]));
  }
  return body;
}

async function errorText(res) {
  try {
    const body = await res.json();
    const messages = (body?.errors ?? []).map(e => (e.field ? `${e.message} (${e.field})` : e.message)).filter(Boolean);
    return messages.length ? messages.join("; ") : "no details";
  } catch {
    return "no details";
  }
}

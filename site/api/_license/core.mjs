// Coding Ledger Pro license delivery.
//
// Stripe is the only record of who paid. There is no database here: a key is
// recomputed from the Stripe purchase every time it is needed, and Ed25519
// signatures are deterministic, so the same purchase always gives the same key.
// No secret belongs in this file. See docs/license-delivery.md.

import {
  createHash, createHmac, createPrivateKey, createPublicKey, sign, timingSafeEqual,
} from "node:crypto";

// Must match LICENSE_PUBKEY_HEX in coding_ledger.py. A test checks that it does.
export const LICENSE_PUBKEY_HEX =
  "ed3908727b13a8bc31638d05c1246f7ca9b2a41b87bd1d7b9dfd270f5ed8e105";

// The public buy links. Sessions from any other product on the same Stripe
// account do not match and are ignored.
export const YEARLY_LINK = "https://buy.stripe.com/4gMeVd3PA3Oc3Ut0eQ6c000";
export const LIFETIME_LINK = "https://buy.stripe.com/7sY7sLeue70o9eNe5G6c001";

export const SITE_URL = "https://coding-ledger.vercel.app";
export const SUPPORT_EMAIL = "support@execlayer.io";

// A renewal charge can take a few days to clear, so a yearly key outlives the
// paid period by this much.
export const GRACE_DAYS = 7;

const STRIPE_API = "https://api.stripe.com/v1";
const STRIPE_VERSION = "2026-12-16.endive";
const RESEND_API = "https://api.resend.com/emails";
const SIGNATURE_TOLERANCE_SECONDS = 300;
const REQUEST_TIMEOUT_MS = 10_000;
const PLAN_INVOICE_REASONS = new Set(["subscription_create", "subscription_cycle"]);
const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export class ConfigError extends Error {}

export class ApiError extends Error {
  constructor(service, status, code) {
    super(`${service} request failed (${status}${code ? ` ${code}` : ""})`);
    this.service = service;
    this.status = status;
    this.code = code;
  }
}

// ------------------------------------------------------------ configuration

export function loadConfig(env = process.env, { webhook = false } = {}) {
  const need = ["STRIPE_API_KEY", "RESEND_API_KEY", "LICENSE_SIGNING_KEY"];
  if (webhook) need.push("STRIPE_WEBHOOK_SECRET");
  const missing = need.filter((name) => !env[name]?.trim());
  if (missing.length) throw new ConfigError(`missing settings: ${missing.join(", ")}`);
  return {
    stripeKey: env.STRIPE_API_KEY.trim(),
    webhookSecret: env.STRIPE_WEBHOOK_SECRET?.trim(),
    resendKey: env.RESEND_API_KEY.trim(),
    signer: createSigner(env.LICENSE_SIGNING_KEY,
      env.LICENSE_PUBKEY_HEX?.trim() || LICENSE_PUBKEY_HEX),
    from: env.LICENSE_FROM?.trim() || "Coding Ledger <licenses@execlayer.io>",
    links: {
      yearly: env.LICENSE_YEARLY_LINK?.trim() || YEARLY_LINK,
      lifetime: env.LICENSE_LIFETIME_LINK?.trim() || LIFETIME_LINK,
    },
  };
}

// ----------------------------------------------------------------- licenses

const b64url = (data) => Buffer.from(data).toString("base64url");
const isoDate = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);

export function createSigner(seedHex, expectedPubkeyHex) {
  if (!/^[0-9a-f]{64}$/i.test(seedHex?.trim() ?? "")) {
    throw new ConfigError("LICENSE_SIGNING_KEY must be 64 hex characters");
  }
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seedHex.trim(), "hex")]),
    format: "der",
    type: "pkcs8",
  });
  const raw = createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32);
  // Signing with the wrong key would mail buyers a license the app rejects.
  if (raw.toString("hex") !== expectedPubkeyHex.toLowerCase()) {
    throw new ConfigError("LICENSE_SIGNING_KEY does not match the public key in the app");
  }
  return (payload) => sign(null, payload, key);
}

export function makeLicense(signer, { email, issued, expires }) {
  // Same fields and key order as tools/sign_license.py.
  const payload = Buffer.from(JSON.stringify({ email, expires, issued, plan: "pro", v: 1 }));
  return `${b64url(payload)}.${b64url(signer(payload))}`;
}

// --------------------------------------------------------- webhook signature

export function verifyStripeSignature(body, header, secret, nowSeconds) {
  let timestamp;
  const candidates = [];
  for (const part of (header ?? "").split(",")) {
    const at = part.indexOf("=");
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t") timestamp = value;
    else if (name === "v1") candidates.push(value);
  }
  if (!/^\d+$/.test(timestamp ?? "") || !candidates.length) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest();
  return candidates.some((value) => {
    if (!/^[0-9a-f]{64}$/i.test(value)) return false;
    return timingSafeEqual(Buffer.from(value, "hex"), expected);
  });
}

// ------------------------------------------------------------------- Stripe

export function createStripe(apiKey, fetchImpl = fetch) {
  async function call(method, path, params = []) {
    const form = new URLSearchParams(params);
    const query = method === "GET" && params.length ? `?${form}` : "";
    const response = await fetchImpl(`${STRIPE_API}${path}${query}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Stripe-Version": STRIPE_VERSION,
        ...(method === "POST" && { "Content-Type": "application/x-www-form-urlencoded" }),
      },
      body: method === "POST" ? form.toString() : undefined,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new ApiError("Stripe", response.status, data.error?.code);
    return data;
  }

  async function* pages(path, params) {
    let after = [];
    for (;;) {
      const page = await call("GET", path, [...params, ["limit", "100"], ...after]);
      yield* page.data;
      if (!page.has_more || !page.data.length) return;
      after = [["starting_after", page.data.at(-1).id]];
    }
  }

  return {
    session: (id) => call("GET", `/checkout/sessions/${encodeURIComponent(id)}`),
    sessionsByEmail: (email) => pages("/checkout/sessions", [["customer_details[email]", email]]),
    sessionsByLink: (id) => pages("/checkout/sessions",
      [["payment_link", id], ["status", "complete"]]),
    sessionForSubscription: async (id) => (await call("GET", "/checkout/sessions",
      [["subscription", id], ["limit", "1"]])).data[0],
    markSent: (id, when) => call("POST", `/checkout/sessions/${encodeURIComponent(id)}`,
      [["metadata[license_emailed_at]", when]]),
    paymentLink: (id) => call("GET", `/payment_links/${encodeURIComponent(id)}`),
    paymentLinks: () => pages("/payment_links", []),
    invoice: (id) => call("GET", `/invoices/${encodeURIComponent(id)}`),
    paidInvoices: (subscription) => pages("/invoices",
      [["subscription", subscription], ["status", "paid"], ["expand[]", "data.payments"]]),
    paymentIntent: (id) => call("GET", `/payment_intents/${encodeURIComponent(id)}`,
      [["expand[]", "latest_charge"]]),
    charge: (id) => call("GET", `/charges/${encodeURIComponent(id)}`),
  };
}

const idOf = (value) => (typeof value === "string" ? value : value?.id ?? null);

// ------------------------------------------------------------- entitlements

/** "yearly", "lifetime", or null when the session belongs to another product. */
export async function planFor(stripe, session, links) {
  const linkId = idOf(session.payment_link);
  if (!linkId) return null;
  const { url } = await stripe.paymentLink(linkId);
  if (url === links.yearly) return "yearly";
  if (url === links.lifetime) return "lifetime";
  return null;
}

const chargeIsGood = (charge) => !charge || (!charge.refunded && !charge.disputed);

async function paymentIsGood(stripe, paymentIntentId) {
  if (!paymentIntentId) return true; // nothing was charged, for example a full discount
  return chargeIsGood((await stripe.paymentIntent(paymentIntentId)).latest_charge);
}

async function invoiceIsGood(stripe, invoice) {
  for (const { payment, status } of invoice.payments?.data ?? []) {
    if (status !== "paid") continue;
    if (payment.payment_intent) {
      if (!await paymentIsGood(stripe, idOf(payment.payment_intent))) return false;
    } else if (payment.charge) {
      if (!chargeIsGood(await stripe.charge(idOf(payment.charge)))) return false;
    }
  }
  return true;
}

/**
 * What this purchase is worth right now, read fresh from Stripe.
 * Returns { email, issued, expires } or { reason } when there is no license to give.
 */
export async function entitlementFor(stripe, session, plan, nowSeconds) {
  const email = session.customer_details?.email;
  if (session.status !== "complete") return { reason: "checkout not complete" };
  if (!email) return { reason: "no buyer email" };

  if (plan === "lifetime") {
    if (!["paid", "no_payment_required"].includes(session.payment_status)) {
      return { reason: "payment pending" };
    }
    if (!await paymentIsGood(stripe, idOf(session.payment_intent))) {
      return { reason: "refunded or disputed" };
    }
    return { email, issued: isoDate(session.created), expires: null };
  }

  // Yearly: use the newest paid, unrefunded period. The subscription's own
  // period moves forward even when the renewal charge fails, so it is not used.
  let best = null;
  let sawPaid = false;
  for await (const invoice of stripe.paidInvoices(idOf(session.subscription))) {
    if (!PLAN_INVOICE_REASONS.has(invoice.billing_reason)) continue;
    sawPaid = true;
    const period = invoice.lines.data.reduce(
      (latest, line) => (!latest || line.period.end > latest.end ? line.period : latest), null);
    if (!period || (best && period.end <= best.end)) continue;
    if (await invoiceIsGood(stripe, invoice)) best = period;
  }
  if (!best) return { reason: sawPaid ? "refunded or disputed" : "payment pending" };
  const expires = isoDate(best.end + GRACE_DAYS * 86_400);
  if (expires < isoDate(nowSeconds)) return { reason: "expired" };
  return { email, issued: isoDate(best.start), expires };
}

// -------------------------------------------------------------------- email

const escapeHtml = (text) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

const INTRO = {
  purchase: "Thank you for buying Coding Ledger Pro. Your license key is below and in the attached file.",
  renewal: "Your Coding Ledger Pro plan renewed. Here is the key for the new year. Install it the same way as the last one.",
  resend: "You asked for your Coding Ledger Pro license key again. It is below and in the attached file.",
};
const SUBJECT = {
  purchase: "Your Coding Ledger Pro license key",
  renewal: "Your Coding Ledger Pro key for the new year",
  resend: "Your Coding Ledger Pro license key, sent again",
};

export function licenseEmail(kind, license, expires) {
  const until = expires
    ? `This key works through ${expires}. If your plan renews, we will email a new key.`
    : "This key does not expire.";
  const command = `coding-ledger license install '${license}'`;
  const text = [
    INTRO[kind], "",
    "Install it by running this in your terminal:", "", command, "",
    "Or save the attached file and give its path instead:", "",
    "coding-ledger license install path/to/coding-ledger-license.txt", "",
    until, "",
    `Lost it later? Ask for it again at ${SITE_URL}/license.`,
    `Questions or refunds: ${SUPPORT_EMAIL}`, "",
    "ExecLayer Inc.",
  ].join("\n");
  const pre = (value) => `<pre style="white-space:pre-wrap;word-break:break-all;background:#f3f1ea;padding:12px">${escapeHtml(value)}</pre>`;
  const html = [
    `<p>${INTRO[kind]}</p>`,
    "<p>Install it by running this in your terminal:</p>", pre(command),
    "<p>Or save the attached file and give its path instead:</p>",
    pre("coding-ledger license install path/to/coding-ledger-license.txt"),
    `<p>${until}</p>`,
    `<p>Lost it later? Ask for it again at <a href="${SITE_URL}/license">${SITE_URL}/license</a>.<br>`,
    `Questions or refunds: ${SUPPORT_EMAIL}</p>`,
    "<p>ExecLayer Inc.</p>",
  ].join("\n");
  return { subject: SUBJECT[kind], text, html };
}

/** Returns false when Resend already sent this message in the last 24 hours. */
export async function sendLicense(config, fetchImpl, { kind, email, license, expires, onceKey }) {
  const response = await fetchImpl(RESEND_API, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.resendKey}`,
      "Content-Type": "application/json",
      "Idempotency-Key": onceKey,
    },
    body: JSON.stringify({
      from: config.from,
      to: [email],
      reply_to: SUPPORT_EMAIL,
      ...licenseEmail(kind, license, expires),
      attachments: [{
        filename: "coding-ledger-license.txt",
        content: Buffer.from(`${license}\n`).toString("base64"),
      }],
    }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (response.ok) return true;
  const data = await response.json().catch(() => ({}));
  // Same key, different wording: the first message already went out.
  if (response.status === 409 && data.name === "invalid_idempotent_request") return false;
  throw new ApiError("Resend", response.status, data.name);
}

// --------------------------------------------------------------- operations

/** Send the first key for a checkout session, once. */
export async function fulfillSession(ctx, sessionId) {
  const { stripe, config, fetchImpl, now } = ctx;
  const session = await stripe.session(sessionId);
  const plan = await planFor(stripe, session, config.links);
  if (!plan) return "ignored: another product";
  if (session.metadata?.license_emailed_at) return "already sent";
  const grant = await entitlementFor(stripe, session, plan, now());
  if (grant.reason) return `not sent: ${grant.reason}`;
  await sendLicense(config, fetchImpl, {
    kind: "purchase", ...grant, license: makeLicense(config.signer, grant),
    onceKey: `coding-ledger-purchase/${session.id}`,
  });
  await stripe.markSent(session.id, new Date(now() * 1000).toISOString());
  return "sent";
}

/** Handle a paid subscription invoice: the first one, or a yearly renewal. */
export async function fulfillInvoice(ctx, invoiceId) {
  const { stripe, config, fetchImpl, now } = ctx;
  const invoice = await stripe.invoice(invoiceId);
  if (!PLAN_INVOICE_REASONS.has(invoice.billing_reason)) return "ignored: not a plan payment";
  const subscription = idOf(invoice.parent?.subscription_details?.subscription);
  const session = subscription && await stripe.sessionForSubscription(subscription);
  if (!session) return "ignored: another product";
  if (await planFor(stripe, session, config.links) !== "yearly") return "ignored: another product";
  // A slow first payment can land after checkout, so treat it as the purchase.
  if (invoice.billing_reason === "subscription_create") return fulfillSession(ctx, session.id);
  const grant = await entitlementFor(stripe, session, "yearly", now());
  if (grant.reason) return `not sent: ${grant.reason}`;
  // The buyer may have changed their billing email since the first purchase.
  const email = invoice.customer_email || grant.email;
  await sendLicense(config, fetchImpl, {
    kind: "renewal", email, expires: grant.expires,
    license: makeLicense(config.signer, { ...grant, email }),
    onceKey: `coding-ledger-renewal/${invoice.id}`,
  });
  return "sent";
}

/** Email the best current key for an address. The caller never learns the result. */
export async function resendLicense(ctx, typedEmail) {
  const { stripe, config, fetchImpl, now } = ctx;
  let best = null;
  const seen = new Set();
  for (const email of new Set([typedEmail, typedEmail.toLowerCase()])) {
    for await (const session of stripe.sessionsByEmail(email)) {
      if (seen.has(session.id)) continue;
      seen.add(session.id);
      const plan = await planFor(stripe, session, config.links);
      if (!plan) continue;
      const grant = await entitlementFor(stripe, session, plan, now());
      if (grant.reason) continue;
      const rank = grant.expires ?? "9999-12-31";
      if (!best || rank > best.rank) best = { ...grant, rank };
    }
  }
  if (!best) return "nothing to send";
  // One message per address per day. Resend drops repeats with the same key.
  const day = isoDate(now());
  const address = createHash("sha256").update(best.email.toLowerCase()).digest("hex");
  await sendLicense(config, fetchImpl, {
    kind: "resend", email: best.email, expires: best.expires,
    license: makeLicense(config.signer, best),
    onceKey: `coding-ledger-resend/${address}/${day}`,
  });
  return "sent";
}

export function createContext(config, { fetchImpl = fetch, now } = {}) {
  return {
    config,
    fetchImpl,
    now: now ?? (() => Math.floor(Date.now() / 1000)),
    stripe: createStripe(config.stripeKey, fetchImpl),
  };
}

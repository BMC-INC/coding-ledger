import {
  ConfigError, createContext, fulfillInvoice, fulfillSession, loadConfig,
  resendLicense, verifyStripeSignature,
} from "./core.mjs";

const MAX_WEBHOOK_BYTES = 1_000_000;
const MAX_FORM_BYTES = 2_000;
// Hides whether an address has a purchase behind it: most lookups finish sooner.
const MIN_RESEND_MS = 2_500;
const EMAIL = /^[^\s@<>",;]{1,64}@[^\s@<>",;]{1,190}\.[^\s@<>",;.]{2,}$/;

const json = (status, body) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

// Logs never carry emails, keys or request bodies.
function logFailure(where, error) {
  const detail = error instanceof ConfigError || error?.service ? error.message : error?.name;
  console.error(`${where}: ${detail ?? "unknown error"}`);
}

export function createWebhookHandler(options = {}) {
  return async function handleWebhook(request) {
    let ctx;
    try {
      ctx = createContext(loadConfig(options.env, { webhook: true }), options);
    } catch (error) {
      logFailure("webhook setup", error);
      return json(500, { error: "not configured" });
    }

    const body = await request.text();
    if (body.length > MAX_WEBHOOK_BYTES) return json(413, { error: "too large" });
    if (!verifyStripeSignature(body, request.headers.get("stripe-signature"),
      ctx.config.webhookSecret, ctx.now())) {
      return json(400, { error: "invalid signature" });
    }

    let event;
    try {
      event = JSON.parse(body);
    } catch {
      return json(400, { error: "invalid body" });
    }

    // Only the type and id come from the event. Everything else is read fresh
    // from Stripe, so late, repeated or out-of-order events are safe.
    const id = event.data?.object?.id;
    try {
      let result = "ignored: event type";
      if (event.type === "checkout.session.completed"
          || event.type === "checkout.session.async_payment_succeeded") {
        result = await fulfillSession(ctx, id);
      } else if (event.type === "invoice.paid") {
        result = await fulfillInvoice(ctx, id);
      }
      console.log(`webhook ${event.id} ${event.type}: ${result}`);
      return json(200, { result });
    } catch (error) {
      logFailure(`webhook ${event.id}`, error);
      return json(500, { error: "delivery failed, retry" }); // Stripe tries again
    }
  };
}

export function createResendHandler(options = {}) {
  const minMs = options.minMs ?? MIN_RESEND_MS;
  return async function handleResend(request) {
    if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
      return json(415, { error: "send JSON" });
    }
    const body = await request.text();
    if (body.length > MAX_FORM_BYTES) return json(413, { error: "too large" });
    let email;
    try {
      email = JSON.parse(body)?.email;
    } catch {
      return json(400, { error: "invalid body" });
    }
    email = typeof email === "string" ? email.trim() : "";
    if (!EMAIL.test(email)) return json(400, { error: "enter a valid email address" });

    let ctx;
    try {
      ctx = createContext(loadConfig(options.env), options);
    } catch (error) {
      logFailure("resend setup", error);
      return json(503, { error: "not available right now" });
    }

    const pause = new Promise((resolve) => { setTimeout(resolve, minMs); });
    try {
      await resendLicense(ctx, email);
    } catch (error) {
      logFailure("resend", error);
    }
    await pause;
    // The same answer whether or not there was a purchase.
    return json(200, { ok: true });
  };
}

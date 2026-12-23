// Run with: node --test tests/license_delivery.test.mjs
// Stripe and Resend are replaced by an in-memory fake. No network is used.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHmac, createPublicKey, createPrivateKey, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  createContext, createSigner, LICENSE_PUBKEY_HEX, LIFETIME_LINK, loadConfig, YEARLY_LINK,
} from "../site/api/_license/core.mjs";
import { createResendHandler, createWebhookHandler } from "../site/api/_license/handlers.mjs";
import { backfill } from "../tools/license_backfill.mjs";

const root = new URL("..", import.meta.url).pathname;
const seed = randomBytes(32).toString("hex");
const pubkey = createPublicKey(createPrivateKey({
  key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), Buffer.from(seed, "hex")]),
  format: "der", type: "pkcs8",
})).export({ format: "der", type: "spki" }).subarray(-32).toString("hex");

const env = {
  STRIPE_API_KEY: "rk_test_x", RESEND_API_KEY: "re_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
  LICENSE_SIGNING_KEY: seed, LICENSE_PUBKEY_HEX: pubkey,
};
const day = 86_400;
const NOW = Date.UTC(2027, 0, 15) / 1000;

function world() {
  const state = {
    sessions: {}, invoices: {}, intents: {}, mail: [], onceKeys: new Map(), failMail: 0, calls: [],
    links: {
      plink_year: { id: "plink_year", url: YEARLY_LINK },
      plink_life: { id: "plink_life", url: LIFETIME_LINK },
      plink_other: { id: "plink_other", url: "https://buy.stripe.com/other" },
    },
  };
  const reply = (data, status = 200) => Response.json(data, { status });
  const list = (data) => reply({ data, has_more: false });
  state.fetchImpl = async (input, init) => {
    const url = new URL(input);
    state.calls.push(`${init.method} ${url.pathname}`);
    if (url.host === "api.resend.com") {
      if (state.failMail) { state.failMail -= 1; return reply({ name: "application_error" }, 500); }
      const key = init.headers["Idempotency-Key"];
      if (state.onceKeys.has(key)) {
        return state.onceKeys.get(key) === init.body ? reply({ id: "same" })
          : reply({ name: "invalid_idempotent_request" }, 409);
      }
      state.onceKeys.set(key, init.body);
      state.mail.push(JSON.parse(init.body));
      return reply({ id: "new" });
    }
    assert.equal(url.host, "api.stripe.com");
    assert.equal(init.headers.Authorization, "Bearer rk_test_x");
    const [, , kind, a, b] = url.pathname.split("/");
    const q = url.searchParams;
    if (kind === "checkout" && b) {
      const session = state.sessions[b];
      if (init.method === "POST") {
        session.metadata.license_emailed_at = new URLSearchParams(init.body).get("metadata[license_emailed_at]");
      }
      return session ? reply(session) : reply({ error: { code: "resource_missing" } }, 404);
    }
    if (kind === "checkout") {
      return list(Object.values(state.sessions).filter((s) =>
        (!q.get("customer_details[email]") || s.customer_details?.email === q.get("customer_details[email]"))
        && (!q.get("payment_link") || s.payment_link === q.get("payment_link"))
        && (!q.get("subscription") || s.subscription === q.get("subscription"))));
    }
    if (kind === "payment_links") return a ? reply(state.links[a]) : list(Object.values(state.links));
    if (kind === "payment_intents") return reply(state.intents[a]);
    if (kind === "invoices" && a) return reply(state.invoices[a]);
    if (kind === "invoices") {
      return list(Object.values(state.invoices).filter((i) => i.status === "paid"
        && i.parent.subscription_details.subscription === q.get("subscription")));
    }
    throw new Error(`unexpected call ${url}`);
  };
  state.options = { env, fetchImpl: state.fetchImpl, now: () => state.now ?? NOW, minMs: 0 };
  return state;
}

function addLifetime(state, id = "cs_life", email = "buyer@example.com") {
  state.intents[`pi_${id}`] = { latest_charge: { refunded: false, disputed: false } };
  state.sessions[id] = {
    id, status: "complete", payment_status: "paid", payment_link: "plink_life", subscription: null,
    payment_intent: `pi_${id}`, created: NOW, metadata: {}, customer_details: { email },
  };
  return state.sessions[id];
}

function addInvoice(state, id, sub, start, reason) {
  state.intents[`pi_${id}`] = { latest_charge: { refunded: false, disputed: false } };
  state.invoices[id] = {
    id, status: "paid", billing_reason: reason, customer_email: "year@example.com",
    parent: { subscription_details: { subscription: sub } },
    lines: { data: [{ period: { start, end: start + 365 * day } }] },
    payments: { data: [{ status: "paid", payment: { type: "payment_intent", payment_intent: `pi_${id}` } }] },
  };
}

function addYearly(state) {
  state.sessions.cs_year = {
    id: "cs_year", status: "complete", payment_status: "paid", payment_link: "plink_year",
    subscription: "sub_1", payment_intent: null, created: NOW, metadata: {},
    customer_details: { email: "year@example.com" },
  };
  addInvoice(state, "in_1", "sub_1", NOW, "subscription_create");
}

function deliver(state, type, id, { secret = env.STRIPE_WEBHOOK_SECRET, at } = {}) {
  const body = JSON.stringify({ id: `evt_${id}`, type, data: { object: { id } } });
  const t = at ?? state.options.now();
  const v1 = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  return createWebhookHandler(state.options)(new Request("https://x.test/api/stripe-webhook", {
    method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${"0".repeat(64)},v1=${v1},v0=ab,secret=whsec_**` },
  }));
}

const ask = (state, email, headers = { "content-type": "application/json" }) =>
  createResendHandler(state.options)(new Request("https://x.test/api/resend-license", {
    method: "POST", headers, body: JSON.stringify({ email }),
  }));

const keyIn = (mail) => Buffer.from(mail.attachments[0].content, "base64").toString().trim();

// The app's own Python code is the judge of whether a key works.
function appSays(license, today = "2027-01-15") {
  const code = "import json,sys; sys.path.insert(0, sys.argv[1]); import coding_ledger as c; "
    + "print(json.dumps(c.license_state(sys.argv[2], pubkey_hex=sys.argv[3], today=sys.argv[4])))";
  return JSON.parse(execFileSync("python3", ["-c", code, root, license, pubkey, today]).toString());
}

test("the built-in public key and buy links match the app and the site", () => {
  const app = readFileSync(`${root}/coding_ledger.py`, "utf8");
  assert.ok(app.includes(`LICENSE_PUBKEY_HEX = "${LICENSE_PUBKEY_HEX}"`));
  for (const file of ["site/index.html", "docs/reference.md"]) {
    const text = readFileSync(`${root}/${file}`, "utf8");
    assert.ok(text.includes(YEARLY_LINK) && text.includes(LIFETIME_LINK), file);
  }
});

test("a signing key that does not match the app is refused", () => {
  assert.throws(() => createSigner(seed, LICENSE_PUBKEY_HEX), /does not match/);
  assert.throws(() => createSigner("abc", pubkey), /64 hex/);
});

test("a lifetime purchase emails a key the app accepts, once", async () => {
  const state = world();
  addLifetime(state);
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await deliver(state, "checkout.session.completed", "cs_life")).status, 200);
  }
  assert.equal(state.mail.length, 1);
  assert.deepEqual(state.mail[0].to, ["buyer@example.com"]);
  const verdict = appSays(keyIn(state.mail[0]));
  assert.equal(verdict.status, "valid");
  assert.equal(verdict.plan, "pro");
  assert.equal(verdict.expires, null);
  assert.ok(state.mail[0].text.includes(keyIn(state.mail[0])));
  assert.ok(state.sessions.cs_life.metadata.license_emailed_at);
});

test("two copies of an event at the same moment send one email", async () => {
  const state = world();
  addLifetime(state);
  const results = await Promise.all([1, 2].map(() => deliver(state, "checkout.session.completed", "cs_life")));
  assert.deepEqual(results.map((r) => r.status), [200, 200]);
  assert.equal(state.mail.length, 1);
});

test("a yearly purchase expires after the paid year plus the grace week", async () => {
  const state = world();
  addYearly(state);
  await deliver(state, "checkout.session.completed", "cs_year");
  await deliver(state, "invoice.paid", "in_1");
  assert.equal(state.mail.length, 1);
  const key = keyIn(state.mail[0]);
  assert.equal(appSays(key).expires, "2028-01-22");
  assert.equal(appSays(key, "2028-01-22").status, "valid");
  assert.equal(appSays(key, "2028-01-23").plan, "free");
});

test("a paid renewal emails a key for the new year", async () => {
  const state = world();
  addYearly(state);
  await deliver(state, "checkout.session.completed", "cs_year");
  state.now = NOW + 365 * day;
  addInvoice(state, "in_2", "sub_1", state.now, "subscription_cycle");
  state.invoices.in_2.customer_email = "new@example.com";
  await deliver(state, "invoice.paid", "in_2");
  assert.equal(state.mail.length, 2);
  assert.deepEqual(state.mail[1].to, ["new@example.com"]);
  assert.equal(appSays(keyIn(state.mail[1]), "2028-06-01").expires, "2029-01-21");
});

test("a first yearly payment that clears late is still delivered", async () => {
  const state = world();
  addYearly(state);
  state.invoices.in_1.status = "open";
  await deliver(state, "checkout.session.completed", "cs_year");
  assert.equal(state.mail.length, 0);
  state.invoices.in_1.status = "paid";
  await deliver(state, "invoice.paid", "in_1");
  assert.equal(state.mail.length, 1);
  assert.match(state.mail[0].subject, /^Your Coding Ledger Pro license key$/);
});

test("a pending lifetime payment waits for the money", async () => {
  const state = world();
  addLifetime(state).payment_status = "unpaid";
  await deliver(state, "checkout.session.completed", "cs_life");
  assert.equal(state.mail.length, 0);
  state.sessions.cs_life.payment_status = "paid";
  await deliver(state, "checkout.session.async_payment_succeeded", "cs_life");
  assert.equal(state.mail.length, 1);
});

test("sales of other products on the same Stripe account are ignored", async () => {
  const state = world();
  addLifetime(state).payment_link = "plink_other";
  await deliver(state, "checkout.session.completed", "cs_life");
  addLifetime(state, "cs_none").payment_link = null;
  await deliver(state, "checkout.session.completed", "cs_none");
  addInvoice(state, "in_other", "sub_other", NOW, "subscription_cycle");
  await deliver(state, "invoice.paid", "in_other");
  assert.equal(state.mail.length, 0);
});

test("a failed email returns an error so Stripe retries, then sends once", async () => {
  const state = world();
  addLifetime(state);
  state.failMail = 1;
  assert.equal((await deliver(state, "checkout.session.completed", "cs_life")).status, 500);
  assert.equal(state.sessions.cs_life.metadata.license_emailed_at, undefined);
  assert.equal((await deliver(state, "checkout.session.completed", "cs_life")).status, 200);
  assert.equal(state.mail.length, 1);
});

test("forged, stale and unsigned webhooks are refused before any Stripe call", async () => {
  const state = world();
  addLifetime(state);
  assert.equal((await deliver(state, "checkout.session.completed", "cs_life", { secret: "wrong" })).status, 400);
  assert.equal((await deliver(state, "checkout.session.completed", "cs_life", { at: NOW - 301 })).status, 400);
  const bare = new Request("https://x.test/", { method: "POST", body: "{}" });
  assert.equal((await createWebhookHandler(state.options)(bare)).status, 400);
  assert.equal(state.calls.length, 0);
});

test("missing settings fail closed", async () => {
  const state = world();
  state.options.env = { ...env, LICENSE_SIGNING_KEY: "" };
  assert.equal((await deliver(state, "checkout.session.completed", "cs_life")).status, 500);
  assert.equal((await ask(state, "buyer@example.com")).status, 503);
});

test("a lost key is sent again, at most once a day, only to the buyer's address", async () => {
  const state = world();
  addLifetime(state);
  await deliver(state, "checkout.session.completed", "cs_life");
  const first = keyIn(state.mail[0]);
  assert.equal((await ask(state, " Buyer@Example.com ")).status, 200);
  assert.equal((await ask(state, "buyer@example.com")).status, 200);
  assert.equal(state.mail.length, 2);
  assert.deepEqual(state.mail[1].to, ["buyer@example.com"]);
  assert.equal(keyIn(state.mail[1]), first);
  state.now = NOW + day;
  await ask(state, "buyer@example.com");
  assert.equal(state.mail.length, 3);
});

test("a stranger's address gets the same answer and no email", async () => {
  const state = world();
  addLifetime(state);
  const known = await ask(state, "buyer@example.com");
  const unknown = await ask(state, "stranger@example.com");
  assert.equal(known.status, unknown.status);
  assert.equal(await known.text(), await unknown.text());
  assert.equal(state.mail.length, 1);
});

test("a buyer with both plans is sent the lifetime key", async () => {
  const state = world();
  addYearly(state);
  addLifetime(state, "cs_life", "year@example.com");
  await ask(state, "year@example.com");
  assert.equal(appSays(keyIn(state.mail[0])).expires, null);
});

test("refunded and disputed purchases get no key by any route", async () => {
  for (const change of [{ refunded: true }, { disputed: true }]) {
    const state = world();
    addLifetime(state);
    addYearly(state);
    Object.assign(state.intents.pi_cs_life.latest_charge, change);
    Object.assign(state.intents.pi_in_1.latest_charge, change);
    await deliver(state, "checkout.session.completed", "cs_life");
    await deliver(state, "checkout.session.completed", "cs_year");
    await ask(state, "buyer@example.com");
    await ask(state, "year@example.com");
    await backfill(createContext(loadConfig(env), state.options), { send: true, print: () => {} });
    assert.equal(state.mail.length, 0);
  }
});

test("refunding a renewal leaves the first paid year in place", async () => {
  const state = world();
  addYearly(state);
  state.now = NOW + 365 * day;
  addInvoice(state, "in_2", "sub_1", state.now, "subscription_cycle");
  state.intents.pi_in_2.latest_charge.refunded = true;
  await ask(state, "year@example.com");
  assert.equal(appSays(keyIn(state.mail[0]), "2028-01-15").expires, "2028-01-22");
  state.now += 30 * day;
  await ask(state, "year@example.com");
  assert.equal(state.mail.length, 1);
});

test("the resend form refuses bad input", async () => {
  const state = world();
  for (const bad of ["", "nope", "a@b", "a@b.com,c@d.com", null, "x".repeat(300)]) {
    assert.equal((await ask(state, bad)).status, 400, String(bad));
  }
  assert.equal((await ask(state, "a@b.com", { "content-type": "text/plain" })).status, 415);
  assert.equal((await ask(state, `${"x".repeat(3000)}@b.com`)).status, 413);
  assert.equal(state.calls.length, 0);
});

test("backfill lists unsent buyers, sends only when told, and never twice", async () => {
  const state = world();
  addLifetime(state);
  addYearly(state);
  addLifetime(state, "cs_other").payment_link = "plink_other";
  const ctx = createContext(loadConfig(env), state.options);
  const lines = [];
  assert.equal((await backfill(ctx, { print: (l) => lines.push(l) })).unsent, 2);
  assert.equal(state.mail.length, 0);
  assert.ok(!lines.some((l) => l.includes("cs_other") || l.startsWith("warning")));
  await backfill(ctx, { send: true, only: "cs_life", print: () => {} });
  assert.equal(state.mail.length, 1);
  await backfill(ctx, { send: true, print: () => {} });
  assert.equal((await backfill(ctx, { send: true, print: () => {} })).done, 2);
  assert.equal(state.mail.length, 2);
});

test("logs carry no addresses or keys", async () => {
  const state = world();
  addLifetime(state);
  const seen = [];
  const { log, error } = console;
  console.log = (...a) => seen.push(a.join(" "));
  console.error = (...a) => seen.push(a.join(" "));
  try {
    state.failMail = 1;
    await deliver(state, "checkout.session.completed", "cs_life");
    await deliver(state, "checkout.session.completed", "cs_life");
  } finally {
    Object.assign(console, { log, error });
  }
  assert.ok(seen.length >= 2);
  assert.ok(!seen.join("\n").includes("buyer@example.com"));
  assert.ok(!seen.join("\n").includes(keyIn(state.mail[0])));
});

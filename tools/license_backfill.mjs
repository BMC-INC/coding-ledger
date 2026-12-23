#!/usr/bin/env node
// Find Coding Ledger Pro buyers who paid and never got a key, and send it.
//
//   node tools/license_backfill.mjs           list every purchase, send nothing
//   node tools/license_backfill.mjs --send    email a key to each unsent buyer
//   node tools/license_backfill.mjs --send --only cs_live_...   just that one
//
// Needs STRIPE_API_KEY, RESEND_API_KEY and LICENSE_SIGNING_KEY in the
// environment. Buyers who were sent a key by hand also show as unsent.

import { pathToFileURL } from "node:url";
import {
  createContext, entitlementFor, fulfillSession, loadConfig, planFor,
} from "../site/api/_license/core.mjs";

export async function backfill(ctx, { send = false, only = null, print = console.log } = {}) {
  const { stripe, config } = ctx;
  const counts = { sent: 0, unsent: 0, skipped: 0, done: 0 };
  let found = 0;
  for await (const link of stripe.paymentLinks()) {
    if (!Object.values(config.links).includes(link.url)) continue;
    found += 1;
    for await (const session of stripe.sessionsByLink(link.id)) {
      if (only && session.id !== only) continue;
      const plan = await planFor(stripe, session, config.links);
      const who = `${session.id}  ${plan}  ${session.customer_details?.email ?? "no email"}`;
      if (session.metadata?.license_emailed_at) {
        counts.done += 1;
        print(`done     ${who}  ${session.metadata.license_emailed_at}`);
        continue;
      }
      const grant = await entitlementFor(stripe, session, plan, ctx.now());
      if (grant.reason) {
        counts.skipped += 1;
        print(`skipped  ${who}  ${grant.reason}`);
      } else if (send) {
        const result = await fulfillSession(ctx, session.id);
        counts.sent += 1;
        print(`${result.padEnd(8)} ${who}`);
      } else {
        counts.unsent += 1;
        print(`unsent   ${who}`);
      }
    }
  }
  if (found < 2) print(`warning: found ${found} of 2 payment links on this Stripe account`);
  print(`already sent ${counts.done}, unsent ${counts.unsent}, sent now ${counts.sent}, `
    + `skipped ${counts.skipped}`);
  return counts;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const onlyAt = args.indexOf("--only");
  const only = onlyAt >= 0 ? args[onlyAt + 1] : null;
  const known = args.every((arg, i) => arg === "--send" || arg === "--only"
    || (onlyAt >= 0 && i === onlyAt + 1));
  if (!known || (onlyAt >= 0 && !only?.startsWith("cs_"))) {
    console.error("usage: license_backfill.mjs [--send] [--only cs_...]");
    process.exit(2);
  }
  try {
    await backfill(createContext(loadConfig()), { send: args.includes("--send"), only });
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}

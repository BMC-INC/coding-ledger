# Pro license delivery

How a buyer gets a Coding Ledger Pro key, and how to run the service that sends it.

## What happens

1. A buyer pays through one of the two Stripe payment links.
2. Stripe calls `/api/stripe-webhook` on the site.
3. The webhook checks Stripe's signature, reads the purchase fresh from Stripe,
   signs a key and emails it through Resend, in the email and as an attached file.
4. The time of the email is saved on the Stripe checkout session as
   `license_emailed_at`.

The code is in `site/api/`. It has no dependencies and no database. Stripe is the
record of who paid, and the same purchase always produces the same key.

| Case | What the service does |
| --- | --- |
| Stripe repeats an event | Sends nothing if `license_emailed_at` is set. Resend also drops a repeat within 24 hours. |
| Email or Stripe fails | Returns an error, so Stripe retries for up to three days. |
| Payment clears late | Waits, then sends the key when Stripe reports the payment. |
| Yearly renewal is paid | Emails a new key for the new year. Each yearly key covers the paid period plus 7 days. |
| Refund or dispute | Sends no key, by any route. |
| Lost key | `/license` emails the key again, only to the address used at checkout, once a day. The page never says whether an address has a purchase. |
| Another product on the same Stripe account | Ignored. Only the two payment links count. |

**A key already sent cannot be switched off.** The app checks keys offline and
never contacts a server, so a refunded buyer's key keeps working on their computer
until its end date, and a lifetime key has none. Refunding a yearly plan in Stripe does
not cancel it, so cancel the subscription as well.

## Settings

Add these to the `coding-ledger` project in Vercel, for Production only, marked
sensitive. None of them belongs in this repository, which is public.

| Name | Value |
| --- | --- |
| `STRIPE_API_KEY` | A restricted key with the permissions below |
| `STRIPE_WEBHOOK_SECRET` | The signing secret Stripe shows for the webhook |
| `RESEND_API_KEY` | A Resend key with sending access for the sender's domain |
| `LICENSE_SIGNING_KEY` | The 64 characters in `~/.coding-ledger/license_signing_key` |
| `LICENSE_FROM` | Optional. The default is `Coding Ledger <licenses@execlayer.io>` |

The service refuses to start if the signing key does not match the public key built
into the app.

Stripe restricted key permissions: Checkout Sessions **write**; Payment Links, Invoices,
Payment Intents and Charges **read**; everything else none. Write access is only used to
save `license_emailed_at`.

Stripe webhook: `https://coding-ledger.vercel.app/api/stripe-webhook`, listening for
`checkout.session.completed`, `checkout.session.async_payment_succeeded` and
`invoice.paid`.

If the payment links ever change, update them in `site/index.html`, `docs/reference.md` and
`site/api/_license/core.mjs`. A test fails when they differ.

## Going live

1. Add the settings and create the webhook.
2. Deploy from the `site` folder with `vercel --prod`. Merging does not deploy.
3. Place a test order. To test without real money, use a Stripe sandbox with its own two
   payment links, and set `LICENSE_YEARLY_LINK` and `LICENSE_LIFETIME_LINK` to them in a
   preview deployment.
4. Run `coding-ledger license install` with the key from the email.
5. Check for earlier buyers, as below.

## Buyers who paid and never got a key

With `STRIPE_API_KEY`, `RESEND_API_KEY` and `LICENSE_SIGNING_KEY` set in your shell:

```bash
node tools/license_backfill.mjs                          # list, send nothing
node tools/license_backfill.mjs --send --only cs_live_x  # send to one buyer
node tools/license_backfill.mjs --send                   # send to every unsent buyer
```

Anyone who was sent a key by hand also shows as unsent. Sending again does no harm.

## Tests

```bash
node --test tests/license_delivery.test.mjs
```

Needs Node 22 or later and Python 3.10 or later. The tests replace Stripe and Resend with a local
fake, and check each key with the app's own license code.

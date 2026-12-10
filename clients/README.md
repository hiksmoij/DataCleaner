# DataCleaner customer portal

The portal has its own origin and receives account and license data. The public browser tool runs independently on GitHub Pages. The portal uses Cloudflare Workers and D1.

[Open the customer portal](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/)

Administrators issue an individual access code, set the validity date, revoke a license, or rotate a customer's access code. Rotation ends that customer's sessions. A customer with an active license can download a confirmation. The server checks the role, session expiry, and current license for every protected request. A revocation applies to existing sessions on their next protected request.

## Customer operations

1. Sign in at the portal with the administrator account. Search by all or part of the customer ID. Select the account to see effective access, Stripe payments for the current environment, and recent administrator actions.
2. Use **Ręczne uprawnienia do produktów** to grant or revoke access to one product or the suite. A blank date gives lifetime access. The DataCleaner license form continues to manage the original licenses.
3. Use **Zmień kod dostępu** for account recovery when the customer cannot recover with their own code. Give the new code privately to the customer. Rotation ends existing sessions and invalidates their previous recovery code.
4. Use **Zawieś konto** to end sessions and block sign-in. Restoring permits the customer to sign in again with their current code. Stripe manages billing and cancellation separately.
5. Use **Otwórz Stripe** for collection, receipts, refunds, and disputes. The customer uses **Manage subscription** in their shared account to manage renewal. Ending renewal keeps access until the paid period ends. A verified full refund or formal payment dispute removes the access that payment funded.

Subscription access is granted by a verified provider event. The account page refreshes its status while waiting for confirmation. A failed renewal does not extend the paid period.

Customers with an active license can open the browser cleaner from their account. The cleaner requests a license check before each new import. This request has no file name or contents, and the browser processes and exports the admitted file locally. Opening a new file requires an internet connection to check the license.

The [Invoice Extractor workspace](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/invoice/) shares this account. Active DataCleaner access includes Invoice Extractor. Administrators can issue standalone invoice or suite grants with a date or lifetime access. The [shared account page](https://datacleaner-clients.hiksmoij-datacleaner.workers.dev/invoice/account) shows product access and recovery settings. Stripe test checkout is disabled until sandbox settings are supplied.

## Test locally

Use Node.js 24 and run these commands from the repository root.

```sh
npm ci --prefix browser
npm ci --prefix clients
npm --prefix browser exec -- playwright install chromium
npm test --prefix clients
```

Tests create an isolated local D1 database and generate synthetic accounts in memory. Set `DATACLEANER_URL` to also exercise the public tool after revoking the customer license.

## Deploy and activate the administrator

Install dependencies in `browser` and `clients`, then sign in to a single Cloudflare Workers Free account with `npm exec -- wrangler login` from `clients`. From the separate Invoice Extractor repository, build and test the app and stage it with `npm run stage -- /absolute/path/to/DataCleaner/clients`. In `clients`, run `npm run deploy`. The script bundles the licensed cleaner, checks billing, reuses the portal database and applies additive migrations before publishing to an existing Worker. A local production configuration records the database binding.

Run `npm run admin` once to create the administrator. It writes the login details to the repository's ignored `.private/datacleaner-admin-access.txt` file. The database stores access-code hashes and hashes of short-lived session tokens. The browser receives a secure, HTTP-only session cookie.

Keep the previous Workers release available for rollback. Existing licenses remain in their original table. Test purchases use an isolated D1 database and the placeholders in `.dev.vars.example`.

## Deploy the isolated Stripe Sandbox

Use the same tested frontend bundle, then set `DATACLEANER_SANDBOX_SUITE_PRICE` to the monthly Sandbox price ID and run `npm run deploy:sandbox` from `clients`. This creates or reuses the `datacleaner-sandbox` Worker and database under the existing free account. The generated config is ignored by Git.

Set `STRIPE_TEST_KEY` and `STRIPE_TEST_WEBHOOK_SECRET` as Worker secrets for that Worker. Stripe Workbench sends signed test events to its `/api/commerce/webhook` route. Keep the Stripe event destination in Sandbox and subscribe to the documented Checkout, invoice, refund and subscription events. Check `GET /api/products` on both hosts before trying a Sandbox purchase. The Sandbox can report checkout available while the public portal reports disabled.

Use fictional account details and Stripe test payment methods. The test checkout runs on the separate Sandbox worker.

## Prepare production billing

The public Worker supports a fixed monthly PLN subscription for both tools and an optional fixed one-time Invoice Extractor purchase. Keep new sales paused until Stripe activates the real seller, the owner approves the actual offer and consumer information, and invoicing is ready. Use the existing public portal and database. Add the following settings only to the production Worker.

| Setting | Value |
| --- | --- |
| `PORTAL_ENVIRONMENT` | `public`. The production deployment script sets this. |
| `BILLING_MODE` | `live` after verification of the Stripe account. |
| `STRIPE_LIVE_KEY` | Worker secret from the verified live Stripe account. |
| `STRIPE_LIVE_WEBHOOK_SECRET` | Worker secret from that account's live event destination. |
| `STRIPE_LIVE_SUITE_PRICE` | Live, active, fixed, monthly recurring PLN Price ID. The price must match the published gross total. |
| `STRIPE_LIVE_INVOICE_PRICE` | Optional live, active, one-time fixed PLN Price ID. |
| `LIVE_OFFER_JSON` | JSON with `amount` in grosze, public `seller`, business `address` and support `email`, HTTPS `terms`, `privacy` and `withdrawal` pages, and a `termsVersion` that identifies the published terms. An optional `invoice` object has its own `amount` and `validityDays`. Use a positive number of days or `null` for lifetime access. |
| `LIVE_SALES_APPROVED` | Set to `yes` after the owner approves the launch. Only that value enables new purchases. |

1. Publish the approved offer and retain prior terms versions. Configure the same terms URL in Stripe's public business details. The portal displays the price, renewal or purchase term, seller and customer links. It records acceptance of that version before redirecting the customer. Stripe Checkout collects billing details and a tax ID when applicable.
2. Set up a live Stripe Workbench destination for the production `/api/commerce/webhook` with API version `2026-09-30.endive`. Subscribe to `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired`, `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted`, `charge.refunded`, `refund.updated`, `charge.dispute.created`, `charge.dispute.updated` and `charge.dispute.closed`. For a restricted key, grant access to the matching Price, Checkout, invoice, invoice payment, subscription, charge, refund, dispute, and billing portal operations.
3. Configure the customer portal for payment method updates and cancellation at period end. The pay-to-access check expects automatic collection for the published fixed amount. Keep discounts, account credits, quantity changes, external invoice settlement and pricing adjustments out of this offer. Confirm that the approved tax and invoice configuration yields the displayed total.
4. Check `GET /api/products` on both hosts before enabling sales. Use simulated live-mode responses and the isolated Stripe account for prelaunch testing. After explicit launch approval, verify that the public Checkout shows the approved gross price, terms and intended payment methods before taking customer payments.

To pause new sales, set `LIVE_SALES_APPROVED=no`. Keep the live webhook and billing credentials available for existing subscriptions. Wrangler preserves the settings applied in the Cloudflare dashboard. Once real payments exist, roll back only to a Worker version that understands the commercial billing migration and honors the paid entitlements.

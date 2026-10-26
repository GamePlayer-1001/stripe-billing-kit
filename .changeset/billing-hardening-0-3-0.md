---
'@billing-kit/core': minor
'@billing-kit/next': minor
'@billing-kit/express': minor
'@billing-kit/react': minor
'@billing-kit/vue': minor
'@billing-kit/electron': minor
---

Hardening release (requires DB migration `templates/schema/migrations/0.3.0-*.sql` and 16 webhook events):

- **webhook**: two-phase idempotent claim (claim → complete / release on failure) so Stripe retries are no longer swallowed; commission runs as its own retryable stage; async payment methods only grant access once funds clear; full refunds / disputes revoke purchases.
- **keys**: restricted keys (`rk_`) supported, `publishableKey` optional, `checkStripePermissions()` self-check; supported currencies USD / CNY.
- **purchases**: storage persists metadata / `purchased_at` / PaymentIntent / credit ledger; `daily`, `credit_package` now work with pg/prisma; atomic `consumeCredit`; entitlements are derived per plan type (no more permanent access for daily / credit packs).
- **trials**: `trialConvertsTo` bills the converts-to plan's price (no `$0` price); once-per-user guard (local + Stripe); `unavailablePlans` on `/me`.
- **limits**: the kit adds no business thresholds of its own — no minimum charge (Stripe's `amount_too_small` is surfaced as a 400 with Stripe's message), `credit_variable` max defaults to Stripe's 99,999,999, `maxQuantity` defaults to Stripe's 999,999 per line item, no 35-day/5-minute pre-check on meter timestamps, `features` and `urls.portalReturn` are optional, `$0` trial prices are logged instead of rejected, `allowMultipleSubscriptions` lifts the duplicate-subscription guard completely, loopback redirects are allowed with test keys.
- **checkout**: quantity/amount validation, param-fingerprint idempotency key, duplicate-subscription guard, redirect-origin allowlist, `resolveProfile` (customer email), `checkoutParams` extension.
- **catalog**: lookup keys chunked by 10, single-flight, credit_variable listed.
- **metered**: caller-supplied `identifier` instead of a per-second key; real billing-period usage.
- **reconcile**: also recovers purchases from recent Checkout Sessions.
- **commission**: period index, first-payment scope after trials, invoice-based order ids so refunds claw back, product grants after approval (idempotent, revocable), engine-aware linter, PayPal webhook verification, per-currency fee estimates, Level 1 review wired into bindReferee, periodic audit holds flagged commissions.
- **frontends**: correct price formatting (Intl), no loading flicker, working SSE→polling fallback, `useCheckoutSync`; Electron deep-link flow fixed; Vue/Electron no longer depend on core.
- **second-pass review fixes**:
  - core: price rotation no longer strands existing subscribers (falls back to the plan declared in subscription metadata); `reportUsage` / `getMeterUsage` / `getCreditBalance` / `consumeUserCredit` / `isDailyPassActive` / `hasSubscribedPlan` / `hasUsedFirstTrial` / `subscriptionGrantsAccess` accept `BillingConfig` as documented; `consumeCredit` compensates on mid-loop errors (no partial deduction) and reports `busy` (503) on persistent conflicts; `onCheckoutCompleted` is delivered once per session across webhook and reconcile (sync-first/webhook-lost no longer drops the hook); late-processed sessions check the PaymentIntent so a refund that arrived first is not overwritten with `paid`; late `dispute.created` uses the live dispute status; meter events omit the default timestamp so idempotent retries match; `POST sync` returns 404 for unknown sessions; live keys no longer echo raw Stripe errors to browsers.
  - commission: a provider timeout/5xx no longer rolls commissions back and re-pays under a new payout id (payout stays `CREATED`, `resumeCreatedPayouts` retries with the same key; only definitive rejections roll back); synchronous `FAILED` receipts and `insertPayout` failures release commissions; `SUCCEEDED` payouts can be `RETURNED` (full `transfer.reversed` only); refund lookups propagate Stripe errors instead of silently skipping clawback; refunds during an in-flight payout mark the commission `REFUNDED` so a failed payout cannot revive it; re-delivered `invoice.paid` completes grant / audit-queue / relationship activation; scheduler isolates per-referrer failures, pages correctly and has no default per-run cap; `PERIOD_INDEX` applies to metered invoices; rounding no longer drops a cent; `ORDER_AMOUNT` uses the gross order amount; A→B→A referrer changes and rule-snapshot rollback no longer fail / lose commissions.
  - adapters/frontends: Express maps body-parser errors to 400/413 and accepts webhook bodies up to 2mb; unauthenticated requests no longer run `resolveProfile`/`resolveAdmin`; optional `rateLimit` hook; SSE no longer leaks when the client disconnects during auth; Vue `usePlans` timer leak, reactive `userId` in `useReferrals`/`useReferralEvents`; React/Vue clear entitlements on 401 and reset the pending state after bfcache restore; Electron accepts `myapp://billing/success`, case-insensitive scheme, de-duplicates repeated links.

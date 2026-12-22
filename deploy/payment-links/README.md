# Paddle Sandbox payment links

This standalone site opens existing Paddle transactions, including payment-method updates. Each app still explains its own plans, dates, and terms and handles new purchases. The page does not decide which subscription is active, request app session data, create transactions, or redirect based on URL parameters.

## Build and test

Set `PADDLE_SANDBOX_CLIENT_TOKEN` to a public Sandbox client token. Run `node scripts/build-payment-links.mjs` and deploy only `.projects/payment-links-dist/` to a dedicated Sandbox preview. The output directory must be empty. To build again, pass a fresh directory as the first argument. Never use a server key or combine this site with an editor, app session, or service worker.

Run `pnpm test:browser tests/browser/paddle-links.pw.ts tests/browser/payment-session.pw.ts` with Chromium and again with `--browser webkit`. These tests intercept provider requests. For hosted verification, check the no-store and no-referrer headers, a missing or malformed link, and genuine Sandbox transactions for each product. Confirm the expected product, amount, and update or recovery flow in Paddle. Check cancellation and completion in the originating app using server-confirmed status.

## Routing

[Paddle’s default payment link](https://developer.paddle.com/build/transactions/default-payment-link/) is shared by the account. Paddle.js opens the existing transaction automatically when the page has one valid `_ptxn`. The page also preserves a single optional `_paction=recovery`. Do not use Scratchtree’s `/payments/` as this shared entry point. It expects an app-issued one-time link or a saved browser session.

Changing the shared Sandbox default is a separate operation. Record the old destination, verify the stable HTTPS host and `/pay/` path, check both apps, and restore the old setting if either flow breaks. A preview deployment does not change Paddle settings. This build accepts Sandbox tokens only and cannot serve live checkout.

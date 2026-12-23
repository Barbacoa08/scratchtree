# Shared Paddle payment links

This standalone page opens an existing transaction or payment-method update. Each app explains its own plans, terms, and billing dates and handles new purchases. Only the originating app confirms entitlement with its server. The page does not read app sessions, create transactions, grant access, or redirect based on URL parameters.

## Build one environment at a time

Use a [public client-side token](https://developer.paddle.com/paddle-js/about/client-side-tokens/) for exactly one environment. Never supply an API key or webhook secret. The build requires an empty destination. Publish only the output, which contains the three static files under `pay/` and the root `_headers`. The live build also includes a static home page at `/` with product and support links. A visit to `/pay/` without a Paddle transaction or action parameter shows the same product descriptions and prices. Unrelated query parameters and fragments keep the information visible. The page embeds both app icons, and its help links lead to the apps’ support pages. Only `/pay/` handles transactions. A payment link removes the product information before loading Paddle. Keep it separate from editors, functions, and service workers.

| Environment | Client token variable         | Build command                                                    | Intended default link                    |
| ----------- | ----------------------------- | ---------------------------------------------------------------- | ---------------------------------------- |
| Sandbox     | `PADDLE_SANDBOX_CLIENT_TOKEN` | `node scripts/build-payment-links.mjs .projects/pay-test`        | `https://pay-sandbox.barbajoe.tech/pay/` |
| Live        | `PADDLE_LIVE_CLIENT_TOKEN`    | `node scripts/build-payment-links.mjs .projects/pay-live --live` | `https://pay.barbajoe.tech/pay/`         |

Sandbox remains the default build. The live build requires an explicit output directory and flag. A live token works only on the exact live HTTPS origin. Preview domains cannot open a live transaction, and a Sandbox token cannot open checkout on the live origin. Keep the live site and the Sandbox site independent. A build does not change any provider setting.

## Verify and switch

1. Run `pnpm test:browser tests/browser/paddle-links.pw.ts tests/browser/payment-session.pw.ts` with Chromium and again with `--browser webkit`. The browser tests use fake tokens and intercept provider requests. Verify real payment and recovery links for each product in Sandbox. Check the amount, card challenge, dismissal, and server-confirmed entitlement separately.
2. Before publishing live, confirm the exact host with the merchant, check [Paddle website approval and go-live requirements](https://developer.paddle.com/build/go-live-checklist/), and confirm the hosting allowance. Use a dedicated static project and a local build. Obtain authorization for live configuration and deployment. Verify HTTPS, no-store, no-referrer, the deployed security policy, and that a missing or malformed link opens no checkout. Keep transaction URLs out of logs, analytics, and reports.
3. [Paddle’s default payment link](https://developer.paddle.com/build/transactions/default-payment-link/) affects both apps. Keep existing handlers working for older links. Record the previous destination and deploy before an authorized switch. Keep the trailing slash. Never use Scratchtree’s app-specific `/payments/` as the shared default.
4. Paddle.js opens one valid `_ptxn` automatically and may receive one optional `_paction=recovery`. Verify provider-issued URLs, product, and amount for both apps without submitting live payments. Check that a past-due link refers to the original invoice. Restore the previous default if either product fails, and keep newly issued links usable during rollback.

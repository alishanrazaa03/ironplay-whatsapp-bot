# Iron Play — WhatsApp Order Confirmation Bot

Low-budget, direct Meta WhatsApp Cloud API. No paid provider (no Twilio,
360dialog, Interakt). GitHub is free, Render free plan hosts it.

## What it does

1. A customer orders on ironplay.online (Shopify).
2. Shopify sends an `orders/create` webhook to this bot.
3. The bot sends a WhatsApp **utility** template to the customer:
   > Assalamualaikum [Name], Iron Play se aapka order #[Order] mila hai —
   > [Product], Rs [Amount], Cash on Delivery.
   > Confirm karne ke liye 1 likhein, cancel ke liye 2 likhein.
4. Customer replies `1` = order tagged `whatsapp-confirmed` in Shopify.
   `2` = tagged `whatsapp-cancelled`.
5. If the webhook ever misses, GitHub Actions runs `poll-orders.js`
   every 10 minutes as a backup.

## Cost (Meta, per delivered message, since 1 July 2025)

- Cloud API itself: no monthly fee from Meta.
- Utility template (order confirmation): cheapest category.
  US example: $0.0034/message; India example: $0.0014/message.
  Pakistan's exact rate is in Meta's rate calculator for +92 — check it
  there, do not guess from another country.
- Customer replies to you: free. Undelivered messages: not charged.
- First 1,000 service messages per number per month are free.
- 100 orders = 100 utility messages = roughly a few dozen PKR a month.
- Hosting: Render free plan. GitHub: free.

## Files

- `server.js` — webhook server (Shopify in, WhatsApp out, replies back)
- `poll-orders.js` — 10-minute backup poller
- `package.json` — only dependency is `express`
- `render.yaml` — Render deploy config
- `.env.example` — every secret the bot needs (placeholders only)
- `.github/workflows/check-orders.yml` — backup poller schedule

## Setup (in order)

1. **Meta / WhatsApp:** developers.facebook.com → create app → WhatsApp.
   Add a phone number, create + approve the `order_confirmation`
   utility template (language `ur`), copy the Phone Number ID and a
   permanent access token.
   WARNING: a number cannot be on the WhatsApp Business *app* and on
   the Cloud API at the same time. Use a second number for the bot,
   or migrate the number off the app first.
2. **Shopify:** Admin → Settings → Notifications → Webhooks →
   Create webhook, event `Order creation`, format JSON, URL
   `https://<your-render-url>/webhooks/shopify`.
   Also create a Custom App (Settings → Apps → Develop apps) with
   `read_orders` + `write_orders`, copy its Admin API token and the
   webhook secret.
3. **GitHub:** create repo `ironplay-whatsapp-bot`, push these files.
   Add the same secrets in Repo → Settings → Secrets and variables →
   Actions: `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`,
   `SHOPIFY_ADMIN_TOKEN`.
4. **Render:** render.com → New Web Service → connect the repo.
   Set the env vars from `.env.example` (values from steps 1–2).
   Deploy, copy the URL, paste it into the Shopify + Meta webhooks.
   Meta webhook: `https://<your-render-url>/webhooks/whatsapp`,
   verify token = your `VERIFY_TOKEN`, subscribe to `messages`.
5. **Test:** place a test order with your own number, reply `1`,
   check the `whatsapp-confirmed` tag in Shopify. Then reply `2`
   on another test order and check `whatsapp-cancelled`.

## Rules

- One confirmation message per order. No marketing broadcasts.
- No reply in 24 hours = do not resend; call the customer yourself.
- Tokens live only in Render env vars / GitHub Secrets — never in
  code, never in chat.

<!-- redeploy to pick up env vars -->

// Iron Play — WhatsApp order-confirmation bot
// Direct Meta WhatsApp Cloud API only. No paid provider (no Twilio / 360dialog).
// Flow: Shopify orders/create webhook -> WhatsApp utility template to customer
//       Customer replies "1" = confirm, "2" = cancel -> order is tagged in Shopify.
//
// Env vars (never commit real values — set them in Render / GitHub Secrets):
//   PORT, WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_TEMPLATE_NAME,
//   WHATSAPP_TEMPLATE_LANGUAGE, VERIFY_TOKEN,
//   SHOPIFY_STORE_URL (e.g. gmf390-vv.myshopify.com),
//   SHOPIFY_CLIENT_ID, SHOPIFY_CLIENT_SECRET (Dev Dashboard app credentials),
//   SHOPIFY_WEBHOOK_SECRET
// Note: Shopify no longer accepts non-expiring offline tokens for apps
// created after 1 Dec 2026, so the bot mints a fresh 24h token with the
// client-credentials grant (SHOPIFY_CLIENT_ID/SECRET) on every Shopify call
// instead of using a static SHOPIFY_ADMIN_TOKEN.
const express = require("express");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;
const GRAPH = "https://graph.facebook.com/v25.0";

// Keep the last order per phone in memory so a "1" / "2" reply can be matched.
// For production, move this to a small database/file — a restart clears it.
const seenOrders = new Set();
const lastOrderByPhone = new Map();

function required(name) {
  if (!process.env[name]) console.warn(`[warn] missing env var ${name}`);
}
["WHATSAPP_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "VERIFY_TOKEN",
 "SHOPIFY_STORE_URL", "SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "SHOPIFY_WEBHOOK_SECRET"]
  .forEach(required);

// Shopify Admin API token via client-credentials grant (valid ~24h).
// Cached in memory and refreshed a few minutes before expiry.
let shopifyToken = null;
let shopifyTokenExpiresAt = 0;
async function getShopifyToken() {
  if (shopifyToken && Date.now() < shopifyTokenExpiresAt - 5 * 60 * 1000) return shopifyToken;
  const res = await fetch(`https://${process.env.SHOPIFY_STORE_URL}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: process.env.SHOPIFY_CLIENT_ID,
      client_secret: process.env.SHOPIFY_CLIENT_SECRET,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) throw new Error(`Shopify token ${res.status}: ${JSON.stringify(data)}`);
  shopifyToken = data.access_token;
  shopifyTokenExpiresAt = Date.now() + (data.expires_in || 86399) * 1000;
  return shopifyToken;
}

function normalizePkPhone(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "92" + d.slice(1); // 03xx -> 92 3xx
  if (d.length === 10 && d.startsWith("3")) d = "92" + d;
  return d.length >= 11 && d.startsWith("92") ? d : null;
}

function verifyShopifyHmac(req) {
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET || "";
  const hmac = req.get("X-Shopify-Hmac-Sha256") || "";
  const digest = crypto.createHmac("sha256", secret).update(req.rawBody || "").digest("base64");
  try {
    return crypto.timingSafeEqual(Buffer.from(digest), Buffer.from(hmac));
  } catch { return false; }
}

async function sendWhatsAppTemplate({ to, name, orderName, items, total, currency }) {
  const res = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to,
      type: "template",
      template: {
        name: process.env.WHATSAPP_TEMPLATE_NAME || "order_confirmation",
        language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "ur" },
        components: [{
          type: "body",
          parameters: [
            { type: "text", text: name || "Customer" },
            { type: "text", text: orderName },
            { type: "text", text: items },
            { type: "text", text: `${currency || "PKR"} ${total}` },
          ],
        }],
      },
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`WhatsApp ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

async function tagShopifyOrder(orderId, tags) {
  const token = await getShopifyToken();
  const res = await fetch(
    `https://${process.env.SHOPIFY_STORE_URL}/admin/api/2025-01/graphql.json`,
    {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `mutation tagsAdd($id: ID!, $tags: [String!]!) {
          tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`,
        variables: { id: `gid://shopify/Order/${orderId}`, tags },
      }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Shopify ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

// Tags are ADD-ONLY: tagsAdd never removes or replaces existing tags, so
// whatsapp-sent / whatsapp-confirmed / whatsapp-cancelled stay on the order
// permanently unless someone removes them by hand in Shopify Admin.
async function findRecentOrderByPhone(phone) {
  // Fallback when the in-memory lastOrderByPhone map was cleared by a
  // restart: look the order up in Shopify by phone instead of dropping
  // the customer's reply. Returns { id, name, tags } or null.
  const token = await getShopifyToken();
  const res = await fetch(
    `https://${process.env.SHOPIFY_STORE_URL}/admin/api/2025-01/graphql.json`,
    {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query { orders(first: 200, sortKey: CREATED_AT, reverse: true) {
          edges { node { id name tags phone customer { defaultPhoneNumber { phoneNumber } } billingAddress { phone } shippingAddress { phone } } } } }`,
      }),
    }
  );
  const data = await res.json().catch(() => ({}));
  for (const edge of data?.data?.orders?.edges || []) {
    const n = edge.node || {};
    const phones = [n.phone, n.customer?.defaultPhoneNumber?.phoneNumber, n.billingAddress?.phone, n.shippingAddress?.phone]
      .map((p) => normalizePkPhone(p)).filter(Boolean);
    if (!phones.includes(phone)) continue;
    return { id: String(n.id).split("/").pop(), name: n.name, tags: n.tags || [] };
  }
  return null;
}

// Duplicate-send guard: Vercel serverless forgets the in-memory seenOrders
// set on every cold start, and Shopify retries webhooks — so before sending,
// check the order's real tags in Shopify and skip if whatsapp-sent is there.
async function orderAlreadySent(orderId) {
  const token = await getShopifyToken();
  const res = await fetch(
    `https://${process.env.SHOPIFY_STORE_URL}/admin/api/2025-01/graphql.json`,
    {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: `query($id: ID!) { order(id: $id) { tags } }`,
        variables: { id: `gid://shopify/Order/${orderId}` },
      }),
    }
  );
  const data = await res.json().catch(() => ({}));
  return (data?.data?.order?.tags || []).includes("whatsapp-sent");
}

app.use(express.json({
  verify: (req, _res, buf) => { req.rawBody = buf; },
}));

app.get("/health", (_req, res) => res.json({ ok: true, service: "ironplay-whatsapp-bot" }));

// --- Shopify: new order -------------------------------------------------
app.post("/webhooks/shopify", async (req, res) => {
  if (!verifyShopifyHmac(req)) {
    console.error("[shopify] bad HMAC — check SHOPIFY_WEBHOOK_SECRET");
    return res.status(401).send("bad signature");
  }
  // NOTE: do the work BEFORE answering. On Vercel serverless the function
  // freezes the moment the response is sent, so the old code (res.send
  // first, work after) silently did nothing — the webhook returned 200
  // with zero outgoing requests and no WhatsApp was ever sent.
  try {
    const order = req.body || {};
    console.log(`[shopify] webhook received for order ${order.name || order.id}`);
    if (seenOrders.has(order.id)) { res.status(200).send("ok"); return; }
    seenOrders.add(order.id);
    // Skip if this order was already sent (webhook retry / cold start).
    if (await orderAlreadySent(order.id)) {
      console.log(`[shopify] order ${order.name}: already whatsapp-sent, skipping`);
      res.status(200).send("ok");
      return;
    }
    const phone = normalizePkPhone(
      order.phone || order.customer?.phone || order.billing_address?.phone || order.shipping_address?.phone
    );
    if (!phone) { console.error(`[shopify] order ${order.name}: no usable phone`); res.status(200).send("ok"); return; }
    const items = (order.line_items || []).map((i) => i.title).slice(0, 2).join(", ");
    const name = order.customer?.first_name || order.billing_address?.first_name || "Customer";
    lastOrderByPhone.set(phone, { id: order.id, name: order.name });
    const result = await sendWhatsAppTemplate({
      to: phone, name, orderName: order.name, items,
      total: order.total_price, currency: order.currency || "PKR",
    });
    console.log(`[whatsapp] sent to ${phone} for order ${order.name}`, result.messages?.[0]?.id);
    await tagShopifyOrder(order.id, ["whatsapp-sent"]);
  } catch (e) { console.error("[shopify] failed:", e.message); }
  res.status(200).send("ok");
});

// --- WhatsApp: verify + incoming replies --------------------------------
app.get("/auth/callback", (req, res) => {
  // Shopify OAuth redirect lands here during app install.
  // The authorization code in the URL is exchanged for an access token
  // by the operator (curl), not stored by this handler.
  res.status(200).send("Iron Play WhatsApp Bot — OAuth callback received. You can close this tab.");
});

app.get("/webhooks/whatsapp", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];
  if (mode === "subscribe" && token === process.env.VERIFY_TOKEN) return res.status(200).send(challenge);
  return res.sendStatus(403);
});

app.post("/webhooks/whatsapp", async (req, res) => {
  // Same serverless rule as the Shopify handler: answer AFTER the work,
  // otherwise Vercel freezes the function and the reply is never tagged.
  try {
    for (const entry of req.body?.entry || []) {
      for (const change of entry.changes || []) {
        for (const msg of change.value?.messages || []) {
          const from = normalizePkPhone(msg.from);
          // Plain text ("1"/"2") or template quick-reply button taps
          // ("Yes"/"No" come as interactive.button_reply, not text).
          const btn = msg.interactive?.button_reply;
          const text = (msg.text?.body || btn?.title || btn?.id || "").trim();
          if (!from || !text) continue;
          const lower = text.toLowerCase();
          const isYes = lower === "1" || lower === "yes" || lower.startsWith("yes");
          const isNo = lower === "2" || lower === "no" || lower.startsWith("no");
          if (!isYes && !isNo) continue;
          let order = lastOrderByPhone.get(from);
          if (!order) {
            // Restart cleared the memory map — recover the order from Shopify
            // so the reply still gets its tag instead of being dropped.
            order = await findRecentOrderByPhone(from);
            if (order) lastOrderByPhone.set(from, order);
          }
          if (!order) { console.log(`[whatsapp] reply ${text} from ${from}: no recent order`); continue; }
          const confirmed = isYes;
          // First decision sticks: never remove or flip an existing tag.
          const existing = order.tags || [];
          if (existing.includes("whatsapp-confirmed") || existing.includes("whatsapp-cancelled")) {
            console.log(`[whatsapp] order ${order.name} already tagged (${existing.join(",")}) — keeping it`);
            continue;
          }
          await tagShopifyOrder(order.id, [
            confirmed ? "whatsapp-confirmed" : "whatsapp-cancelled",
          ]);
          console.log(`[whatsapp] order ${order.name} ${confirmed ? "CONFIRMED" : "CANCELLED"} by ${from}`);
        }
      }
    }
  } catch (e) { console.error("[whatsapp] failed:", e.message); }
  res.status(200).send("ok");
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`ironplay-whatsapp-bot listening on ${PORT}`));
}
module.exports = app;

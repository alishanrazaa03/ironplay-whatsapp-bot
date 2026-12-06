// Backup only: run every 10 min from GitHub Actions if the webhook ever misses.
// Finds orders created in the last 15 minutes without a "whatsapp-sent" tag,
// sends the same utility template, then tags them. Shares env vars with server.js.
// Usage: node poll-orders.js   (needs the same env vars as server.js)
const GRAPH = "https://graph.facebook.com/v25.0";

function normalizePkPhone(raw) {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "92" + d.slice(1);
  if (d.length === 10 && d.startsWith("3")) d = "92" + d;
  return d.length >= 11 && d.startsWith("92") ? d : null;
}

async function getShopifyToken() {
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
  return data.access_token;
}

async function shopify(query, variables) {
  const token = await getShopifyToken();
  const res = await fetch(
    `https://${process.env.SHOPIFY_STORE_URL}/admin/api/2025-01/graphql.json`,
    {
      method: "POST",
      headers: {
        "X-Shopify-Access-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ query, variables }),
    }
  );
  const data = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(data));
  return data.data;
}

async function main() {
  // PAUSED 2026-12-06 at Ali's request (Meta app in Development mode — incoming
  // replies don't arrive; stop the ~Rs 4.20/message cost until Live mode).
  // The workflow still runs every 10 min but sends nothing.
  // To resume: delete this return.
  console.log("bot paused — skipping poll");
  return;
  const since = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const data = await shopify(
    `query($q: String!) { orders(first: 20, query: $q) {
      edges { node { id name totalPriceSet { shopMoney { amount currencyCode } }
        customer { firstName defaultPhoneNumber { phoneNumber } } phone
        billingAddress { firstName phone } shippingAddress { firstName phone }
        lineItems(first: 2) { edges { node { title } } } tags } } } }`,
    { q: `created_at:>=${since} -tag:whatsapp-sent` }
  );
  for (const edge of data.orders.edges) {
    const o = edge.node;
    const phone = normalizePkPhone(o.phone || o.customer?.defaultPhoneNumber?.phoneNumber || o.billingAddress?.phone || o.shippingAddress?.phone);
    if (!phone) continue;
    const items = o.lineItems.edges.map((e) => e.node.title).join(", ");
    const waRes = await fetch(`${GRAPH}/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp", to: phone, type: "template",
        template: {
          name: process.env.WHATSAPP_TEMPLATE_NAME || "order_confirmation",
          language: { code: process.env.WHATSAPP_TEMPLATE_LANGUAGE || "ur" },
          components: [{ type: "body", parameters: [
            { type: "text", text: o.customer?.firstName || o.billingAddress?.firstName || o.shippingAddress?.firstName || "Customer" },
            { type: "text", text: o.name },
            { type: "text", text: items },
            { type: "text", text: `${o.totalPriceSet.shopMoney.currencyCode} ${o.totalPriceSet.shopMoney.amount}` },
          ] }],
        },
      }),
    });
    // Only tag whatsapp-sent if Meta actually accepted the message —
    // otherwise the order stays untagged and the next poll retries it.
    if (!waRes.ok) {
      console.error("whatsapp send failed for", o.name, waRes.status, await waRes.text().catch(() => ""));
      continue;
    }
    const id = o.id.split("/").pop();
    await shopify(
      `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`,
      { id: o.id, tags: ["whatsapp-sent"] }
    );
    console.log("sent + tagged", o.name, id);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });

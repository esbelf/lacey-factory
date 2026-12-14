// Orders from the dealer portal (dealers.lakemat.com): the signed webhook,
// saving the order, the Shopify SKU fallback and cancellation.
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createApp } from "../src/app";
import { signDealerBody, verifyDealerSignature } from "../src/dealers/webhook";
import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { mapSku } from "../src/domain/orders";

const SECRET = "dealer-secret";
let db: DB;
let app: ReturnType<typeof createApp>;
const saved = { ...process.env };

const order = (event: "placed" | "canceled") => ({
  event,
  number: "D-10001",
  placedAt: "2026-12-01T15:00:00.000Z",
  dealer: { id: "dealer-1", name: "Lakeside Docks", billingEmail: "ap@lakeside.test", phone: null },
  placedBy: { name: "Sam", email: "sam@lakeside.test" },
  fulfillment: "ship",
  shipTo: { name: "Receiving", company: "Lakeside Docks", line1: "1 Dock St", city: "Holland", state: "MI", zip: "49423", country: "US" },
  poNumber: "PO-1",
  notes: null,
  paymentMethod: "net30",
  subtotal: 2338,
  pickupDiscountTotal: 0,
  total: 2338,
  items: [{ line: 1, sku: "LM-1616", title: "LakeMat 16' x 16'", qty: 2, unitPrice: 1169, lineTotal: 2338, pickupDiscount: 0 }],
});

function post(body: unknown, opts: { secret?: string; timestamp?: number } = {}) {
  const raw = JSON.stringify(body);
  const ts = String(opts.timestamp ?? Math.floor(Date.now() / 1000));
  return app.request("/api/webhooks/dealers", {
    method: "POST",
    body: raw,
    headers: { "content-type": "application/json", "x-dealers-timestamp": ts, "x-dealers-signature": signDealerBody(raw, ts, opts.secret ?? SECRET) },
  });
}

beforeAll(async () => {
  process.env.DEALER_WEBHOOK_SECRET = SECRET;
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;
  app = createApp({
    getDb: () => db,
    authenticate: async () => null,
    notifyMailbox: async () => {},
    verifyPushToken: async () => false,
    documentUrl: async (k) => k,
    startAmazonSync: async () => "started",
    notifyShopifyOrder: async () => {},
    startShopifyPull: async () => "started",
    notifyShipStation: async () => {},
    startShipStationPull: async () => "started",
    startShipStationPush: async () => "started",
  });
});
afterAll(() => {
  process.env = saved;
});

describe("dealer webhook signature", () => {
  it("checks the HMAC and a 5-minute window", () => {
    const now = 1_800_000_000;
    const sig = signDealerBody("{}", String(now), SECRET);
    expect(verifyDealerSignature("{}", String(now), sig, SECRET, now)).toBe(true);
    expect(verifyDealerSignature("{} ", String(now), sig, SECRET, now)).toBe(false);
    expect(verifyDealerSignature("{}", String(now), sig, SECRET, now + 301)).toBe(false);
    expect(verifyDealerSignature("{}", undefined, sig, SECRET, now)).toBe(false);
  });

  it("refuses unsigned or wrongly signed orders", async () => {
    expect((await post(order("placed"), { secret: "wrong" })).status).toBe(401);
    expect((await post(order("placed"), { timestamp: 1 })).status).toBe(401);
    expect((await db.select().from(schema.orders)).length).toBe(0);
  });
});

describe("dealer orders", () => {
  it("saves a placed order, with the dealer as the customer", async () => {
    const res = await post(order("placed"));
    expect(res.status).toBe(200);
    const [o] = await db.select().from(schema.orders).where(eq(schema.orders.externalId, "D-10001"));
    expect(o).toMatchObject({ source: "dealer", status: "placed", orderName: "D-10001", orderTotal: 2338, shipCity: "Holland", paymentMethod: "Net 30" });
    const [c] = await db.select().from(schema.customers).where(eq(schema.customers.id, o.customerId!));
    expect(c.email).toBe("ap@lakeside.test");
    const [item] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, o.id));
    expect(item).toMatchObject({ sku: "LM-1616", qtyOrdered: 2, state: "needs_mapping" });
  });

  it("uses the Shopify SKU link when the dealer SKU has none", async () => {
    const [p] = await db.insert(schema.products).values({ name: "LakeMat 16x16", productLine: "LakeMat" }).returning();
    await mapSku(db, "eric@lakemat.com", { source: "shopify", sku: "LM-1616", productId: p.id, qtyPerUnit: 1 });
    const [item] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.sku, "LM-1616"));
    // Linked now; this product has no recipe yet, so it can't be sold until it does.
    expect(item.state).toBe("needs_recipe");
    expect(item.productId).toBe(p.id);
  });

  it("is idempotent, and a cancellation cancels its lines", async () => {
    expect((await post(order("placed"))).status).toBe(200);
    expect((await db.select().from(schema.orders)).length).toBe(1);
    expect((await post(order("canceled"))).status).toBe(200);
    const [o] = await db.select().from(schema.orders);
    expect(o.status).toBe("canceled");
    expect(o.canceledAt).not.toBeNull();
    const [item] = await db.select().from(schema.orderItems);
    expect(item.state).toBe("canceled");
  });

  it("rejects a malformed order", async () => {
    expect((await post({ ...order("placed"), items: [] })).status).toBe(400);
  });
});

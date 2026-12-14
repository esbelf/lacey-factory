// The ShipStation push end to end: orders arrive through each real channel path
// (Shopify ingest, Amazon sync, the signed dealer webhook), go through
// applyOrder and the packing plan, and are pushed to a fake ShipStation; plus
// the HTTP routes, and the live client's requests against a mocked fetch.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { fakeOrder } from "../src/amazon/fake-orders";
import { FakeOrderSource } from "../src/amazon/order-source";
import { syncPage } from "../src/amazon/sync";
import { createApp } from "../src/app";
import { signDealerBody } from "../src/dealers/webhook";
import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { mapSku } from "../src/domain/orders";
import { ShipStationApi, ShipStationError } from "../src/shipstation/api";
import { pushOrders, type PushConfig, pushSince } from "../src/shipstation/push";
import { FakeShipStationSource, LiveShipStationSource } from "../src/shipstation/source";
import type { SsShipmentRequest } from "../src/shipstation/types";
import { fakeShopifyOrder, SAMPLE_CUSTOMERS } from "../src/shopify/fake-orders";
import { ingestOrder } from "../src/shopify/sync";

const ACTOR = "eric@lakemat.com";
const cfg: PushConfig = { mode: "shadow", storeId: "store-1" };
const since = () => new Date(Date.now() - 2 * 86_400_000);
const saved = { ...process.env };

let db: DB;
let dir: string;
let source: FakeShipStationSource;
let n = 0;

const push = (orderIds?: string[]) => pushOrders(db, source, cfg, { since: since(), orderIds });
const pushRow = async (orderId: string) =>
  (await db.select().from(schema.shipstationPushes).where(eq(schema.shipstationPushes.orderId, orderId)))[0];
const orderBy = async (externalId: string) => (await db.select().from(schema.orders).where(eq(schema.orders.externalId, externalId)))[0];
const sentFor = async (number: string) => (await source.pushed()).find((p) => p.request.shipment_number === number);

/** A sellable product (pole recipe) with its box and packed weight, linked to `sku` on `channel`. */
async function product(
  name: string,
  sku: string,
  opts: {
    weight?: number;
    dims?: [number, number, number];
    channel?: "shopify" | "amazon";
    perUnit?: number;
  } = {},
) {
  const [p] = await db
    .insert(schema.products)
    .values({
      name,
      productLine: "LakeMat",
      sku,
      shipWeightLb: opts.weight ?? 30,
    })
    .returning();
  const [pole] = await db
    .insert(schema.steelItems)
    .values({ name: `${name} pole`, kind: "steel" })
    .returning();
  await db.insert(schema.productSteel).values({ productId: p.id, steelItemId: pole.id, qty: 2 });
  const [l, w, h] = opts.dims ?? [48, 12, 12];
  const [b] = await db
    .insert(schema.steelItems)
    .values({
      name: `${name} BOX`,
      kind: "box",
      lengthIn: l,
      widthIn: w,
      heightIn: h,
    })
    .returning();
  await db.insert(schema.productSteel).values({ productId: p.id, steelItemId: b.id, qty: 1 });
  await mapSku(db, ACTOR, {
    source: opts.channel ?? "shopify",
    sku,
    productId: p.id,
    qtyPerUnit: opts.perUnit ?? 1,
  });
  return p.id;
}

/** A Shopify order through ingestOrder, as the webhook workflow does. */
async function shopify(
  items: { sku: string; qty: number }[],
  opts: {
    id?: number;
    number?: number;
    status?: string;
    updatedAt?: string;
    region?: "MI" | "BC";
  } = {},
) {
  const id = opts.id ?? 7_000_000 + ++n;
  const createdAt = new Date(Date.now() - 3600_000).toISOString();
  const o = fakeShopifyOrder({
    id,
    number: opts.number ?? 2000 + n,
    region: opts.region ?? "MI",
    customer: SAMPLE_CUSTOMERS.pat,
    status: opts.status,
    createdAt,
    updatedAt: opts.updatedAt ?? createdAt,
    items: items.map((i) => ({ ...i, price: 100 })),
  });
  await ingestOrder(db, o);
  return { order: await orderBy(o.id), shopify: o };
}

beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;
  dir = await mkdtemp(path.join(tmpdir(), "ss-push-int-"));
  source = new FakeShipStationSource(dir);
});
afterAll(() => {
  process.env = saved;
});

describe("Shopify orders", () => {
  it("a paid webhook order arrives in ShipStation with the customer's address, one box per unit", async () => {
    await product("LakeMat 10x20", "LM-1020", {
      weight: 38,
      dims: [48, 12, 12],
    });
    const { order } = await shopify([{ sku: "LM-1020", qty: 2 }], {
      number: 1501,
    });
    expect(await push()).toMatchObject({ created: 1 });
    const sent = (await sentFor("#1501"))!;
    expect(sent.request.ship_to).toMatchObject({
      name: "Pat Walsh",
      phone: "+12315550101",
      address_line1: "123 Lakeshore Dr",
      city_locality: "Traverse City",
      state_province: "MI",
      postal_code: "49684",
      country_code: "US",
    });
    expect(sent.request.packages).toHaveLength(2);
    expect((await pushRow(order.id)).status).toBe("pushed");
  });

  it("a Canadian order goes in with its province and country", async () => {
    const id = await product("Kayak Mat", "KM-1");
    await db.update(schema.products).set({ hsCode: "6306.90" }).where(eq(schema.products.id, id));
    await shopify([{ sku: "KM-1", qty: 1 }], { number: 1502, region: "BC" });
    await push();
    expect((await sentFor("#1502"))!.request.ship_to).toMatchObject({
      state_province: "BC",
      postal_code: "V1Y 1A1",
      country_code: "CA",
    });
  });

  it("a 2-pack SKU becomes two boxes", async () => {
    await product("LakeMat XL", "LM-XL-2PK", { perUnit: 2 });
    await shopify([{ sku: "LM-XL-2PK", qty: 1 }], { number: 1503 });
    await push();
    const r = (await sentFor("#1503"))!.request;
    expect(r.packages).toHaveLength(2);
    expect(r.items).toEqual([{ name: "LakeMat XL", sku: "LM-XL-2PK", quantity: 2 }]);
  });

  it("the same product on two lines is one packing-slip line and a box each", async () => {
    await product("Dock Mat", "DM-1");
    await shopify(
      [
        { sku: "DM-1", qty: 1 },
        { sku: "DM-1", qty: 2 },
      ],
      { number: 1504 },
    );
    await push();
    const r = (await sentFor("#1504"))!.request;
    expect(r.items).toEqual([{ name: "Dock Mat", sku: "DM-1", quantity: 3 }]);
    expect(r.packages.map((p) => p.label_messages.reference2)).toEqual(["Box 1 of 3", "Box 2 of 3", "Box 3 of 3"]);
  });

  it("a refund after the push cancels the ShipStation order", async () => {
    await product("Kayak Mat", "KM-1");
    const { order, shopify: o } = await shopify([{ sku: "KM-1", qty: 1 }], {
      number: 1505,
    });
    await push();
    await ingestOrder(db, {
      ...o,
      displayFinancialStatus: "REFUNDED",
      updatedAt: new Date().toISOString(),
    });
    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await sentFor("#1505"))!.status).toBe("cancelled");
    expect((await pushRow(order.id)).status).toBe("canceled");
  });

  it("a quantity cut in Shopify after the push sends one box fewer", async () => {
    await product("Kayak Mat", "KM-1");
    const { shopify: o } = await shopify([{ sku: "KM-1", qty: 3 }], { number: 1520 });
    await push();
    const cut = {
      ...o,
      updatedAt: new Date().toISOString(),
      lineItems: { nodes: o.lineItems.nodes.map((l) => ({ ...l, currentQuantity: 2 })) },
    };
    await ingestOrder(db, cut);
    expect(await push()).toMatchObject({ updated: 1 });
    expect((await sentFor("#1520"))!.request.packages).toHaveLength(2);
  });

  it("an unknown SKU waits, then goes once the SKU is linked", async () => {
    const { order } = await shopify([{ sku: "NEW-SKU", qty: 1 }], {
      number: 1507,
    });
    expect(await push()).toMatchObject({ problem: 1, created: 0 });
    expect((await pushRow(order.id)).problem).toMatch(/NEW-SKU isn't recorded/);
    await product("New Mat", "NEW-SKU"); // links the SKU, which records the waiting line
    expect(await push()).toMatchObject({ created: 1 });
    expect(await pushRow(order.id)).toMatchObject({
      status: "pushed",
      problem: null,
    });
  });

  it("a new line that can't be packed leaves the last push as is and says why, until fixed", async () => {
    await product("Kayak Mat", "KM-1");
    const { order, shopify: o } = await shopify([{ sku: "KM-1", qty: 1 }], {
      number: 1509,
    });
    await push();
    const extra = {
      ...o.lineItems.nodes[0],
      id: `${o.lineItems.nodes[0].id}9`,
      sku: "ODD-1",
      quantity: 1,
    };
    await ingestOrder(db, {
      ...o,
      updatedAt: new Date().toISOString(),
      lineItems: { nodes: [...o.lineItems.nodes, extra] },
    });

    expect(await push()).toMatchObject({ problem: 1, updated: 0 });
    expect(await pushRow(order.id)).toMatchObject({
      status: "pushed",
      problem: expect.stringMatching(/ODD-1/),
    });
    expect((await sentFor("#1509"))!.request.packages).toHaveLength(1);

    await product("Odd Mat", "ODD-1");
    expect(await push()).toMatchObject({ updated: 1 });
    expect(await pushRow(order.id)).toMatchObject({
      status: "pushed",
      problem: null,
    });
    expect((await sentFor("#1509"))!.request.packages).toHaveLength(2);
  });

  it("an unpaid order isn't saved, so nothing is pushed", async () => {
    await product("Kayak Mat", "KM-1");
    await shopify([{ sku: "KM-1", qty: 1 }], { status: "PENDING" });
    expect(await push()).toMatchObject({ created: 0, problem: 0 });
    expect(await source.pushed()).toHaveLength(0);
  });
});

describe("orders to Canada", () => {
  const hs = (productId: string, hsCode: string) => db.update(schema.products).set({ hsCode }).where(eq(schema.products.id, productId));

  it("wait for an HS code, then go with customs at what the customer paid per unit", async () => {
    const kayak = await product("Kayak Mat", "KM-1", { weight: 9.5 });
    const { order } = await shopify([{ sku: "KM-1", qty: 2 }], { number: 1530, region: "BC" });
    expect(await push()).toMatchObject({ problem: 1, created: 0 });
    expect((await pushRow(order.id)).problem).toBe("Set an HS tariff code for Kayak Mat (needed to ship across the border).");

    await hs(kayak, "6306.90");
    expect(await push()).toMatchObject({ created: 1 });
    const r = (await sentFor("#1530"))!.request;
    expect(r.customs).toEqual({ contents: "merchandise", non_delivery: "return_to_sender" });
    expect(r.packages).toHaveLength(2);
    expect(r.packages[1].products).toEqual([
      {
        description: "Kayak Mat",
        quantity: 1,
        value: { currency: "usd", amount: 100 },
        weight: { value: 9.5, unit: "pound" },
        harmonized_tariff_code: "6306.90",
        country_of_origin: "US",
        sku: "KM-1",
      },
    ]);
  });

  it("a 2-pack's price is split across its two boxes", async () => {
    const pack = await product("LakeMat XL", "LM-XL-2PK", { perUnit: 2 });
    await hs(pack, "6306.90");
    await shopify([{ sku: "LM-XL-2PK", qty: 1 }], { number: 1531, region: "BC" });
    await push();
    const r = (await sentFor("#1531"))!.request;
    expect(r.packages.map((p) => p.products![0].value.amount)).toEqual([50, 50]);
  });

  it("a quantity cut keeps the per-unit value (the line total is for the original quantity)", async () => {
    const kayak = await product("Kayak Mat", "KM-1");
    await hs(kayak, "6306.90");
    const { shopify: o } = await shopify([{ sku: "KM-1", qty: 3 }], { number: 1532, region: "BC" });
    await push();
    await ingestOrder(db, {
      ...o,
      updatedAt: new Date().toISOString(),
      lineItems: { nodes: o.lineItems.nodes.map((l) => ({ ...l, currentQuantity: 1 })) },
    });
    await push();
    const r = (await sentFor("#1532"))!.request;
    expect(r.packages).toHaveLength(1);
    expect(r.packages[0].products![0].value.amount).toBe(100);
  });

  it("US orders carry no customs", async () => {
    await product("Kayak Mat", "KM-1");
    await shopify([{ sku: "KM-1", qty: 1 }], { number: 1533 });
    await push();
    const r = (await sentFor("#1533"))!.request;
    expect(r).not.toHaveProperty("customs");
    expect(r.packages[0]).not.toHaveProperty("products");
  });
});

describe("Amazon orders", () => {
  it("are flagged, not pushed, while Amazon shares no street address", async () => {
    await product("LakeMat XL", "LM-XL", { channel: "amazon" });
    const amazonDir = await mkdtemp(path.join(tmpdir(), "amz-"));
    for (const market of ["US", "CA"] as const) {
      const f = fakeOrder({
        market,
        purchasedAt: new Date(Date.now() - 3600_000).toISOString(),
        items: [{ sku: "LM-XL", qty: 1, price: 200 }],
      });
      await writeFile(path.join(amazonDir, `${f.order.AmazonOrderId}.json`), JSON.stringify(f));
    }
    await syncPage(db, new FakeOrderSource(amazonDir), new Date(Date.now() - 86_400_000).toISOString(), null);

    expect(await push()).toMatchObject({ problem: 2, created: 0 });
    const rows = await db.select().from(schema.shipstationPushes);
    expect(rows.map((r) => r.problem)).toEqual([
      expect.stringMatching(/No full ship-to address/),
      expect.stringMatching(/No full ship-to address/),
    ]);
    // The plan itself is fine: the boxes are known, only the address is missing.
    expect(rows[0].packages).toHaveLength(1);
  });
});

describe("dealer orders through the webhook", () => {
  const SECRET = "dealer-secret";
  const dealer = (number: string, event: "placed" | "canceled", fulfillment: "ship" | "pickup" = "ship") => ({
    event,
    number,
    placedAt: new Date(Date.now() - 3600_000).toISOString(),
    dealer: {
      id: "dealer-1",
      name: "Lakeside Docks",
      billingEmail: "ap@lakeside.test",
      phone: null,
    },
    placedBy: { name: "Sam", email: "sam@lakeside.test" },
    fulfillment,
    shipTo:
      fulfillment === "ship"
        ? {
            name: "Receiving",
            company: "Lakeside Docks",
            line1: "1 Dock St",
            city: "Holland",
            state: "MI",
            zip: "49423",
            country: "US",
          }
        : null,
    poNumber: null,
    notes: null,
    paymentMethod: "net30",
    subtotal: 200,
    pickupDiscountTotal: 0,
    total: 200,
    items: [
      {
        line: 1,
        sku: "KM-1",
        title: "Kayak Mat",
        qty: 2,
        unitPrice: 100,
        lineTotal: 200,
        pickupDiscount: 0,
      },
    ],
  });
  let app: ReturnType<typeof createApp>;
  const send = (body: unknown, at = Math.floor(Date.now() / 1000)) => {
    const raw = JSON.stringify(body);
    const ts = String(at);
    return app.request("/api/webhooks/dealers", {
      method: "POST",
      body: raw,
      headers: {
        "content-type": "application/json",
        "x-dealers-timestamp": ts,
        "x-dealers-signature": signDealerBody(raw, ts, SECRET),
      },
    });
  };

  beforeEach(async () => {
    process.env.DEALER_WEBHOOK_SECRET = SECRET;
    app = createApp(appDeps());
    await product("Kayak Mat", "KM-1"); // dealers fall back to the Shopify SKU link
  });

  it("a shipped dealer order is pushed to the receiving name, then canceled with the order", async () => {
    expect((await send(dealer("D-1", "placed"))).status).toBe(200);
    expect(await push()).toMatchObject({ created: 1 });
    const r = (await sentFor("D-1"))!.request;
    expect(r.ship_to).toMatchObject({
      name: "Receiving",
      company_name: "Lakeside Docks",
      address_line1: "1 Dock St",
    });
    expect(r.packages).toHaveLength(2);

    expect((await send(dealer("D-1", "canceled"), Math.floor(Date.now() / 1000) + 1)).status).toBe(200);
    expect(await push()).toMatchObject({ canceled: 1 });
  });

  it("an order switched to pickup after the push is taken back out of ShipStation", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect((await send(dealer("D-3", "placed"), now)).status).toBe(200);
    expect(await push()).toMatchObject({ created: 1 });
    expect((await send(dealer("D-3", "placed", "pickup"), now + 1)).status).toBe(200);
    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await sentFor("D-3"))!.status).toBe("cancelled");
  });

  it("a pickup order is never pushed", async () => {
    expect((await send(dealer("D-2", "placed", "pickup"))).status).toBe(200);
    expect(await push()).toMatchObject({ skipped: 1, created: 0 });
    expect(await db.select().from(schema.shipstationPushes)).toHaveLength(0);
  });
});

/** createApp deps; the signed-in user is the x-test-email header. */
const started: string[] = [];
function appDeps() {
  return {
    getDb: () => db,
    notifyMailbox: async () => {},
    verifyPushToken: async () => false,
    documentUrl: async (k: string) => k,
    startAmazonSync: async () => "started" as const,
    notifyShopifyOrder: async () => {},
    startShopifyPull: async () => "started" as const,
    notifyShipStation: async () => {},
    startShipStationPull: async () => "started" as const,
    startShipStationPush: async (orderId: string) => {
      started.push(orderId);
      return "started" as const;
    },
    authenticate: async (req: Request) => {
      const email = req.headers.get("x-test-email");
      return email ? { email, name: null } : null;
    },
  };
}

describe("routes", () => {
  let app: ReturnType<typeof createApp>;
  const call = async (email: string, method: string, url: string) => {
    const res = await app.request(url, {
      method,
      headers: { "content-type": "application/json", "x-test-email": email },
    });
    return {
      status: res.status,
      json: (await res.json()) as Record<string, unknown> & { error?: string },
    };
  };

  beforeEach(() => {
    process.env.SHIPSTATION_MODE = "fake";
    process.env.SHIPSTATION_PUSH = "shadow";
    started.length = 0;
    app = createApp(appDeps());
  });

  it("the order page shows the planned boxes and the last push", async () => {
    await product("Kayak Mat", "KM-1", { weight: 9.5, dims: [30, 10, 6] });
    const { order } = await shopify([{ sku: "KM-1", qty: 2 }]);
    const before = await call(ACTOR, "GET", `/api/orders/${order.id}`);
    expect(before.json.shipstationPush).toMatchObject({
      mode: "shadow",
      push: null,
      plan: { kind: "packages" },
    });
    expect((before.json.shipstationPush as { plan: { packages: unknown[] } }).plan.packages).toHaveLength(2);

    await push();
    const after = await call(ACTOR, "GET", `/api/orders/${order.id}`);
    expect(after.json.shipstationPush).toMatchObject({
      push: { status: "pushed", mode: "shadow" },
    });

    const status = await call(ACTOR, "GET", "/api/orders/status");
    expect(status.json.shipstation).toMatchObject({
      push: { mode: "shadow", counts: { pushed: 1 } },
    });
  });

  it("Settings saves a product's HS code, checks it, and leaves it alone when not sent", async () => {
    const id = await product("Kayak Mat", "KM-1");
    const patch = async (body: Record<string, unknown>) => {
      const res = await app.request(`/api/products/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-test-email": ACTOR },
        body: JSON.stringify({ sku: "KM-1", shipWeightLb: "30", ...body }),
      });
      return { status: res.status, json: (await res.json()) as { error?: string } };
    };
    const hsCode = async () => (await db.select().from(schema.products).where(eq(schema.products.id, id)))[0].hsCode;
    expect((await patch({ hsCode: "6306.90" })).status).toBe(200);
    expect(await hsCode()).toBe("6306.90");
    expect((await patch({})).status).toBe(200);
    expect(await hsCode()).toBe("6306.90");
    expect(await patch({ hsCode: "63X" })).toMatchObject({ status: 400, json: { error: expect.stringMatching(/6 to 10 digits/) } });
    expect((await patch({ hsCode: "" })).status).toBe(200);
    expect(await hsCode()).toBeNull();
  });

  it("Send to ShipStation starts a push for that order", async () => {
    await product("Kayak Mat", "KM-1");
    const { order } = await shopify([{ sku: "KM-1", qty: 1 }]);
    const r = await call(ACTOR, "POST", `/api/orders/${order.id}/shipstation-push`);
    expect(r).toMatchObject({
      status: 200,
      json: { ok: expect.stringMatching(/Sending/) },
    });
    expect(started).toEqual([order.id]);
  });

  it("refuses when sending is off, for an unknown order, and for factory workers", async () => {
    await product("Kayak Mat", "KM-1");
    const { order } = await shopify([{ sku: "KM-1", qty: 1 }]);
    expect((await call(ACTOR, "POST", "/api/orders/00000000-0000-4000-8000-000000000000/shipstation-push")).status).toBe(404);
    expect((await call("floor@lakemat.com", "POST", `/api/orders/${order.id}/shipstation-push`)).status).toBe(403);
    process.env.SHIPSTATION_PUSH = "off";
    expect(await call(ACTOR, "POST", `/api/orders/${order.id}/shipstation-push`)).toMatchObject({
      status: 400,
      json: { error: expect.stringMatching(/off/) },
    });
    expect(started).toEqual([]);
  });
});

describe("live ShipStation client (mocked network)", () => {
  type Call = {
    url: string;
    method: string;
    headers: Record<string, string>;
    body: unknown;
  };
  const calls: Call[] = [];
  const client = (respond: (url: URL, init: RequestInit) => Response) =>
    new LiveShipStationSource(
      new ShipStationApi("test-key", {
        fetch: async (input, init = {}) => {
          const url = new URL(String(input));
          calls.push({
            url: url.pathname,
            method: init.method ?? "GET",
            headers: init.headers as Record<string, string>,
            body: init.body ? JSON.parse(String(init.body)) : null,
          });
          return respond(url, init);
        },
      }),
    );
  const req = {
    external_shipment_id: "factory:x",
    shipment_number: "#1",
  } as SsShipmentRequest;
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });

  beforeEach(() => {
    calls.length = 0;
  });

  it("creates with POST /v2/shipments, one shipment, and the API key", async () => {
    const live = client(() => json({ has_errors: false, shipments: [{ shipment_id: "se-123" }] }));
    expect(await live.createOrder(req)).toEqual({ shipmentId: "se-123" });
    expect(calls[0]).toMatchObject({
      url: "/v2/shipments",
      method: "POST",
      headers: { "API-Key": "test-key" },
      body: { shipments: [req] },
    });
  });

  it("a create ShipStation refuses is a non-retryable error with its message", async () => {
    const live = client(() =>
      json({
        has_errors: true,
        shipments: [{ shipment_id: null, errors: [{ message: "Invalid postal code" }] }],
      }),
    );
    const err = await live.createOrder(req).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ShipStationError);
    expect(err).toMatchObject({
      retryable: false,
      message: expect.stringMatching(/Invalid postal code/),
    });
  });

  it("finds an order by our key, and treats 404 as none", async () => {
    const live = client((url) =>
      url.pathname.endsWith("factory%3Afound") ? json({ shipment_id: "se-9" }) : json({ message: "not found" }, 404),
    );
    expect(await live.findOrder("factory:found")).toEqual({
      shipmentId: "se-9",
    });
    expect(await live.findOrder("factory:missing")).toBeNull();
    expect(calls[0].url).toBe("/v2/shipments/external_shipment_id/factory%3Afound");
  });

  it("updates with PUT, cancels on a 204 with no body, and a 404 cancel is already done", async () => {
    let cancelStatus = 204;
    const live = client((url, init) => {
      if (url.pathname.endsWith("/cancel")) return new Response(null, { status: cancelStatus });
      return init.method === "PUT" ? json({ shipment_id: "se-1" }) : json({}, 400);
    });
    await live.updateOrder("se-1", req);
    expect(calls[0]).toMatchObject({
      url: "/v2/shipments/se-1",
      method: "PUT",
      body: req,
    });
    await expect(live.cancelOrder("se-1")).resolves.toBeUndefined();
    expect(calls[1]).toMatchObject({
      url: "/v2/shipments/se-1/cancel",
      method: "PUT",
    });
    cancelStatus = 404;
    await expect(live.cancelOrder("se-1")).resolves.toBeUndefined();
  });

  it("a 503 on cancel is retryable", async () => {
    const live = client(() => new Response("down", { status: 503 }));
    await expect(live.cancelOrder("se-1")).rejects.toMatchObject({
      retryable: true,
      status: 503,
    });
  });
});

describe("pushSince", () => {
  const now = new Date("2026-12-14T12:00:00Z");
  it("defaults to 30 days back, takes a date, and refuses a typo", () => {
    expect(pushSince(undefined, now).toISOString()).toBe("2026-11-14T12:00:00.000Z");
    expect(pushSince("2026-12-15", now).toISOString()).toBe("2026-12-15T00:00:00.000Z");
    expect(() => pushSince("12/15/26x", now)).toThrow(/SHIPSTATION_PUSH_SINCE "12\/15\/26x" isn't a date/);
  });
});

// Orders into the Lacey Factory store in ShipStation: create, unchanged, update,
// cancel, problems, the trial (shadow) cleanup, and labels linking back.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeEach, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { Address } from "../src/db/schema";
import type { DB } from "../src/db/types";
import { applyOrder, getOrder, mapSku, saveOrder } from "../src/domain/orders";
import { fakeLabel } from "../src/shipstation/fake-labels";
import { factoryKey } from "../src/domain/shipments";
import { pushOrders, type PushConfig, TRIAL_TAG } from "../src/shipstation/push";
import { FakeShipStationSource } from "../src/shipstation/source";
import { ingestEvent } from "../src/shipstation/sync";

const ACTOR = "eric@lakemat.com";
const cfg: PushConfig = { mode: "shadow", storeId: "store-1" };
const since = new Date("2026-11-01T00:00:00Z");

const ADDRESS: Address = {
  name: "Pat Lake",
  company: null,
  address1: "12 Shore Rd",
  address2: null,
  city: "Holland",
  province: "Michigan",
  provinceCode: "MI",
  zip: "49423",
  country: "United States",
  countryCode: "US",
  phone: "555-0100",
};

let db: DB;
let dir: string;
let source: FakeShipStationSource;

/** A sellable product: a pole recipe, a box and a packed weight. */
async function product(name: string, sku: string, weight: number | null, dims: [number, number, number] | null) {
  const [p] = await db.insert(schema.products).values({ name, productLine: "LakeMat", sku, shipWeightLb: weight }).returning();
  const [pole] = await db.insert(schema.steelItems).values({ name: `${name} pole`, kind: "steel" }).returning();
  await db.insert(schema.productSteel).values({ productId: p.id, steelItemId: pole.id, qty: 2 });
  if (dims) {
    const [b] = await db
      .insert(schema.steelItems)
      .values({ name: `${name} BOX`, kind: "box", lengthIn: dims[0], widthIn: dims[1], heightIn: dims[2] })
      .returning();
    await db.insert(schema.productSteel).values({ productId: p.id, steelItemId: b.id, qty: 1 });
  }
  await mapSku(db, ACTOR, { source: "shopify", sku, productId: p.id, qtyPerUnit: 1 });
  return p.id;
}

async function shopifyOrder(n: number, lines: [string, number][], extra: { status?: string; address?: Address | null; updated?: string } = {}) {
  const { id } = await saveOrder(db, {
    order: {
      source: "shopify",
      externalId: `gid://shopify/Order/${n}`,
      orderName: `#${n}`,
      status: extra.status ?? "PAID",
      currency: "USD",
      purchasedAt: new Date("2026-12-10T12:00:00Z"),
      lastUpdatedAt: new Date(extra.updated ?? "2026-12-10T12:00:00Z"),
      shippingAddress: extra.address === undefined ? ADDRESS : extra.address,
      raw: {},
    },
    items: lines.map(([sku, qty], i) => ({ externalItemId: String(i + 1), sku, title: sku, qtyOrdered: qty, raw: {} })),
  });
  await applyOrder(db, id);
  return id;
}

const push = (orderIds?: string[]) => pushOrders(db, source, cfg, { since, orderIds });
const pushRow = async (orderId: string) => (await db.select().from(schema.shipstationPushes).where(eq(schema.shipstationPushes.orderId, orderId)))[0];

beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;
  dir = await mkdtemp(path.join(tmpdir(), "ss-push-"));
  source = new FakeShipStationSource(dir);
  await product("LakeMat 10x20", "LM-1020", 38, [48, 12, 12]);
  await product("Kayak Mat", "KM-1", 9.5, [30, 10, 6]);
});

describe("pushing orders to the Lacey Factory store", () => {
  it("sends one ShipStation order with one package per unit, tagged for the trial", async () => {
    const id = await shopifyOrder(1001, [["LM-1020", 2], ["KM-1", 1]]);
    expect(await push()).toMatchObject({ created: 1 });

    const [sent] = await source.pushed();
    expect(sent.status).toBe("pending");
    const r = sent.request;
    expect(r).toMatchObject({ create_sales_order: true, store_id: "store-1", external_shipment_id: factoryKey(id), shipment_number: "#1001" });
    expect(r.tags).toEqual([{ name: TRIAL_TAG }]);
    expect(r.ship_to).toMatchObject({ name: "Pat Lake", address_line1: "12 Shore Rd", state_province: "MI", country_code: "US" });
    expect(r.items).toEqual([
      { name: "LakeMat 10x20", sku: "LM-1020", quantity: 2 },
      { name: "Kayak Mat", sku: "KM-1", quantity: 1 },
    ]);
    expect(r.packages).toHaveLength(3);
    expect(r.packages[0]).toEqual({
      weight: { value: 38, unit: "pound" },
      dimensions: { length: 48, width: 12, height: 12, unit: "inch" },
      label_messages: { reference1: "LM-1020 LakeMat 10x20", reference2: "Box 1 of 3", reference3: "#1001" },
    });
    expect(r.packages[2]).toMatchObject({ weight: { value: 9.5 }, label_messages: { reference2: "Box 3 of 3" } });

    expect(await pushRow(id)).toMatchObject({ status: "pushed", mode: "shadow", ssShipmentId: sent.shipmentId });
    expect((await pushRow(id)).packages).toHaveLength(3);
  });

  it("doesn't send an unchanged order again, and updates a changed one", async () => {
    const id = await shopifyOrder(1002, [["LM-1020", 1]]);
    await push();
    expect(await push()).toMatchObject({ created: 0, unchanged: 1 });

    await shopifyOrder(1002, [["LM-1020", 1]], { address: { ...ADDRESS, address1: "99 New St" }, updated: "2026-12-10T13:00:00Z" });
    expect(await push()).toMatchObject({ updated: 1 });
    const [sent] = await source.pushed();
    expect(sent.request.ship_to.address_line1).toBe("99 New St");
    expect((await pushRow(id)).status).toBe("pushed");
  });

  it("cancels the ShipStation copy when the order is canceled", async () => {
    const id = await shopifyOrder(1003, [["KM-1", 1]]);
    await push();
    await shopifyOrder(1003, [["KM-1", 1]], { status: "REFUNDED", updated: "2026-12-11T12:00:00Z" });
    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await source.pushed())[0].status).toBe("cancelled");
    expect((await pushRow(id)).status).toBe("canceled");
    expect(await push()).toMatchObject({ canceled: 0, created: 0 });
  });

  it("a failed cancel doesn't stop the sweep, and is tried again next time", async () => {
    const stuck = await shopifyOrder(1017, [["KM-1", 1]]);
    await push();
    await shopifyOrder(1017, [["KM-1", 1]], { status: "REFUNDED", updated: "2026-12-11T12:00:00Z" });
    const other = await shopifyOrder(1018, [["LM-1020", 1]]);
    const original = source.cancelOrder.bind(source);
    source.cancelOrder = async () => {
      throw new Error("ShipStation 503 on /v2/shipments/x/cancel");
    };

    expect(await push()).toMatchObject({ error: 1, created: 1 });
    expect(await pushRow(stuck)).toMatchObject({ status: "pushed", problem: "Couldn't cancel in ShipStation: ShipStation 503 on /v2/shipments/x/cancel" });
    expect((await pushRow(other)).status).toBe("pushed");

    source.cancelOrder = original;
    expect(await push()).toMatchObject({ canceled: 1 });
    expect(await pushRow(stuck)).toMatchObject({ status: "canceled", problem: null });
  });

  it("in the trial, cancels its copy once the old store connection ships the order", async () => {
    const id = await shopifyOrder(1004, [["KM-1", 1]]);
    await push();
    const f = fakeLabel({ orderSourceCode: "shopify", externalOrderId: "1004", shipmentNumber: "1004" });
    await writeFile(path.join(dir, `${f.label.label_id}.json`), JSON.stringify(f));
    await ingestEvent(db, source, { resource_type: "LABEL_CREATED_V2", data: { label_id: f.label.label_id } });
    expect((await getOrder(db, id))!.shipments).toHaveLength(1);

    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await pushRow(id)).status).toBe("canceled");
  });

  it("flags a product without a box, and sends it once the box is set", async () => {
    const muck = await product("MuckMat", "MM-1", 20, null);
    const id = await shopifyOrder(1005, [["MM-1", 1]]);
    expect(await push()).toMatchObject({ problem: 1, created: 0 });
    expect(await pushRow(id)).toMatchObject({ status: "problem", problem: "Set a box with its size and a ship weight for MuckMat." });

    const [b] = await db.insert(schema.steelItems).values({ name: "MUCK BOX", kind: "box", lengthIn: 40, widthIn: 10, heightIn: 10 }).returning();
    await db.insert(schema.productSteel).values({ productId: muck, steelItemId: b.id, qty: 1 });
    expect(await push()).toMatchObject({ created: 1 });
    expect((await pushRow(id)).status).toBe("pushed");
  });

  it("flags an order without a street address (Amazon without the restricted-data role)", async () => {
    const id = await shopifyOrder(1006, [["LM-1020", 1]], { address: { ...ADDRESS, address1: null, name: null } });
    expect(await push()).toMatchObject({ problem: 1 });
    expect((await pushRow(id)).problem).toMatch(/No full ship-to address/);
    expect(await source.pushed()).toHaveLength(0);
  });

  it("leaves unpaid orders and orders bought before the start date alone", async () => {
    await shopifyOrder(1007, [["LM-1020", 1]], { status: "PENDING" });
    expect(await pushOrders(db, source, cfg, { since })).toMatchObject({ created: 0 });
    await shopifyOrder(1008, [["LM-1020", 1]]);
    expect(await pushOrders(db, source, cfg, { since: new Date("2026-12-11T00:00:00Z") })).toMatchObject({ created: 0 });
  });

  it("saves a ShipStation refusal on the order and carries on with the rest", async () => {
    const bad = await shopifyOrder(1009, [["LM-1020", 1]]);
    const good = await shopifyOrder(1010, [["KM-1", 1]]);
    const original = source.createOrder.bind(source);
    source.createOrder = async (req) => {
      if (req.shipment_number === "#1009") throw new Error("ShipStation 400: bad address");
      return original(req);
    };
    expect(await push()).toMatchObject({ created: 1, error: 1 });
    expect(await pushRow(bad)).toMatchObject({ status: "error", problem: "ShipStation 400: bad address" });
    expect((await pushRow(good)).status).toBe("pushed");
  });

  it("finds an order whose create reply was lost instead of making a second one", async () => {
    const id = await shopifyOrder(1012, [["KM-1", 1]]);
    const original = source.createOrder.bind(source);
    source.createOrder = async (req) => {
      await original(req); // ShipStation made it...
      throw new Error("ShipStation 504 on /v2/shipments"); // ...but the reply never came back
    };
    expect(await push()).toMatchObject({ error: 1 });
    source.createOrder = original;

    expect(await push()).toMatchObject({ created: 0, updated: 1 });
    const sent = await source.pushed();
    expect(sent).toHaveLength(1);
    expect(await pushRow(id)).toMatchObject({ status: "pushed", ssShipmentId: sent[0].shipmentId });
  });

  // PGlite runs one transaction at a time, so this checks the outcome, not the lock itself:
  // the advisory lock in pushOrders is what keeps two runs apart on Postgres.
  it("the sweep and Send to ShipStation at the same time make one order", async () => {
    await shopifyOrder(1013, [["KM-1", 1]]);
    const [a, b] = await Promise.all([push(), push()]);
    expect(a.created + b.created).toBe(1);
    expect(await source.pushed()).toHaveLength(1);
  });

  it("sends a heartbeat for every order, so a long sweep isn't started twice", async () => {
    await shopifyOrder(1014, [["KM-1", 1]]);
    await shopifyOrder(1015, [["LM-1020", 1]]);
    let beats = 0;
    await pushOrders(db, source, cfg, { since, heartbeat: () => beats++ });
    expect(beats).toBe(2);
  });

  it("keeps label references plain ASCII and within 35 characters", async () => {
    await product("LakeMat Extra Long Name For The Big Dock 20x40", "LM-LONG", 60, [60, 14, 14]);
    await shopifyOrder(1016, [["LM-LONG", 1]]);
    await push();
    const [sent] = await source.pushed();
    const ref1 = sent.request.packages[0].label_messages.reference1;
    expect(ref1).toBe("LM-LONG LakeMat Extra Long Name For");
    expect(ref1).toMatch(/^[\x20-\x7e]{1,35}$/);
  });

  it("a failed update is retried as an update, never a second create", async () => {
    const id = await shopifyOrder(1020, [["KM-1", 1]]);
    await push();
    await shopifyOrder(1020, [["KM-1", 1]], { address: { ...ADDRESS, address1: "2 New Rd" }, updated: "2026-12-10T13:00:00Z" });
    const original = source.updateOrder.bind(source);
    source.updateOrder = async () => {
      throw new Error("ShipStation 503 on /v2/shipments/x");
    };
    expect(await push()).toMatchObject({ error: 1 });
    const failed = await pushRow(id);
    expect(failed).toMatchObject({ status: "error", ssShipmentId: expect.any(String) });

    source.updateOrder = original;
    expect(await push()).toMatchObject({ updated: 1, created: 0 });
    const sent = await source.pushed();
    expect(sent).toHaveLength(1);
    expect(sent[0].request.ship_to.address_line1).toBe("2 New Rd");
    expect(await pushRow(id)).toMatchObject({ status: "pushed", ssShipmentId: failed.ssShipmentId, problem: null });
  });

  it("an order canceled while its last update failed still cancels the ShipStation copy", async () => {
    const id = await shopifyOrder(1021, [["KM-1", 1]]);
    await push();
    await shopifyOrder(1021, [["KM-1", 2]], { updated: "2026-12-10T13:00:00Z" });
    source.updateOrder = async () => {
      throw new Error("ShipStation 503");
    };
    await push();
    await shopifyOrder(1021, [["KM-1", 2]], { status: "REFUNDED", updated: "2026-12-10T14:00:00Z" });
    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await source.pushed())[0].status).toBe("cancelled");
    expect((await pushRow(id)).status).toBe("canceled");
  });

  it("a pushed order whose address breaks keeps its copy, says why, and is still canceled with the order", async () => {
    const id = await shopifyOrder(1022, [["KM-1", 1]]);
    await push();
    await shopifyOrder(1022, [["KM-1", 1]], { address: { ...ADDRESS, name: null }, updated: "2026-12-10T13:00:00Z" });
    expect(await push()).toMatchObject({ problem: 1 });
    expect(await pushRow(id)).toMatchObject({ status: "pushed", problem: "The ship-to address has no name or company." });
    expect(await push()).toMatchObject({ problem: 1 }); // nothing new written

    await shopifyOrder(1022, [["KM-1", 1]], { address: { ...ADDRESS, name: null }, status: "REFUNDED", updated: "2026-12-10T14:00:00Z" });
    expect(await push()).toMatchObject({ canceled: 1 });
    expect((await source.pushed())[0].status).toBe("cancelled");
  });

  it("links a label bought for a Factory-store order back to the order", async () => {
    const id = await shopifyOrder(1011, [["KM-1", 1]]);
    const f = fakeLabel({ orderSourceCode: "api", externalOrderId: factoryKey(id), shipmentNumber: "#1011" });
    await writeFile(path.join(dir, `${f.label.label_id}.json`), JSON.stringify(f));
    expect(await ingestEvent(db, source, { resource_type: "LABEL_CREATED_V2", data: { label_id: f.label.label_id } })).toMatchObject({ matched: 1 });
    expect((await getOrder(db, id))!.shipments).toHaveLength(1);
  });
});

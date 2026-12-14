// Order edits before shipping: a line's quantity changes (Shopify currentQuantity,
// a re-sent dealer order), so its sale is recorded again at the new quantity,
// and stock follows. After shipping, a change is a refund and stock stays.
import { PGlite } from "@electric-sql/pglite";
import { and, eq, isNull, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeEach, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { mapSku } from "../src/domain/orders";
import { normalizeShopifyOrder } from "../src/shopify/normalize";
import { fakeShopifyOrder, SAMPLE_CUSTOMERS } from "../src/shopify/fake-orders";
import type { ShopifyOrder } from "../src/shopify/types";
import { ingestOrder } from "../src/shopify/sync";

const ACTOR = "eric@lakemat.com";
let db: DB;
let pole: string;
let n = 0;

async function product(sku: string, perUnit = 1) {
  const [p] = await db
    .insert(schema.products)
    .values({ name: `Mat ${sku}`, productLine: "LakeMat", sku })
    .returning();
  await db.insert(schema.productSteel).values({ productId: p.id, steelItemId: pole, qty: 2 });
  await mapSku(db, ACTOR, { source: "shopify", sku, productId: p.id, qtyPerUnit: perUnit });
  return p.id;
}

function order(qty: number) {
  return fakeShopifyOrder({
    id: 9_100_000 + ++n,
    region: "MI",
    customer: SAMPLE_CUSTOMERS.pat,
    createdAt: new Date(Date.now() - 3600_000).toISOString(),
    items: [{ sku: "KM-1", qty, price: 100 }],
  });
}

/** The same order, edited in Shopify: line 1's current quantity is now `qty`, a moment later. */
function edited(o: ShopifyOrder, qty: number, extra: Partial<ShopifyOrder> = {}): ShopifyOrder {
  const at = new Date(new Date(o.updatedAt).getTime() + 60_000).toISOString();
  return { ...o, ...extra, updatedAt: at, lineItems: { nodes: o.lineItems.nodes.map((l) => ({ ...l, currentQuantity: qty })) } };
}

const line = async (o: ShopifyOrder) => {
  const [ord] = await db.select().from(schema.orders).where(eq(schema.orders.externalId, o.id));
  const [item] = await db.select().from(schema.orderItems).where(eq(schema.orderItems.orderId, ord.id));
  return { order: ord, item };
};
const liveSales = () => db.select().from(schema.sales).where(isNull(schema.sales.voidedAt));
/** Poles taken by sales that still count. */
const polesUsed = async () =>
  (
    await db
      .select({ n: sql<number>`coalesce(sum(${schema.steelUsage.qty}), 0)::int` })
      .from(schema.steelUsage)
      .where(and(eq(schema.steelUsage.steelItemId, pole), isNull(schema.steelUsage.voidedAt)))
  )[0].n;

beforeEach(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;
  [{ id: pole }] = await db.insert(schema.steelItems).values({ name: "10' pole", kind: "steel" }).returning();
});

describe("normalizeShopifyOrder", () => {
  it("uses what's left after edits, falling back to the ordered quantity", () => {
    const o = order(3);
    expect(normalizeShopifyOrder(edited(o, 1)).items[0].qtyOrdered).toBe(1);
    const old = { ...o, lineItems: { nodes: o.lineItems.nodes.map((l) => ({ ...l, currentQuantity: undefined })) } };
    expect(normalizeShopifyOrder(old).items[0].qtyOrdered).toBe(3);
  });
});

describe("a quantity edit before shipping", () => {
  it("records the sale again at the new quantity and gives the stock back", async () => {
    await product("KM-1");
    const o = order(3);
    await ingestOrder(db, o);
    const before = await line(o);
    expect(before.item).toMatchObject({ state: "recorded", qtyRecorded: 3 });
    expect(await polesUsed()).toBe(6);

    await ingestOrder(db, edited(o, 2));
    const after = await line(o);
    expect(after.item).toMatchObject({ state: "recorded", qtyOrdered: 2, qtyRecorded: 2 });
    expect(after.item.saleId).not.toBe(before.item.saleId);
    const live = await liveSales();
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ qty: 2, externalRef: `shopify:${o.id}:${o.lineItems.nodes[0].id}` });
    expect(await polesUsed()).toBe(4);

    // The undone sale keeps its history under a freed reference.
    const [old] = await db.select().from(schema.sales).where(eq(schema.sales.id, before.item.saleId!));
    expect(old.voidedAt).not.toBeNull();
    expect(old.externalRef).toBe(`shopify:${o.id}:${o.lineItems.nodes[0].id}~void~${old.id}`);
  });

  it("can go up and back down again", async () => {
    await product("KM-1");
    const o = order(2);
    await ingestOrder(db, o);
    const up = edited(o, 4);
    await ingestOrder(db, up);
    await ingestOrder(db, edited(up, 2));
    expect((await liveSales()).map((s) => s.qty)).toEqual([2]);
    expect(await polesUsed()).toBe(4);
    expect(await db.select().from(schema.sales)).toHaveLength(3);
  });

  it("keeps the products per unit the sale was recorded with, even after the SKU link changes", async () => {
    await product("KM-1", 2); // a 2-pack
    const o = order(1);
    await ingestOrder(db, o);
    expect((await liveSales())[0].qty).toBe(2);

    await mapSku(db, ACTOR, { source: "shopify", sku: "KM-1", productId: (await liveSales())[0].productId, qtyPerUnit: 3 });
    expect((await liveSales())[0].qty).toBe(2); // a link change alone never touches a recorded sale

    await ingestOrder(db, edited(o, 2));
    expect((await liveSales())[0].qty).toBe(4);
  });

  it("a removed line (current quantity 0) undoes its sale", async () => {
    await product("KM-1");
    const o = order(2);
    await ingestOrder(db, o);
    await ingestOrder(db, edited(o, 0));
    expect((await line(o)).item.state).toBe("canceled");
    expect(await liveSales()).toHaveLength(0);
    expect(await polesUsed()).toBe(0);
  });
});

describe("after shipping", () => {
  it("a quantity change is a refund: the sale and stock stay", async () => {
    await product("KM-1");
    const o = order(3);
    await ingestOrder(db, o);
    await ingestOrder(db, edited(o, 2, { displayFulfillmentStatus: "FULFILLED", displayFinancialStatus: "PARTIALLY_REFUNDED" }));
    expect((await line(o)).item).toMatchObject({ qtyOrdered: 2, qtyRecorded: 3 });
    expect((await liveSales())[0].qty).toBe(3);
    expect(await polesUsed()).toBe(6);
  });

  it("a shipped line that drops to 0 is a refund too: the sale and stock stay", async () => {
    await product("KM-1");
    const o = order(2);
    await ingestOrder(db, o);
    await ingestOrder(db, edited(o, 0, { displayFulfillmentStatus: "FULFILLED", displayFinancialStatus: "PARTIALLY_REFUNDED" }));
    expect((await line(o)).item).toMatchObject({ state: "recorded", qtyOrdered: 0, qtyRecorded: 2 });
    expect((await liveSales())[0].qty).toBe(2);
    expect(await polesUsed()).toBe(4);
  });

  it("a ShipStation label counts as shipped too", async () => {
    await product("KM-1");
    const o = order(3);
    await ingestOrder(db, o);
    const { order: ord } = await line(o);
    await db.insert(schema.shipments).values({ labelId: "se-l1", orderId: ord.id, status: "completed", cost: 10, raw: {} });
    await ingestOrder(db, edited(o, 1));
    expect((await liveSales())[0].qty).toBe(3);
  });
});

describe("re-recording is all or nothing", () => {
  it("if the new sale can't be recorded, the old one stays and a later sync finishes the job", async () => {
    const id = await product("KM-1");
    const o = order(3);
    await ingestOrder(db, o);
    const before = await line(o);

    // The recipe is taken away, so a new sale can't be recorded.
    await db.delete(schema.productSteel).where(eq(schema.productSteel.productId, id));
    const cut = edited(o, 2);
    await ingestOrder(db, cut);
    const stuck = await line(o);
    expect(stuck.item).toMatchObject({ state: "recorded", saleId: before.item.saleId, qtyRecorded: 3 });
    expect(stuck.item.problem).toMatch(/Quantity changed to 2, but the sale couldn't be recorded again: .*no recipe/);
    const [old] = await db.select().from(schema.sales).where(eq(schema.sales.id, before.item.saleId!));
    expect(old).toMatchObject({ voidedAt: null, qty: 3, externalRef: `shopify:${o.id}:${o.lineItems.nodes[0].id}` });
    expect(await polesUsed()).toBe(6);

    // Recipe back; the next time the order comes through (same copy), it's re-recorded.
    await db.insert(schema.productSteel).values({ productId: id, steelItemId: pole, qty: 2 });
    await ingestOrder(db, cut);
    expect((await line(o)).item).toMatchObject({ qtyRecorded: 2, problem: null });
    expect((await liveSales()).map((x) => x.qty)).toEqual([2]);
    expect(await polesUsed()).toBe(4);
  });
});

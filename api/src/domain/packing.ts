// How an order is packed for ShipStation: every product unit goes in its own
// box (the product's box from its recipe), with the product's packed weight.
// ShipStation can't do this itself, so the factory sends each order to the
// "Lacey Factory" store already split into packages. All packing rules live in
// planPackages; loadPackingInputs only reads what it needs.
import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { orderItems, orders, products, productSteel, type PushPackage, sales, steelItems } from "../db/schema";
import type { DB } from "../db/types";

/** A product as packing sees it: its box (null: none set) and packed weight. */
export type PackingProduct = {
  id: string;
  name: string;
  sku: string | null;
  shipWeightLb: number | null;
  hsCode: string | null;
  box: { name: string; lengthIn: number | null; widthIn: number | null; heightIn: number | null } | null;
};

export type PackingLine = {
  state: (typeof orderItems.$inferSelect)["state"];
  sku: string | null;
  title: string | null;
  /** Units of the product: the recorded sale's qty (order qty × products per unit). */
  units: number;
  /** What one product unit sold for, after discounts (customs value); null when the channel gave no price. */
  unitValue: number | null;
  product: PackingProduct | null;
};

export type PackingOrder = {
  fulfillmentChannel: string | null;
  shipServiceLevel: string | null;
  lines: PackingLine[];
};

export type PackingPlan =
  | { kind: "packages"; packages: PushPackage[] }
  /** Nothing for us to ship: picked up, shipped by Amazon, or no factory products on it. */
  | { kind: "skip"; reason: string }
  /** Can't be packed until someone fixes this. */
  | { kind: "problem"; problem: string };

/** The rule: one box per product unit, in the product's own box at its packed weight. */
export function planPackages(o: PackingOrder): PackingPlan {
  if (o.fulfillmentChannel === "AFN") return { kind: "skip", reason: "Shipped by Amazon (FBA)." };
  if (o.shipServiceLevel === "Pickup") return { kind: "skip", reason: "Picked up by the dealer." };

  const lines = o.lines.filter((l) => l.state !== "ignored" && l.state !== "canceled");
  const unfinished = lines.find((l) => l.state !== "recorded");
  if (unfinished) {
    const what = unfinished.sku ?? unfinished.title ?? "a line";
    return { kind: "problem", problem: `Fix the order's lines first (${what} isn't recorded).` };
  }
  if (!lines.length) return { kind: "skip", reason: "No factory products on this order." };

  const missing = new Set<string>();
  const packages: PushPackage[] = [];
  for (const l of lines) {
    const p = l.product;
    if (!p) {
      missing.add(l.sku ?? l.title ?? "a line");
      continue;
    }
    const b = p.box;
    const positive = (n: number | null): n is number => n != null && n > 0;
    if (!b || !positive(b.lengthIn) || !positive(b.widthIn) || !positive(b.heightIn) || !positive(p.shipWeightLb)) {
      missing.add(p.name);
      continue;
    }
    for (let i = 0; i < l.units; i++) {
      packages.push({
        productId: p.id,
        productName: p.name,
        sku: p.sku,
        boxName: b.name,
        lengthIn: b.lengthIn,
        widthIn: b.widthIn,
        heightIn: b.heightIn,
        weightLb: p.shipWeightLb,
        hsCode: p.hsCode,
        unitValue: l.unitValue,
      });
    }
  }
  if (missing.size) return { kind: "problem", problem: `Set a box with its size and a ship weight for ${[...missing].join(", ")}.` };
  if (!packages.length) return { kind: "skip", reason: "No units to ship." };
  return { kind: "packages", packages };
}

/** What planPackages needs for each order, read in three queries. */
export async function loadPackingInputs(db: DB, orderIds: string[]): Promise<Map<string, PackingOrder>> {
  const out = new Map<string, PackingOrder>();
  if (!orderIds.length) return out;
  const [orderRows, lineRows] = await Promise.all([
    db
      .select({ id: orders.id, fulfillmentChannel: orders.fulfillmentChannel, shipServiceLevel: orders.shipServiceLevel })
      .from(orders)
      .where(inArray(orders.id, orderIds)),
    db
      .select({
        orderId: orderItems.orderId,
        externalItemId: orderItems.externalItemId,
        state: orderItems.state,
        sku: orderItems.sku,
        title: orderItems.title,
        productId: orderItems.productId,
        units: sales.qty,
        qtyOrdered: orderItems.qtyOrdered,
        itemPrice: orderItems.itemPrice,
        discount: orderItems.promotionDiscount,
        // Shopify's line total is for the quantity as first ordered (raw.quantity), which an edit can lower.
        pricedQty: sql<number | null>`case when jsonb_typeof(${orderItems.raw}->'quantity') = 'number' then (${orderItems.raw}->>'quantity')::int end`,
      })
      .from(orderItems)
      .leftJoin(sales, and(eq(orderItems.saleId, sales.id), isNull(sales.voidedAt)))
      .where(inArray(orderItems.orderId, orderIds))
      .orderBy(orderItems.orderId, orderItems.externalItemId),
  ]);

  const productIds = [...new Set(lineRows.map((l) => l.productId).filter((x): x is string => !!x))];
  const byId = new Map<string, PackingProduct>();
  if (productIds.length) {
    const [prods, boxes] = await Promise.all([
      db
        .select({ id: products.id, name: products.name, sku: products.sku, shipWeightLb: products.shipWeightLb, hsCode: products.hsCode })
        .from(products)
        .where(inArray(products.id, productIds)),
      db
        .select({
          productId: productSteel.productId,
          name: steelItems.name,
          lengthIn: steelItems.lengthIn,
          widthIn: steelItems.widthIn,
          heightIn: steelItems.heightIn,
        })
        .from(productSteel)
        .innerJoin(steelItems, eq(productSteel.steelItemId, steelItems.id))
        .where(and(inArray(productSteel.productId, productIds), eq(steelItems.kind, "box"))),
    ]);
    for (const p of prods) {
      const box = boxes.find((b) => b.productId === p.id);
      byId.set(p.id, { ...p, box: box ? { name: box.name, lengthIn: box.lengthIn, widthIn: box.widthIn, heightIn: box.heightIn } : null });
    }
  }

  for (const o of orderRows) {
    out.set(o.id, {
      fulfillmentChannel: o.fulfillmentChannel,
      shipServiceLevel: o.shipServiceLevel,
      lines: lineRows
        .filter((l) => l.orderId === o.id)
        .map((l) => ({
          state: l.state,
          sku: l.sku,
          title: l.title,
          // A recorded line without a live sale shouldn't happen; 0 units makes it visible as "no units".
          units: l.units ?? 0,
          unitValue: unitValue(l),
          product: l.productId ? (byId.get(l.productId) ?? null) : null,
        })),
    });
  }
  return out;
}

/** One product unit's share of what the line sold for, after discounts, to the cent. */
function unitValue(l: { units: number | null; qtyOrdered: number; itemPrice: number | null; discount: number | null; pricedQty: number | null }) {
  if (l.itemPrice == null || !l.units || l.qtyOrdered < 1) return null;
  const perUnit = l.units / l.qtyOrdered; // products per unit sold (a 2-pack is 2)
  const value = (l.itemPrice - (l.discount ?? 0)) / ((l.pricedQty ?? l.qtyOrdered) * perUnit);
  return Math.round(value * 100) / 100;
}

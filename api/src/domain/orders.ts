// Sales-channel orders (Amazon and Shopify). Orders are saved as the channel sent
// them; applyOrder then turns each paid line into a sale through recordSale,
// and a cancel undoes it. Everything here is safe to run again.
import { todayInMichigan } from "@lacey-factory/shared/feet";
import { sumMoney } from "@lacey-factory/shared/money";
import { and, desc, eq, ilike, inArray, isNull, lt, or, type SQL, sql } from "drizzle-orm";

import { channelSkus, channelSync, customers, orderItems, orders, products, sales, shipments, type SyncSource } from "../db/schema";
import type { DB } from "../db/types";
import { type CustomerInput, matchCustomer } from "./customers";
import { UserError } from "./errors";
import { recordSale, releaseSaleRef, type SaleSource, voidSale } from "./sales";
import { linkWaitingShipments, shipmentsForOrder, shippingForOrders } from "./shipments";

export type Order = typeof orders.$inferSelect;
export type OrderItem = typeof orderItems.$inferSelect;
export type ItemState = OrderItem["state"];

/** An order row as a channel's normalizer builds it. Columns left out are kept as they are. */
export type OrderValues = Omit<typeof orders.$inferInsert, "id" | "customerId" | "firstSeenAt" | "syncedAt">;
export type OrderItemValues = Omit<
  typeof orderItems.$inferInsert,
  "id" | "orderId" | "state" | "problem" | "productId" | "saleId"
>;
export type NormalizedOrder = { order: OrderValues; items: OrderItemValues[]; customer?: CustomerInput | null };

/** Who the app records channel sales as. */
export const syncActor = (source: SaleSource) => `${source}-sync`;

const CHANNEL_NAMES: Partial<Record<SaleSource, string>> = { amazon: "Amazon", shopify: "Shopify", dealer: "Dealer" };

/** Statuses where the buyer has paid, so the sale counts. */
const PAID: Partial<Record<SaleSource, Set<string>>> = {
  amazon: new Set(["Unshipped", "PartiallyShipped", "Shipped", "InvoiceUnconfirmed"]),
  // Shopify's displayFinancialStatus. A partial refund keeps the sale (returns aren't handled yet).
  shopify: new Set(["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED"]),
  // Dealer portal (dealers.lakemat.com): only placed orders are sent (card paid, or Net-30 invoiced).
  dealer: new Set(["placed"]),
};
const CANCELED: Partial<Record<SaleSource, Set<string>>> = {
  amazon: new Set(["Canceled", "Unfulfillable"]),
  shopify: new Set(["REFUNDED", "VOIDED"]),
  dealer: new Set(["canceled"]),
};

export function wantedState(source: SaleSource, status: string, canceledAt?: Date | null): "paid" | "waiting" | "canceled" {
  if (canceledAt || CANCELED[source]?.has(status)) return "canceled";
  if (PAID[source]?.has(status)) return "paid";
  return "waiting"; // Amazon Pending; Shopify PENDING, AUTHORIZED
}

export const saleRef = (o: Pick<Order, "source" | "externalId">, i: Pick<OrderItem, "externalItemId">) =>
  `${o.source}:${o.externalId}:${i.externalItemId}`;

/**
 * Insert or update an order and its lines, and link it to its customer. An
 * older copy never overwrites a newer one. Returns the order id and whether anything changed.
 */
export async function saveOrder(db: DB, n: NormalizedOrder): Promise<{ id: string; changed: boolean }> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select({ id: orders.id, lastUpdatedAt: orders.lastUpdatedAt })
      .from(orders)
      .where(and(eq(orders.source, n.order.source), eq(orders.externalId, n.order.externalId)))
      .for("update");
    if (existing && existing.lastUpdatedAt.getTime() > n.order.lastUpdatedAt.getTime()) {
      return { id: existing.id, changed: false };
    }

    const customerId = n.customer ? await matchCustomer(tx, n.order.source, n.customer) : undefined;
    const values = { ...n.order, ...(customerId ? { customerId } : {}) };
    let id: string;
    if (existing) {
      id = existing.id;
      await tx.update(orders).set({ ...values, syncedAt: new Date() }).where(eq(orders.id, id));
    } else {
      [{ id }] = await tx.insert(orders).values(values).returning({ id: orders.id });
    }
    for (const item of n.items) {
      const { externalItemId, ...data } = item;
      await tx
        .insert(orderItems)
        .values({ orderId: id, externalItemId, ...data })
        .onConflictDoUpdate({ target: [orderItems.orderId, orderItems.externalItemId], set: data });
    }
    await linkWaitingShipments(tx, { id, source: n.order.source, externalId: n.order.externalId, orderName: n.order.orderName });
    return { id, changed: true };
  });
}

/** Whether an order exists (routes that act on one). */
export async function findOrderById(db: DB, id: string) {
  const [o] = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, id));
  return o ?? null;
}

/** Saved copy of an order, for skipping unchanged ones during sync. */
export async function findOrder(db: DB, source: SaleSource, externalId: string) {
  const [o] = await db
    .select({ id: orders.id, lastUpdatedAt: orders.lastUpdatedAt })
    .from(orders)
    .where(and(eq(orders.source, source), eq(orders.externalId, externalId)));
  return o ?? null;
}

const setItem = (db: DB, id: string, values: Partial<OrderItem>) => db.update(orderItems).set(values).where(eq(orderItems.id, id));

/**
 * Bring stock in line with the order: paid lines become sales, canceled lines
 * undo theirs, unpaid lines wait. Lines that can't be recorded yet say why.
 */
export async function applyOrder(db: DB, orderId: string, actorOverride?: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
  if (!order) throw new UserError("Order not found.");
  const actor = actorOverride ?? syncActor(order.source);
  const items = await db.select().from(orderItems).where(eq(orderItems.orderId, orderId));
  const want = wantedState(order.source, order.status, order.canceledAt);

  let shipped: boolean | undefined;
  const isShipped = async () => (shipped ??= await hasShipped(db, order));

  for (const item of items) {
    // A shipped line that drops to 0 is a refund, like any other cut after shipping: the sale and stock stay.
    if (want !== "canceled" && item.qtyOrdered < 1 && item.state === "recorded" && (await isShipped())) continue;
    if (want === "canceled" || item.qtyOrdered < 1) {
      if (item.saleId) {
        const [sale] = await db.select({ voidedAt: sales.voidedAt }).from(sales).where(eq(sales.id, item.saleId));
        if (sale && !sale.voidedAt) await voidSale(db, actor, item.saleId);
      }
      if (item.state !== "canceled") await setItem(db, item.id, { state: "canceled", problem: null });
      continue;
    }
    if (want === "waiting") {
      if (item.state !== "waiting" && item.state !== "recorded") await setItem(db, item.id, { state: "waiting", problem: null });
      continue;
    }
    if (item.state === "recorded") {
      if (item.qtyRecorded != null && item.qtyRecorded !== item.qtyOrdered && !(await isShipped())) await requantify(db, actor, order, item);
      continue;
    }

    const mapping = item.sku ? await findSkuMapping(db, order.source, item.sku) : undefined;
    if (!mapping) {
      await setItem(db, item.id, {
        state: "needs_mapping",
        problem: item.sku ? `SKU ${item.sku} isn't linked to a product.` : "This line has no SKU.",
      });
      continue;
    }
    if (!mapping.productId) {
      if (item.state !== "ignored") await setItem(db, item.id, { state: "ignored", problem: null });
      continue;
    }
    try {
      const { sale } = await recordSale(db, actor, {
        productId: mapping.productId,
        qty: item.qtyOrdered * mapping.qtyPerUnit,
        soldOn: todayInMichigan(order.purchasedAt),
        source: order.source,
        externalRef: saleRef(order, item),
        note: saleNote(order),
      });
      await setItem(db, item.id, { state: "recorded", problem: null, productId: mapping.productId, saleId: sale.id, qtyRecorded: item.qtyOrdered });
    } catch (err) {
      if (!(err instanceof UserError)) throw err;
      await setItem(db, item.id, { state: "needs_recipe", problem: err.message, productId: mapping.productId });
    }
  }
}

/** The channel says the order has (partly) shipped, or we bought a label for it. */
async function hasShipped(db: DB, order: Order) {
  if (["Shipped", "PartiallyShipped"].includes(order.status)) return true;
  if (["FULFILLED", "PARTIALLY_FULFILLED"].includes(order.fulfillmentStatus ?? "")) return true;
  const [label] = await db
    .select({ id: shipments.id })
    .from(shipments)
    .where(and(eq(shipments.orderId, order.id), eq(shipments.status, "completed"), isNull(shipments.voidedAt)))
    .limit(1);
  return !!label;
}

/**
 * A recorded line whose quantity changed (an order edit before shipping):
 * undo its sale and record it again at the new quantity, with the same product
 * and products per unit as before (a SKU remap never changes a recorded sale).
 * Once the order has shipped, a change is a return or refund and stock stays as is.
 */
async function requantify(db: DB, actor: string, order: Order, item: OrderItem) {
  const recorded = item.qtyRecorded;
  if (recorded == null || !item.saleId) return;
  try {
    // All or nothing: if the new sale can't be recorded, the old one stays as it was and a later sync tries again.
    await db.transaction(async (tx) => {
      const [old] = await tx.select().from(sales).where(eq(sales.id, item.saleId!)).for("update");
      if (!old || old.voidedAt) return;
      const perUnit = old.qty / recorded;
      await voidSale(tx, actor, old.id);
      await releaseSaleRef(tx, old.id);
      const { sale } = await recordSale(tx, actor, {
        productId: old.productId,
        qty: item.qtyOrdered * perUnit,
        soldOn: old.soldOn,
        source: order.source,
        externalRef: saleRef(order, item),
        note: saleNote(order),
      });
      await tx.update(orderItems).set({ saleId: sale.id, qtyRecorded: item.qtyOrdered, problem: null }).where(eq(orderItems.id, item.id));
    });
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    await setItem(db, item.id, { problem: `Quantity changed to ${item.qtyOrdered}, but the sale couldn't be recorded again: ${err.message}` });
  }
}

/**
 * The channel's SKU link. Dealer orders use the Shopify catalog's SKUs, so a
 * dealer SKU without its own link falls back to the Shopify one.
 */
async function findSkuMapping(db: DB, source: SaleSource, sku: string) {
  const [own] = await db.select().from(channelSkus).where(and(eq(channelSkus.source, source), eq(channelSkus.sku, sku)));
  if (own || source !== "dealer") return own;
  const [shopify] = await db.select().from(channelSkus).where(and(eq(channelSkus.source, "shopify"), eq(channelSkus.sku, sku)));
  return shopify;
}

function saleNote(o: Order) {
  if (o.source === "amazon") return `${o.marketplace ?? ""} order ${o.externalId}`.trim();
  return `${CHANNEL_NAMES[o.source] ?? o.source} order ${o.orderName ?? o.externalId}`;
}

/** Try again on every order with a line waiting for a SKU link or a recipe. */
export async function retryProblems(db: DB, sku?: string) {
  const rows = await db
    .selectDistinct({ orderId: orderItems.orderId })
    .from(orderItems)
    .where(
      and(
        inArray(orderItems.state, sku ? ["needs_mapping", "needs_recipe", "ignored"] : ["needs_mapping", "needs_recipe"]),
        sku ? eq(orderItems.sku, sku) : undefined,
      ),
    );
  for (const r of rows) await applyOrder(db, r.orderId);
  return rows.length;
}

// ── SKU links ──

export async function listChannelSkus(db: DB) {
  return db
    .select({ sku: channelSkus, productName: products.name })
    .from(channelSkus)
    .leftJoin(products, eq(channelSkus.productId, products.id))
    .orderBy(channelSkus.source, channelSkus.sku);
}

/**
 * Link a channel SKU to a product (or mark it "not a factory product"), then
 * record any orders that were waiting on it. Already-recorded sales stay as they are.
 */
export async function mapSku(
  db: DB,
  actor: string,
  input: { source: SaleSource; sku: string; productId: string | null; qtyPerUnit: number; note?: string | null },
) {
  const sku = input.sku.trim();
  if (!sku) throw new UserError("Enter the SKU.");
  if (!Number.isInteger(input.qtyPerUnit) || input.qtyPerUnit < 1) throw new UserError("Products per unit must be 1 or more.");
  if (input.productId) {
    const [p] = await db.select({ id: products.id }).from(products).where(eq(products.id, input.productId));
    if (!p) throw new UserError("Product not found.");
  }
  const values = { productId: input.productId, qtyPerUnit: input.qtyPerUnit, note: input.note?.trim() || null };
  await db
    .insert(channelSkus)
    .values({ source: input.source, sku, ...values, createdBy: actor })
    .onConflictDoUpdate({ target: [channelSkus.source, channelSkus.sku], set: values });
  return retryProblems(db, sku);
}

export async function removeChannelSku(db: DB, id: string) {
  await db.delete(channelSkus).where(eq(channelSkus.id, id));
}

// ── Reads ──

export type OrderFilters = {
  source?: SaleSource;
  customerId?: string;
  marketplace?: string;
  status?: string;
  problemsOnly?: boolean;
  /** Only orders someone has to act on: a line to fix, or paid and not shipped yet. */
  attention?: boolean;
  q?: string;
  /** Orders purchased before this time (paging). */
  before?: string;
  limit?: number;
};

const PROBLEM_STATES: ItemState[] = ["needs_mapping", "needs_recipe"];

const hasProblem = sql`exists (select 1 from ${orderItems} where ${orderItems.orderId} = ${orders.id} and ${inArray(orderItems.state, PROBLEM_STATES)})`;

/** The order's status is in the channel's set (PAID or CANCELED). */
function statusIn(sets: Partial<Record<SaleSource, Set<string>>>): SQL {
  return or(...Object.entries(sets).map(([source, set]) => and(eq(orders.source, source as SaleSource), inArray(orders.status, [...set!]))))!;
}

/** Days we give ourselves to ship when the channel sets no deadline (Shopify, dealers). */
export const SHIP_WITHIN_DAYS = 2;

/** When the order has to leave: Amazon's latest ship date, else a couple of days after purchase. */
const shipBy = sql<string>`coalesce(${orders.latestShipDate}, ${orders.purchasedAt} + make_interval(days => ${SHIP_WITHIN_DAYS}))`;

/** Like the morning label report, only recent orders can still be "to ship": older ones predate ShipStation. */
export const TO_SHIP_WINDOW_DAYS = 30;

/**
 * From the last 30 days, paid, not canceled, and not shipped by any sign we have: no ShipStation label
 * that counts, Amazon doesn't say Shipped, Shopify doesn't say fulfilled, and
 * Amazon isn't shipping it itself (FBA).
 */
export const toShip = sql<boolean>`(${and(
  sql`${orders.purchasedAt} > now() - make_interval(days => ${TO_SHIP_WINDOW_DAYS})`,
  sql`${orders.canceledAt} is null`,
  statusIn(PAID),
  sql`${orders.status} <> 'Shipped'`,
  sql`coalesce(${orders.fulfillmentStatus}, '') not in ('FULFILLED', 'RESTOCKED')`,
  sql`${orders.fulfillmentChannel} is distinct from 'AFN'`,
  sql`not exists (select 1 from ${shipments} where ${shipments.orderId} = ${orders.id} and ${shipments.status} = 'completed' and ${shipments.voidedAt} is null)`,
)})`;

async function itemsFor(db: DB, orderIds: string[]) {
  if (!orderIds.length) return [];
  return db
    .select({
      item: orderItems,
      productName: products.name,
      steelCost: sales.steelCost,
      boxCost: sales.boxCost,
      partsCost: sales.partsCost,
      fabricCost: sales.fabricCost,
      sewingCost: sales.sewingCost,
      costMissing: sql<boolean>`${sales.fabricCostMissing} or ${sales.sewingCostMissing}`,
      short: sales.short,
      saleVoided: sql<boolean>`${sales.voidedAt} is not null`,
    })
    .from(orderItems)
    .leftJoin(products, eq(orderItems.productId, products.id))
    .leftJoin(sales, eq(orderItems.saleId, sales.id))
    .where(inArray(orderItems.orderId, orderIds))
    .orderBy(orderItems.externalItemId);
}

const customerName = sql<string | null>`nullif(trim(coalesce(${customers.firstName}, '') || ' ' || coalesce(${customers.lastName}, '')), '')`;

export async function listOrders(db: DB, f: OrderFilters = {}) {
  const limit = Math.min(f.limit ?? 50, 200);
  const q = f.q?.trim();
  const rows = await db
    .select({ order: orders, customerName: customerName, toShip: toShip.mapWith(Boolean), shipBy: shipBy.mapWith((v) => new Date(v).toISOString()) })
    .from(orders)
    .leftJoin(customers, eq(orders.customerId, customers.id))
    .where(
      and(
        f.source ? eq(orders.source, f.source) : undefined,
        f.customerId ? eq(orders.customerId, f.customerId) : undefined,
        f.marketplace ? eq(orders.marketplace, f.marketplace) : undefined,
        f.status ? eq(orders.status, f.status) : undefined,
        f.before ? lt(orders.purchasedAt, new Date(f.before)) : undefined,
        f.problemsOnly ? hasProblem : undefined,
        f.attention ? or(hasProblem, toShip) : undefined,
        q
          ? or(
              ilike(orders.externalId, `%${q}%`),
              ilike(orders.orderName, `%${q}%`),
              ilike(orders.email, `%${q}%`),
              ilike(sql`coalesce(${customers.firstName}, '') || ' ' || coalesce(${customers.lastName}, '')`, `%${q}%`),
              sql`exists (select 1 from ${orderItems} where ${orderItems.orderId} = ${orders.id} and (${ilike(orderItems.sku, `%${q}%`)} or ${ilike(orderItems.title, `%${q}%`)}))`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(orders.purchasedAt), desc(orders.id))
    .limit(limit + 1);

  const page = rows.slice(0, limit);
  const ids = page.map((r) => r.order.id);
  const [items, shipping] = await Promise.all([itemsFor(db, ids), shippingForOrders(db, ids)]);
  return {
    orders: page.map(({ order: o, customerName, toShip, shipBy }) => ({
      ...withoutRaw(o),
      ...(shipping.get(o.id) ?? NO_SHIPPING),
      customerName,
      toShip,
      shipBy,
      items: items.filter((i) => i.item.orderId === o.id).map(slimItem),
    })),
    more: rows.length > limit,
  };
}

/** Lists leave out the channel's full JSON; the order page shows it. */
function withoutRaw<T extends { raw: unknown }>(row: T): Omit<T, "raw"> {
  const copy: Partial<T> = { ...row };
  delete copy.raw;
  return copy as Omit<T, "raw">;
}

const slimItem = ({ item, ...rest }: Awaited<ReturnType<typeof itemsFor>>[number]) => ({ ...withoutRaw(item), ...rest });

export async function getOrder(db: DB, id: string) {
  const [order] = await db.select().from(orders).where(eq(orders.id, id));
  if (!order) return null;
  const items = await itemsFor(db, [id]);
  let customer = null;
  if (order.customerId) {
    const [c] = await db
      .select({ id: customers.id, email: customers.email, name: customerName, phone: customers.phone })
      .from(customers)
      .where(eq(customers.id, order.customerId));
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(orders).where(eq(orders.customerId, order.customerId));
    customer = c ? { ...c, orderCount: n } : null;
  }
  const [shipping, shipmentRows] = await Promise.all([shippingForOrders(db, [id]), shipmentsForOrder(db, id)]);
  return {
    ...order,
    ...(shipping.get(id) ?? NO_SHIPPING),
    customer,
    shipments: shipmentRows,
    cogs: orderCogs(items),
    items: items.map(({ item, ...rest }) => ({ ...item, ...rest })),
  };
}

const NO_SHIPPING = { shippingCost: null, shippingCurrency: null, shippedOn: null };

/** What the order's recorded sales cost us: steel + box + parts + fabric + sewing. Null when nothing is recorded yet. */
function orderCogs(items: Awaited<ReturnType<typeof itemsFor>>): number | null {
  const sold = items.filter((i) => i.item.saleId && !i.saleVoided);
  if (!sold.length) return null;
  return sumMoney(sold.flatMap((i) => [i.steelCost, i.boxCost, i.partsCost, i.fabricCost, i.sewingCost].map((n) => n ?? 0)));
}

/** How many orders wait on someone: lines to fix, then the rest to ship, and how many of those are past their ship-by. Each order counts once, in its first lane. */
export async function orderCounts(db: DB) {
  const [row] = await db
    .select({
      fix: sql<number>`count(*) filter (where ${hasProblem})::int`,
      toShip: sql<number>`count(*) filter (where ${toShip} and not ${hasProblem})::int`,
      late: sql<number>`count(*) filter (where ${toShip} and not ${hasProblem} and ${shipBy} < now())::int`,
    })
    .from(orders);
  return row;
}

/** What needs a person: unknown SKUs and products without a recipe. */
export async function orderProblems(db: DB) {
  const [unmapped, noRecipe] = await Promise.all([
    db
      .select({
        source: orders.source,
        sku: orderItems.sku,
        title: sql<string | null>`max(${orderItems.title})`,
        orders: sql<number>`count(distinct ${orderItems.orderId})::int`,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orderItems.orderId, orders.id))
      .where(eq(orderItems.state, "needs_mapping"))
      .groupBy(orders.source, orderItems.sku)
      .orderBy(orderItems.sku),
    db
      .select({
        productId: orderItems.productId,
        productName: products.name,
        lines: sql<number>`count(*)::int`,
      })
      .from(orderItems)
      .innerJoin(products, eq(orderItems.productId, products.id))
      .where(eq(orderItems.state, "needs_recipe"))
      .groupBy(orderItems.productId, products.name)
      .orderBy(products.name),
  ]);
  return { unmapped, noRecipe };
}

// ── Sync bookkeeping ──

export async function syncState(db: DB, source: SyncSource) {
  const [row] = await db.select().from(channelSync).where(eq(channelSync.source, source));
  return row ?? null;
}

export async function markSyncStarted(db: DB, source: SyncSource) {
  await db
    .insert(channelSync)
    .values({ source, lastRunAt: new Date() })
    .onConflictDoUpdate({ target: channelSync.source, set: { lastRunAt: new Date() } });
}

export async function markSyncDone(db: DB, source: SyncSource, input: { cursor: Date | null; ordersSeen: number }) {
  await db
    .insert(channelSync)
    .values({ source, cursor: input.cursor, lastOkAt: new Date(), ordersSeen: input.ordersSeen })
    .onConflictDoUpdate({
      target: channelSync.source,
      set: {
        ...(input.cursor ? { cursor: sql`greatest(${channelSync.cursor}, ${input.cursor.toISOString()}::timestamptz)` } : {}),
        lastOkAt: new Date(),
        lastError: null,
        ordersSeen: sql`${channelSync.ordersSeen} + ${input.ordersSeen}`,
      },
    });
}

export async function markSyncFailed(db: DB, source: SyncSource, message: string) {
  await db
    .insert(channelSync)
    .values({ source, lastRunAt: new Date(), lastError: message })
    .onConflictDoUpdate({ target: channelSync.source, set: { lastError: message } });
}

/** Sales on the Inventory page link back to their order. */
export async function orderIdsForSales(db: DB, saleIds: string[]) {
  if (!saleIds.length) return new Map<string, { orderId: string; marketplace: string | null; externalId: string }>();
  const rows = await db
    .select({ saleId: orderItems.saleId, orderId: orders.id, marketplace: orders.marketplace, externalId: orders.externalId })
    .from(orderItems)
    .innerJoin(orders, eq(orderItems.orderId, orders.id))
    .where(and(inArray(orderItems.saleId, saleIds), sql`${orderItems.saleId} is not null`));
  return new Map(rows.map((r) => [r.saleId as string, r]));
}

/** A channel webhook arrived (shown as "last webhook received"). */
export async function markEventReceived(db: DB, source: SyncSource) {
  await db
    .insert(channelSync)
    .values({ source, lastEventAt: new Date() })
    .onConflictDoUpdate({ target: channelSync.source, set: { lastEventAt: new Date() } });
}

// ShipStation labels and the orders they ship. A label is linked to our order
// by the order number the store gave ShipStation; one that arrives before its
// order waits unlinked until the order is saved. An order's shipping cost and
// ship date are derived from its labels, never stored on the order.
import { sumMoney } from "@lacey-factory/shared/money";
import { and, asc, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";

import { orders, shipments } from "../db/schema";
import type { DB, Tx } from "../db/types";
import type { SaleSource } from "./sales";

export type Shipment = typeof shipments.$inferSelect;
export type ShipmentValues = Omit<typeof shipments.$inferInsert, "id" | "orderId" | "createdAt" | "syncedAt">;

/** How to find our order for a label: which channel, its order ids, and its customer-facing names. */
export type MatchKeys = { source: SaleSource | null; externalIds: string[]; orderNames: string[]; orderId?: string };

/** Orders the factory sent to its own ShipStation store carry `factory:<orders.id>`. */
export const factoryKey = (orderId: string) => `factory:${orderId}`;
const FACTORY_KEY = /^factory:([0-9a-f-]{36})$/i;
/** Our order id from a ShipStation id field, if it's one of our keys. */
export const orderIdFromFactoryKey = (s: string | null | undefined) => (s ? (FACTORY_KEY.exec(s.trim())?.[1]?.toLowerCase() ?? null) : null);

const clean = (s: string | null | undefined) => (s ?? "").trim();
const shopifyGid = (id: string) => (id.startsWith("gid://") ? id : `gid://shopify/Order/${id}`);
const withAndWithoutHash = (n: string) => (n ? [n.replace(/^#/, ""), `#${n.replace(/^#/, "")}`] : []);

/**
 * Amazon labels carry the Amazon order number (112-…). Shopify labels carry the
 * numeric order id (our external_id is its gid) and the order number (#1001).
 */
export function matchKeys(orderSourceCode: string | null | undefined, externalOrderId: string | null | undefined, shipmentNumber: string | null | undefined): MatchKeys {
  const code = clean(orderSourceCode).toLowerCase();
  const ext = clean(externalOrderId);
  const num = clean(shipmentNumber);
  const factory = orderIdFromFactoryKey(ext) ?? orderIdFromFactoryKey(num);
  if (factory) return { source: null, externalIds: [], orderNames: [], orderId: factory };
  const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
  if (code.startsWith("amazon")) return { source: "amazon", externalIds: uniq([ext, num]), orderNames: [] };
  if (code === "shopify") {
    return {
      source: "shopify",
      externalIds: uniq([ext && /^(\d+|gid:\/\/.+)$/.test(ext) ? shopifyGid(ext) : ""]),
      orderNames: uniq([...withAndWithoutHash(num), ...withAndWithoutHash(ext)]),
    };
  }
  // Unknown store type: try it as either channel.
  return {
    source: null,
    externalIds: uniq([ext, num, ext && /^\d+$/.test(ext) ? shopifyGid(ext) : ""]),
    orderNames: uniq(withAndWithoutHash(num)),
  };
}

/** Our order for these keys, or null when there's none (or more than one, so we don't guess). */
export async function findOrderFor(db: DB | Tx, k: MatchKeys): Promise<string | null> {
  if (k.orderId) {
    const [o] = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, k.orderId));
    return o?.id ?? null;
  }
  if (!k.externalIds.length && !k.orderNames.length) return null;
  const rows = await db
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(
        k.source ? eq(orders.source, k.source) : undefined,
        or(
          k.externalIds.length ? inArray(orders.externalId, k.externalIds) : undefined,
          k.orderNames.length ? inArray(orders.orderName, k.orderNames) : undefined,
        ),
      ),
    )
    .limit(2);
  return rows.length === 1 ? rows[0].id : null;
}

/** Where a label's package is, from carrier tracking. */
export type TrackingStatus =
  | "unknown"
  | "not_yet_in_system"
  | "accepted"
  | "in_transit"
  | "exception"
  | "delivery_attempt"
  | "delivered"
  | "error";

const TRACKING_CODES: Record<string, TrackingStatus> = {
  UN: "unknown",
  NY: "not_yet_in_system",
  AC: "accepted",
  IT: "in_transit",
  EX: "exception",
  AT: "delivery_attempt",
  DE: "delivered",
  SP: "delivered", // delivered to a collection point
};
const LABEL_TRACKING: Record<string, TrackingStatus> = {
  unknown: "unknown",
  in_transit: "in_transit",
  error: "error",
  delivered: "delivered",
};

/** A tracking status_code (IT, DE…) as our status; null when there's none. */
export const trackingFromCode = (code: string | null | undefined): TrackingStatus | null =>
  code ? (TRACKING_CODES[code.trim().toUpperCase()] ?? null) : null;
/** A label's own tracking_status (unknown, in_transit, error, delivered) as our status. */
export const trackingFromLabel = (s: string | null | undefined): TrackingStatus | null =>
  s ? (LABEL_TRACKING[s.trim().toLowerCase()] ?? null) : null;

/** The carrier has scanned the package, so it left the factory. */
export const CARRIER_HAS_IT: TrackingStatus[] = ["accepted", "in_transit", "exception", "delivery_attempt", "delivered"];

/**
 * SQL for a new tracking status: "unknown" never replaces something we know, and
 * nothing replaces "delivered" (tracking events can arrive out of order).
 */
const nextTracking = (status: TrackingStatus) =>
  status === "unknown"
    ? sql`coalesce(${shipments.trackingStatus}, ${status})`
    : sql`case when ${shipments.trackingStatus} = 'delivered' then ${shipments.trackingStatus} else ${status} end`;

/**
 * Save a label (insert or update by label id) and link it to its order. A label
 * already linked keeps its order; `shippedAt` is only ever filled in, never cleared.
 */
export async function upsertShipment(db: DB, v: ShipmentValues): Promise<{ id: string; orderId: string | null }> {
  const orderId = await findOrderFor(db, matchKeys(v.orderSourceCode, v.externalOrderId, v.shipmentNumber));
  const { shippedAt, trackingStatus, trackingUpdatedAt, ...rest } = v;
  const tracking = trackingFromLabel(trackingStatus);
  const [row] = await db
    .insert(shipments)
    .values({ ...v, trackingStatus: tracking, trackingUpdatedAt: tracking ? (trackingUpdatedAt ?? new Date()) : null, orderId })
    .onConflictDoUpdate({
      target: shipments.labelId,
      set: {
        ...rest,
        orderId: sql`coalesce(${shipments.orderId}, ${orderId})`,
        shippedAt: shippedAt ? sql`coalesce(${shipments.shippedAt}, ${shippedAt.toISOString()}::timestamptz)` : sql`${shipments.shippedAt}`,
        ...(tracking ? { trackingStatus: nextTracking(tracking), trackingUpdatedAt: trackingUpdatedAt ?? new Date() } : {}),
        syncedAt: new Date(),
      },
    })
    .returning({ id: shipments.id, orderId: shipments.orderId });
  return row;
}

/** Save a tracking update for every label with this tracking number. Returns how many labels it touched. */
export async function setTrackingByNumber(db: DB, trackingNumber: string, status: TrackingStatus, at = new Date()): Promise<number> {
  const rows = await db
    .update(shipments)
    .set({ trackingStatus: nextTracking(status), trackingUpdatedAt: at })
    .where(eq(shipments.trackingNumber, trackingNumber))
    .returning({ id: shipments.id });
  return rows.length;
}

/** Save a tracking update for one label (ShipStation label id). */
export async function setTrackingByLabel(db: DB, labelId: string, status: TrackingStatus, at = new Date()): Promise<number> {
  const rows = await db
    .update(shipments)
    .set({ trackingStatus: nextTracking(status), trackingUpdatedAt: at })
    .where(eq(shipments.labelId, labelId))
    .returning({ id: shipments.id });
  return rows.length;
}

/** Mark every label of a ShipStation shipment as shipped (first time only). */
export async function markShipped(db: DB, shipmentId: string, at: Date) {
  await db
    .update(shipments)
    .set({ shippedAt: at })
    .where(and(eq(shipments.shipmentId, shipmentId), isNull(shipments.shippedAt)));
}

/** Labels saved before their order arrived: link the ones that match now. Looks back `days`. */
export async function rematchShipments(db: DB, days = 60, now = new Date()): Promise<number> {
  const waiting = await db
    .select()
    .from(shipments)
    .where(and(isNull(shipments.orderId), gt(shipments.createdAt, new Date(now.getTime() - days * 86_400_000))));
  let linked = 0;
  for (const s of waiting) {
    const orderId = await findOrderFor(db, matchKeys(s.orderSourceCode, s.externalOrderId, s.shipmentNumber));
    if (!orderId) continue;
    await db.update(shipments).set({ orderId }).where(and(eq(shipments.id, s.id), isNull(shipments.orderId)));
    linked++;
  }
  return linked;
}

/** Called when an order is saved: link labels that were waiting for it. */
export async function linkWaitingShipments(tx: Tx, order: { id: string; source: SaleSource; externalId: string; orderName?: string | null }) {
  const ids = order.source === "shopify" ? [order.externalId.split("/").pop() ?? order.externalId, order.externalId] : [order.externalId];
  const names = order.orderName ? withAndWithoutHash(order.orderName) : [];
  const sourceOk =
    order.source === "amazon"
      ? sql`coalesce(${shipments.orderSourceCode}, 'amazon') ilike 'amazon%'`
      : sql`coalesce(${shipments.orderSourceCode}, '') not ilike 'amazon%'`;
  await tx
    .update(shipments)
    .set({ orderId: order.id })
    .where(
      and(
        isNull(shipments.orderId),
        sourceOk,
        or(
          inArray(shipments.externalOrderId, ids),
          names.length ? inArray(shipments.shipmentNumber, names) : undefined,
          names.length ? inArray(shipments.externalOrderId, names) : undefined,
        ),
      ),
    );
}

/** Labels that count toward cost: bought (completed) and not voided. */
export const counts = (s: Pick<Shipment, "status" | "voidedAt">) => s.status === "completed" && !s.voidedAt;

export type OrderShipping = {
  /** What we paid carriers for this order (null: no label yet). */
  shippingCost: number | null;
  shippingCurrency: string | null;
  /** First ship date of a label that counts. */
  shippedOn: string | null;
};

/** Shipping cost and ship date per order, from its labels. */
export async function shippingForOrders(db: DB, orderIds: string[]): Promise<Map<string, OrderShipping>> {
  const out = new Map<string, OrderShipping>();
  if (!orderIds.length) return out;
  const rows = await db
    .select()
    .from(shipments)
    .where(inArray(shipments.orderId, orderIds))
    .orderBy(asc(shipments.shipDate), asc(shipments.createdAt));
  for (const id of orderIds) {
    const live = rows.filter((s) => s.orderId === id && counts(s));
    if (!live.length) continue;
    const day = (s: Shipment) => s.shipDate ?? (s.shippedAt ? s.shippedAt.toISOString().slice(0, 10) : null);
    out.set(id, {
      shippingCost: sumMoney(live.map((s) => s.cost)),
      shippingCurrency: live[0].currency,
      shippedOn: live.map(day).filter((d): d is string => !!d).sort()[0] ?? null,
    });
  }
  return out;
}

/** Every label of one order, newest first, for the order page. */
export async function shipmentsForOrder(db: DB, orderId: string) {
  const rows = await db.select().from(shipments).where(eq(shipments.orderId, orderId)).orderBy(sql`${shipments.createdAt} desc`);
  return rows.map(({ raw, ...s }) => {
    void raw;
    return { ...s, counts: counts(s) };
  });
}

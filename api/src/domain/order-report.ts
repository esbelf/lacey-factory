// The weekday-morning Slack report on Amazon and Shopify orders and their
// ShipStation labels (the label-report schedule, 4am Eastern, Monday–Friday):
//  - paid orders with no ShipStation label yet, as units per product;
//  - orders whose label was printed over a day ago that the carrier still hasn't
//    scanned (a label printed but the package never sent, or lost on the floor).
import { and, eq, gte, inArray, isNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";

import { slackConfig } from "../config";
import { channelSkus, orderItems, orders, products, shipments } from "../db/schema";
import type { DB } from "../db/types";
import type { Notify } from "../slack";
import { wantedState } from "./orders";
import { CARRIER_HAS_IT } from "./shipments";

/** Orders older than this aren't counted as waiting for a label (nor are any from before ShipStation). */
export const LOOKBACK_DAYS = 30;
/** A label printed this long ago should have been scanned by the carrier. */
export const SCAN_GRACE_HOURS = 24;
/** Labels older than this aren't checked for a carrier scan any more. */
export const SCAN_LOOKBACK_DAYS = 7;
/** How many order numbers to name on the not-scanned line. */
const MAX_NAMED = 10;

const DAY = 86_400_000;
const REPORTED = ["amazon", "shopify"] as const;

export type OrderReport = {
  /** Units waiting for a label, per product, most first. */
  products: { name: string; qty: number }[];
  /** Units whose SKU isn't linked to a product yet. */
  unmapped: { label: string; qty: number }[];
  /** Orders waiting for a label, per channel. */
  waiting: { amazonUS: number; amazonCA: number; shopify: number };
  /** Orders with a label printed over a day ago that the carrier hasn't scanned. */
  notScanned: { name: string; labelIds: string[] }[];
};

/** A label that counts as printed: bought and not voided. */
const printed = and(isNull(shipments.voidedAt), ne(shipments.status, "error"), ne(shipments.status, "voided"));

/** Paid Amazon (merchant-fulfilled) and Shopify orders from the last 30 days with no printed label. */
async function ordersWithoutLabel(db: DB, now: Date) {
  const rows = await db
    .select({
      id: orders.id,
      source: orders.source,
      status: orders.status,
      canceledAt: orders.canceledAt,
      marketplace: orders.marketplace,
    })
    .from(orders)
    .where(
      and(
        inArray(orders.source, [...REPORTED]),
        gte(orders.purchasedAt, new Date(now.getTime() - LOOKBACK_DAYS * DAY)),
        // Amazon ships FBA orders itself; they never get a ShipStation label.
        or(ne(orders.source, "amazon"), isNull(orders.fulfillmentChannel), ne(orders.fulfillmentChannel, "AFN")),
        notExists(db.select({ one: sql`1` }).from(shipments).where(and(eq(shipments.orderId, orders.id), printed))),
      ),
    );
  return rows.filter((o) => wantedState(o.source, o.status, o.canceledAt) === "paid");
}

/** Labels printed 1–7 days ago whose package the carrier hasn't scanned, with their order. */
export async function labelsNotScanned(db: DB, now = new Date()) {
  const printedAt = sql`coalesce(${shipments.labelCreatedAt}, ${shipments.createdAt})`;
  return db
    .select({
      labelId: shipments.labelId,
      orderId: shipments.orderId,
      orderName: orders.orderName,
      externalId: orders.externalId,
      shipmentNumber: shipments.shipmentNumber,
      externalOrderId: shipments.externalOrderId,
    })
    .from(shipments)
    .leftJoin(orders, eq(orders.id, shipments.orderId))
    .where(
      and(
        eq(shipments.status, "completed"),
        isNull(shipments.voidedAt),
        sql`${printedAt} < ${new Date(now.getTime() - SCAN_GRACE_HOURS * 3_600_000).toISOString()}::timestamptz`,
        sql`${printedAt} >= ${new Date(now.getTime() - SCAN_LOOKBACK_DAYS * DAY).toISOString()}::timestamptz`,
        or(isNull(shipments.trackingStatus), notInArray(shipments.trackingStatus, CARRIER_HAS_IT)),
      ),
    );
}

export async function orderReport(db: DB, now = new Date()): Promise<OrderReport> {
  const waitingOrders = await ordersWithoutLabel(db, now);
  const waiting = {
    amazonUS: waitingOrders.filter((o) => o.source === "amazon" && o.marketplace !== "CA").length,
    amazonCA: waitingOrders.filter((o) => o.source === "amazon" && o.marketplace === "CA").length,
    shopify: waitingOrders.filter((o) => o.source === "shopify").length,
  };

  const byProduct = new Map<string, number>();
  const unmapped = new Map<string, number>();
  if (waitingOrders.length) {
    const items = await db
      .select({
        qty: orderItems.qtyOrdered,
        state: orderItems.state,
        sku: orderItems.sku,
        title: orderItems.title,
        product: products.name,
        perUnit: channelSkus.qtyPerUnit,
      })
      .from(orderItems)
      .innerJoin(orders, eq(orders.id, orderItems.orderId))
      .leftJoin(products, eq(products.id, orderItems.productId))
      .leftJoin(channelSkus, and(eq(channelSkus.source, orders.source), eq(channelSkus.sku, orderItems.sku)))
      .where(inArray(orderItems.orderId, waitingOrders.map((o) => o.id)));
    for (const i of items) {
      if (i.state === "ignored" || i.state === "canceled" || i.qty <= 0) continue;
      const units = i.qty * (i.perUnit ?? 1);
      if (i.product) byProduct.set(i.product, (byProduct.get(i.product) ?? 0) + units);
      else {
        const label = i.sku ? `SKU ${i.sku}` : (i.title ?? "Unknown item");
        unmapped.set(label, (unmapped.get(label) ?? 0) + units);
      }
    }
  }
  const sorted = <K extends string>(m: Map<string, number>, key: K) =>
    [...m]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([k, qty]) => ({ [key]: k, qty }) as Record<K, string> & { qty: number });

  // One entry per order (a split shipment has several labels); unlinked labels by their own number.
  const notScanned = new Map<string, { name: string; labelIds: string[] }>();
  for (const l of await labelsNotScanned(db, now)) {
    const key = l.orderId ?? `label:${l.labelId}`;
    const name = l.orderName ?? l.externalId ?? l.shipmentNumber ?? l.externalOrderId ?? l.labelId;
    const e = notScanned.get(key) ?? { name, labelIds: [] };
    e.labelIds.push(l.labelId);
    notScanned.set(key, e);
  }

  return {
    products: sorted(byProduct, "name"),
    unmapped: sorted(unmapped, "label"),
    waiting,
    notScanned: [...notScanned.values()].sort((a, b) => a.name.localeCompare(b.name)),
  };
}

const n = (x: number) => x.toLocaleString("en-US");
const plural = (x: number, word: string) => `${n(x)} ${word}${x === 1 ? "" : "s"}`;

export function formatOrderReport(r: OrderReport, now = new Date()): string {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", weekday: "short", month: "short", day: "numeric" }).format(now);
  const link = `${slackConfig().appBaseUrl}/orders`;
  const total = r.waiting.amazonUS + r.waiting.amazonCA + r.waiting.shopify;
  const lines: string[] = [];

  if (total) {
    lines.push(`:package: *Orders waiting for a label* (${day})`);
    lines.push(...r.products.map((p) => `• *${p.name}*: ${n(p.qty)}`));
    lines.push(...r.unmapped.map((u) => `• *${u.label}* (not linked to a product): ${n(u.qty)}`));
    const channels = [
      r.waiting.amazonUS && `Amazon US ${n(r.waiting.amazonUS)}`,
      r.waiting.amazonCA && `Amazon CA ${n(r.waiting.amazonCA)}`,
      r.waiting.shopify && `Shopify ${n(r.waiting.shopify)}`,
    ].filter(Boolean);
    lines.push(`${plural(total, "order")} (${channels.join(", ")})`);
  } else {
    lines.push(`:white_check_mark: *No orders waiting for a label* (${day})`);
  }

  const stuck = r.notScanned;
  const named = stuck.slice(0, MAX_NAMED).map((o) => o.name);
  const more = stuck.length > MAX_NAMED ? `, +${n(stuck.length - MAX_NAMED)} more` : "";
  lines.push(
    stuck.length
      ? `:rotating_light: *Label printed over ${SCAN_GRACE_HOURS}h ago, not scanned by the carrier*: ${plural(stuck.length, "order")} (${named.join(", ")}${more})`
      : `:truck: Every label printed over ${SCAN_GRACE_HOURS}h ago has been scanned by the carrier`,
  );
  lines.push(`<${link}|Open orders>`);
  return lines.join("\n");
}

/** Build the report and post it. */
export async function sendOrderReport(db: DB, notify: Notify, now = new Date()): Promise<OrderReport> {
  const r = await orderReport(db, now);
  await notify(formatOrderReport(r, now));
  return r;
}

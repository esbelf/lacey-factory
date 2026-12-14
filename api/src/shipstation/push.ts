// Orders into the "Lacey Factory" store in ShipStation, packed one box per
// product unit (domain/packing.ts). A sweep (the shipstation-push schedule) and
// "Send again" on the order page both call pushOrders. Safe to run again: an
// order is only re-sent when what we'd send has changed.
//
// shadow mode (the trial): orders go in tagged "Factory trial" so they can be
// compared with the old Amazon/Shopify store connections, which still ship.
// When the old path ships an order, its trial copy is canceled.
import { createHash } from "node:crypto";

import { and, eq, gte, inArray, or, sql } from "drizzle-orm";

import type { ShipStationPushMode } from "../config";
import { type Address, orders, type PushPackage, shipstationPushes } from "../db/schema";
import type { DB, Tx } from "../db/types";
import { toShip, wantedState } from "../domain/orders";
import { factoryKey } from "../domain/shipments";
import { loadPackingInputs, planPackages } from "../domain/packing";
import type { ShipStationSource } from "./source";
import type { SsAddress, SsCustomsProduct, SsShipmentRequest } from "./types";

export type PushConfig = {
  mode: Exclude<ShipStationPushMode, "off">;
  storeId: string;
  warehouseId?: string;
};

export const TRIAL_TAG = "Factory trial";

/** Carriers print up to 35 characters per label reference, and some take only ASCII, so no "…". */
const ref = (s: string) => s.slice(0, 35);

function shipTo(a: Address | null): SsAddress | { problem: string } {
  if (!a?.address1 || !a.city || !a.zip || !a.countryCode) {
    return { problem: "No full ship-to address on this order (Amazon only shares street addresses with the restricted-data role)." };
  }
  const name = a.name?.trim() || a.company?.trim();
  if (!name) return { problem: "The ship-to address has no name or company." };
  return {
    name,
    phone: a.phone ?? "",
    company_name: a.company,
    address_line1: a.address1,
    address_line2: a.address2,
    city_locality: a.city,
    state_province: a.provinceCode ?? a.province ?? "",
    postal_code: a.zip,
    country_code: a.countryCode,
    address_residential_indicator: "unknown",
  };
}

/** What we send for one order: one package per box, items grouped by product for the packing slip. */
/** Where the factory ships from (Michigan); a ship-to in any other country needs customs. */
export const SHIP_FROM_COUNTRY = "US";
/** shortcut: every product is made at the factory, so all of it is of US origin. Make it per product if that changes. */
const ORIGIN_COUNTRY = "US";

/** Customs lines, one per box, or what's missing to make them. */
function customsFor(packages: PushPackage[], currency: string | null): SsCustomsProduct[][] | { problem: string } {
  const noCode = [...new Set(packages.filter((p) => !p.hsCode?.trim()).map((p) => p.productName))];
  if (noCode.length) return { problem: `Set an HS tariff code for ${noCode.join(", ")} (needed to ship across the border).` };
  const noValue = [...new Set(packages.filter((p) => !(p.unitValue != null && p.unitValue > 0)).map((p) => p.productName))];
  if (noValue.length) return { problem: `No sale price for ${noValue.join(", ")}, which customs needs.` };
  if (!currency) return { problem: "The order has no currency, which customs needs." };
  return packages.map((p) => [
    {
      description: p.productName,
      quantity: 1,
      value: { currency: currency.toLowerCase(), amount: p.unitValue as number },
      weight: { value: p.weightLb, unit: "pound" },
      harmonized_tariff_code: (p.hsCode as string).trim(),
      country_of_origin: ORIGIN_COUNTRY,
      sku: p.sku,
    },
  ]);
}

export function buildRequest(
  o: { id: string; number: string; shippingAddress: Address | null; currency: string | null },
  packages: PushPackage[],
  cfg: PushConfig,
): SsShipmentRequest | { problem: string } {
  const to = shipTo(o.shippingAddress);
  if ("problem" in to) return to;
  const customs = to.country_code.toUpperCase() === SHIP_FROM_COUNTRY ? null : customsFor(packages, o.currency);
  if (customs && "problem" in customs) return customs;
  const items = new Map<string, { name: string; sku: string | null; quantity: number }>();
  for (const p of packages) {
    const it = items.get(p.productId) ?? { name: p.productName, sku: p.sku, quantity: 0 };
    it.quantity++;
    items.set(p.productId, it);
  }
  return {
    create_sales_order: true,
    store_id: cfg.storeId,
    external_shipment_id: factoryKey(o.id),
    shipment_number: o.number,
    ...(cfg.warehouseId ? { warehouse_id: cfg.warehouseId } : {}),
    ship_to: to,
    items: [...items.values()],
    packages: packages.map((p, i) => ({
      weight: { value: p.weightLb, unit: "pound" },
      dimensions: { length: p.lengthIn, width: p.widthIn, height: p.heightIn, unit: "inch" },
      label_messages: {
        reference1: ref(p.sku ? `${p.sku} ${p.productName}` : p.productName),
        reference2: `Box ${i + 1} of ${packages.length}`,
        reference3: ref(o.number),
      },
      ...(customs ? { products: customs[i] } : {}),
    })),
    ...(customs ? { customs: { contents: "merchandise" as const, non_delivery: "return_to_sender" as const } } : {}),
    ...(cfg.mode === "shadow" ? { tags: [{ name: TRIAL_TAG }] } : {}),
  };
}

export const requestHash = (r: SsShipmentRequest) => createHash("sha256").update(JSON.stringify(r)).digest("hex");

export type PushOutcome = "created" | "updated" | "unchanged" | "canceled" | "problem" | "skipped" | "cleared" | "error";
export type PushResult = Record<PushOutcome, number>;

type Candidate = {
  id: string;
  source: (typeof orders.$inferSelect)["source"];
  status: string;
  canceledAt: Date | null;
  externalId: string;
  orderName: string | null;
  shippingAddress: Address | null;
  currency: string | null;
  toShip: boolean;
  push: typeof shipstationPushes.$inferSelect | null;
};

/**
 * The orders a sweep looks at: bought since `since` and still to ship, plus
 * any we've already pushed or flagged (so a cancel or a fix reaches them).
 */
async function candidates(db: DB, since: Date, orderIds?: string[]): Promise<Candidate[]> {
  const rows = await db
    .select({
      id: orders.id,
      source: orders.source,
      status: orders.status,
      canceledAt: orders.canceledAt,
      externalId: orders.externalId,
      orderName: orders.orderName,
      shippingAddress: orders.shippingAddress,
      currency: orders.currency,
      toShip: toShip.mapWith(Boolean),
      push: shipstationPushes,
    })
    .from(orders)
    .leftJoin(shipstationPushes, eq(shipstationPushes.orderId, orders.id))
    .where(
      orderIds
        ? inArray(orders.id, orderIds)
        : and(
            gte(orders.purchasedAt, since),
            or(toShip, inArray(shipstationPushes.status, ["pushed", "problem", "error"])),
          ),
    )
    .orderBy(orders.purchasedAt);
  return rows.map((r) => ({ ...r, push: r.push?.orderId ? r.push : null }));
}

async function savePush(db: DB | Tx, orderId: string, values: Partial<typeof shipstationPushes.$inferInsert> & { status: "pushed" | "problem" | "canceled" | "error"; mode: string }) {
  const row = { ...values, updatedAt: new Date() };
  await db.insert(shipstationPushes).values({ orderId, ...row }).onConflictDoUpdate({ target: shipstationPushes.orderId, set: row });
}

/** Cancel a pushed order in ShipStation. A failure keeps it "pushed" so the next sweep tries again. */
async function cancelPush(db: DB | Tx, source: ShipStationSource, orderId: string, push: typeof shipstationPushes.$inferSelect): Promise<PushOutcome> {
  try {
    if (push.ssShipmentId) await source.cancelOrder(push.ssShipmentId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await savePush(db, orderId, { status: "pushed", mode: push.mode, problem: `Couldn't cancel in ShipStation: ${message}`.slice(0, 1000) });
    return "error";
  }
  await savePush(db, orderId, { status: "canceled", mode: push.mode, canceledAt: new Date(), problem: null });
  return "canceled";
}

/** Bring one order's ShipStation copy in line with the order. */
async function pushOne(db: DB | Tx, source: ShipStationSource, cfg: PushConfig, o: Candidate, plan: ReturnType<typeof planPackages> | undefined): Promise<PushOutcome> {
  const push = o.push;
  const canceled = wantedState(o.source, o.status, o.canceledAt) === "canceled";

  if (!o.toShip) {
    if (push?.status === "pushed" && (canceled || push.mode === "shadow")) {
      // Canceled, or (in the trial) shipped through the old store connection.
      return cancelPush(db, source, o.id, push);
    }
    if (push && (push.status === "problem" || push.status === "error")) {
      await db.delete(shipstationPushes).where(eq(shipstationPushes.orderId, o.id));
      return "cleared";
    }
    return "unchanged";
  }

  if (!plan || plan.kind === "skip") {
    // Nothing of ours to ship any more (SKU now "not a factory product", switched to pickup): take it back out.
    if (push?.status === "pushed") return cancelPush(db, source, o.id, push);
    if (push) await db.delete(shipstationPushes).where(eq(shipstationPushes.orderId, o.id));
    return "skipped";
  }
  if (plan.kind === "problem") {
    if (push?.status === "pushed") {
      // Already in ShipStation: leave it as last sent, but say on the order page why it isn't updated.
      if (push.problem !== plan.problem) await savePush(db, o.id, { status: "pushed", mode: push.mode, problem: plan.problem });
      return "problem";
    }
    if (push?.status !== "problem" || push.problem !== plan.problem) {
      await savePush(db, o.id, { status: "problem", mode: cfg.mode, problem: plan.problem, packages: null });
    }
    return "problem";
  }

  const req = buildRequest({ id: o.id, number: o.orderName ?? o.externalId, shippingAddress: o.shippingAddress, currency: o.currency }, plan.packages, cfg);
  if ("problem" in req) {
    if (push?.status !== "problem" || push.problem !== req.problem) {
      await savePush(db, o.id, { status: "problem", mode: cfg.mode, problem: req.problem, packages: plan.packages });
    }
    return "problem";
  }
  const hash = requestHash(req);
  try {
    if (push?.status === "pushed" && push.ssShipmentId) {
      if (push.requestHash === hash) {
        // Back to what we last sent (e.g. a line fixed): just drop the old message.
        if (push.problem) await savePush(db, o.id, { status: "pushed", mode: push.mode, problem: null });
        return "unchanged";
      }
      await source.updateOrder(push.ssShipmentId, req);
      await savePush(db, o.id, { status: "pushed", mode: cfg.mode, packages: plan.packages, requestHash: hash, pushedAt: new Date(), problem: null });
      return "updated";
    }
    // A create whose reply was lost (timeout, 5xx) may still have made the order: find it before making another.
    const existing = push?.ssShipmentId ? null : await source.findOrder(req.external_shipment_id);
    if (existing) {
      await source.updateOrder(existing.shipmentId, req);
      await savePush(db, o.id, {
        status: "pushed",
        mode: cfg.mode,
        ssShipmentId: existing.shipmentId,
        packages: plan.packages,
        requestHash: hash,
        pushedAt: new Date(),
        canceledAt: null,
        problem: null,
      });
      return "updated";
    }
    const { shipmentId } = await source.createOrder(req);
    await savePush(db, o.id, {
      status: "pushed",
      mode: cfg.mode,
      ssShipmentId: shipmentId,
      packages: plan.packages,
      requestHash: hash,
      pushedAt: new Date(),
      canceledAt: null,
      problem: null,
    });
    return "created";
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await savePush(db, o.id, { status: "error", mode: cfg.mode, problem: message.slice(0, 1000), packages: plan.packages });
    return "error";
  }
}

/**
 * Push every order that needs it (or just `orderIds`). Orders before `since`
 * are left alone so turning this on doesn't send months of history.
 * One order's ShipStation error is saved on that order and doesn't stop the rest.
 */
export async function pushOrders(
  db: DB,
  source: ShipStationSource,
  cfg: PushConfig,
  opts: { since: Date; orderIds?: string[]; heartbeat?: () => void },
): Promise<PushResult> {
  const result: PushResult = { created: 0, updated: 0, unchanged: 0, canceled: 0, problem: 0, skipped: 0, cleared: 0, error: 0 };
  const list = await candidates(db, opts.since, opts.orderIds);
  const plans = await loadPackingInputs(db, list.filter((o) => o.toShip).map((o) => o.id));
  for (const o of list) {
    opts.heartbeat?.();
    const input = plans.get(o.id);
    const outcome = await db.transaction(async (tx) => {
      // One push per order at a time: the sweep and "Send to ShipStation" can run together.
      // shortcut: holds the lock (and a connection) across one ShipStation call, fine at a few orders a minute.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${o.id}))`);
      // Re-read the push under the lock: the other run may have just pushed this order.
      const [push] = await tx.select().from(shipstationPushes).where(eq(shipstationPushes.orderId, o.id));
      return pushOne(tx, source, cfg, { ...o, push: push ?? null }, input ? planPackages(input) : undefined);
    });
    result[outcome]++;
  }
  return result;
}

/** Where the sweep starts: SHIPSTATION_PUSH_SINCE, else 30 days back. */
export function pushSince(sinceSetting: string | undefined, now = new Date()): Date {
  if (!sinceSetting) return new Date(now.getTime() - 30 * 86_400_000);
  const d = new Date(sinceSetting);
  if (Number.isNaN(d.getTime())) throw new Error(`SHIPSTATION_PUSH_SINCE "${sinceSetting}" isn't a date (use YYYY-MM-DD).`);
  return d;
}

/** One order's push, for its order page. */
export async function pushForOrder(db: DB, orderId: string) {
  const [row] = await db.select().from(shipstationPushes).where(eq(shipstationPushes.orderId, orderId));
  return row ?? null;
}

/** How many orders are in each push state, for the Orders page. */
export async function pushCounts(db: DB) {
  const rows = await db
    .select({ status: shipstationPushes.status, n: sql<number>`count(*)::int` })
    .from(shipstationPushes)
    .groupBy(shipstationPushes.status);
  return Object.fromEntries(rows.map((r) => [r.status, r.n])) as Partial<Record<(typeof rows)[number]["status"], number>>;
}

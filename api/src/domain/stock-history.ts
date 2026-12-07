// Ledger of every change to one stock item, newest first, for its page off
// Inventory. Each entry carries the on-hand count right after it (`balance`),
// computed over the item's whole history so it stays right across pages.
//
// Steel/boxes/parts: on hand = lots received − poles taken (non-voided usage,
// including shortage rows with no lot).
// Fabric: on hand = pieces that came into stock (sewn in-house, back from
// Summit, or cut from an unsewn size) − pieces sold + adjustments.
import { eq, inArray, type SQL, sql } from "drizzle-orm";

import { cutSizes, materials, products, sales, steelItems } from "../db/schema";
import type { DB } from "../db/types";
import { orderIdsForSales } from "./orders";
import { onHand } from "./services";

const PAGE_SIZE = 25;

/** Raw query rows (node-postgres and PGlite both return { rows }). */
async function rowsOf<T>(db: DB, query: SQL): Promise<T[]> {
  return ((await db.execute(query)) as unknown as { rows: T[] }).rows;
}

function paging(page: number | undefined) {
  const p = Number.isInteger(page) && page! > 0 ? page! : 1;
  return { page: p, offset: (p - 1) * PAGE_SIZE };
}

/** Product, channel and order for the sales in a ledger page. */
type SaleDetail = {
  id: string;
  qty: number;
  source: (typeof sales.$inferSelect)["source"];
  externalRef: string | null;
  note: string | null;
  productName: string;
  order: { orderId: string; marketplace: string | null; externalId: string } | null;
};

async function saleDetails(db: DB, saleIds: string[]): Promise<Map<string, SaleDetail>> {
  if (!saleIds.length) return new Map();
  const [rows, orders] = await Promise.all([
    db
      .select({
        id: sales.id,
        qty: sales.qty,
        source: sales.source,
        externalRef: sales.externalRef,
        note: sales.note,
        productName: products.name,
      })
      .from(sales)
      .innerJoin(products, eq(sales.productId, products.id))
      .where(inArray(sales.id, saleIds)),
    orderIdsForSales(db, saleIds),
  ]);
  return new Map(rows.map((r) => [r.id, { ...r, order: orders.get(r.id) ?? null }]));
}

// ── Steel poles, boxes and parts ──

type SteelRow = {
  kind: "received" | "sale" | "removed";
  key: string;
  on_day: string;
  qty: number;
  balance: number;
  source: "invoice" | "opening_balance" | "count_correction" | null;
  invoice_number: string | null;
  supplier: string | null;
  unit_cost: string | null;
  note: string | null;
  created_by: string;
  sale_id: string | null;
  short_qty: number;
};

export async function steelHistory(db: DB, steelItemId: string, page?: number) {
  const [item] = await db.select().from(steelItems).where(eq(steelItems.id, steelItemId));
  if (!item) return null;
  const { page: p, offset } = paging(page);

  const found = await rowsOf<SteelRow>(db, sql`
    with ev as (
      select 'received' as kind, l.id::text as key, l.received_on as on_date, l.created_at as at, l.qty,
             l.source::text as source, l.invoice_number, s.name as supplier, l.landed_unit_cost::text as unit_cost,
             l.note, l.created_by, null::uuid as sale_id, 0 as short_qty
        from steel_lots l
        left join supplier_documents d on d.id = l.source_document_id
        left join suppliers s on s.id = d.supplier_id
       where l.steel_item_id = ${steelItemId}
      union all
      -- One line per sale (its usage may be split across lots), one per count correction.
      select case when u.sale_id is null then 'removed' else 'sale' end, min(u.id::text), min(u.used_on), min(u.created_at),
             -sum(u.qty)::int, null, null, null,
             (sum(u.qty * u.landed_unit_cost) / nullif(sum(u.qty), 0))::numeric(14,4)::text,
             max(u.note), max(u.created_by), u.sale_id,
             coalesce(sum(u.qty) filter (where u.lot_id is null), 0)::int
        from steel_usage u
       where u.steel_item_id = ${steelItemId} and u.voided_at is null
       group by u.sale_id, case when u.sale_id is null then u.created_at end, case when u.sale_id is null then u.used_on end
    )
    select ev.*, on_date::text as on_day,
           (sum(qty) over (order by on_date, at, key rows between unbounded preceding and current row))::int as balance
      from ev
     order by on_date desc, at desc, key desc
     limit ${PAGE_SIZE + 1} offset ${offset}
  `);
  const rows = found.slice(0, PAGE_SIZE);
  const details = await saleDetails(db, rows.flatMap((r) => (r.sale_id ? [r.sale_id] : [])));

  const [{ n: onHandNow }] = await rowsOf<{ n: number }>(
    db,
    sql`select (coalesce((select sum(qty) from steel_lots where steel_item_id = ${steelItemId}), 0)
              - coalesce((select sum(qty) from steel_usage where steel_item_id = ${steelItemId} and voided_at is null), 0))::int as n`,
  );

  return {
    item: { id: item.id, name: item.name, kind: item.kind, reorderLevel: item.reorderLevel, onHand: onHandNow },
    entries: rows.map((r) => ({
      key: `${r.kind}:${r.key}`,
      kind: r.kind,
      on: r.on_day,
      qty: r.qty,
      balance: r.balance,
      source: r.source,
      invoiceNumber: r.invoice_number,
      supplier: r.supplier,
      unitCost: r.unit_cost == null ? null : Number(r.unit_cost),
      note: r.note,
      createdBy: r.created_by,
      shortQty: r.short_qty,
      sale: r.sale_id ? (details.get(r.sale_id) ?? null) : null,
    })),
    page: p,
    pageSize: PAGE_SIZE,
    more: found.length > PAGE_SIZE,
  };
}

// ── Fabric (one cut size) ──

type FabricRow = {
  kind: "sewn" | "summit" | "cut" | "sale" | "adjustment";
  key: string;
  on_day: string;
  qty: number;
  balance: number;
  reason: "opening_balance" | "count_correction" | "sale" | "other" | null;
  note: string | null;
  created_by: string | null;
  sale_id: string | null;
  short_qty: number;
  roll_id: string | null;
  roll_code: string | null;
};

export async function fabricHistory(db: DB, cutSizeId: string, page?: number) {
  const [size] = await db
    .select({ id: cutSizes.id, label: cutSizes.label, material: materials.name, requiresSewing: cutSizes.requiresSewing })
    .from(cutSizes)
    .innerJoin(materials, eq(cutSizes.materialId, materials.id))
    .where(eq(cutSizes.id, cutSizeId));
  if (!size) return null;
  const { page: p, offset } = paging(page);

  const found = await rowsOf<FabricRow>(db, sql`
    with live as (
      select * from pieces where cut_size_id = ${cutSizeId} and voided_at is null
    ), ev as (
      select 'sewn' as kind, b.id::text as key, b.sewn_on as on_date, b.created_at as at, count(*)::int as qty,
             null::text as reason, null::text as note, b.created_by, null::uuid as sale_id, 0 as short_qty,
             null::uuid as roll_id, null::text as roll_code
        from live p join sew_batches b on b.id = p.sew_batch_id
       group by b.id
      union all
      select 'summit', r.id::text, r.received_on, r.created_at, count(*)::int, null, r.notes, r.created_by, null, 0, null, null
        from live p join summit_receipts r on r.id = p.summit_receipt_id
       group by r.id
      union all
      -- Unsewn sizes go straight from the cut into stock.
      select 'cut', c.id::text, c.cut_on, c.created_at, count(*)::int, null, c.notes, c.created_by, null, 0, ro.id, ro.app_code
        from live p join cut_sessions c on c.id = p.cut_session_id join rolls ro on ro.id = c.roll_id
       where p.sewn_by = 'not_sewn' and p.sew_batch_id is null and p.summit_receipt_id is null
         and p.status in ('in_stock', 'sold')
       group by c.id, ro.id
      union all
      -- A sale takes in-stock pieces plus, if it ran short, a negative adjustment.
      select 'sale', s.id::text, s.sold_on, s.created_at, (-x.pieces + x.adj)::int, null, null, s.created_by, s.id,
             (-x.adj)::int, null, null
        from (
          select sale_id, sum(pieces) as pieces, sum(adj) as adj from (
            select sale_id, count(*) as pieces, 0 as adj from live where sale_id is not null group by sale_id
            union all
            select sale_id, 0, sum(qty) from inventory_adjustments
             where cut_size_id = ${cutSizeId} and sale_id is not null group by sale_id
          ) y group by sale_id
        ) x join sales s on s.id = x.sale_id
       where s.voided_at is null
      union all
      select 'adjustment', a.id::text, a.adjusted_on, a.created_at, a.qty, a.reason::text, a.note, a.created_by, null, 0, null, null
        from inventory_adjustments a
       where a.cut_size_id = ${cutSizeId} and a.sale_id is null
    )
    select ev.*, on_date::text as on_day,
           (sum(qty) over (order by on_date, at, key rows between unbounded preceding and current row))::int as balance
      from ev
     order by on_date desc, at desc, key desc
     limit ${PAGE_SIZE + 1} offset ${offset}
  `);
  const rows = found.slice(0, PAGE_SIZE);
  const details = await saleDetails(db, rows.flatMap((r) => (r.sale_id ? [r.sale_id] : [])));

  return {
    item: { ...size, onHand: await onHand(db, cutSizeId) },
    entries: rows.map((r) => ({
      key: `${r.kind}:${r.key}`,
      kind: r.kind,
      on: r.on_day,
      qty: r.qty,
      balance: r.balance,
      reason: r.reason,
      note: r.note,
      createdBy: r.created_by,
      shortQty: r.short_qty,
      roll: r.roll_id ? { id: r.roll_id, appCode: r.roll_code as string } : null,
      sale: r.sale_id ? (details.get(r.sale_id) ?? null) : null,
    })),
    page: p,
    pageSize: PAGE_SIZE,
    more: found.length > PAGE_SIZE,
  };
}

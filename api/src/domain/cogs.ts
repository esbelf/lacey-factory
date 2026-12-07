// Fabric and sewing cost of goods sold. Steel and boxes are costed in steel.ts.
//
// Fabric: a piece costs its cut length × its roll's price per foot (roll cost ÷
// roll length), so any unused width counts as scrap of that piece. Sales take
// the oldest pieces first, so this is FIFO. Pieces a sale needed but that
// weren't in stock are estimated from the newest priced roll of that material
// until pieces come into stock: settleFabricShortages then hands the oldest
// new pieces to the oldest short sales and re-costs them.
//
// Sewing: each product has a per-product rate for in-house and for Summit.
// A sale is charged by how its pieces were actually sewn (pieces it was short
// of count as in-house until they're filled in).
import { fromUnits, sumMoney, toUnits } from "@lacey-factory/shared/money";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, type SQL, sql } from "drizzle-orm";

import { cutSizes, inventoryAdjustments, pieces, productComponents, products, rolls, sales } from "../db/schema";
import type { DB, Tx } from "../db/types";
import { UserError } from "./errors";

/** cutLengthFt × roll cost ÷ roll length, to the ten-thousandth; null when the roll has no price. */
export function pieceCost(cutLengthFt: number, roll: { cost: number | null; lengthFt: number }): number | null {
  if (roll.cost == null || !(roll.lengthFt > 0)) return null;
  return fromUnits(Math.round((toUnits(roll.cost) * cutLengthFt) / roll.lengthFt));
}

/**
 * Sewing cost of `qty` products. `sewn` counts the sale's pieces by who sewed
 * them; a product made only from unsewn sizes costs nothing to sew. Pieces
 * that weren't in stock are assumed sewn in-house.
 */
export function sewingCost(
  qty: number,
  sewsPieces: boolean,
  sewn: { inHouse: number; summit: number },
  rates: { inHouse: number | null; summit: number | null },
): { cost: number; missing: boolean } {
  if (!sewsPieces) return { cost: 0, missing: false };
  const total = sewn.inHouse + sewn.summit;
  const summitShare = total > 0 ? sewn.summit / total : 0;
  let missing = false;
  let perUnitUnits = 0;
  if (summitShare > 0) {
    if (rates.summit == null) missing = true;
    else perUnitUnits += summitShare * toUnits(rates.summit);
  }
  if (summitShare < 1) {
    if (rates.inHouse == null) missing = true;
    else perUnitUnits += (1 - summitShare) * toUnits(rates.inHouse);
  }
  return { cost: fromUnits(Math.round(qty * perUnitUnits)), missing };
}

/** Recomputes a sale's fabric cost from the pieces it took (and estimates for any it was short). */
export async function refreshFabricCost(tx: Tx, saleId: string) {
  const sold = await tx
    .select({ cutLengthFt: pieces.cutLengthFt, cost: rolls.cost, lengthFt: rolls.lengthFt })
    .from(pieces)
    .innerJoin(rolls, eq(pieces.rollId, rolls.id))
    .where(eq(pieces.saleId, saleId));
  const short = await tx
    .select({
      qty: inventoryAdjustments.qty,
      cutLengthFt: cutSizes.cutLengthFt,
      piecesPerCut: cutSizes.piecesPerCut,
      materialId: cutSizes.materialId,
    })
    .from(inventoryAdjustments)
    .innerJoin(cutSizes, eq(inventoryAdjustments.cutSizeId, cutSizes.id))
    .where(and(eq(inventoryAdjustments.saleId, saleId), lt(inventoryAdjustments.qty, 0)));

  let missing = false;
  const costs: number[] = [];
  for (const p of sold) {
    const c = pieceCost(p.cutLengthFt, p);
    if (c == null) missing = true;
    else costs.push(c);
  }
  for (const s of short) {
    const [roll] = await tx
      .select({ cost: rolls.cost, lengthFt: rolls.lengthFt })
      .from(rolls)
      .where(and(eq(rolls.materialId, s.materialId), isNotNull(rolls.cost)))
      .orderBy(desc(rolls.receivedOn), desc(rolls.createdAt))
      .limit(1);
    const c = roll ? pieceCost(s.cutLengthFt / s.piecesPerCut, roll) : null;
    if (c == null) missing = true;
    else costs.push(fromUnits(toUnits(c) * -s.qty));
  }
  await tx.update(sales).set({ fabricCost: sumMoney(costs), fabricCostMissing: missing }).where(eq(sales.id, saleId));
}

/**
 * Sets a roll's price and re-costs the sales that used it, plus sales still
 * waiting for a price (their estimate may come from this roll).
 */
export async function setRollCost(db: DB, rollId: string, cost: number | null) {
  if (cost != null && !(cost >= 0)) throw new UserError("The price can't be negative.");
  await db.transaction(async (tx) => {
    const [roll] = await tx.update(rolls).set({ cost }).where(eq(rolls.id, rollId)).returning({ id: rolls.id });
    if (!roll) throw new UserError("Roll not found.");
    await refreshSalesForRolls(tx, [rollId]);
  });
}

export async function refreshSalesForRolls(tx: Tx, rollIds: string[]) {
  if (!rollIds.length) return;
  const touched = await tx
    .selectDistinct({ id: sales.id })
    .from(sales)
    .leftJoin(pieces, eq(pieces.saleId, sales.id))
    .where(and(isNull(sales.voidedAt), or(inArray(pieces.rollId, rollIds), eq(sales.fabricCostMissing, true))));
  for (const s of touched) await refreshFabricCost(tx, s.id);
}

/** Recomputes a sale's sewing cost from how its pieces were sewn, at the product's rates. */
export async function refreshSewingCost(tx: Tx, saleId: string) {
  const [sale] = await tx
    .select({ qty: sales.qty, inHouse: products.sewCostInHouse, summit: products.sewCostSummit, productId: products.id })
    .from(sales)
    .innerJoin(products, eq(sales.productId, products.id))
    .where(eq(sales.id, saleId));
  if (!sale) return;
  const sizes = await tx
    .select({ requiresSewing: cutSizes.requiresSewing })
    .from(productComponents)
    .innerJoin(cutSizes, eq(productComponents.cutSizeId, cutSizes.id))
    .where(eq(productComponents.productId, sale.productId));
  const got = await tx.select({ sewnBy: pieces.sewnBy }).from(pieces).where(eq(pieces.saleId, saleId));
  const sewn = {
    inHouse: got.filter((p) => p.sewnBy === "in_house").length,
    summit: got.filter((p) => p.sewnBy === "summit").length,
  };
  const sewing = sewingCost(sale.qty, sizes.some((s) => s.requiresSewing), sewn, { inHouse: sale.inHouse, summit: sale.summit });
  await tx.update(sales).set({ sewingCost: sewing.cost, sewingCostMissing: sewing.missing }).where(eq(sales.id, saleId));
}

/**
 * Pieces just came into stock (cut, sewn, back from Summit, or returned by an
 * undone sale): give them to sales that were short of those sizes, oldest
 * sale first, and re-cost those sales. On-hand doesn't change: each piece
 * marked sold cancels one piece of the sale's negative adjustment.
 */
export async function settleFabricShortages(tx: Tx, cutSizeIds: string[]) {
  const ids = [...new Set(cutSizeIds)].sort();
  if (!ids.length) return;
  await tx.select({ id: cutSizes.id }).from(cutSizes).where(inArray(cutSizes.id, ids)).for("update");
  const touched = new Set<string>();
  for (const cutSizeId of ids) {
    const open = await tx
      .select({ id: inventoryAdjustments.id, qty: inventoryAdjustments.qty, saleId: sales.id })
      .from(inventoryAdjustments)
      .innerJoin(sales, eq(inventoryAdjustments.saleId, sales.id))
      .where(and(eq(inventoryAdjustments.cutSizeId, cutSizeId), lt(inventoryAdjustments.qty, 0), isNull(sales.voidedAt)))
      .orderBy(asc(sales.soldOn), asc(sales.createdAt), asc(inventoryAdjustments.id));
    for (const adj of open) {
      const got = await tx
        .select({ id: pieces.id })
        .from(pieces)
        .where(and(eq(pieces.cutSizeId, cutSizeId), eq(pieces.status, "in_stock"), isNull(pieces.voidedAt)))
        .orderBy(asc(pieces.cutOn), asc(pieces.createdAt), asc(pieces.id))
        .limit(-adj.qty)
        .for("update");
      if (!got.length) break;
      await tx
        .update(pieces)
        .set({ status: "sold", saleId: adj.saleId })
        .where(inArray(pieces.id, got.map((p) => p.id)));
      const left = adj.qty + got.length;
      if (left === 0) await tx.delete(inventoryAdjustments).where(eq(inventoryAdjustments.id, adj.id));
      else await tx.update(inventoryAdjustments).set({ qty: left }).where(eq(inventoryAdjustments.id, adj.id));
      touched.add(adj.saleId);
    }
  }
  for (const saleId of touched) {
    await refreshFabricCost(tx, saleId);
    await refreshSewingCost(tx, saleId);
  }
}

export type Released = { saleIds: string[]; cutSizeIds: string[] };

/**
 * Takes sold pieces back from their sales (the sewing or Summit receipt that
 * put them in stock is being undone). Each sale is short of them again, so its
 * negative "sale" adjustment grows back by that many. The pieces are left
 * in_stock with no sale; the caller then gives them their new status and calls
 * resettleSales.
 */
export async function unsellPieces(tx: Tx, actor: string, where: SQL): Promise<Released> {
  const groups = await tx
    .select({
      saleId: sales.id,
      soldOn: sales.soldOn,
      cutSizeId: pieces.cutSizeId,
      n: sql<number>`count(*)::int`,
    })
    .from(pieces)
    .innerJoin(sales, eq(pieces.saleId, sales.id))
    .where(and(where, eq(pieces.status, "sold")))
    .groupBy(sales.id, sales.soldOn, pieces.cutSizeId);
  if (!groups.length) return { saleIds: [], cutSizeIds: [] };
  const cutSizeIds = [...new Set(groups.map((g) => g.cutSizeId))].sort();
  await tx.select({ id: cutSizes.id }).from(cutSizes).where(inArray(cutSizes.id, cutSizeIds)).for("update");

  for (const g of groups) {
    const [adj] = await tx
      .select({ id: inventoryAdjustments.id, qty: inventoryAdjustments.qty })
      .from(inventoryAdjustments)
      .where(
        and(eq(inventoryAdjustments.saleId, g.saleId), eq(inventoryAdjustments.cutSizeId, g.cutSizeId), lt(inventoryAdjustments.qty, 0)),
      )
      .limit(1);
    if (adj) {
      await tx.update(inventoryAdjustments).set({ qty: adj.qty - g.n }).where(eq(inventoryAdjustments.id, adj.id));
    } else {
      await tx.insert(inventoryAdjustments).values({
        cutSizeId: g.cutSizeId,
        qty: -g.n,
        reason: "sale",
        adjustedOn: g.soldOn,
        note: "Pieces taken back: their sewing or Summit receipt was undone",
        saleId: g.saleId,
        createdBy: actor,
      });
    }
  }
  await tx
    .update(pieces)
    .set({ status: "in_stock", saleId: null })
    .where(and(where, eq(pieces.status, "sold")));
  return { saleIds: [...new Set(groups.map((g) => g.saleId))], cutSizeIds };
}

/** After unsellPieces: refill the sales from other in-stock pieces if there are any, and re-cost them. */
export async function resettleSales(tx: Tx, released: Released) {
  if (!released.saleIds.length) return;
  await settleFabricShortages(tx, released.cutSizeIds);
  for (const saleId of released.saleIds) {
    await refreshFabricCost(tx, saleId);
    await refreshSewingCost(tx, saleId);
  }
}

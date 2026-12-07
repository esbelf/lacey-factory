// One-off backfill: sales that ran short of fabric before shortages were
// filled automatically still hold their estimate while pieces of that size sit
// in stock. This hands those pieces to the short sales (oldest sale first) and
// re-costs them, the same way new stock does now (settleFabricShortages).
//
//   npm run settle-fabric -w api             # dry run: shows what would change, writes nothing
//   npm run settle-fabric -w api -- --apply  # does it
//
// Uses DATABASE_URL from the repo's .env (or the environment), so point it at
// staging/production's Neon URL to fix those.
import { config } from "dotenv";

config({ path: new URL("../../.env", import.meta.url), quiet: true });

import { and, eq, inArray, isNull, lt } from "drizzle-orm";

import { getDb } from "../src/db";
import { cutSizes, inventoryAdjustments, materials, pieces, products, sales } from "../src/db/schema";
import type { Tx } from "../src/db/types";
import { settleFabricShortages } from "../src/domain/cogs";

const apply = process.argv.includes("--apply");
const db = getDb();

class DryRun extends Error {}

async function shortSales(tx: Tx) {
  return tx
    .selectDistinct({
      id: sales.id,
      soldOn: sales.soldOn,
      qty: sales.qty,
      product: products.name,
      source: sales.source,
      externalRef: sales.externalRef,
      fabricCost: sales.fabricCost,
      fabricCostMissing: sales.fabricCostMissing,
      sewingCost: sales.sewingCost,
      cutSizeId: inventoryAdjustments.cutSizeId,
      size: cutSizes.label,
      material: materials.name,
      shortBy: inventoryAdjustments.qty,
    })
    .from(inventoryAdjustments)
    .innerJoin(sales, eq(inventoryAdjustments.saleId, sales.id))
    .innerJoin(products, eq(sales.productId, products.id))
    .innerJoin(cutSizes, eq(inventoryAdjustments.cutSizeId, cutSizes.id))
    .innerJoin(materials, eq(cutSizes.materialId, materials.id))
    .where(and(lt(inventoryAdjustments.qty, 0), isNull(sales.voidedAt)))
    .orderBy(sales.soldOn);
}

const money = (n: number) => `$${n.toFixed(2)}`;

try {
  await db.transaction(async (tx) => {
    const before = await shortSales(tx);
    const sizeIds = [...new Set(before.map((s) => s.cutSizeId))];
    if (!sizeIds.length) {
      console.log("No sales are short of fabric. Nothing to do.");
      return;
    }
    const inStock = await tx
      .selectDistinct({ cutSizeId: pieces.cutSizeId })
      .from(pieces)
      .where(and(inArray(pieces.cutSizeId, sizeIds), eq(pieces.status, "in_stock"), isNull(pieces.voidedAt)));
    console.log(
      `${new Set(before.map((s) => s.id)).size} sale(s) short of fabric across ${sizeIds.length} size(s); ` +
        `${inStock.length} of those size(s) have pieces in stock.\n`,
    );

    await settleFabricShortages(tx, inStock.map((s) => s.cutSizeId));

    const ids = [...new Set(before.map((s) => s.id))];
    const after = new Map(
      (
        await tx
          .select({ id: sales.id, fabricCost: sales.fabricCost, fabricCostMissing: sales.fabricCostMissing, sewingCost: sales.sewingCost })
          .from(sales)
          .where(inArray(sales.id, ids))
      ).map((s) => [s.id, s]),
    );
    const stillShort = new Map(
      (
        await tx
          .select({ saleId: inventoryAdjustments.saleId, cutSizeId: inventoryAdjustments.cutSizeId, qty: inventoryAdjustments.qty })
          .from(inventoryAdjustments)
          .where(and(inArray(inventoryAdjustments.saleId, ids), lt(inventoryAdjustments.qty, 0)))
      ).map((a) => [`${a.saleId}:${a.cutSizeId}`, a.qty]),
    );

    let changed = 0;
    for (const s of before) {
      const left = stillShort.get(`${s.id}:${s.cutSizeId}`) ?? 0;
      if (left === s.shortBy) continue;
      changed++;
      const a = after.get(s.id)!;
      const ref = s.externalRef ? `${s.source} ${s.externalRef}` : s.source;
      console.log(
        `${s.soldOn}  ${s.qty} × ${s.product} (${ref})\n` +
          `  ${s.material} ${s.size}: short ${-s.shortBy} → ${-left}\n` +
          `  fabric ${money(s.fabricCost)}${s.fabricCostMissing ? " (missing price)" : ""} → ${money(a.fabricCost)}${a.fabricCostMissing ? " (missing price)" : ""}` +
          `, sewing ${money(s.sewingCost)} → ${money(a.sewingCost)}`,
      );
    }
    console.log(`\n${changed} shortage(s) filled.`);
    if (!apply) throw new DryRun();
  });
  if (apply) console.log("Saved.");
} catch (e) {
  if (!(e instanceof DryRun)) throw e;
  console.log("Dry run: nothing saved. Run again with --apply to save.");
}
process.exit(0);

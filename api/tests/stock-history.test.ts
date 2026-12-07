// The per-item ledger on Inventory: every change, newest first, with the on-hand count after each.
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { recordSale, voidSale } from "../src/domain/sales";
import * as svc from "../src/domain/services";
import { adjustSteel, createSteelItem, setProductSteel } from "../src/domain/steel";
import { fabricHistory, steelHistory } from "../src/domain/stock-history";

const ME = "eric@lakemat.com";

describe("stock history", () => {
  let db: DB;
  let pole: string;
  let sewnSize: string;
  let flatSize: string;
  let productId: string;

  beforeAll(async () => {
    const pg = drizzle(new PGlite(), { schema });
    await migrate(pg, { migrationsFolder: "drizzle" });
    db = pg as unknown as DB;

    const n06 = (await svc.createMaterial(db, { name: "N06", requiresSewing: true })).id;
    sewnSize = (await svc.createCutSize(db, { materialId: n06, label: "12x24", widthFt: 12, cutLengthFt: 26 })).id;
    const grid = (await svc.createMaterial(db, { name: "Geogrid", requiresSewing: false })).id;
    flatSize = (await svc.createCutSize(db, { materialId: grid, label: "6x10", widthFt: 6, cutLengthFt: 10 })).id;
    pole = (await createSteelItem(db, { name: "MuckFrame Short" })).id;

    const [p] = await db.insert(schema.products).values({ name: "MuckMat", productLine: "MuckMat" }).returning();
    productId = p.id;
    await db.insert(schema.productComponents).values({ productId, cutSizeId: sewnSize, qty: 1 });
    await setProductSteel(db, { productId, steelItemId: pole, qty: 2 });
  });

  it("lists steel received, sold (with the order's sale), short, and corrected, newest first", async () => {
    await adjustSteel(db, ME, { steelItemId: pole, qty: 3, reason: "opening_balance", unitCost: 5, adjustedOn: "2026-10-01" });
    await recordSale(db, ME, { productId, qty: 2, soldOn: "2026-10-02", source: "manual", note: "dealer" }); // takes 4, short 1
    await adjustSteel(db, ME, { steelItemId: pole, qty: 10, reason: "count_correction", unitCost: 6, adjustedOn: "2026-10-03" });
    await adjustSteel(db, ME, { steelItemId: pole, qty: -2, reason: "count_correction", adjustedOn: "2026-10-04", note: "bent" });

    const h = (await steelHistory(db, pole))!;
    expect(h.item.onHand).toBe(7);
    expect(h.entries.map((e) => [e.kind, e.on, e.qty, e.balance])).toEqual([
      ["removed", "2026-10-04", -2, 7],
      ["received", "2026-10-03", 10, 9],
      ["sale", "2026-10-02", -4, -1],
      ["received", "2026-10-01", 3, 3],
    ]);
    // The short pole was filled by the 10-03 lot: one line for the sale, no longer short.
    expect(h.entries[2]).toMatchObject({ shortQty: 0, sale: { qty: 2, productName: "MuckMat", note: "dealer", order: null } });
    expect(h.entries[1]).toMatchObject({ source: "count_correction", unitCost: 6 });
    expect(h.entries[0]).toMatchObject({ note: "bent" });
  });

  it("lists fabric sewn, back from Summit, cut unsewn, sold, short and adjusted, and leaves out undone sales", async () => {
    const roll = await svc.createRoll(db, ME, { materialId: (await db.select().from(schema.materials))[0].id, widthFt: 12, lengthFt: 300, receivedOn: "2026-10-01" });
    await svc.recordCut(db, ME, { rollId: roll.id, cutOn: "2026-10-02", lines: [{ cutSizeId: sewnSize, qty: 3 }] });
    await svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-03", lines: [{ cutSizeId: sewnSize, qty: 2 }] });
    await svc.sendToSummit(db, ME, { sentOn: "2026-10-03", lines: [{ cutSizeId: sewnSize, qty: 1 }] });
    await svc.adjustInventory(db, ME, { cutSizeId: sewnSize, qty: 1, reason: "count_correction", adjustedOn: "2026-10-04" });
    // The previous test's 10-02 sale was short 2 pieces, so the sewing on 10-03 filled it; the +1 count
    // correction leaves 1 on hand but no pieces. The 10-06 sale is short all 3; Summit's piece fills one.
    const voided = await recordSale(db, ME, { productId, qty: 1, soldOn: "2026-10-05", source: "manual" });
    await voidSale(db, ME, voided.sale.id);
    await recordSale(db, ME, { productId, qty: 3, soldOn: "2026-10-06", source: "manual" });
    await svc.receiveFromSummit(db, ME, { cutSizeId: sewnSize, qty: 1, receivedOn: "2026-10-07" }); // fills one

    const h = (await fabricHistory(db, sewnSize))!;
    expect(h.item.onHand).toBe(-1);
    expect(h.entries.map((e) => [e.kind, e.on, e.qty, e.balance, e.shortQty])).toEqual([
      ["summit", "2026-10-07", 1, -1, 0],
      ["sale", "2026-10-06", -3, -2, 2],
      ["adjustment", "2026-10-04", 1, 1, 0],
      ["sewn", "2026-10-03", 2, 0, 0],
      ["sale", "2026-10-02", -2, -2, 0],
    ]);

    // Unsewn sizes come into stock from the cut itself.
    const grid = (await db.select().from(schema.materials)).find((m) => m.name === "Geogrid")!;
    const gridRoll = await svc.createRoll(db, ME, { materialId: grid.id, widthFt: 6, lengthFt: 100, receivedOn: "2026-10-01" });
    await svc.recordCut(db, ME, { rollId: gridRoll.id, cutOn: "2026-10-02", lines: [{ cutSizeId: flatSize, qty: 4 }] });
    const flat = (await fabricHistory(db, flatSize))!;
    expect(flat.entries).toMatchObject([{ kind: "cut", qty: 4, balance: 4, roll: { id: gridRoll.id } }]);
  });

  it("pages newest first, with balances that carry across pages", async () => {
    for (let i = 0; i < 30; i++) {
      await svc.adjustInventory(db, ME, { cutSizeId: flatSize, qty: 1, reason: "count_correction", adjustedOn: "2026-11-01" });
    }
    const first = (await fabricHistory(db, flatSize, 1))!;
    const second = (await fabricHistory(db, flatSize, 2))!;
    expect(first).toMatchObject({ page: 1, more: true });
    expect(first.entries).toHaveLength(25);
    expect(first.entries[0].balance).toBe(34);
    expect(second).toMatchObject({ page: 2, more: false });
    expect(second.entries.map((e) => e.balance)).toEqual([9, 8, 7, 6, 5, 4]);
    expect(second.entries.at(-1)).toMatchObject({ kind: "cut" });
  });
});

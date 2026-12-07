// Fabric and sewing cost of goods sold: FIFO by piece, priced from each piece's roll.
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { pieceCost, setRollCost, sewingCost } from "../src/domain/cogs";
import { rollCosts } from "../src/domain/invoices";
import { recordSale } from "../src/domain/sales";
import * as svc from "../src/domain/services";

const ME = "eric@lakemat.com";

describe("cost helpers", () => {
  it("prices a piece by the feet it took off its roll", () => {
    // $1,200 for 300' is $4/ft, so a 26' cut is $104 whatever its width.
    expect(pieceCost(26, { cost: 1200, lengthFt: 300 })).toBe(104);
    expect(pieceCost(26, { cost: null, lengthFt: 300 })).toBeNull();
  });

  it("charges sewing by who sewed the pieces", () => {
    const rates = { inHouse: 10, summit: 15 };
    expect(sewingCost(2, true, { inHouse: 1, summit: 1 }, rates)).toEqual({ cost: 25, missing: false });
    expect(sewingCost(3, true, { inHouse: 0, summit: 3 }, rates)).toEqual({ cost: 45, missing: false });
    // Nothing in stock: assumed sewn in-house.
    expect(sewingCost(1, true, { inHouse: 0, summit: 0 }, rates)).toEqual({ cost: 10, missing: false });
    // Unsewn products (geogrid, SandMat) cost nothing to sew.
    expect(sewingCost(4, false, { inHouse: 0, summit: 0 }, rates)).toEqual({ cost: 0, missing: false });
    expect(sewingCost(1, true, { inHouse: 0, summit: 1 }, { inHouse: 10, summit: null })).toEqual({ cost: 0, missing: true });
  });

  it("adds each roll's share of invoice freight, split by line value", () => {
    const roll = { materialId: "m", widthFt: 12, lengthFt: 300, supplierRollNo: null };
    const planned = [
      { ...roll, unitCost: 1000, line: 0 },
      { ...roll, unitCost: 1000, line: 0 },
      { ...roll, unitCost: 2000, line: 1 },
      { ...roll, unitCost: null, line: 2 },
    ];
    // $400 freight over $4,000 of rolls: line 0 gets $200 (two rolls), line 1 gets $200.
    expect(rollCosts(planned, 400)).toEqual([1100, 1100, 2200, null]);
    expect(rollCosts(planned, null)).toEqual([1000, 1000, 2000, null]);
  });
});

describe("cost of a sale", () => {
  let db: DB;
  let size: string;
  let materialId: string;
  let productId: string;

  const sale = async (qty: number, soldOn: string, id = productId) => {
    const { sale } = await recordSale(db, ME, { productId: id, qty, soldOn, source: "manual" });
    return sale;
  };
  const reload = async (id: string) => (await db.select().from(schema.sales).where(eq(schema.sales.id, id)))[0];

  beforeAll(async () => {
    const pg = drizzle(new PGlite(), { schema });
    await migrate(pg, { migrationsFolder: "drizzle" });
    db = pg as unknown as DB;

    materialId = (await svc.createMaterial(db, { name: "N06", requiresSewing: true })).id;
    size = (await svc.createCutSize(db, { materialId, label: "12x24", widthFt: 12, cutLengthFt: 26 })).id;

    // Roll A: $4/ft, cut first and sewn in-house. Roll B: $5/ft, cut later and sewn at Summit.
    const a = await svc.createRoll(db, ME, { materialId, widthFt: 12, lengthFt: 300, receivedOn: "2026-09-01", cost: 1200 });
    await svc.recordCut(db, ME, { rollId: a.id, cutOn: "2026-09-02", lines: [{ cutSizeId: size, qty: 2 }] });
    const b = await svc.createRoll(db, ME, { materialId, widthFt: 12, lengthFt: 300, receivedOn: "2026-09-10", cost: 1500 });
    await svc.recordCut(db, ME, { rollId: b.id, cutOn: "2026-09-11", lines: [{ cutSizeId: size, qty: 2 }] });
    await svc.markSewnInHouse(db, ME, { sewnOn: "2026-09-12", lines: [{ cutSizeId: size, qty: 2 }] });
    await svc.sendToSummit(db, ME, { sentOn: "2026-09-12", lines: [{ cutSizeId: size, qty: 2 }] });
    await svc.receiveFromSummit(db, ME, { cutSizeId: size, qty: 2, receivedOn: "2026-09-20" });

    const [p] = await db
      .insert(schema.products)
      .values({ name: "LakeMat XL", productLine: "LakeMat", sewCostInHouse: 10, sewCostSummit: 15 })
      .returning();
    productId = p.id;
    await db.insert(schema.productComponents).values({ productId, cutSizeId: size, qty: 1 });
  });

  it("costs the oldest piece first, from its own roll, with in-house sewing", async () => {
    const s = await sale(1, "2026-10-01");
    expect(s).toMatchObject({ fabricCost: 104, fabricCostMissing: false, sewingCost: 10, sewingCostMissing: false });
  });

  it("mixes rolls and sewers when a sale spans them", async () => {
    // Last roll-A piece (in-house, $104) + first roll-B piece (Summit, 26 × $5 = $130).
    const s = await sale(2, "2026-10-02");
    expect(s).toMatchObject({ fabricCost: 234, sewingCost: 25 });
  });

  let shortSale: string;
  it("estimates pieces it was short of from the newest priced roll", async () => {
    // One roll-B piece left: $130, plus one missing piece estimated at roll B's $5/ft.
    const s = await sale(2, "2026-10-03");
    expect(s).toMatchObject({ fabricCost: 260, fabricCostMissing: false, sewingCost: 30 });
    shortSale = s.id;
  });

  it("gives new pieces to the short sale and re-costs it, including once its roll is priced", async () => {
    const c = await svc.createRoll(db, ME, { materialId, widthFt: 12, lengthFt: 300, receivedOn: "2026-10-05" });
    await svc.recordCut(db, ME, { rollId: c.id, cutOn: "2026-10-06", lines: [{ cutSizeId: size, qty: 2 }] });
    await svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-07", lines: [{ cutSizeId: size, qty: 1 }] });
    // The sewn roll-C piece fills the 10-03 shortage. Roll C has no price yet.
    expect(await reload(shortSale)).toMatchObject({ fabricCost: 130, fabricCostMissing: true, sewingCost: 25 });
    expect(await db.select().from(schema.inventoryAdjustments).where(eq(schema.inventoryAdjustments.saleId, shortSale))).toEqual([]);
    expect(await svc.onHand(db, size)).toBe(0);

    await setRollCost(db, c.id, 600); // $2/ft → $52
    expect(await reload(shortSale)).toMatchObject({ fabricCost: 182, fabricCostMissing: false });
  });

  it("fills a shortage from pieces back from Summit, at Summit's sewing rate", async () => {
    // Nothing in stock: estimated from roll C ($52), assumed sewn in-house.
    const s = await sale(1, "2026-10-08");
    expect(s).toMatchObject({ fabricCost: 52, sewingCost: 10 });
    await svc.sendToSummit(db, ME, { sentOn: "2026-10-09", lines: [{ cutSizeId: size, qty: 1 }] });
    const receipt = await svc.receiveFromSummit(db, ME, { cutSizeId: size, qty: 1, receivedOn: "2026-10-10" });
    expect(await reload(s.id)).toMatchObject({ fabricCost: 52, fabricCostMissing: false, sewingCost: 15 });
    expect(await svc.onHand(db, size)).toBe(0);

    // Undoing the receipt takes the piece back off the sale: short again, back to the estimate.
    await svc.voidSummitReceipt(db, ME, receipt.id);
    expect(await reload(s.id)).toMatchObject({ fabricCost: 52, sewingCost: 10 });
    const short = await db.select().from(schema.inventoryAdjustments).where(eq(schema.inventoryAdjustments.saleId, s.id));
    expect(short.map((a) => a.qty)).toEqual([-1]);
    expect((await db.select().from(schema.pieces).where(eq(schema.pieces.saleId, s.id))).length).toBe(0);
    expect(await svc.onHand(db, size)).toBe(-1);

    // Receiving it again fills the same sale.
    await svc.receiveFromSummit(db, ME, { cutSizeId: size, qty: 1, receivedOn: "2026-10-11" });
    expect(await reload(s.id)).toMatchObject({ sewingCost: 15 });
    expect(await svc.onHand(db, size)).toBe(0);
  });

  it("undoing sewing takes sold pieces back, then refills from other stock", async () => {
    const d = await svc.createRoll(db, ME, { materialId, widthFt: 12, lengthFt: 300, receivedOn: "2026-10-12", cost: 900 }); // $3/ft → $78
    await svc.recordCut(db, ME, { rollId: d.id, cutOn: "2026-10-13", lines: [{ cutSizeId: size, qty: 2 }] });
    const batch = await svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-14", lines: [{ cutSizeId: size, qty: 1 }] });
    const s = await sale(1, "2026-10-15");
    expect(s).toMatchObject({ fabricCost: 78, sewingCost: 10 });
    await svc.sendToSummit(db, ME, { sentOn: "2026-10-15", lines: [{ cutSizeId: size, qty: 1 }] });
    await svc.receiveFromSummit(db, ME, { cutSizeId: size, qty: 1, receivedOn: "2026-10-16" });
    expect(await svc.onHand(db, size)).toBe(1);

    // The sold piece goes back to "cut"; the Summit-sewn piece in stock takes its place.
    await svc.voidSewBatch(db, ME, batch.id);
    expect(await reload(s.id)).toMatchObject({ fabricCost: 78, sewingCost: 15 });
    expect(await db.select().from(schema.inventoryAdjustments).where(eq(schema.inventoryAdjustments.saleId, s.id))).toEqual([]);
    expect(await svc.onHand(db, size)).toBe(0);
  });

  it("flags a missing sewing rate", async () => {
    const [p] = await db.insert(schema.products).values({ name: "No rates", productLine: "Test" }).returning();
    await db.insert(schema.productComponents).values({ productId: p.id, cutSizeId: size, qty: 1 });
    const s = await sale(1, "2026-10-09", p.id);
    expect(s).toMatchObject({ sewingCost: 0, sewingCostMissing: true });
  });
});

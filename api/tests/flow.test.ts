// End-to-end production flow against a real Postgres (PGlite, in-process).
// Cut lengths here are test values, not Lacey's real numbers.
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { getRoll, listRolls, pipelineBySize } from "../src/domain/queries";
import * as svc from "../src/domain/services";

const ME = "eric@lakemat.com";
let db: DB;
let fabricId: string;
let geogridId: string;
const size: Record<string, string> = {};

async function stage(label: string) {
  const rows = await pipelineBySize(db);
  return rows.find((r) => r.cutSizeId === size[label])!;
}

beforeAll(async () => {
  const client = new PGlite();
  const pg = drizzle(client, { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;

  fabricId = (await svc.createMaterial(db, { name: "Fabric", requiresSewing: true, defaultWidthFt: 12.5 })).id;
  geogridId = (await svc.createMaterial(db, { name: "Geogrid", requiresSewing: false })).id;
  for (const [label, len, order] of [
    ["12x24", 26, 1],
    ["12x19", 21, 2],
    ["12x14", 16, 3],
  ] as const) {
    size[label] = (
      await svc.createCutSize(db, { materialId: fabricId, label, widthFt: 12, cutLengthFt: len, sortOrder: order })
    ).id;
  }
  size.grid24 = (await svc.createCutSize(db, { materialId: geogridId, label: "12x24", widthFt: 12, cutLengthFt: 24 })).id;
});

describe("production flow", () => {
  let rollId: string;

  it("registers a roll as uncut with a generated code", async () => {
    const roll = await svc.createRoll(db, ME, {
      materialId: fabricId,
      supplierRollNo: "2YZ",
      widthFt: 12.5,
      lengthFt: 360,
      receivedOn: "2026-10-01",
    });
    rollId = roll.id;
    expect(roll.appCode).toBe("R-0001");
    const [listed] = await listRolls(db);
    expect(listed.status).toBe("uncut");
    expect(listed.remainingFt).toBe(360);
  });

  it("cuts in several sessions and tracks what's left", async () => {
    await svc.recordCut(db, ME, { rollId, cutOn: "2026-10-02", lines: [{ cutSizeId: size["12x24"], qty: 2 }] });
    let roll = await getRoll(db, rollId);
    expect(roll!.remainingFt).toBe(308);
    expect(roll!.status).toBe("partially_cut");

    // 308 / 21 = 14.67 → 15 won't fit, 14 will.
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-10-04", lines: [{ cutSizeId: size["12x19"], qty: 15 }] }),
    ).rejects.toThrow(/only 308' is left/);
    await svc.recordCut(db, ME, { rollId, cutOn: "2026-10-04", lines: [{ cutSizeId: size["12x19"], qty: 14 }] });
    roll = await getRoll(db, rollId);
    expect(roll!.remainingFt).toBe(14);
    expect(roll!.totals).toEqual([
      { label: "12x24", qty: 2, feet: 52 },
      { label: "12x19", qty: 14, feet: 294 },
    ]);
    expect((await stage("12x19")).cut).toBe(14);
  });

  it("rejects sizes from another material and cut dates before receipt", async () => {
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-10-05", lines: [{ cutSizeId: size.grid24, qty: 1 }] }),
    ).rejects.toThrow(/doesn't belong/);
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-09-01", lines: [{ cutSizeId: size["12x14"], qty: 1 }] }),
    ).rejects.toThrow(/before the roll was received/);
  });

  it("sews in-house into inventory", async () => {
    await svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-06", lines: [{ cutSizeId: size["12x19"], qty: 5 }] });
    const s = await stage("12x19");
    expect(s).toMatchObject({ cut: 9, inStockPieces: 5, onHand: 5 });
    await expect(
      svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-06", lines: [{ cutSizeId: size["12x19"], qty: 10 }] }),
    ).rejects.toThrow(/Only 9/);
  });

  it("sends to Summit and receives FIFO", async () => {
    // Second roll cut later, so we can see FIFO pick the older roll's pieces.
    const roll2 = await svc.createRoll(db, ME, { materialId: fabricId, widthFt: 12.5, lengthFt: 360, receivedOn: "2026-10-07" });
    await svc.recordCut(db, ME, { rollId: roll2.id, cutOn: "2026-10-08", lines: [{ cutSizeId: size["12x19"], qty: 6 }] });

    await svc.sendToSummit(db, ME, { sentOn: "2026-10-09", lines: [{ cutSizeId: size["12x19"], qty: 9 }] });
    await svc.sendToSummit(db, ME, { sentOn: "2026-10-10", lines: [{ cutSizeId: size["12x19"], qty: 6 }] });
    expect(await stage("12x19")).toMatchObject({ cut: 0, atSummit: 15, oldestSentToSummit: "2026-10-09" });

    await expect(
      svc.receiveFromSummit(db, ME, { cutSizeId: size["12x19"], qty: 16, receivedOn: "2026-10-20" }),
    ).rejects.toThrow(/Only 15/);

    await svc.receiveFromSummit(db, ME, { cutSizeId: size["12x19"], qty: 10, receivedOn: "2026-10-20" });
    expect(await stage("12x19")).toMatchObject({ atSummit: 5, onHand: 15, oldestSentToSummit: "2026-10-10" });

    // The 9 from the first shipment (roll 1) must all have been received first.
    const rows = await db.select().from(schema.pieces);
    const firstRollAtSummit = rows.filter((p) => p.rollId === rollId && p.status === "at_summit");
    expect(firstRollAtSummit).toHaveLength(0);
  });

  it("blocks undoing a cut whose pieces moved on, allows it otherwise", async () => {
    const roll = await getRoll(db, rollId);
    const day3 = roll!.sessions.find((s) => s.cutOn === "2026-10-04")!;
    await expect(svc.voidCutSession(db, ME, day3.id)).rejects.toThrow(/Undo that first/);

    const day1 = roll!.sessions.find((s) => s.cutOn === "2026-10-02")!;
    await svc.voidCutSession(db, ME, day1.id);
    expect((await getRoll(db, rollId))!.remainingFt).toBe(66);
    expect((await stage("12x24")).cut).toBe(0);
  });

  it("undoes a Summit receipt back to 'at Summit'", async () => {
    const r = await svc.receiveFromSummit(db, ME, { cutSizeId: size["12x19"], qty: 5, receivedOn: "2026-10-21" });
    expect((await stage("12x19")).atSummit).toBe(0);
    await svc.voidSummitReceipt(db, ME, r.id);
    expect(await stage("12x19")).toMatchObject({ atSummit: 5, onHand: 15 });
  });

  it("puts geogrid cuts straight into inventory", async () => {
    const g = await svc.createRoll(db, ME, { materialId: geogridId, widthFt: 12, lengthFt: 100, receivedOn: "2026-10-01" });
    await svc.recordCut(db, ME, { rollId: g.id, cutOn: "2026-10-02", lines: [{ cutSizeId: size.grid24, qty: 4 }] });
    expect(await stage("grid24")).toMatchObject({ cut: 0, onHand: 4 });
    // Geogrid cuts can still be undone even though they're "in stock".
    const roll = await getRoll(db, g.id);
    await svc.voidCutSession(db, ME, roll!.sessions[0].id);
    expect((await stage("grid24")).onHand).toBe(0);
  });

  it("lets one size of a sewn material skip sewing (SandMat on N06)", async () => {
    const sand = await svc.createCutSize(db, { materialId: fabricId, label: "12x20", widthFt: 12, cutLengthFt: 20, requiresSewing: false });
    size.sand = sand.id;
    expect(sand.requiresSewing).toBe(false);
    // Sizes default to their material's setting.
    expect((await svc.createCutSize(db, { materialId: fabricId, label: "12x30", widthFt: 12, cutLengthFt: 30 })).requiresSewing).toBe(true);

    const r = await svc.createRoll(db, ME, { materialId: fabricId, widthFt: 12, lengthFt: 200, receivedOn: "2026-10-01" });
    await svc.recordCut(db, ME, {
      rollId: r.id,
      cutOn: "2026-10-02",
      lines: [
        { cutSizeId: size.sand, qty: 2 },
        { cutSizeId: size["12x24"], qty: 1 },
      ],
    });
    expect(await stage("sand")).toMatchObject({ cut: 0, requiresSewing: false });
    expect((await stage("sand")).onHand).toBe(2);
    await expect(
      svc.markSewnInHouse(db, ME, { sewnOn: "2026-10-03", lines: [{ cutSizeId: size.sand, qty: 1 }] }),
    ).rejects.toThrow(/Fabric 12x20 isn't sewn/);

    // Unticking "Gets sewn" moves pieces waiting to be sewn into inventory.
    const waiting = (await stage("12x24")).cut;
    const onHand = (await stage("12x24")).onHand;
    await svc.updateCutSize(db, size["12x24"], { requiresSewing: false });
    expect(await stage("12x24")).toMatchObject({ cut: 0, onHand: onHand + waiting });
    await svc.updateCutSize(db, size["12x24"], { requiresSewing: true });
  });

  it("applies inventory adjustments and never goes negative", async () => {
    await svc.adjustInventory(db, ME, { cutSizeId: size["12x14"], qty: 30, reason: "opening_balance", adjustedOn: "2026-10-27" });
    await svc.adjustInventory(db, ME, { cutSizeId: size["12x14"], qty: -2, reason: "count_correction", adjustedOn: "2026-10-27" });
    expect((await stage("12x14")).onHand).toBe(28);
    await expect(
      svc.adjustInventory(db, ME, { cutSizeId: size["12x14"], qty: -29, reason: "other", adjustedOn: "2026-10-27" }),
    ).rejects.toThrow(/Only 28 on hand/);
  });

  it("closes and reopens a roll", async () => {
    await svc.closeRoll(db, { rollId, closedOn: "2026-10-22", leftoverFtMeasured: 13.5 });
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-10-23", lines: [{ cutSizeId: size["12x14"], qty: 1 }] }),
    ).rejects.toThrow(/closed out/);
    expect((await getRoll(db, rollId))!.status).toBe("closed");
    await svc.reopenRoll(db, rollId);
    expect((await getRoll(db, rollId))!.status).toBe("partially_cut");
  });
});

describe("sizes split across the roll width (HPG-57 kayak mats)", () => {
  let hpgId: string;
  let kayak9: string;
  let rollId: string;

  beforeAll(async () => {
    hpgId = (await svc.createMaterial(db, { name: "HPG", requiresSewing: true, defaultWidthFt: 15 })).id;
    // 11' off a 15' roll, cut down the middle into two 7.5' x 11' pieces.
    kayak9 = (await svc.createCutSize(db, { materialId: hpgId, label: "6x9", widthFt: 7.5, cutLengthFt: 11, piecesPerCut: 2 })).id;
    rollId = (await svc.createRoll(db, ME, { materialId: hpgId, widthFt: 15, lengthFt: 100, receivedOn: "2026-11-01" })).id;
  });

  it("makes two pieces per cut length and uses the length once", async () => {
    await svc.recordCut(db, ME, { rollId, cutOn: "2026-11-02", lines: [{ cutSizeId: kayak9, qty: 4 }] });
    const roll = (await getRoll(db, rollId))!;
    expect(roll.totals).toEqual([{ label: "6x9", qty: 4, feet: 22 }]);
    expect(roll.remainingFt).toBe(78);
    const rows = await db.select().from(schema.pieces).where(eq(schema.pieces.rollId, rollId));
    expect(rows.map((p) => p.cutLengthFt)).toEqual([5.5, 5.5, 5.5, 5.5]);
  });

  it("refuses an odd number of pieces", async () => {
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-11-02", lines: [{ cutSizeId: kayak9, qty: 3 }] }),
    ).rejects.toThrow(/2 pieces to a cut/);
  });

  it("checks remaining length in whole cuts", async () => {
    // 78' left = 7 cuts of 11' (77'), so 14 pieces fit and 16 don't.
    await expect(
      svc.recordCut(db, ME, { rollId, cutOn: "2026-11-03", lines: [{ cutSizeId: kayak9, qty: 16 }] }),
    ).rejects.toThrow(/needs 88' but only 78' is left/);
    await svc.recordCut(db, ME, { rollId, cutOn: "2026-11-03", lines: [{ cutSizeId: kayak9, qty: 14 }] });
    expect((await getRoll(db, rollId))!.remainingFt).toBe(1);
  });

  it("splits an odd length so the pair still adds up", async () => {
    const odd = await svc.createCutSize(db, { materialId: hpgId, label: "odd", widthFt: 7.5, cutLengthFt: 0.25, piecesPerCut: 2 });
    await svc.recordCut(db, ME, { rollId, cutOn: "2026-11-03", lines: [{ cutSizeId: odd.id, qty: 2 }] });
    expect((await getRoll(db, rollId))!.remainingFt).toBe(0.75);
  });
});

// Product fabric recipes set in Settings → Products.
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeAll, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { listProducts } from "../src/domain/queries";
import { recordSale } from "../src/domain/sales";
import * as svc from "../src/domain/services";

const ME = "eric@lakemat.com";
let db: DB;
let sandMat: string;
let n06: string;

const fabricOf = async (id: string) => (await listProducts(db)).find((p) => p.product.id === id)!.uses;

beforeAll(async () => {
  const pg = drizzle(new PGlite(), { schema });
  await migrate(pg, { migrationsFolder: "drizzle" });
  db = pg as unknown as DB;
  const mat = await svc.createMaterial(db, { name: "TerraTex N06", requiresSewing: true });
  n06 = (await svc.createCutSize(db, { materialId: mat.id, label: "7x20", widthFt: 7, cutLengthFt: 21, requiresSewing: false })).id;
  [{ id: sandMat }] = await db.insert(schema.products).values({ name: "SandMat 7x20", productLine: "SandMat" }).returning();
});

describe("setProductFabric", () => {
  it("a product without fabric or steel can't be sold", async () => {
    await expect(recordSale(db, ME, { productId: sandMat, qty: 1, soldOn: "2026-11-23", source: "manual" })).rejects.toThrow(/no recipe/);
  });

  it("adds a piece, changes its quantity, and removes it with 0", async () => {
    await svc.setProductFabric(db, { productId: sandMat, cutSizeId: n06, qty: 1 });
    expect(await fabricOf(sandMat)).toEqual([{ cutSizeId: n06, qty: 1, label: "7x20", material: "TerraTex N06" }]);
    await svc.setProductFabric(db, { productId: sandMat, cutSizeId: n06, qty: 2 });
    expect(await fabricOf(sandMat)).toMatchObject([{ qty: 2 }]);
    await svc.setProductFabric(db, { productId: sandMat, cutSizeId: n06, qty: 0 });
    expect(await fabricOf(sandMat)).toEqual([]);
  });

  it("refuses unknown sizes, unknown products and bad quantities", async () => {
    const nobody = "00000000-0000-0000-0000-000000000000";
    await expect(svc.setProductFabric(db, { productId: sandMat, cutSizeId: nobody, qty: 1 })).rejects.toThrow(/Cut size not found/);
    await expect(svc.setProductFabric(db, { productId: nobody, cutSizeId: n06, qty: 1 })).rejects.toThrow(/Product not found/);
    await expect(svc.setProductFabric(db, { productId: sandMat, cutSizeId: n06, qty: 1.5 })).rejects.toThrow(/whole number/);
  });

  it("once it has fabric, the product sells and takes that piece", async () => {
    await svc.setProductFabric(db, { productId: sandMat, cutSizeId: n06, qty: 1 });
    const { sale } = await recordSale(db, ME, { productId: sandMat, qty: 1, soldOn: "2026-11-23", source: "manual" });
    expect(sale.productId).toBe(sandMat);
    expect(await svc.onHand(db, n06)).toBe(-1); // nothing cut yet: shows as short
  });
});

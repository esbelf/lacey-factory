// How orders are packed for ShipStation: one box per product unit, in the product's box.
import { describe, expect, it } from "vitest";

import { type PackingLine, type PackingProduct, planPackages } from "../src/domain/packing";

const box = (name: string, l: number, w: number, h: number) => ({ name, lengthIn: l, widthIn: w, heightIn: h });
const lakeMat: PackingProduct = { id: "p1", name: "LakeMat 10x20", sku: "LM 1020", shipWeightLb: 38, box: box("LAKEMAT BOX", 48, 12, 12) };
const kayak: PackingProduct = { id: "p2", name: "Kayak Mat", sku: "KM", shipWeightLb: 9.5, box: box("DOCKMAT BOX", 30, 10, 6) };
const line = (product: PackingProduct | null, units: number, state: PackingLine["state"] = "recorded"): PackingLine => ({
  state,
  sku: product?.sku ?? "X",
  title: product?.name ?? "Something",
  units,
  product,
});
const order = (lines: PackingLine[], extra: { fulfillmentChannel?: string; shipServiceLevel?: string } = {}) => ({
  fulfillmentChannel: extra.fulfillmentChannel ?? null,
  shipServiceLevel: extra.shipServiceLevel ?? null,
  lines,
});

describe("planPackages", () => {
  it("puts every unit in its own box, never two products in one", () => {
    const plan = planPackages(order([line(lakeMat, 2), line(kayak, 1)]));
    expect(plan.kind).toBe("packages");
    if (plan.kind !== "packages") return;
    expect(plan.packages).toHaveLength(3);
    expect(plan.packages.map((p) => p.productName)).toEqual(["LakeMat 10x20", "LakeMat 10x20", "Kayak Mat"]);
    expect(plan.packages[0]).toMatchObject({ boxName: "LAKEMAT BOX", lengthIn: 48, widthIn: 12, heightIn: 12, weightLb: 38 });
    expect(plan.packages[2]).toMatchObject({ boxName: "DOCKMAT BOX", weightLb: 9.5 });
  });

  it("leaves out lines that aren't factory products or were canceled", () => {
    const plan = planPackages(order([line(lakeMat, 1), line(null, 3, "ignored"), line(kayak, 1, "canceled")]));
    expect(plan.kind === "packages" && plan.packages).toHaveLength(1);
  });

  it("waits for every line to be recorded", () => {
    expect(planPackages(order([line(lakeMat, 1), line(null, 1, "needs_mapping")]))).toMatchObject({ kind: "problem" });
    expect(planPackages(order([line(lakeMat, 1, "needs_recipe")]))).toMatchObject({ kind: "problem" });
  });

  it("asks for a box size and ship weight when one is missing", () => {
    const noBox = { ...lakeMat, box: null };
    const noWeight = { ...kayak, shipWeightLb: null };
    const noSize = { ...lakeMat, id: "p3", name: "MuckMat", box: { ...lakeMat.box!, heightIn: null } };
    const plan = planPackages(order([line(noBox, 1), line(noWeight, 1), line(noSize, 1)]));
    expect(plan).toEqual({ kind: "problem", problem: "Set a box with its size and a ship weight for LakeMat 10x20, Kayak Mat, MuckMat." });
  });

  it("skips pickups, Amazon FBA and orders with nothing of ours", () => {
    expect(planPackages(order([line(lakeMat, 1)], { shipServiceLevel: "Pickup" }))).toMatchObject({ kind: "skip" });
    expect(planPackages(order([line(lakeMat, 1)], { fulfillmentChannel: "AFN" }))).toMatchObject({ kind: "skip" });
    expect(planPackages(order([line(null, 1, "ignored")]))).toMatchObject({ kind: "skip" });
  });
});

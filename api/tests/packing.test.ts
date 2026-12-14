// How orders are packed for ShipStation: one box per product unit, in the product's box.
import { describe, expect, it } from "vitest";

import type { Address } from "../src/db/schema";
import { type PackingLine, type PackingProduct, planPackages } from "../src/domain/packing";
import { buildRequest } from "../src/shipstation/push";

const box = (name: string, l: number, w: number, h: number) => ({
  name,
  lengthIn: l,
  widthIn: w,
  heightIn: h,
});
const lakeMat: PackingProduct = {
  id: "p1",
  name: "LakeMat 10x20",
  sku: "LM 1020",
  shipWeightLb: 38,
  hsCode: "6306.90",
  box: box("LAKEMAT BOX", 48, 12, 12),
};
const kayak: PackingProduct = {
  id: "p2",
  name: "Kayak Mat",
  sku: "KM",
  shipWeightLb: 9.5,
  hsCode: null,
  box: box("DOCKMAT BOX", 30, 10, 6),
};
const line = (
  product: PackingProduct | null,
  units: number,
  state: PackingLine["state"] = "recorded",
  unitValue: number | null = 100,
): PackingLine => ({
  state,
  sku: product?.sku ?? "X",
  title: product?.name ?? "Something",
  units,
  unitValue,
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
    expect(plan.packages[0]).toMatchObject({
      boxName: "LAKEMAT BOX",
      lengthIn: 48,
      widthIn: 12,
      heightIn: 12,
      weightLb: 38,
    });
    expect(plan.packages[2]).toMatchObject({
      boxName: "DOCKMAT BOX",
      weightLb: 9.5,
    });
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
    const noSize = {
      ...lakeMat,
      id: "p3",
      name: "MuckMat",
      box: { ...lakeMat.box!, heightIn: null },
    };
    const plan = planPackages(order([line(noBox, 1), line(noWeight, 1), line(noSize, 1)]));
    expect(plan).toEqual({
      kind: "problem",
      problem: "Set a box with its size and a ship weight for LakeMat 10x20, Kayak Mat, MuckMat.",
    });
  });

  it("treats a zero box size or zero weight as missing, not as a real size", () => {
    const flatBox = { ...lakeMat, box: box("BROKEN BOX", 48, 0, 12) };
    const noWeight = { ...kayak, shipWeightLb: 0 };
    expect(planPackages(order([line(flatBox, 1)]))).toMatchObject({
      kind: "problem",
      problem: expect.stringMatching(/LakeMat 10x20/),
    });
    expect(planPackages(order([line(noWeight, 1)]))).toMatchObject({
      kind: "problem",
      problem: expect.stringMatching(/Kayak Mat/),
    });
  });

  it("skips pickups, Amazon FBA and orders with nothing of ours", () => {
    expect(planPackages(order([line(lakeMat, 1)], { shipServiceLevel: "Pickup" }))).toMatchObject({ kind: "skip" });
    expect(planPackages(order([line(lakeMat, 1)], { fulfillmentChannel: "AFN" }))).toMatchObject({ kind: "skip" });
    expect(planPackages(order([line(null, 1, "ignored")]))).toMatchObject({
      kind: "skip",
    });
  });
});

describe("buildRequest addresses", () => {
  const pkg = {
    productId: "p1",
    productName: "Kayak Mat",
    sku: "KM",
    boxName: "B",
    lengthIn: 1,
    widthIn: 1,
    heightIn: 1,
    weightLb: 1,
    hsCode: "6306.90",
    unitValue: 149.5,
  };
  const addr = (a: Partial<Address>): Address => ({
    name: null,
    company: null,
    address1: "1 Dock St",
    address2: null,
    city: "Holland",
    province: null,
    provinceCode: "MI",
    zip: "49423",
    country: null,
    countryCode: "US",
    phone: null,
    ...a,
  });
  const build = (a: Address | null, packages = [pkg], currency: string | null = "USD") =>
    buildRequest({ id: "o1", number: "#1", shippingAddress: a, currency }, packages, { mode: "live", storeId: "s" });

  it("ships to the company when there's no name, and refuses neither", () => {
    expect(build(addr({ company: "Lakeside Docks" }))).toMatchObject({
      ship_to: { name: "Lakeside Docks" },
    });
    expect(build(addr({ name: "  ", company: null }))).toEqual({
      problem: "The ship-to address has no name or company.",
    });
  });

  it("needs a street, city, zip and country", () => {
    expect(build(null)).toMatchObject({
      problem: expect.stringMatching(/No full ship-to address/),
    });
    expect(build(addr({ name: "Pat", zip: null }))).toMatchObject({
      problem: expect.stringMatching(/No full ship-to address/),
    });
  });

  it("live mode has no trial tag", () => {
    expect(build(addr({ name: "Pat" }))).not.toHaveProperty("tags");
  });
});

describe("customs on cross-border orders", () => {
  const pkg = {
    productId: "p1",
    productName: "Kayak Mat",
    sku: "KM",
    boxName: "B",
    lengthIn: 30,
    widthIn: 10,
    heightIn: 6,
    weightLb: 9.5,
    hsCode: " 6306.90 ",
    unitValue: 149.5,
  };
  const canada: Address = {
    name: "Renee",
    company: null,
    address1: "77 Okanagan Ave",
    address2: null,
    city: "Kelowna",
    province: "British Columbia",
    provinceCode: "BC",
    zip: "V1Y 1A1",
    country: "Canada",
    countryCode: "ca",
    phone: null,
  };
  const build = (packages: (typeof pkg | Record<string, unknown>)[], to: Address = canada, currency: string | null = "CAD") =>
    buildRequest({ id: "o1", number: "#1", shippingAddress: to, currency }, packages as never, { mode: "live", storeId: "s" });

  it("adds a customs line to every box going to Canada, in the order's currency", () => {
    const r = build([pkg, { ...pkg, productName: "Dock Mat", sku: "DM", unitValue: 80 }]);
    expect(r).toMatchObject({ customs: { contents: "merchandise", non_delivery: "return_to_sender" } });
    if ("problem" in r) return;
    expect(r.packages[0].products).toEqual([
      {
        description: "Kayak Mat",
        quantity: 1,
        value: { currency: "cad", amount: 149.5 },
        weight: { value: 9.5, unit: "pound" },
        harmonized_tariff_code: "6306.90",
        country_of_origin: "US",
        sku: "KM",
      },
    ]);
    expect(r.packages[1].products![0]).toMatchObject({ description: "Dock Mat", value: { amount: 80 } });
  });

  it("sends no customs inside the US", () => {
    const r = build([pkg], { ...canada, countryCode: "US", provinceCode: "MI", zip: "49423" }, "USD");
    expect(r).not.toHaveProperty("customs");
    expect(r).not.toHaveProperty("packages.0.products");
  });

  it("asks for an HS code, a price and a currency before crossing the border", () => {
    expect(build([pkg, { ...pkg, productName: "Dock Mat", hsCode: null }, { ...pkg, productName: "Muck Mat", hsCode: "" }])).toEqual({
      problem: "Set an HS tariff code for Dock Mat, Muck Mat (needed to ship across the border).",
    });
    expect(build([{ ...pkg, unitValue: 0 }])).toEqual({ problem: "No sale price for Kayak Mat, which customs needs." });
    expect(build([{ ...pkg, unitValue: null }])).toMatchObject({ problem: expect.stringMatching(/No sale price/) });
    expect(build([pkg], canada, null)).toEqual({ problem: "The order has no currency, which customs needs." });
  });
});

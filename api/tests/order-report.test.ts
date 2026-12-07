// The weekday label report: orders with no ShipStation label (units per product)
// and labels printed over a day ago that the carrier hasn't scanned.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { PGlite } from "@electric-sql/pglite";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { beforeEach, describe, expect, it } from "vitest";

import * as schema from "../src/db/schema";
import type { DB } from "../src/db/types";
import { formatOrderReport, orderReport, sendOrderReport } from "../src/domain/order-report";
import { saveOrder } from "../src/domain/orders";
import { fakeLabel, type FakeLabelInput } from "../src/shipstation/fake-labels";
import { FakeShipStationSource, type FakeLabelFile } from "../src/shipstation/source";
import { ingestEvent, refreshTracking } from "../src/shipstation/sync";

const ME = "eric@lakemat.com";
// Thursday Dec 3 2026, 4am Eastern.
const NOW = new Date("2026-12-03T09:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);

type Item = { sku: string | null; qty: number; product?: string | null; state?: "recorded" | "needs_mapping" | "ignored" | "canceled" | "waiting" };

describe("label report", () => {
  let db: DB;
  let dir: string;
  let source: FakeShipStationSource;
  let productIds: Record<string, string>;

  const order = async (
    source: "amazon" | "shopify",
    externalId: string,
    items: Item[],
    o: { status?: string; name?: string; marketplace?: string; fulfillmentChannel?: string; fulfillmentStatus?: string; purchasedAt?: Date; canceledAt?: Date } = {},
  ) => {
    const { id } = await saveOrder(db, {
      order: {
        source,
        externalId,
        orderName: o.name ?? null,
        status: o.status ?? (source === "amazon" ? "Unshipped" : "PAID"),
        marketplace: o.marketplace ?? (source === "amazon" ? "US" : null),
        fulfillmentChannel: o.fulfillmentChannel ?? (source === "amazon" ? "MFN" : null),
        fulfillmentStatus: o.fulfillmentStatus ?? null,
        canceledAt: o.canceledAt ?? null,
        purchasedAt: o.purchasedAt ?? hoursAgo(10),
        lastUpdatedAt: o.purchasedAt ?? hoursAgo(10),
        raw: {},
      },
      items: items.map((i, n) => ({ externalItemId: String(n + 1), sku: i.sku, title: `Item ${i.sku}`, qtyOrdered: i.qty, raw: {} })),
    });
    for (const [n, i] of items.entries()) {
      await db
        .update(schema.orderItems)
        .set({ productId: i.product ? productIds[i.product] : null, state: i.state ?? (i.product ? "recorded" : "needs_mapping") })
        .where(and(eq(schema.orderItems.orderId, id), eq(schema.orderItems.externalItemId, String(n + 1))));
    }
    return id;
  };

  const label = async (i: FakeLabelInput & { tracking?: string }) => {
    const f: FakeLabelFile = fakeLabel(i);
    if (i.tracking) f.tracking = { tracking_number: f.label.tracking_number, status_code: i.tracking };
    await writeFile(path.join(dir, `${f.label.label_id}.json`), JSON.stringify(f));
    await ingestEvent(db, source, { resource_type: "LABEL_CREATED_V2", data: { label_id: f.label.label_id } }, NOW);
    return f;
  };

  beforeEach(async () => {
    const pg = drizzle(new PGlite(), { schema });
    await migrate(pg, { migrationsFolder: "drizzle" });
    db = pg as unknown as DB;
    dir = await mkdtemp(path.join(tmpdir(), "report-"));
    source = new FakeShipStationSource(dir);
    productIds = {};
    for (const name of ["MuckMat XL", "LakeMat Medium"]) {
      const [p] = await db.insert(schema.products).values({ name, productLine: name.split(" ")[0] }).returning();
      productIds[name] = p.id;
    }
    // A 2-pack Amazon SKU.
    await db.insert(schema.channelSkus).values({ source: "amazon", sku: "MUCK-XL-2PK", productId: productIds["MuckMat XL"], qtyPerUnit: 2, createdBy: ME });
  });

  it("counts units per product on paid orders with no ShipStation label", async () => {
    await order("amazon", "111-0000001-0000001", [{ sku: "MUCK-XL-2PK", qty: 1, product: "MuckMat XL" }]);
    await order("amazon", "701-0000002-0000002", [{ sku: "LM-M", qty: 1, product: "LakeMat Medium" }], { marketplace: "CA" });
    await order("shopify", "gid://shopify/Order/100", [
      { sku: "MXL", qty: 1, product: "MuckMat XL" },
      { sku: "GIFT", qty: 1, state: "ignored" },
      { sku: "NEW-SKU", qty: 3 },
    ], { name: "#1001" });
    // Marked shipped by the channel, but no ShipStation label: still counts.
    await order("shopify", "gid://shopify/Order/101", [{ sku: "LM-M", qty: 1, product: "LakeMat Medium" }], { name: "#1002", fulfillmentStatus: "FULFILLED" });

    const r = await orderReport(db, NOW);
    expect(r.products).toEqual([
      { name: "MuckMat XL", qty: 3 },
      { name: "LakeMat Medium", qty: 2 },
    ]);
    expect(r.unmapped).toEqual([{ label: "SKU NEW-SKU", qty: 3 }]);
    expect(r.waiting).toEqual({ amazonUS: 1, amazonCA: 1, shopify: 2 });
  });

  it("leaves out labeled, FBA, unpaid, canceled and old orders; a voided label doesn't count", async () => {
    const item = [{ sku: "MXL", qty: 1, product: "MuckMat XL" }];
    await order("amazon", "111-0000003-0000003", item);
    await label({ orderSourceCode: "amazon_us", externalOrderId: "111-0000003-0000003" });
    await order("amazon", "111-0000004-0000004", item, { fulfillmentChannel: "AFN" });
    await order("amazon", "111-0000005-0000005", item, { status: "Pending" });
    await order("amazon", "111-0000006-0000006", item, { status: "Canceled" });
    await order("shopify", "gid://shopify/Order/102", item, { name: "#1003", canceledAt: hoursAgo(2) });
    await order("shopify", "gid://shopify/Order/103", item, { name: "#1004", purchasedAt: hoursAgo(31 * 24) });
    expect((await orderReport(db, NOW)).waiting).toEqual({ amazonUS: 0, amazonCA: 0, shopify: 0 });

    await order("amazon", "111-0000007-0000007", item);
    await label({ orderSourceCode: "amazon_us", externalOrderId: "111-0000007-0000007", voided: true });
    expect((await orderReport(db, NOW)).waiting.amazonUS).toBe(1);
  });

  it("flags labels printed over 24h ago that the carrier hasn't scanned", async () => {
    const item = [{ sku: "MXL", qty: 1, product: "MuckMat XL" }];
    for (const n of [1, 2, 3, 4, 5]) await order("shopify", `gid://shopify/Order/20${n}`, item, { name: `#200${n}` });
    const at = (h: number) => hoursAgo(h).toISOString();
    const forgotten = await label({ orderSourceCode: "shopify", externalOrderId: "201", shipmentNumber: "2001", createdAt: at(30) });
    await label({ orderSourceCode: "shopify", externalOrderId: "202", shipmentNumber: "2002", createdAt: at(5) }); // too new
    const moving = await label({ orderSourceCode: "shopify", externalOrderId: "203", shipmentNumber: "2003", createdAt: at(30) });
    await label({ orderSourceCode: "shopify", externalOrderId: "204", shipmentNumber: "2004", createdAt: at(9 * 24) }); // too old
    const scanned = await label({ orderSourceCode: "shopify", externalOrderId: "205", shipmentNumber: "2005", createdAt: at(48), tracking: "AC" });

    // A tracking webhook says one is in transit; the morning check finds another accepted.
    await ingestEvent(db, source, { event: "track", data: { tracking_number: moving.label.tracking_number, status_code: "IT" } }, NOW);
    expect(await refreshTracking(db, source, [scanned.label.label_id, forgotten.label.label_id], NOW)).toBe(2);

    const r = await orderReport(db, NOW);
    expect(r.notScanned.map((o) => o.name)).toEqual(["#2001"]);
    expect(r.notScanned[0].labelIds).toEqual([forgotten.label.label_id]);
  });

  it("an older tracking event never undoes delivered, and unknown never replaces a known status", async () => {
    await order("shopify", "gid://shopify/Order/300", [{ sku: "MXL", qty: 1, product: "MuckMat XL" }], { name: "#3000" });
    const f = await label({ orderSourceCode: "shopify", externalOrderId: "300", shipmentNumber: "3000", createdAt: hoursAgo(40).toISOString() });
    const track = (code: string) => ingestEvent(db, source, { event: "track_event_v2", data: { tracking_number: f.label.tracking_number, status_code: code } }, NOW);
    await track("IT");
    await track("UN");
    expect((await db.select().from(schema.shipments))[0].trackingStatus).toBe("in_transit");
    await track("DE");
    await track("IT");
    expect((await db.select().from(schema.shipments))[0].trackingStatus).toBe("delivered");
    expect((await orderReport(db, NOW)).notScanned).toEqual([]);
  });

  it("posts one message with both parts", async () => {
    await order("amazon", "111-0000008-0000008", [{ sku: "MUCK-XL-2PK", qty: 2, product: "MuckMat XL" }]);
    const sent: string[] = [];
    await sendOrderReport(db, async (t) => void sent.push(t), NOW);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("*Orders waiting for a label* (Thu, Dec 3)");
    expect(sent[0]).toContain("• *MuckMat XL*: 4");
    expect(sent[0]).toContain("1 order (Amazon US 1)");
    expect(sent[0]).toContain("Every label printed over 24h ago has been scanned");
  });

  it("says so when nothing is waiting, and names orders not scanned", () => {
    const text = formatOrderReport(
      {
        products: [],
        unmapped: [],
        waiting: { amazonUS: 0, amazonCA: 0, shopify: 0 },
        notScanned: Array.from({ length: 12 }, (_, i) => ({ name: `#${4000 + i}`, labelIds: [`l${i}`] })),
      },
      NOW,
    );
    expect(text).toContain("No orders waiting for a label");
    expect(text).toContain("not scanned by the carrier*: 12 orders (#4000,");
    expect(text).toContain("#4009, +2 more)");
  });
});

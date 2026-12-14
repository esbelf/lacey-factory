// Where ShipStation labels are read from: the V2 API (live) or a local folder of
// JSON written by `npm run simulate:shipstation` (fake).
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { shipstationConfig } from "../config";
import { type LabelQuery, ShipStationApi, ShipStationError } from "./api";
import { SHIPSTATION_EVENTS, type SsLabel, type SsLabelsPage, type SsShipment, type SsShipmentRequest, type SsTracking } from "./types";

export type WebhookSetup = { added: string[]; elsewhere: { event: string; url: string }[] };

export interface ShipStationSource {
  getLabel(labelId: string): Promise<SsLabel | null>;
  listLabels(q: LabelQuery): Promise<SsLabelsPage>;
  getShipment(shipmentId: string): Promise<SsShipment | null>;
  /** Where a label's package is now (carrier tracking), or null when ShipStation doesn't know the label. */
  getLabelTracking(labelId: string): Promise<SsTracking | null>;
  /** GET a webhook's resource_url (only on api.shipstation.com). */
  fetchResource(url: string): Promise<unknown>;
  /** Subscribe `url` to our events. One URL per event per account, so events pointing elsewhere are left alone. */
  ensureWebhooks(url: string): Promise<WebhookSetup>;
  /** A pushed order by our key (`factory:<orders.id>`), or null when ShipStation has none. */
  findOrder(externalShipmentId: string): Promise<{ shipmentId: string } | null>;
  /** Create the order in the Lacey Factory store. Returns ShipStation's shipment id. */
  createOrder(req: SsShipmentRequest): Promise<{ shipmentId: string }>;
  /** Replace a pushed order's address, items and packages. */
  updateOrder(shipmentId: string, req: SsShipmentRequest): Promise<void>;
  /** Cancel a pushed order. One already gone (404) counts as canceled. */
  cancelOrder(shipmentId: string): Promise<void>;
}

const notFound = (err: unknown) => err instanceof ShipStationError && err.status === 404;

export class LiveShipStationSource implements ShipStationSource {
  constructor(private api: ShipStationApi) {}

  async getLabel(labelId: string) {
    try {
      return await this.api.getLabel(labelId);
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
  }

  listLabels(q: LabelQuery) {
    return this.api.listLabels(q);
  }

  async getShipment(shipmentId: string) {
    try {
      return await this.api.getShipment(shipmentId);
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
  }

  async getLabelTracking(labelId: string) {
    try {
      return await this.api.getLabelTracking(labelId);
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
  }

  fetchResource(url: string) {
    return this.api.request<unknown>(url);
  }

  async ensureWebhooks(url: string): Promise<WebhookSetup> {
    const existing = await this.api.listWebhooks();
    const out: WebhookSetup = { added: [], elsewhere: [] };
    for (const event of SHIPSTATION_EVENTS) {
      const hook = existing.find((w) => w.event === event);
      if (!hook) {
        await this.api.createWebhook(event, url);
        out.added.push(event);
      } else if (hook.url !== url) {
        out.elsewhere.push({ event, url: hook.url });
      }
    }
    return out;
  }

  async findOrder(externalShipmentId: string) {
    try {
      const s = await this.api.getShipmentByExternalId(externalShipmentId);
      return s?.shipment_id ? { shipmentId: s.shipment_id } : null;
    } catch (err) {
      if (notFound(err)) return null;
      throw err;
    }
  }

  async createOrder(req: SsShipmentRequest) {
    const r = await this.api.createShipment(req);
    const s = r.shipments?.[0];
    const errors = (s?.errors ?? []).map((e) => e.message).filter(Boolean);
    if (r.has_errors || errors.length || !s?.shipment_id) {
      throw new ShipStationError(`ShipStation refused the order: ${errors.join("; ") || "no shipment id returned"}`, 400, false);
    }
    return { shipmentId: s.shipment_id };
  }

  async updateOrder(shipmentId: string, req: SsShipmentRequest) {
    await this.api.updateShipment(shipmentId, req);
  }

  async cancelOrder(shipmentId: string) {
    try {
      await this.api.cancelShipment(shipmentId);
    } catch (err) {
      if (!notFound(err)) throw err;
    }
  }
}

/** One file per label: { label, shipment, tracking }, in ShipStation's own JSON shape. */
export type FakeLabelFile = { label: SsLabel; shipment: SsShipment; tracking?: SsTracking };

export class FakeShipStationSource implements ShipStationSource {
  constructor(private dir: string) {}

  async all(): Promise<FakeLabelFile[]> {
    let files: string[];
    try {
      files = await readdir(this.dir);
    } catch {
      return [];
    }
    return Promise.all(
      files.filter((f) => f.endsWith(".json")).map(async (f) => JSON.parse(await readFile(path.join(this.dir, f), "utf8")) as FakeLabelFile),
    );
  }

  async getLabel(labelId: string) {
    return (await this.all()).find((f) => f.label.label_id === labelId)?.label ?? null;
  }

  async listLabels(q: LabelQuery): Promise<SsLabelsPage> {
    const after = q.createdAtStart ? new Date(q.createdAtStart).getTime() : 0;
    const labels = (await this.all())
      .map((f) => f.label)
      .filter((l) => new Date(l.created_at ?? 0).getTime() >= after)
      .filter((l) => !q.status || l.status === q.status)
      .filter((l) => !q.shipmentId || l.shipment_id === q.shipmentId)
      .sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? "") || a.label_id.localeCompare(b.label_id));
    const size = q.pageSize ?? 100;
    const page = q.page ?? 1;
    return { labels: labels.slice((page - 1) * size, page * size), page, pages: Math.max(1, Math.ceil(labels.length / size)) };
  }

  async getShipment(shipmentId: string) {
    return (await this.all()).find((f) => f.shipment.shipment_id === shipmentId)?.shipment ?? null;
  }

  async getLabelTracking(labelId: string) {
    const f = (await this.all()).find((x) => x.label.label_id === labelId);
    if (!f) return null;
    return f.tracking ?? { tracking_number: f.label.tracking_number ?? null, status_code: "UN", status_description: "Unknown" };
  }

  async fetchResource(url: string) {
    const u = new URL(url);
    const [, , kind, id] = u.pathname.split("/"); // /v2/labels/<id>
    if (kind === "labels" && id) return this.getLabel(id);
    if (kind === "shipments" && id) return this.getShipment(id);
    throw new ShipStationError(`Fake ShipStation doesn't serve ${u.pathname}`, 404, false);
  }

  async ensureWebhooks(): Promise<WebhookSetup> {
    return { added: [], elsewhere: [] };
  }

  // Pushed orders go to <dir>/pushed/<shipmentId>.json as { status, request }.
  private pushedPath = (shipmentId: string) => path.join(this.dir, "pushed", `${shipmentId}.json`);

  async pushed(): Promise<FakePushedOrder[]> {
    let files: string[];
    try {
      files = await readdir(path.join(this.dir, "pushed"));
    } catch {
      return [];
    }
    return Promise.all(files.filter((f) => f.endsWith(".json")).map(async (f) => JSON.parse(await readFile(path.join(this.dir, "pushed", f), "utf8"))));
  }

  private async savePushed(o: FakePushedOrder) {
    await mkdir(path.join(this.dir, "pushed"), { recursive: true });
    await writeFile(this.pushedPath(o.shipmentId), JSON.stringify(o, null, 2));
  }

  async findOrder(externalShipmentId: string) {
    const found = (await this.pushed()).find((o) => o.request.external_shipment_id === externalShipmentId);
    return found ? { shipmentId: found.shipmentId } : null;
  }

  async createOrder(request: SsShipmentRequest) {
    const shipmentId = `se-fake-${createHash("sha256").update(request.external_shipment_id).digest("hex").slice(0, 12)}`;
    await this.savePushed({ shipmentId, status: "pending", request });
    return { shipmentId };
  }

  async updateOrder(shipmentId: string, request: SsShipmentRequest) {
    const found = (await this.pushed()).find((o) => o.shipmentId === shipmentId);
    if (!found) throw new ShipStationError(`Fake ShipStation has no shipment ${shipmentId}`, 404, false);
    await this.savePushed({ ...found, request });
  }

  async cancelOrder(shipmentId: string) {
    const found = (await this.pushed()).find((o) => o.shipmentId === shipmentId);
    if (found) await this.savePushed({ ...found, status: "cancelled" });
  }
}

export type FakePushedOrder = { shipmentId: string; status: "pending" | "cancelled"; request: SsShipmentRequest };

class MisconfiguredShipStationSource implements ShipStationSource {
  constructor(private message: string) {}
  private fail(): never {
    throw new ShipStationError(this.message, 0, false);
  }
  getLabel = () => this.fail();
  listLabels = () => this.fail();
  getShipment = () => this.fail();
  getLabelTracking = () => this.fail();
  fetchResource = () => this.fail();
  ensureWebhooks = () => this.fail();
  findOrder = () => this.fail();
  createOrder = () => this.fail();
  updateOrder = () => this.fail();
  cancelOrder = () => this.fail();
}

/** The source for the current SHIPSTATION_MODE, or null when ShipStation is off. */
export function shipstationSource(): ShipStationSource | null {
  const c = shipstationConfig();
  if (c.mode === "off") return null;
  if (c.mode === "fake") return new FakeShipStationSource(c.fakeDir);
  if (!c.apiKey) return new MisconfiguredShipStationSource("SHIPSTATION_MODE=live needs SHIPSTATION_API_KEY.");
  return new LiveShipStationSource(new ShipStationApi(c.apiKey));
}

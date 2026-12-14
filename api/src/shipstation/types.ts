// ShipStation API V2 shapes (the fields we read). https://docs.shipstation.com/openapi

export type SsMoney = { currency: string; amount: number };

export type SsLabel = {
  label_id: string;
  /** processing, completed, error, voided */
  status: string;
  shipment_id: string | null;
  external_shipment_id?: string | null;
  external_order_id?: string | null;
  ship_date?: string | null;
  created_at?: string | null;
  shipment_cost: SsMoney | null;
  insurance_cost?: SsMoney | null;
  tracking_number?: string | null;
  tracking_url?: string | null;
  carrier_code?: string | null;
  service_code?: string | null;
  voided?: boolean;
  voided_at?: string | null;
  /** unknown, in_transit, error, delivered */
  tracking_status?: string | null;
};

/**
 * Tracking details (GET /v2/labels/{id}/track, and tracking webhooks). status_code:
 * UN unknown, NY not yet in system, AC accepted, IT in transit, EX exception,
 * AT delivery attempt, DE delivered, SP delivered to a collection point.
 */
export type SsTracking = {
  tracking_number?: string | null;
  status_code?: string | null;
  status_description?: string | null;
};

export type SsShipment = {
  shipment_id: string;
  /** shopify, amazon_us, amazon_ca… */
  order_source_code?: string | null;
  external_order_id?: string | null;
  external_shipment_id?: string | null;
  shipment_number?: string | null;
  store_id?: string | number | null;
  ship_date?: string | null;
  shipment_status?: string | null;
};

export type SsLabelsPage = { labels: SsLabel[]; page: number; pages: number };

export type SsWebhook = { webhook_id: string | number; event: string; url: string };

/**
 * A webhook delivery. ShipStation's docs show `resource_url` and `resource_type`,
 * sometimes with `data`; the exact body of the v2 label/shipped events isn't
 * documented, so we read whatever ids are there and fetch the rest.
 */
export type SsWebhookBody = {
  resource_url?: string;
  resource_type?: string;
  event?: string;
  data?: Record<string, unknown> | null;
  [key: string]: unknown;
};

/**
 * The events we subscribe to: a label bought (cost), an order shipped, and tracking
 * updates (where the package is). The spec lists both `track` and `track_event_v2`
 * without saying which fires for labels bought in ShipStation, so we take both.
 */
export const SHIPSTATION_EVENTS = ["label_created_v2", "fulfillment_shipped_v2", "track", "track_event_v2"] as const;

// ── Orders we send to the Lacey Factory store ──
// Shapes from POST /v2/shipments (https://docs.shipstation.com/openapi/shipments/create_shipments).
// Not yet checked against our account: see "ShipStation push" in CLAUDE.md.

export type SsAddress = {
  name: string;
  phone: string;
  company_name?: string | null;
  address_line1: string;
  address_line2?: string | null;
  city_locality: string;
  state_province: string;
  postal_code: string;
  country_code: string;
  address_residential_indicator: "unknown" | "yes" | "no";
};

export type SsPackageRequest = {
  weight: { value: number; unit: "pound" };
  dimensions: { length: number; width: number; height: number; unit: "inch" };
  /** Printed on the label: which product is in this box. */
  label_messages: { reference1: string; reference2: string; reference3?: string };
  /** Customs lines for this box (cross-border only). */
  products?: SsCustomsProduct[];
};

export type SsCustomsProduct = {
  description: string;
  quantity: number;
  value: { currency: string; amount: number };
  weight: { value: number; unit: "pound" };
  harmonized_tariff_code: string;
  country_of_origin: string;
  sku: string | null;
};

export type SsShipmentRequest = {
  /** Make it a ShipStation order in the store, so it shows in the Orders list. */
  create_sales_order: boolean;
  store_id: string;
  /** Our key for it (`factory:<orders.id>`), so its labels link back to our order. */
  external_shipment_id: string;
  /** The number people know the order by (Amazon 112-…, Shopify #1001, dealer number). */
  shipment_number: string;
  warehouse_id?: string;
  ship_to: SsAddress;
  items: { name: string; sku: string | null; quantity: number }[];
  packages: SsPackageRequest[];
  tags?: { name: string }[];
  /** Cross-border only: what's inside and what happens if it can't be delivered. */
  customs?: { contents: "merchandise"; non_delivery: "return_to_sender" };
};

export type SsCreateShipmentsResponse = {
  has_errors?: boolean;
  shipments: (SsShipment & { errors?: { message?: string }[] | null })[];
};

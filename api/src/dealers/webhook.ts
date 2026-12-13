// Orders from the dealer portal (dealers.lakemat.com, the lacey-dealers repo).
// Each placed or canceled order is POSTed to /api/webhooks/dealers, signed with
// DEALER_WEBHOOK_SECRET: x-dealers-signature = hex HMAC-SHA256 of
// `${x-dealers-timestamp}.${rawBody}` (see lacey-dealers api/src/integrations/factory.ts).
import { createHmac, timingSafeEqual } from "node:crypto";

import { z } from "zod";

import type { Address } from "../db/schema";
import type { NormalizedOrder } from "../domain/orders";

/** Signatures older or newer than this are refused (replays). */
const WINDOW_SECONDS = 5 * 60;

export function signDealerBody(rawBody: string, timestamp: string, secret: string) {
  return createHmac("sha256", secret).update(`${timestamp}.${rawBody}`, "utf8").digest("hex");
}

export function verifyDealerSignature(
  rawBody: string,
  timestamp: string | undefined,
  signature: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!timestamp || !signature || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(nowSeconds - Number(timestamp)) > WINDOW_SECONDS) return false;
  const want = Buffer.from(signDealerBody(rawBody, timestamp, secret));
  const got = Buffer.from(signature);
  return want.length === got.length && timingSafeEqual(want, got);
}

const address = z
  .object({
    name: z.string(),
    company: z.string().nullish(),
    line1: z.string(),
    line2: z.string().nullish(),
    city: z.string(),
    state: z.string(),
    zip: z.string(),
    country: z.string(),
    phone: z.string().nullish(),
  })
  .nullable();

export const dealerOrderSchema = z.object({
  event: z.enum(["placed", "canceled"]),
  number: z.string().min(1),
  placedAt: z.string(),
  dealer: z.object({ id: z.string(), name: z.string(), billingEmail: z.string(), phone: z.string().nullable() }),
  placedBy: z.object({ name: z.string(), email: z.string() }),
  fulfillment: z.enum(["ship", "pickup"]),
  shipTo: address,
  poNumber: z.string().nullable(),
  notes: z.string().nullable(),
  paymentMethod: z.enum(["card", "net30"]),
  subtotal: z.number(),
  pickupDiscountTotal: z.number(),
  total: z.number(),
  items: z
    .array(
      z.object({
        line: z.number().int(),
        sku: z.string().nullable(),
        title: z.string(),
        qty: z.number().int(),
        unitPrice: z.number(),
        lineTotal: z.number(),
        pickupDiscount: z.number(),
      }),
    )
    .min(1),
});

export type DealerOrder = z.infer<typeof dealerOrderSchema>;

function toAddress(a: DealerOrder["shipTo"]): Address | null {
  if (!a) return null;
  return {
    name: a.name,
    company: a.company ?? null,
    address1: a.line1,
    address2: a.line2 ?? null,
    city: a.city,
    province: a.state,
    provinceCode: a.state,
    zip: a.zip,
    country: a.country,
    countryCode: a.country,
    phone: a.phone ?? null,
  };
}

/**
 * A dealer order → our orders / order_items / customer values. The dealer
 * company is the customer (matched by its billing email). `sentAt` (the
 * signature timestamp) orders the placed and canceled copies.
 */
export function normalizeDealerOrder(o: DealerOrder, sentAt: Date): NormalizedOrder {
  const ship = toAddress(o.shipTo);
  return {
    order: {
      source: "dealer",
      externalId: o.number,
      orderName: o.number,
      marketplace: "US",
      salesChannel: "Dealer portal",
      status: o.event,
      canceledAt: o.event === "canceled" ? sentAt : null,
      purchasedAt: new Date(o.placedAt),
      lastUpdatedAt: sentAt,
      currency: "USD",
      orderTotal: o.total,
      subtotal: o.subtotal,
      discountTotal: o.pickupDiscountTotal,
      shippingCharged: 0,
      taxTotal: 0,
      shipServiceLevel: o.fulfillment === "pickup" ? "Pickup" : "Ship",
      paymentMethod: o.paymentMethod === "card" ? "Card" : "Net 30",
      isBusiness: true,
      email: o.dealer.billingEmail,
      phone: o.dealer.phone,
      shippingAddress: ship,
      billingAddress: null,
      shipCity: ship?.city ?? null,
      shipState: ship?.provinceCode ?? null,
      shipPostalCode: ship?.zip ?? null,
      shipCountry: ship?.countryCode ?? null,
      raw: o,
    },
    items: o.items.map((i) => ({
      externalItemId: String(i.line),
      sku: i.sku,
      title: i.title,
      qtyOrdered: i.qty,
      qtyShipped: 0,
      itemPrice: i.lineTotal,
      promotionDiscount: i.pickupDiscount || null,
      raw: i,
    })),
    customer: {
      externalId: o.dealer.id,
      email: o.dealer.billingEmail,
      // The company; customers have no company field, so it goes in the name.
      firstName: o.dealer.name,
      lastName: null,
      phone: o.dealer.phone,
    },
  };
}

// Names shared by workflows, the worker and clients. Keep this file free of
// Node imports: workflow code imports it and runs in Temporal's sandbox.

export const WORKFLOWS = {
  mailbox: "mailboxWorkflow",
  processEmail: "processEmailWorkflow",
  renewWatch: "renewWatchWorkflow",
  amazonSync: "amazonSyncWorkflow",
  shopifyOrder: "shopifyOrderWorkflow",
  shopifyPull: "shopifyPullWorkflow",
  stockAlerts: "stockAlertsWorkflow",
  labelReport: "labelReportWorkflow",
  shipstationEvent: "shipstationEventWorkflow",
  shipstationPull: "shipstationPullWorkflow",
  shipstationPush: "shipstationPushWorkflow",
} as const;

export const SIGNALS = { gmailNotification: "gmailNotification" } as const;
export const QUERIES = { status: "status" } as const;

export const RENEW_SCHEDULE_ID = "renew-gmail-watch";
export const AMAZON_SCHEDULE_ID = "amazon-order-sync";
/** Low-stock check every 15 minutes. */
export const STOCK_ALERT_SCHEDULE_ID = "stock-alerts";
/** Orders without a label and labels not scanned by the carrier: 4am Eastern, Monday–Friday. */
export const LABEL_REPORT_SCHEDULE_ID = "label-report";
/** "Sync now" from the Orders page; one at a time. */
export const AMAZON_SYNC_NOW_ID = "amazon-sync-now";

/** "Pull orders" from the Orders page; one at a time. */
export const SHOPIFY_PULL_ID = "shopify-pull-now";

/** "Re-check shipments" from the Orders page; one at a time. */
export const SHIPSTATION_PULL_ID = "shipstation-pull-now";

/** Sends orders to the Lacey Factory store in ShipStation (SHIPSTATION_PUSH shadow/live). */
export const SHIPSTATION_PUSH_SCHEDULE_ID = "shipstation-push";
/** "Send to ShipStation" on one order's page; one at a time per order. */
export const shipstationPushOrderId = (orderId: string) => `shipstation-push-${orderId}`;

/** One run per ShipStation delivery (hash of its body), so a re-sent webhook is dropped. */
export const shipstationEventWorkflowId = (bodyHash: string) => `shipstation-event-${bodyHash.slice(0, 24)}`;

/** One run per webhook delivery; Shopify's retries of the same delivery reuse the id. */
export const shopifyOrderWorkflowId = (orderGid: string, webhookId: string) =>
  `shopify-order-${orderGid.split("/").pop()}-${webhookId}`;

export const mailboxWorkflowId = (email: string) => `mailbox-${email.toLowerCase()}`;
export const processEmailWorkflowId = (email: string, messageId: string) => `email-${email.toLowerCase()}-${messageId}`;

export interface GmailNotification {
  emailAddress: string;
  historyId: string;
}

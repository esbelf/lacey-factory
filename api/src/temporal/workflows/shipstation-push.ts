import { proxyActivities } from "@temporalio/workflow";

import type { Activities } from "../activities";

const acts = proxyActivities<Activities>({
  startToCloseTimeout: "10m",
  heartbeatTimeout: "2m",
  retry: { initialInterval: "10s", backoffCoefficient: 2, maximumInterval: "5m", maximumAttempts: 5 },
});

/**
 * Send orders to the Lacey Factory store in ShipStation, one box per product.
 * The shipstation-push schedule runs it for every order that needs it; an
 * order page's "Send to ShipStation" runs it for that order.
 */
export async function shipstationPushWorkflow(input: { orderIds?: string[] } = {}) {
  return acts.shipstationPush(input.orderIds);
}

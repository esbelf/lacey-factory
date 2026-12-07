import { proxyActivities } from "@temporalio/workflow";

import type { Activities } from "../activities";

const acts = proxyActivities<Activities>({
  startToCloseTimeout: "5m",
  retry: { initialInterval: "30s", maximumAttempts: 5 },
});

/**
 * The weekday-morning Slack report (label-report Schedule, 4am Eastern): re-check
 * tracking on labels the carrier hasn't scanned, then post the counts.
 */
export async function labelReportWorkflow() {
  await acts.refreshUnscannedTracking();
  return acts.sendLabelReport();
}

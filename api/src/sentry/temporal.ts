// Worker interceptor: reports activities that finally fail and sends cron
// check-ins for the Temporal schedules. Workflow code stays untouched (it runs
// in Temporal's sandbox).
import * as Sentry from "@sentry/node";
import { type Context, type Info } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import type { ActivityExecuteInput, ActivityInboundCallsInterceptor, Next } from "@temporalio/worker";

import { amazonConfig } from "../config";
import { AMAZON_SCHEDULE_ID, RENEW_SCHEDULE_ID, STOCK_ALERT_SCHEDULE_ID, WORKFLOWS } from "../temporal/names";
import { sentryEnvironment } from "./options";

type Interval = { value: number; unit: "minute" | "hour" | "day" };
type Cron = {
  scheduleId: string;
  every: () => Interval;
  maxRuntime: number;
  /** Activity that starts the run; left out when one activity is the whole run. */
  start?: string;
  /** Activity whose success completes the run. */
  finish: string;
  /** Activity the workflow runs to record that it failed. */
  failed?: string;
};

export function parseEvery(every: string): Interval {
  const [, n, unit] = /^(\d+)\s*([mhd])/.exec(every) ?? [];
  if (!n) return { value: 15, unit: "minute" };
  return { value: Number(n), unit: unit === "d" ? "day" : unit === "h" ? "hour" : "minute" };
}

export const CRONS: Record<string, Cron> = {
  [WORKFLOWS.amazonSync]: {
    scheduleId: AMAZON_SCHEDULE_ID,
    every: () => parseEvery(amazonConfig().syncEvery),
    maxRuntime: 60,
    start: "amazonSyncBegin",
    finish: "amazonSyncEnd",
    failed: "amazonSyncFailed",
  },
  [WORKFLOWS.stockAlerts]: {
    scheduleId: STOCK_ALERT_SCHEDULE_ID,
    every: () => ({ value: 15, unit: "minute" }),
    maxRuntime: 10,
    start: "checkStockLevels",
    finish: "checkStockLevels",
  },
  // renewWatch runs once per mailbox and its failures don't fail the workflow,
  // so the run counts as done once the mailboxes are listed; a failed renewal
  // then checks in as an error (see below).
  [WORKFLOWS.renewWatch]: {
    scheduleId: RENEW_SCHEDULE_ID,
    every: () => ({ value: 1, unit: "day" }),
    maxRuntime: 10,
    finish: "listConnectedAccounts",
  },
};

/** The schedule's monitor, or undefined for runs a person started ("Sync now"). */
export function cronFor(info: Info): Cron | undefined {
  const cron = CRONS[info.workflowType ?? ""];
  return cron && info.workflowExecution?.workflowId.startsWith(`${cron.scheduleId}-workflow`) ? cron : undefined;
}

/** True when Temporal won't try this activity again. Retried failures (rate limits…) aren't worth an alert. */
export function isFinalFailure(err: unknown, info: Pick<Info, "attempt" | "retryPolicy">): boolean {
  if (err instanceof ApplicationFailure && err.nonRetryable) return true;
  const max = info.retryPolicy?.maximumAttempts;
  return max != null && max > 0 && info.attempt >= max;
}

/** Local runs don't check in: a monitor would alert whenever the laptop is asleep. */
const cronsOn = () => ["staging", "production"].includes(sentryEnvironment());

export class SentryActivityInterceptor implements ActivityInboundCallsInterceptor {
  constructor(private ctx: Context) {}

  async execute(input: ActivityExecuteInput, next: Next<ActivityInboundCallsInterceptor, "execute">): Promise<unknown> {
    const { info } = this.ctx;
    const cron = cronsOn() ? cronFor(info) : undefined;
    const name = info.activityType;

    return Sentry.withIsolationScope(async (scope) => {
      scope.setTags({ activity: name, workflow: info.workflowType });
      scope.setTransactionName(name);
      if (cron?.start === name && info.attempt === 1) this.checkIn(cron, "in_progress");
      try {
        const result = await Sentry.startSpan({ name, op: "queue.process", forceTransaction: true }, () => next(input));
        if (cron?.failed === name) this.checkIn(cron, "error");
        else if (cron?.finish === name) this.checkIn(cron, "ok");
        return result;
      } catch (err) {
        if (!(err instanceof CancelledFailure) && isFinalFailure(err, info)) {
          scope.setContext("temporal", {
            workflowId: info.workflowType === WORKFLOWS.mailbox || info.workflowType === WORKFLOWS.processEmail
              ? "[contains an email address]"
              : info.workflowExecution?.workflowId,
            runId: info.workflowExecution?.runId,
            attempt: info.attempt,
          });
          Sentry.captureException(err);
          // With a failed activity, the workflow reports the failure through it.
          if (cron && !cron.failed) this.checkIn(cron, "error");
        }
        throw err;
      }
    });
  }

  private checkIn(cron: Cron, status: "in_progress" | "ok" | "error") {
    const { value, unit } = cron.every();
    const checkInId = this.ctx.info.workflowExecution?.runId.replaceAll("-", "");
    const monitor = {
      schedule: { type: "interval" as const, value, unit },
      checkinMargin: unit === "day" ? 60 : 10,
      maxRuntime: cron.maxRuntime,
      // Two bad runs in a row before an issue, so one blip doesn't alert.
      failureIssueThreshold: unit === "day" ? 1 : 2,
      recoveryThreshold: 1,
    };
    if (status === "in_progress") {
      // captureCheckIn makes up its own id here; a worker restart mid-run then shows as a timeout.
      started.set(checkInId ?? "", Sentry.captureCheckIn({ monitorSlug: cron.scheduleId, status }, monitor));
      return;
    }
    const id = started.get(checkInId ?? "");
    started.delete(checkInId ?? "");
    Sentry.captureCheckIn(
      id ? { monitorSlug: cron.scheduleId, status, checkInId: id } : { monitorSlug: cron.scheduleId, status },
      monitor,
    );
  }
}

const started = new Map<string, string>();

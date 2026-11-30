// What we send to Sentry: scrubbing, final failures only, and which runs check in.
import type { ErrorEvent } from "@sentry/node";
import { ApplicationFailure } from "@temporalio/common";
import { describe, expect, it } from "vitest";

import { scrubParams, sentryOptions, stripQuery } from "../src/sentry/options";
import { cronFor, isFinalFailure, parseEvery } from "../src/sentry/temporal";

const DB_ERROR = 'Failed query: select * from "customers" where email = $1\nparams: jane@example.com,12 Main St';
const run = (workflowType: string, workflowId: string) =>
  ({ workflowType, workflowExecution: { workflowId, runId: "r" } }) as Parameters<typeof cronFor>[0];

describe("scrubbing", () => {
  it("removes bound parameters but keeps the stack", () => {
    expect(scrubParams(DB_ERROR)).not.toMatch(/jane|Main St/);
    expect(scrubParams(`${DB_ERROR}\n    at query (db.ts:1:1)`)).toMatch(/\[Filtered\]\n {4}at query/);
    expect(scrubParams("Something else")).toBe("Something else");
  });
  it("applies to events and drops console.log breadcrumbs", () => {
    const o = sentryOptions("api");
    const event = { type: undefined, exception: { values: [{ value: DB_ERROR }] } } as ErrorEvent;
    expect(JSON.stringify(o.beforeSend!(event, {}))).not.toMatch(/jane/);
    expect(o.beforeBreadcrumb!({ category: "console", level: "log", message: "{}" })).toBeNull();
    expect(o.dataCollection).toMatchObject({ httpBodies: [], userInfo: false, genAI: { inputs: false, outputs: false } });
  });
  it("strips query strings", () => expect(stripQuery("/api/customers?q=jane")).toBe("/api/customers"));
  it("is off without a DSN", () => expect(sentryOptions("api").enabled).toBe(Boolean(process.env.SENTRY_DSN)));
});

describe("worker", () => {
  it("reports only failures Temporal won't retry", () => {
    const info = (attempt: number) => ({ attempt, retryPolicy: { maximumAttempts: 5 } });
    expect(isFinalFailure(new Error("429"), info(1))).toBe(false);
    expect(isFinalFailure(new Error("429"), info(5))).toBe(true);
    expect(isFinalFailure(ApplicationFailure.nonRetryable("bad key"), info(1))).toBe(true);
  });
  it("checks in for scheduled runs, not Sync now", () => {
    expect(cronFor(run("amazonSyncWorkflow", "amazon-order-sync-workflow-2026-11-30T14:00:00Z"))?.scheduleId).toBe("amazon-order-sync");
    expect(cronFor(run("amazonSyncWorkflow", "amazon-sync-now"))).toBeUndefined();
    expect(cronFor(run("mailboxWorkflow", "mailbox-a"))).toBeUndefined();
  });
  it("reads schedule intervals", () => {
    expect(parseEvery("15m")).toEqual({ value: 15, unit: "minute" });
    expect(parseEvery("2h")).toEqual({ value: 2, unit: "hour" });
  });
});

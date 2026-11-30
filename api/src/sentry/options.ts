// Sentry settings shared by the API (Lambda and local server) and the worker.
// Off unless SENTRY_DSN is set, so tests and scripts send nothing.
//
// Orders carry customer names and addresses and documents are supplier invoices,
// so the SDK's automatic data collection is turned down to what debugging needs.
import type { NodeOptions } from "@sentry/node";
import * as Sentry from "@sentry/node";

/** Drizzle puts the bound values in its error message ("Failed query: … params: …"). */
export const scrubParams = (text: string) => text.replace(/(\n?params"?:)[\s\S]*?(?=\n\s+at |$)/g, "$1 [Filtered]");

/** Query strings can hold OAuth codes, customer searches and signed URLs. */
export const stripQuery = (url: string) => url.replace(/[?#].*$/, "");

export const sentryEnvironment = () => process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV || "development";

/** Every trace outside staging/production, 10% there. */
export const tracesSampleRate = (environment: string) =>
  environment === "staging" || environment === "production" ? 0.1 : 1;

export function sentryOptions(service: "api" | "worker"): NodeOptions {
  const environment = sentryEnvironment();
  return {
    dsn: process.env.SENTRY_DSN || undefined,
    enabled: Boolean(process.env.SENTRY_DSN),
    environment,
    release: process.env.SENTRY_RELEASE || undefined,
    tracesSampleRate: tracesSampleRate(environment),
    initialScope: { tags: { service } },
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      stackFrameVariables: false,
    },
    integrations: [
      // app.onError and the worker interceptor report errors, so expected UserErrors stay out of Sentry.
      Sentry.honoIntegration({ shouldHandleError: () => false }),
      // console.log is left out: the worker logs whole ShipStation deliveries there.
      Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
    ],
    beforeSend(event) {
      for (const ex of event.exception?.values ?? []) if (ex.value) ex.value = scrubParams(ex.value);
      if (event.message) event.message = scrubParams(event.message);
      if (event.request?.url) event.request.url = stripQuery(event.request.url);
      return event;
    },
    beforeSendLog(log) {
      log.message = scrubParams(String(log.message)) as typeof log.message;
      for (const [key, value] of Object.entries(log.attributes ?? {})) {
        // The raw console arguments, e.g. an error with its bound parameters.
        if (key.startsWith("message.parameter")) delete log.attributes![key];
        else if (typeof value === "string") log.attributes![key] = scrubParams(value);
      }
      return log;
    },
    beforeBreadcrumb(crumb) {
      if (crumb.category === "console" && crumb.level !== "warning" && crumb.level !== "error") return null;
      if (crumb.message) crumb.message = scrubParams(crumb.message);
      // The original console arguments, e.g. an error with its bound parameters.
      if (crumb.category === "console") delete crumb.data;
      if (typeof crumb.data?.url === "string") crumb.data.url = stripQuery(crumb.data.url);
      return crumb;
    },
  };
}

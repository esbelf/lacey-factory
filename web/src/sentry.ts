// Sentry for the web app. First import of main.tsx; off unless VITE_SENTRY_DSN is set.
// Pages show customer names and addresses, so replays mask everything and URLs
// lose their query strings (customer searches, Auth0's login code).
import * as Sentry from "@sentry/react";
import { useEffect } from "react";
import { createRoutesFromChildren, matchRoutes, useLocation, useNavigationType } from "react-router";

const { VITE_SENTRY_DSN: dsn, VITE_SENTRY_ENVIRONMENT, VITE_SENTRY_RELEASE } = import.meta.env;
const environment: string = VITE_SENTRY_ENVIRONMENT || "development";

const stripQuery = (url: string) => url.replace(/[?#].*$/, "");

function stripFields(data: Record<string, unknown> | undefined) {
  for (const key of ["url", "from", "to", "http.url", "url.full"]) {
    if (typeof data?.[key] === "string") data[key] = stripQuery(data[key]);
  }
  for (const key of ["http.query", "url.query", "http.fragment"]) delete data?.[key];
}

Sentry.init({
  dsn: dsn || undefined,
  enabled: Boolean(dsn),
  environment,
  release: VITE_SENTRY_RELEASE || undefined,
  dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
  integrations: [
    Sentry.reactRouterBrowserTracingIntegration({
      useEffect,
      useLocation,
      useNavigationType,
      createRoutesFromChildren,
      matchRoutes,
    }),
    Sentry.replayIntegration({ maskAllText: true, maskAllInputs: true, blockAllMedia: true,
      beforeAddRecordingEvent(event) {
        const { payload } = event.data as { payload?: { description?: unknown; data?: Record<string, unknown> } };
        if (typeof payload?.description === "string") payload.description = stripQuery(payload.description);
        stripFields(payload?.data);
        return event;
      },
    }),
    Sentry.consoleLoggingIntegration({ levels: ["warn", "error"] }),
  ],
  // Every trace locally, 10% when deployed.
  tracesSampleRate: environment === "development" ? 1 : 0.1,
  // Only our own API gets trace headers (not Auth0).
  tracePropagationTargets: [/^\/(?!\/)/, window.location.origin],
  // A replay is kept only when the session hits an error.
  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 1,
  beforeSend(event) {
    if (event.request?.url) event.request.url = stripQuery(event.request.url);
    delete event.request?.query_string;
    delete event.request?.headers?.Referer;
    return event;
  },
  beforeSendLog(log) {
    for (const key of Object.keys(log.attributes ?? {})) if (key.startsWith("message.parameter")) delete log.attributes![key];
    return log;
  },
  beforeBreadcrumb(crumb) {
    if (crumb.category === "console") delete crumb.data;
    stripFields(crumb.data);
    return crumb;
  },
});

// Replays skip beforeSend; this covers the page URLs listed on the replay itself.
Sentry.addEventProcessor((event) => {
  if (event.type === "replay_event") {
    const replay = event as { urls?: string[] };
    replay.urls = replay.urls?.map(stripQuery);
    if (event.request?.url) event.request.url = stripQuery(event.request.url);
  }
  return event;
});

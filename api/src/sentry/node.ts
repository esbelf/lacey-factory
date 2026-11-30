// Preloaded with --import (see api/package.json and Dockerfile.worker) so Sentry
// is in place before the app's own imports. SENTRY_SERVICE is "api" or "worker".
import * as Sentry from "@sentry/node";
import { config } from "dotenv";

config({ path: new URL("../../../.env", import.meta.url), quiet: true });

const { sentryOptions } = await import("./options");
Sentry.init(sentryOptions(process.env.SENTRY_SERVICE === "worker" ? "worker" : "api"));

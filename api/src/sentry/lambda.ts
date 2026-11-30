// First import of lambda.ts. The esbuild plugin (build.mjs) instruments the bundle.
import * as Sentry from "@sentry/aws-serverless";

import { sentryOptions } from "./options";

Sentry.init(sentryOptions("api"));

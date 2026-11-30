import { sentryVitePlugin } from "@sentry/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// Source maps are built only to upload to Sentry (CI has the token), then deleted.
const { SENTRY_AUTH_TOKEN: authToken, VITE_SENTRY_RELEASE: release } = process.env;

export default defineConfig({
  build: { sourcemap: authToken ? "hidden" : false },
  plugins: [
    react(),
    tailwindcss(),
    // Last, after the other plugins.
    sentryVitePlugin({
      org: "lacey-inc",
      project: "lacey-factory-frontend",
      authToken,
      telemetry: false,
      disable: !authToken,
      release: { name: release, inject: false },
      sourcemaps: { filesToDeleteAfterUpload: ["dist/**/*.map"] },
    }),
  ],
  // One .env at the repo root serves docker compose, the API and the web app.
  envDir: "..",
  server: {
    host: true,
    port: 5173,
    // Same-origin /api in dev, like CloudFront in production.
    proxy: { "/api": process.env.API_PROXY_TARGET ?? "http://localhost:8787" },
  },
});

// Bundles the Lambda handler into dist/lambda.mjs (zip that file to deploy).
import { sentryEsbuildPlugin } from "@sentry/aws-serverless/esbuild";
import { build } from "esbuild";

const { SENTRY_AUTH_TOKEN: authToken, SENTRY_RELEASE: release = "" } = process.env;

await build({
  entryPoints: ["src/lambda.ts"],
  outfile: "dist/lambda.mjs",
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  minify: true,
  sourcemap: true,
  external: ["pg-native"],
  define: { "process.env.SENTRY_RELEASE": JSON.stringify(release) },
  // Some dependencies still use require(); give ESM output a working one.
  banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  plugins: [
    // Instruments bundled dependencies (Hono, pg…). Uploads source maps only with a token (CI).
    sentryEsbuildPlugin({
      org: "lacey-inc",
      project: "lacey-factory-server",
      authToken,
      telemetry: false,
      release: { name: release || undefined, create: Boolean(authToken && release), inject: false },
      sourcemaps: { disable: !authToken },
    }),
  ],
});
console.log("Built dist/lambda.mjs");

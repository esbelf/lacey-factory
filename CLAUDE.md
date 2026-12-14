# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

LakeMat Factory (factory.lakemat.com) is an internal app that tracks production: **roll received → cut → sewn (in-house or at Summit, an outside sewer) → inventory**. It replaces Katana MRP for inventory. See `README.md` for the product flow, roles table, and production setup.

Stack: React + Vite SPA (S3 + CloudFront) → Hono API (AWS Lambda behind the same CloudFront at `/api/*`) → Postgres via Drizzle (Neon in prod, Docker locally, PGlite in tests). Auth0 handles login. A Temporal worker (ECS Fargate + Temporal Cloud in prod) turns supplier invoice emails into registered rolls.

## Commands

```bash
docker compose up --build            # everything locally: db, temporal (UI :8233), localstack S3 :4566 (LOCALSTACK_PORT), api :8787, worker, web :5173 (needs LOCALSTACK_AUTH_TOKEN)
docker compose exec api npm run simulate -- hanes   # fake supplier email (GMAIL_MODE=fake)
docker compose exec api npm run simulate:amazon -- us   # fake Amazon order + sync (AMAZON_MODE=fake); ca, pending, cancel, unknown-sku…
docker compose exec api npm run simulate:shopify -- mi  # fake Shopify order + signed webhook (SHOPIFY_MODE=fake); repeat, guest, on, bc, pending, pay, refund…
docker compose exec api npm run simulate:shipstation -- latest  # fake label for the newest order + webhook (SHIPSTATION_MODE=fake); split, shipped, void, track IT, unknown
npm run read-document -w api -- <file.pdf> "Supplier"   # what Claude reads from a document (one API call, needs ANTHROPIC_API_KEY)

npm test                             # API tests (vitest, real Postgres via in-process PGlite)
npm test -w api -- tests/flow.test.ts        # one file
npm test -w api -- -t "registers a roll"     # one test by name
                                     # tests/workflow.test.ts starts a local Temporal test server (downloads the CLI once)
npm run typecheck                    # all workspaces
npm run lint                         # eslint, whole repo
npm run build                        # api/dist/lambda.mjs + web/dist

npm run db:generate -w api           # after editing api/src/db/schema.ts; commit api/drizzle/*
npm run db:migrate -w api            # needs DATABASE_URL (compose runs this on api start)
# Deploys run in GitHub Actions: push to main → staging; Actions → Deploy → production.
scripts/deploy.sh staging|production # what CI runs: build, migrate, Lambda, worker image → ECS, S3 + invalidate
```

`PUBSUB_MODE=pull` (live Gmail locally) reads the Pub/Sub service-account key from `~/.config/lacey-factory/pubsub-sa.json`, mounted into the api container at `/run/google` (override with `GOOGLE_CREDENTIALS_DIR`/`GOOGLE_CREDENTIALS_FILE`; lakemat.com blocks key creation, so point them at `~/.config/gcloud/application_default_credentials.json` from `gcloud auth application-default login`).

Dev containers keep `node_modules` in anonymous volumes; `scripts/dev-entrypoint.sh` reinstalls on start when `package-lock.json` changed, so no `-V` is needed after adding packages.

There is one `.env` at the repo root (copy `.env.example`). Docker compose, the API scripts, and Vite (`envDir: ".."`) all read it.

## Layout

npm workspaces:
- **`api/`**: Hono app. `src/app.ts` defines every route. `src/server.ts` is the Node entry (compose), and `src/lambda.ts` is the Lambda entry, bundled by `build.mjs` with esbuild. `src/deps.ts` wires real dependencies for both. `src/worker.ts` is the Temporal worker entry (same package, separate process; `Dockerfile.worker` in prod).
- **`web/`**: Vite + React 19, react-router, and TanStack Query.
- **`shared/`**: imported as TS source (`@lacey-factory/shared/feet`, `@lacey-factory/shared/permissions`) by both api and web.

## Architecture

**API request path.** In `api/src/app.ts`, the auth middleware runs `authenticate()` from `src/auth.ts`, then `ensureUser()` from `src/domain/users.ts`, then sets `c.var.user` and `c.var.db`. The `need("<permission>")` middleware guards each write route. The handler parses the JSON body with `input(c, zodSchema)` and calls `src/domain/services.ts` for writes or `src/domain/queries.ts` for reads. Throw `UserError` (`src/domain/errors.ts`) for messages the user should see; `onError` maps it to a 400 `{ error }`. Write routes return `{ ok: "<message>" }` plus an `id` when something was created.

- `createApp(deps)` takes its dependencies (`getDb`, `authenticate`, `notifyMailbox`, `verifyPushToken`, `documentUrl`) as arguments. Tests pass PGlite and fakes, then call `app.request()`.
- Public routes (no app login) are listed in `PUBLIC_PATHS` in `app.ts`: health, the Google OAuth callback (authenticated by a one-time `oauth_states` row), the Pub/Sub push webhook (Google OIDC token) and the Shopify webhook (HMAC of the raw body with `SHOPIFY_CLIENT_SECRET`).
- **Services** take `(db, actor email, input)` and run in one transaction with `.for("update")` row locks, so concurrent floor users can't double-cut or double-sew.
- **Inventory is derived**, not stored: the count of non-voided `in_stock` pieces plus the sum of `inventory_adjustments`.
- Money uses `numeric(14,4)` and `shared/src/money.ts` (`sumMoney`/`mulMoney`, ten-thousandths of a dollar), the same way feet use `feet.ts`.
- Undo is a soft void (`voidedAt`/`voidedBy`), so queries must filter `voidedAt IS NULL`.
- `pieces` has one row per physical piece. Status flows `cut` → `at_summit` → `in_stock`, and pieces are picked **FIFO** by `cutOn`.
- Sewing is decided per cut size (`cut_sizes.requires_sewing`), not per material: N06 LakeMat sizes are sewn, N06 SandMat sizes aren't. Unsewn sizes are cut straight to `in_stock` with `sewn_by = not_sewn`. `materials.requires_sewing` is only the default for a material's new sizes.
- Feet arithmetic must use `sumFeet`/`subtractFeet` from `shared/src/feet.ts`, which work in hundredths. Default dates use `todayInMichigan()`.
- `src/db/index.ts` uses node-postgres for both the compose DB and Neon. All code is typed against the generic `DB`/`Tx` in `src/db/types.ts`, so PGlite works in tests.
- The catalog seed (`src/db/catalog.ts` with `src/domain/catalog.ts`) is idempotent and never overwrites cut lengths.

**Auth and roles.**
- The SPA logs in with `@auth0/auth0-react` (refresh tokens, localStorage cache) and sends the access token as a Bearer header.
- The API verifies it with `jose` against Auth0's JWKS. Email, email_verified, and name come from custom claims under `https://factory.lakemat.com/`, which the Auth0 post-login action adds (`../terraform-lacey-factory/auth0/post-login-action.js`).
- The sign-in rule lives in two places that must agree: `api/src/lib/access.ts` (verified `@lakemat.com` email or one in `ALLOWED_EMAILS`) and the Auth0 action. Terraform passes one `allowed_emails` value to both.
- Roles are `admin | regular | factory` in the `users` table. New users are auto-created as `factory` on their first request. `ADMIN_EMAIL` (eric@lakemat.com) is always admin, only `factory`/`regular` can be assigned, and the admin's own role can't be changed.
- The permission table is in `shared/src/permissions.ts`. The API enforces it with `need()`. The web app calls `useCan()` only to hide UI. When you add a write route, choose its permission there.

**Supplier emails → rolls** (`api/src/email/`, `api/src/temporal/`, `api/src/domain/invoices.ts`).
- The admin connects eric@lakemat.com via Google OAuth (`gmail.readonly`); the refresh token is stored AES-GCM encrypted (`EMAIL_TOKEN_KEY`). `GMAIL_MODE=fake` replaces Gmail with JSON emails in `api/tmp/fake-inbox` (written by `scripts/simulate.ts`) and makes Connect instant.
- Gmail watch → Pub/Sub → `handleNotification` → `notifyMailbox` (signal-with-start). Workflows (ported from `../../lacey-invoices-claude`): `mailboxWorkflow` holds the Gmail history cursor and starts one `processEmailWorkflow` per message (id `email-<account>-<messageId>`, REJECT_DUPLICATE); `renewWatchWorkflow` runs on the daily `renew-gmail-watch` schedule created by the worker.
- `processEmailWorkflow`: match supplier by sender (`suppliers.email_patterns`) → `archiveDocument` (S3, content-addressed key, `supplier_documents` row unique on message+sha) → `extractDocument` (Claude reads PDF/image into `DocumentExtraction`, `src/temporal/extract.ts`) → `handleDocument` dispatches on `suppliers.kind` via `src/temporal/handlers/index.ts`. Add a supplier type there (plus the enum value) without touching the workflow.
- The rolls handler: `planRolls` (pure) maps lines to `supplier_products` by code, then description; any unknown/ambiguous/size-mismatched line or unclear count → `needs_review`. `registerRolls` is one transaction, idempotent, marks a repeated invoice number `duplicate`, and links rolls via `rolls.source_document_id`. Humans register needs-review documents from the Inbox through the same function.
- The steel handler (`src/domain/steel.ts`): `planSteel` (pure) maps product lines to `supplier_steel_products`, requires per-piece UOM, qty × rate ≈ amount (a cent per pole) and lines adding up to `invoice_total`; freight lines become `supplier_documents.shipping_cost`. `receiveSteel` writes one `steel_lots` row per line with freight spread by dollar value (`allocateFreight`) into `landed_unit_cost`. Shares the duplicate/idempotency logic with rolls via `lockDocument`/`markRegistered` in `invoices.ts`.
- Box suppliers (`suppliers.kind = boxes`, the box manufacturer) use the same steel handler and tables: their `supplier_steel_products` codes may only map to `kind = box` items (steel suppliers only to poles), and `receiveSteel` refuses lines of the other kind.
- Workflow code (`src/temporal/workflows/`) runs in Temporal's sandbox: import only `names.ts`, types and `@temporalio/workflow` there. All I/O goes in `activities.ts`, built by `createActivities({ db, mail, reader, store })` so tests inject fakes.

**Steel, boxes and sales** (`api/src/domain/steel.ts`, `api/src/domain/sales.ts`).
- `steel_items` holds every part stocked by the piece at FIFO cost, by `kind`: `steel` poles, shipping `box`es (with `length_in`/`width_in`/`height_in`) and `part`s (stakes, zip ties, clips; never invoiced, added by hand through `adjustSteel`, sold through `product_steel` like poles). Both share `steel_lots`, `steel_usage`, `adjustSteel` and `product_steel`; a product's box is its one `product_steel` row whose item is a box (`setProductBox` replaces it, `setProductSteel` refuses boxes). `refreshSaleCost` splits usage into `sales.steel_cost`, `sales.box_cost` and `sales.parts_cost`. A product with only a box or parts counts as having no recipe, so it can't be sold until its fabric/steel is set.
- Fabric and sewing COGS (`src/domain/cogs.ts`): `rolls.cost` is the whole roll with its freight share (from the invoice line via `rollCosts`, or set on the roll page). A sold piece costs `cut_length_ft × cost ÷ roll length_ft` (unused width counts as that piece's scrap); pieces go out oldest first, so it's FIFO. Pieces a sale was short of are estimated from the newest priced roll of that material until `settleFabricShortages` (called wherever pieces reach `in_stock`: unsewn cuts, sewing, Summit receipts, `updateCutSize`, `voidSale`) gives the oldest new pieces to the oldest short sales and re-costs their fabric and sewing. `refreshFabricCost` sets `sales.fabric_cost`/`fabric_cost_missing`; `setRollCost` re-costs sales from that roll and any still missing a price. Sewing uses the product's `sew_cost_in_house`/`sew_cost_summit` (per product) weighted by how the sale's pieces were sewn, stored in `sales.sewing_cost`/`sewing_cost_missing` (`refreshSewingCost`; pieces it was short of count as in-house until filled). COGS = steel + box + parts + fabric + sewing.
- The catalog (`CATALOG_BOXES`, `CATALOG_SHIPPING`, `CATALOG_PRODUCTS_WITHOUT_RECIPE` in `src/db/catalog.ts`) adds the 12 boxes and the 3 parts (`CATALOG_PARTS`) and gives each product its own SKU (`products.sku`, not the Amazon SKU), box and packed weight (`ship_weight_lb`), only where still empty.
- Steel on hand = sum of `steel_lots.qty_remaining` minus unfilled shortage rows. Lots are FIFO cost layers (invoice lines, opening balances, count corrections); `steel_usage` records every pole taken, by lot.
- `recordSale` is the single entry point for every sales channel (only `manual` exists today; integrations pass `source` + `externalRef`, which is unique, so a re-sent order returns the first sale). It takes `product_steel` poles oldest lot first and `product_components` pieces oldest `cutOn` first (status `sold`, `pieces.sale_id`), falling back to a negative `sale` adjustment when pieces run out. It never refuses for lack of stock: missing steel becomes a usage row with no lot (sale `short`), filled in by `settleShortages` when the next lot arrives, which also corrects the sale's `steel_cost`.
- Item history (`src/domain/stock-history.ts`, `/inventory/steel/:id` and `/inventory/fabric/:id` in the web app): a UNION ALL ledger per item with a running `balance` window over the whole history, paged 25 at a time newest first. Steel: lots in, usage out (one line per sale). Fabric: pieces in by sew batch / Summit receipt / unsewn cut session, out per sale (sold pieces + its shortage adjustment), plus other adjustments. A new way stock moves must be added there too, or the balance stops matching on hand.
- `voidSale` returns poles to their lots, pieces to `in_stock`, and deletes its adjustments. Undoing a cut, sewing batch or Summit receipt is refused while any of its pieces are `sold`.

**Low-stock alerts** (`api/src/domain/stock-alerts.ts`, `src/slack.ts`).
- Poles, boxes and parts have an optional `steel_items.reorder_level`. The `stock-alerts` schedule (every 15 min, created by the worker) runs `checkStockLevels`: the first time on hand is at or below the level it posts to Slack and sets `low_alerted_at`; each Monday from 8am Michigan it posts one reminder listing every still-low item (`low_reminded_on` keeps it to once a week); once back above the level it posts "back in stock" and clears both. State is saved only after Slack accepts the message.
- Slack is an Incoming Webhook in `SLACK_WEBHOOK_URL` (worker only, in the app secret, posts to #lacey-website); unset, messages are just logged.

**Label report** (`api/src/domain/order-report.ts`, `temporal/workflows/label-report.ts`).
- The `label-report` schedule (4am `America/New_York`, Monday–Friday; created only when `LABEL_REPORT=on`, which only production sets, and deleted otherwise) re-checks tracking (`GET /v2/labels/{id}/track`) for labels the carrier hasn't scanned, then posts one Slack message.
- Part 1: paid Amazon (not FBA) and Shopify orders from the last 30 days with no printed ShipStation label (non-voided, not `error`), as units per product (qty × `channel_skus.qty_per_unit`), unmapped SKUs listed separately, plus order counts per channel. The channel's own shipped/fulfilled status is ignored: only the ShipStation label counts.
- Part 2: orders with a completed label printed 24h–7d ago (`shipments.label_created_at`) whose `tracking_status` isn't accepted/in transit/exception/delivery attempt/delivered: a label printed but the package never handed to the carrier.
- `shipments.tracking_status` comes from the `track`/`track_event_v2` webhooks (by tracking number), the label's own `tracking_status`, and the morning check. "unknown" never replaces a known status and nothing replaces "delivered".

**Amazon orders** (`api/src/amazon/`, `api/src/domain/orders.ts`, `temporal/workflows/amazon-sync.ts`).
- `amazonSyncWorkflow` runs on the `amazon-order-sync` schedule (every `AMAZON_SYNC_EVERY`, created/updated/removed by the worker per `AMAZON_MODE`) or from "Sync now" (workflow id `amazon-sync-now`). Steps: `amazonSyncBegin` (cursor − 5 min overlap, never later than now − 2 min, as SP-API requires) → `amazonSyncPage` per NextToken page (fetches items only for orders whose `LastUpdateDate` changed; `saveOrder` + `applyOrder`) → `amazonSyncEnd` (retries waiting lines, moves `channel_sync.cursor`). Failures land in `channel_sync.last_error` for the Orders page.
- `OrderSource` is `LiveOrderSource` (`sp-api.ts`: LWA refresh-token exchange + Orders v0, sandbox or live NA host; the sandbox only answers `CreatedAfter=TEST_CASE_200`) or `FakeOrderSource` (SP-API-shaped JSON files in `AMAZON_FAKE_DIR`, written by `scripts/simulate-amazon.ts` from `amazon/fake-orders.ts`). `SpApiError.retryable` (429/5xx) decides Temporal retries.
- `orders` / `order_items` are channel-neutral (`source`), keep the channel's JSON in `raw`, and an older copy never overwrites a newer one. `applyOrder` is idempotent: paid statuses (Unshipped/PartiallyShipped/Shipped/InvoiceUnconfirmed) → `recordSale` with `externalRef = amazon:<orderId>:<orderItemId>` and qty × `channel_skus.qty_per_unit`; Pending → `waiting`; Canceled/Unfulfillable → `voidSale`. Unknown SKU → `needs_mapping`, recipe-less product (`recordSale`'s UserError) → `needs_recipe`; `mapSku` and recipe changes call `retryProblems`. Channel sales can't be undone from Inventory.
- A recorded line whose `qty_ordered` no longer matches `qty_recorded` (an order edit) is re-recorded by `requantify`: void the sale, `releaseSaleRef` (the voided sale's `external_ref` gets `~void~<id>` so the ref can be used again), record it at the new quantity with the old sale's product and products per unit. It runs in one transaction: if the new sale can't be recorded, the old one stays and the line's `problem` says why, and a later applyOrder tries again. Only before the order ships (channel status, fulfillment status or a completed label); after that a change, even to 0, is a refund and stock stays. A SKU remap alone never changes a recorded sale.

**Shopify orders and customers** (`api/src/shopify/`, `api/src/domain/customers.ts`, `temporal/workflows/shopify-*.ts`).
- Webhooks are the main path. `POST /api/webhooks/shopify` verifies the HMAC and shop domain, records `channel_sync.last_event_at`, and calls `notifyShopifyOrder`, which starts `shopifyOrderWorkflow` with id `shopify-order-<orderId>-<webhookId>` (REJECT_DUPLICATE, so redeliveries are dropped). The workflow fetches the order's current state over GraphQL (`ShopifyAdmin.getOrder`, client-credentials token) and calls `ingestOrder`, so the webhook body itself is only used for the order id.
- `ingestOrder` saves an order we haven't seen only once it's paid (`wantedState("shopify", …)`: PAID, PARTIALLY_PAID, PARTIALLY_REFUNDED). A saved order is always updated, so REFUNDED, VOIDED or `cancelledAt` void its sales through `applyOrder`, same as Amazon.
- "Pull orders" (`shopifyPullWorkflow`, id `shopify-pull-now`, no schedule) pages `orders(query: "updated_at:>…")` from a date, or the last pull's cursor minus 5 minutes. The worker's `ensureShopifyWebhooks` subscribes `SHOPIFY_WEBHOOK_URL` to the order topics on start (live mode).
- Line quantities are Shopify's `currentQuantity` (after order edits and removals; 0 cancels the line), falling back to `quantity`. `item_price` stays the original line total, which is for `quantity`.
- `normalizeShopifyOrder` uses `shopMoney` (the store's currency) for the money columns: `subtotal`, `discount_total`, `shipping_charged` (paid by the customer; what we pay the carrier comes from ShipStation), `tax_total`, and `tax_lines` (one per tax, e.g. Michigan 6%, HST 13%). Addresses are jsonb (`shipping_address`, `billing_address`); `ship_city/state/country` stay filled for filtering.
- `saveOrder` links each order to a `customers` row through `matchCustomer` (in the same transaction): `customer_links` (channel customer id) first, then lowercased email, else a new customer. Emails are unique among customers. Order counts, first/last order and spend are derived from `orders`, not stored. Amazon orders have no customer.

**ShipStation shipments** (`api/src/shipstation/`, `api/src/domain/shipments.ts`, `temporal/workflows/shipstation-*.ts`).
- ShipStation API V2 (`API-Key` header, `SHIPSTATION_API_KEY`, worker only). `POST /api/webhooks/shipstation` checks the RSA-SHA256 signature (`x-shipengine-rsa-sha256-*` headers over `${timestamp}.${rawBody}`, keys from the JWKS at `SHIPSTATION_JWKS_URL`, 5-minute window; `src/shipstation/webhook.ts`), records `channel_sync.last_event_at`, and starts `shipstationEventWorkflow` (id = hash of the body, REJECT_DUPLICATE). The body only says what changed: `ingestEvent` reads `data.label_id` / `data.shipment_id` / `resource_url` (only on api.shipstation.com) and fetches the labels and their shipment. The first delivery of each event type is logged in full, since ShipStation doesn't document the v2 bodies.
- The worker's `ensureShipStationWebhooks` subscribes `SHIPSTATION_WEBHOOK_URL` to `label_created_v2`, `fulfillment_shipped_v2`, `track` and `track_event_v2` (live mode; the tracking bodies aren't documented, so `ingestTracking` reads `tracking_number`/`status_code`/`label_id` wherever they are). ShipStation allows **one URL per event per account**, so an event already pointing elsewhere is left alone and logged: only one environment receives them.
- One `shipments` row per label (unique `label_id`), linked by `matchKeys`/`findOrderFor`: Amazon by order number (`external_order_id`), Shopify by numeric id → our gid, else `shipment_number` ↔ `order_name` with or without `#`. No match, or more than one, leaves `order_id` null; `saveOrder` calls `linkWaitingShipments`, and re-checks call `rematchShipments`.
- An order's shipping cost and ship date are derived (`shippingForOrders`): the sum of `cost` (label + insurance) of `completed`, non-voided labels. `getOrder` also returns `cogs` (its sales' steel + box + parts + fabric + sewing); the order page shows margin = total − tax − COGS − labels (same currency only, before channel fees).
- Voids send no webhook, and missed deliveries aren't retried for long, so **Re-check shipments** (`shipstationPullWorkflow`, id `shipstation-pull-now`, no schedule) pages `GET /v2/labels` since a date or the last re-check, re-reads voided labels from the last 30 days and relinks waiting labels.
- `channel_sync.source` is text (`SyncSource`), so ShipStation has a health row without being a sales channel. `SHIPSTATION_MODE=fake` reads `{ label, shipment }` JSON from `SHIPSTATION_FAKE_DIR` (`npm run simulate:shipstation`) and, under `NODE_ENV=development`, accepts unsigned webhooks.

**ShipStation push: the Lacey Factory store** (`api/src/domain/packing.ts`, `api/src/shipstation/push.ts`, `temporal/workflows/shipstation-push.ts`).
- Goal: every order goes Factory → ShipStation already packed our way. **One ShipStation order per order, one package per product unit** (never two products in a box), each in its product's box (`product_steel` box row: `length_in/width_in/height_in`) at `products.ship_weight_lb`. All packing rules live in `planPackages` (pure); a line not yet `recorded`, or a product without box size or weight, is a `problem`; pickups, FBA and orders with nothing of ours are skipped.
- `SHIPSTATION_PUSH=off|shadow|live` (+ `SHIPSTATION_FACTORY_STORE_ID`, optional `SHIPSTATION_WAREHOUSE_ID`, `SHIPSTATION_PUSH_SINCE`). Not off → the worker's `shipstation-push` schedule (every 5 min) runs `pushOrders` over paid to-ship orders since the start date, plus any already pushed or flagged; "Send to ShipStation" on the order page runs it for one order (id `shipstation-push-<orderId>`). Staging and production share the ShipStation account, so only production pushes.
- `shipstation_pushes` (one row per order): `pushed | problem | canceled | error`; a row with `ss_shipment_id` that isn't canceled means ShipStation has a copy, whatever the last attempt's status, so retries update it and cancels reach it, the packages sent and `request_hash` (an unchanged order isn't re-sent; a changed one is updated). A canceled order, or one that no longer has anything for us to ship (e.g. switched to pickup), cancels its copy; a pushed order that can't be re-planned keeps its last copy and shows why. **shadow** (the trial, while the old Amazon/Shopify store connections still ship) tags the order "Factory trial" and cancels it once the order is shipped another way.
- The request goes to `POST /v2/shipments` with `create_sales_order`, `store_id`, `external_shipment_id = factory:<orders.id>`, `shipment_number` = the channel's order number, and per-package `label_messages` (product, "Box n of N", order number). **Not yet checked against the real account**: before turning shadow on, confirm the order shows up once in the store with all its packages, how to keep it on hold, and update/cancel. Labels bought on it link back through the `factory:` key (`matchKeys`).
- **Cross-border** (ship-to country ≠ `SHIP_FROM_COUNTRY`, US): `customs` (merchandise, return to sender) plus one customs line per package: product name, 1 unit, value = what one unit sold for after discounts in the order's currency (Shopify: line total ÷ the original `raw.quantity`, ÷ products per unit), packed weight, `products.hs_code` (set in Settings → Products; 6–10 digits) and US origin. A product without an HS code, or a line without a price, is a `problem`.
- Amazon orders only carry city/state/zip (no name or street) until the SP-API restricted-data (PII) role is approved, so they show "No full ship-to address" and aren't pushed.

**Local dev auth bypass.**
- `DEV_AUTH_EMAIL` (API, only when `NODE_ENV=development`) together with `VITE_DEV_AUTH=true` (web) skips Auth0.
- An `x-dev-email` header, set by the "dev as" box in the nav, switches the user so you can test roles.
- `lambda.ts` refuses to start if `DEV_AUTH_EMAIL` is set. On cold start it loads secrets from Secrets Manager (`APP_SECRETS_ARN`, `lambda-env.ts`), and it answers 403 to requests without CloudFront's `x-origin-verify` header (`ORIGIN_VERIFY_SECRET`).

**Web data flow.**
- `web/src/api.ts` builds a typed Hono RPC client from `AppType`. That's why `web/tsconfig.json` includes `node` types: it type-checks API sources.
- Reads use `useApi("<name>")` or `useRoll(id)`.
- Writes go through `ActionForm`/`useSubmit` (`web/src/components/action-form.tsx`). It posts `Object.fromEntries(FormData)` as JSON to `post(path)`/`patch(path)`, shows `{ ok | error }`, and invalidates all queries on success. API schemas therefore coerce string form values (numbers, checkboxes as `"on"`).
- `web/src/app.tsx` holds the routes. `Layout` loads `/api/me` before rendering any page, and a 403 there shows the "No access" page.

## Related
- Neon (one project per environment; `DATABASE_URL` is written into the app secret) is in `../terraform-lacey-factory/neon.tf`.
- Auth0 (one tenant per environment: API, SPA, connections, post-login action) is in `../terraform-lacey-factory/auth0.tf`.
- AWS infra (CloudFront, S3, Lambda, the ECS worker, ECR, Secrets Manager, Route 53, the GitHub deploy role) is in `../terraform-lacey-factory`, one workspace each for staging and production. Non-secret Lambda/worker env vars are set there (`local.app_env`), so a new env var the app needs in production must be added there too (or to the secret's keys).
- `../CLAUDE.md` covers the Factory repo pair; `../../CLAUDE.md` covers the separate ecommerce storefront and Strapi CMS.

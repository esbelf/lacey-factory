import clsx from "clsx";
import { ChevronDown, RefreshCw, X } from "lucide-react";
import { type ReactNode, useRef } from "react";
import { Link, useSearchParams } from "react-router";

import { type OrderFilters, type OrderRow, type OrdersStatus, post, type Product, useApi, useOrders } from "../api";
import { ActionForm, SubmitButton } from "../components/action-form";
import { Loading } from "../components/loading";
import { CHANNEL_LABEL, formatDateTime, formatPrice, MARKET_LABEL, shipToShort, SkuLinkForm } from "../components/orders-ui";
import { buttonClass, Card, Empty, Field, Input, PageHeader, Select } from "../components/ui";
import { useTitle } from "../title";

const STATUSES: Record<string, string[]> = {
  amazon: ["Pending", "Unshipped", "PartiallyShipped", "Shipped", "Canceled", "Unfulfillable"],
  shopify: ["PAID", "PARTIALLY_PAID", "PARTIALLY_REFUNDED", "REFUNDED", "VOIDED"],
};
const MODE_LABEL: Record<string, string> = { off: "Off", fake: "Fake data", sandbox: "Sandbox", live: "Live" };

// ── Lanes: what an order needs from us, worst first ──

type Lane = "fix" | "late" | "ship" | "waiting" | "shipped" | "canceled" | "done";

const LANE: Record<Lane, { rail: string; pill: string; quiet?: boolean }> = {
  fix: { rail: "bg-danger", pill: "bg-danger text-white" },
  late: { rail: "bg-danger", pill: "bg-danger/12 text-danger ring-1 ring-danger/40 ring-inset" },
  ship: { rail: "bg-warn-strong", pill: "bg-warn text-ink" },
  waiting: { rail: "bg-control/60", pill: "bg-tint text-ink" },
  shipped: { rail: "bg-success/45", pill: "text-success", quiet: true },
  canceled: { rail: "bg-line", pill: "text-muted", quiet: true },
  done: { rail: "bg-line", pill: "text-muted", quiet: true },
};

function laneOf(o: OrderRow, now: number): Lane {
  const states = o.items.map((i) => i.state);
  if (states.some((s) => s === "needs_mapping" || s === "needs_recipe")) return "fix";
  if (o.canceledAt || (states.length > 0 && states.every((s) => s === "canceled"))) return "canceled";
  if (o.toShip) return new Date(o.shipBy).getTime() < now ? "late" : "ship";
  if (states.includes("waiting")) return "waiting";
  if (o.shippedOn || o.status === "Shipped" || o.fulfillmentStatus === "FULFILLED" || o.fulfillmentChannel === "AFN") return "shipped";
  return "done";
}

/** "Dec 16" in factory time, with the year only when it isn't this year. */
function shortDay(iso: string) {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString("en-US", { timeZone: "America/Detroit", month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) });
}

function laneLabel(lane: Lane, o: OrderRow) {
  switch (lane) {
    case "fix":
      return o.items.some((i) => i.state === "needs_mapping") ? "Link the SKU" : "Needs a recipe";
    case "late":
      return `Late, due ${shortDay(o.shipBy)}`;
    case "ship":
      return shortDay(o.shipBy) === shortDay(new Date().toISOString()) ? "Ship today" : `Ship by ${shortDay(o.shipBy)}`;
    case "waiting":
      return "Awaiting payment";
    case "shipped":
      if (o.fulfillmentChannel === "AFN") return "Amazon ships it";
      return o.shippedOn ? `Shipped ${shortDay(`${o.shippedOn}T12:00:00Z`)}` : "Shipped";
    case "canceled":
      return "Canceled";
    case "done":
      return "Recorded";
  }
}

const GROUPS: { lane: Lane; title: string; note: string }[] = [
  { lane: "fix", title: "Fix first", note: "These haven't taken anything from stock yet." },
  { lane: "late", title: "Late", note: "Past the day they should have left." },
  { lane: "ship", title: "To ship", note: "Paid and waiting for a label, soonest due first." },
];

// ── Page ──

export function OrdersPage() {
  useTitle("Orders");
  const [params, setParams] = useSearchParams();
  const view = params.get("view") === "all" ? "all" : "todo";
  const filters: OrderFilters = {
    source: params.get("source") ?? undefined,
    marketplace: params.get("marketplace") ?? undefined,
    status: params.get("status") ?? undefined,
    q: params.get("q") ?? undefined,
    before: params.get("before") ?? undefined,
    attention: view === "todo",
  };
  const { data: status } = useApi("ordersStatus", { refetchInterval: 30_000 });
  const { data: products } = useApi("products");
  // "Late" is judged against when the list was fetched, so a render never reads the clock.
  const { data, error, isFetching, dataUpdatedAt: now } = useOrders(filters);

  function setParam(name: string, value: string) {
    const next = new URLSearchParams(params);
    if (value) next.set(name, value);
    else next.delete(name);
    next.delete("before");
    if (name === "source") next.delete("status");
    setParams(next, { replace: true });
  }

  function clearFilters() {
    const next = new URLSearchParams(params);
    for (const k of ["source", "marketplace", "status", "before"]) next.delete(k);
    setParams(next, { replace: true });
  }

  const counts = status?.counts;
  const todo = counts ? counts.fix + counts.toShip : undefined;
  const filtering = !!(filters.source || filters.marketplace || filters.status || filters.q);

  return (
    <>
      <PageHeader
        title="Orders"
        subtitle="Amazon, Shopify and dealer orders. A paid order takes its parts out of stock; a cancel or refund puts them back."
        action={
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <Link to="/customers" className="inline-flex min-h-12 items-center font-semibold text-link underline decoration-control underline-offset-4">
              Customers
            </Link>
            {status && <ChannelsSheet status={status} />}
          </div>
        }
      />

      <div className="flex flex-col gap-4">
        <nav aria-label="Which orders" className="grid grid-cols-2 gap-1 rounded-2xl bg-brand p-1 sm:inline-grid sm:w-fit sm:min-w-[26rem]">
          <ViewTab active={view === "todo"} onClick={() => setParam("view", "")} count={todo} urgent={!!counts && (counts.fix > 0 || counts.late > 0)}>
            Needs attention
          </ViewTab>
          <ViewTab active={view === "all"} onClick={() => setParam("view", "all")}>
            All orders
          </ViewTab>
        </nav>

        {view === "todo" && counts && todo! > 0 && (
          <p className="text-base text-muted">
            <TallyPart n={counts.fix} label="to fix" tone="text-danger" />
            {counts.fix > 0 && ", "}
            <TallyPart n={counts.toShip} label="to ship" tone="text-ink" />
            {counts.late > 0 && (
              <>
                {" "}
                (<span className="font-bold text-danger">{counts.late} late</span>)
              </>
            )}
            .
          </p>
        )}

        {view === "todo" && status && products && <SkusToLink status={status} products={products} />}

        <FilterBar filters={filters} setParam={setParam} clear={clearFilters} busy={isFetching} />

        {!data ? (
          <Loading error={error} />
        ) : data.orders.length === 0 ? (
          <EmptyOrders view={view} filtering={filtering} status={status} onShowAll={() => setParam("view", "all")} />
        ) : view === "todo" ? (
          <GroupedOrders orders={data.orders} now={now} />
        ) : (
          <OrderList orders={data.orders} now={now} />
        )}

        {data && (filters.before || data.more) && (
          <div className="flex justify-between gap-3">
            {filters.before ? (
              <button type="button" className={buttonClass("secondary")} onClick={() => setParam("before", "")}>
                Back to newest
              </button>
            ) : (
              <span />
            )}
            {data.more && (
              <button
                type="button"
                className={buttonClass("secondary")}
                onClick={() => {
                  const next = new URLSearchParams(params);
                  next.set("before", data.orders[data.orders.length - 1].purchasedAt);
                  setParams(next);
                  window.scrollTo({ top: 0 });
                }}
              >
                Older orders
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}

function TallyPart({ n, label, tone }: { n: number; label: string; tone: string }) {
  if (!n && label === "to fix") return null;
  return (
    <span>
      <span className={clsx("font-bold", tone)}>{n}</span> {label}
    </span>
  );
}

function ViewTab({
  active,
  onClick,
  count,
  urgent,
  children,
}: {
  active: boolean;
  onClick: () => void;
  count?: number;
  urgent?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={clsx(
        "flex min-h-12 items-center justify-center gap-2 rounded-xl px-4 text-[1.0625rem] font-bold transition-colors duration-100",
        active ? "bg-surface text-ink" : "text-white/85 hover:bg-brand-soft",
      )}
    >
      {children}
      {count != null && count > 0 && (
        <span
          className={clsx(
            "min-w-7 rounded-full px-2 py-0.5 text-center text-sm tabular-nums",
            urgent ? "bg-danger text-white" : active ? "bg-warn text-ink" : "bg-white/15 text-white",
          )}
        >
          {count}
        </span>
      )}
    </button>
  );
}

function FilterBar({
  filters,
  setParam,
  clear,
  busy,
}: {
  filters: OrderFilters;
  setParam: (name: string, value: string) => void;
  clear: () => void;
  busy: boolean;
}) {
  const statuses = filters.source ? (STATUSES[filters.source] ?? []) : [...STATUSES.amazon, ...STATUSES.shopify];
  const active = [filters.source, filters.marketplace, filters.status].filter(Boolean).length;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <form
          role="search"
          className="flex min-w-0 flex-1 basis-64 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            setParam("q", String(new FormData(e.currentTarget).get("q") ?? "").trim());
          }}
        >
          <Input
            name="q"
            type="search"
            key={filters.q ?? ""}
            defaultValue={filters.q}
            placeholder="Order #, SKU, name or email"
            aria-label="Search orders"
            className="w-full flex-1"
          />
          <button type="submit" className={buttonClass("secondary")}>
            Search
          </button>
        </form>
        <details className="group contents">
          <summary
            className={clsx(
              buttonClass("ghost"),
              "cursor-pointer list-none no-underline hover:text-ink [&::-webkit-details-marker]:hidden",
              active > 0 && "text-ink",
            )}
          >
            Filters{active > 0 && ` (${active})`}
            <ChevronDown className="size-5 transition-transform group-open:rotate-180" aria-hidden />
          </summary>
          <div className="flex w-full flex-wrap items-end gap-3 rounded-2xl border border-line bg-surface p-4">
            <Field label="Channel">
              <Select value={filters.source ?? ""} onChange={(e) => setParam("source", e.target.value)} className="w-40">
                <option value="">All</option>
                <option value="amazon">Amazon</option>
                <option value="shopify">Shopify</option>
                <option value="dealer">Dealer</option>
              </Select>
            </Field>
            <Field label="Market">
              <Select value={filters.marketplace ?? ""} onChange={(e) => setParam("marketplace", e.target.value)} className="w-40">
                <option value="">All</option>
                <option value="US">US</option>
                <option value="CA">Canada</option>
              </Select>
            </Field>
            {statuses.length > 0 && (
              <Field label="Channel status">
                <Select value={filters.status ?? ""} onChange={(e) => setParam("status", e.target.value)} className="w-52">
                  <option value="">Any</option>
                  {statuses.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {active > 0 && (
              <button
                type="button"
                className={buttonClass("ghost")}
                onClick={clear}
              >
                Clear filters
              </button>
            )}
          </div>
        </details>
        {busy && <span className="text-sm text-muted">Loading…</span>}
      </div>
    </div>
  );
}

function EmptyOrders({
  view,
  filtering,
  status,
  onShowAll,
}: {
  view: "todo" | "all";
  filtering: boolean;
  status: OrdersStatus | undefined;
  onShowAll: () => void;
}) {
  if (filtering) return <Empty>No orders match. Try a shorter search or clear the filters.</Empty>;
  if (view === "todo")
    return (
      <div className="flex flex-col items-center gap-4 rounded-2xl border-2 border-dashed border-success/50 bg-surface px-6 py-10 text-center">
        <p className="text-lg font-semibold text-ink">Nothing waiting. Every paid order has shipped and every SKU is linked.</p>
        <button type="button" className={buttonClass("secondary")} onClick={onShowAll}>
          See all orders
        </button>
      </div>
    );
  if (status?.amazon.mode === "off" && status.shopify.mode === "off")
    return <Empty>No channel is connected yet. Turn on Amazon or Shopify under Channels and sync.</Empty>;
  return <Empty>No orders yet.</Empty>;
}

// ── Lists ──

function GroupedOrders({ orders, now }: { orders: OrderRow[]; now: number }) {
  const withLane = orders.map((o) => ({ o, lane: laneOf(o, now) }));
  const groups = GROUPS.map((g) => ({
    ...g,
    rows: withLane
      .filter((r) => r.lane === g.lane)
      .sort((a, b) => (g.lane === "fix" ? 0 : new Date(a.o.shipBy).getTime() - new Date(b.o.shipBy).getTime())),
  })).filter((g) => g.rows.length);
  return (
    <div className="flex flex-col gap-6">
      {groups.map((g) => (
        <section key={g.lane} aria-labelledby={`lane-${g.lane}`}>
          <div className="mb-2 flex flex-wrap items-baseline gap-x-3 px-1">
            <h2 id={`lane-${g.lane}`} className={clsx("text-xl font-bold", g.lane === "ship" ? "text-ink" : "text-danger")}>
              {g.title} <span className="font-semibold tabular-nums">{g.rows.length}</span>
            </h2>
            <p className="text-sm text-muted">{g.note}</p>
          </div>
          <OrderRows rows={g.rows} />
        </section>
      ))}
    </div>
  );
}

function OrderList({ orders, now }: { orders: OrderRow[]; now: number }) {
  return <OrderRows rows={orders.map((o) => ({ o, lane: laneOf(o, now) }))} />;
}

function OrderRows({ rows }: { rows: { o: OrderRow; lane: Lane }[] }) {
  return (
    <ul className="overflow-hidden rounded-2xl border border-line bg-surface shadow-[0_1px_2px_rgb(10_30_60/0.06)]">
      {rows.map(({ o, lane }) => (
        <li key={o.id} className="border-t border-line first:border-t-0">
          <OrderRowLink o={o} lane={lane} />
        </li>
      ))}
    </ul>
  );
}

function OrderRowLink({ o, lane }: { o: OrderRow; lane: Lane }) {
  const style = LANE[lane];
  const who = o.customerName ?? o.email;
  const where = shipToShort(o);
  const units = o.items.reduce((n, i) => n + i.qtyOrdered, 0);
  return (
    <Link
      to={`/orders/${o.id}`}
      className={clsx(
        "group flex min-h-[4.5rem] items-stretch gap-0 outline-offset-[-3px] hover:bg-tint/35 active:bg-tint/60",
        lane === "canceled" && "text-muted",
      )}
    >
      <span aria-hidden className={clsx("w-1.5 shrink-0", style.rail)} />
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
          <span className={clsx("text-lg font-bold", style.quiet ? "text-ink/80" : "text-ink")}>{o.orderName ?? o.externalId}</span>
          <span className="text-sm text-muted">
            {CHANNEL_LABEL[o.source] ?? o.source}
            {o.source === "amazon" && o.marketplace && ` ${MARKET_LABEL[o.marketplace] ?? o.marketplace}`}
          </span>
        </div>
        <div className={clsx("text-right text-lg font-semibold tabular-nums", lane === "canceled" && "line-through decoration-1")}>
          {formatPrice(o.orderTotal, o.currency)}
        </div>

        <div className="min-w-0 truncate text-[0.9375rem] text-muted">
          {[who, where !== "—" ? where : null].filter(Boolean).join(", ") || "No buyer details"}
        </div>
        <div className="text-right text-sm whitespace-nowrap text-muted">{shortDay(o.purchasedAt)}</div>

        <ul className="col-span-2 mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[0.9375rem]">
          {o.items.slice(0, 3).map((i) => {
            const broken = i.state === "needs_mapping" || i.state === "needs_recipe";
            return (
              <li key={i.id} className={clsx("min-w-0", broken && "font-semibold text-danger")}>
                {i.qtyOrdered} × {broken || !i.productName ? (i.sku ?? "No SKU") : i.productName}
              </li>
            );
          })}
          {o.items.length > 3 && <li className="text-muted">+{o.items.length - 3} more</li>}
          <li className="ml-auto">
            <span
              className={clsx(
                "inline-flex items-center rounded-lg text-sm font-bold whitespace-nowrap",
                style.quiet ? "px-0" : "px-2.5 py-1",
                style.pill,
              )}
              title={units > 1 ? `${units} units` : undefined}
            >
              {laneLabel(lane, o)}
            </span>
          </li>
        </ul>
      </div>
    </Link>
  );
}

// ── SKUs to link (the fix for most "Fix first" orders) ──

function SkusToLink({ status, products }: { status: OrdersStatus; products: Product[] }) {
  const { unmapped, noRecipe } = status.problems;
  if (!unmapped.length && !noRecipe.length) return null;
  return (
    <Card title="Fix these to clear the red orders" className="border-danger/50">
      {unmapped.length > 0 && (
        <>
          <p className="mb-2 text-base text-muted">Link each SKU to the product it is. Its orders take their parts from stock right away.</p>
          <ul className="divide-y divide-line">
            {unmapped.map((u) => (
              <li key={`${u.source}:${u.sku ?? "none"}`} className="flex flex-wrap items-end justify-between gap-3 py-3">
                <div className="min-w-0">
                  <div className="font-semibold">
                    {u.sku ?? "(no SKU)"} <span className="text-sm font-normal text-muted">{CHANNEL_LABEL[u.source] ?? u.source}</span>
                  </div>
                  <div className="text-sm text-muted">
                    {u.title ?? "No title"}, {u.orders} order{u.orders === 1 ? "" : "s"}
                  </div>
                </div>
                {u.sku && <SkuLinkForm products={products} sku={u.sku} source={u.source} compact />}
              </li>
            ))}
          </ul>
        </>
      )}
      {noRecipe.length > 0 && (
        <p className={unmapped.length ? "mt-4 border-t border-line pt-3" : ""}>
          No steel or fabric recipe yet for{" "}
          {noRecipe.map((p, i) => (
            <span key={p.productId ?? i}>
              {i > 0 && ", "}
              <strong>{p.productName}</strong> ({p.lines})
            </span>
          ))}
          . Set it under{" "}
          <Link to="/settings" className="font-semibold text-link underline underline-offset-4">
            Settings, Products
          </Link>{" "}
          and the orders will be recorded.
        </p>
      )}
    </Card>
  );
}

// ── Channels and sync: tucked behind a button, for when something looks missing ──

function ChannelsSheet({ status }: { status: OrdersStatus }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const failing = [status.amazon, status.shopify, status.shipstation].filter((s) => s.sync?.lastError).length;
  const close = () => dialog.current?.close();
  return (
    <>
      <button
        type="button"
        onClick={() => dialog.current?.showModal()}
        className="relative inline-flex min-h-12 items-center gap-2 rounded-xl px-1 font-semibold text-link underline decoration-control underline-offset-4"
      >
        <RefreshCw className="size-5" aria-hidden />
        Channels and sync
        {failing > 0 && (
          <span className="rounded-full bg-danger px-2 py-0.5 text-xs font-bold text-white no-underline" aria-label={`${failing} failing`}>
            {failing} failing
          </span>
        )}
      </button>
      <dialog
        ref={dialog}
        aria-labelledby="channels-title"
        onClick={(e) => e.target === dialog.current && close()}
        className="fixed inset-y-0 right-0 left-auto m-0 h-dvh max-h-dvh w-full max-w-lg overflow-y-auto bg-canvas p-0 text-ink shadow-2xl backdrop:bg-brand-strong/60"
      >
        <div className="sticky top-0 z-10 flex items-center justify-between gap-3 bg-brand px-5 py-3 text-white">
          <h2 id="channels-title" className="text-xl font-bold">
            Channels and sync
          </h2>
          <button type="button" onClick={close} aria-label="Close" className="flex size-12 items-center justify-center rounded-xl active:bg-white/15">
            <X className="size-7" aria-hidden />
          </button>
        </div>
        <div className="flex flex-col gap-4 p-4 sm:p-5">
          <p className="text-base text-muted">Orders and labels arrive on their own. Use these only when something looks missing.</p>
          <AmazonStatus status={status.amazon} />
          <ShopifyStatus status={status.shopify} />
          <ShipStationStatus status={status.shipstation} />
        </div>
      </dialog>
    </>
  );
}

function ChannelCard({ title, mode, error, children }: { title: string; mode: string; error?: string | null; children: ReactNode }) {
  return (
    <Card className={error ? "border-danger/50" : undefined}>
      <div className="mb-2 flex items-center gap-2">
        <h3 className="text-lg font-bold">{title}</h3>
        <span className="rounded bg-line px-2 py-0.5 text-xs font-semibold">{MODE_LABEL[mode] ?? mode}</span>
      </div>
      <div className="flex flex-col gap-1 text-sm text-muted">{children}</div>
    </Card>
  );
}

function AmazonStatus({ status }: { status: OrdersStatus["amazon"] }) {
  const { mode, sync } = status;
  return (
    <ChannelCard title="Amazon" mode={mode} error={sync?.lastError}>
      {mode === "off" ? (
        <span>Set AMAZON_MODE in .env to start syncing.</span>
      ) : (
        <>
          <span>
            Checked every 15 minutes. Last synced {sync?.lastOkAt ? formatDateTime(sync.lastOkAt) : "never"}
            {sync?.cursor && <>, orders updated up to {formatDateTime(sync.cursor)}</>}.
          </span>
          <ActionForm action={post("/api/orders/sync")} className="mt-2">
            <input type="hidden" name="source" value="amazon" />
            <SubmitButton variant="secondary">Sync now</SubmitButton>
          </ActionForm>
        </>
      )}
      {sync?.lastError && <span className="font-semibold text-danger">Last sync failed: {sync.lastError}</span>}
    </ChannelCard>
  );
}

function ShopifyStatus({ status }: { status: OrdersStatus["shopify"] }) {
  const { mode, sync, shop } = status;
  return (
    <ChannelCard title="Shopify" mode={mode} error={sync?.lastError}>
      {mode === "off" ? (
        <span>Set SHOPIFY_MODE in .env to receive orders.</span>
      ) : (
        <>
          <span>
            {shop} sends each paid order as it happens. Last webhook {sync?.lastEventAt ? formatDateTime(sync.lastEventAt) : "never"}
            {sync?.cursor && <>, last pull up to {formatDateTime(sync.cursor)}</>}.
          </span>
          <ActionForm action={post("/api/orders/sync")} className="mt-2 flex flex-wrap items-end gap-2">
            <input type="hidden" name="source" value="shopify" />
            <Field label="Since" hint={sync?.cursor ? "Empty: since the last pull" : "Empty: the last 30 days"}>
              <Input name="since" type="date" className="w-44" />
            </Field>
            <SubmitButton variant="secondary">Pull orders</SubmitButton>
          </ActionForm>
        </>
      )}
      {sync?.lastError && <span className="font-semibold text-danger">Last problem: {sync.lastError}</span>}
    </ChannelCard>
  );
}

function ShipStationStatus({ status }: { status: OrdersStatus["shipstation"] }) {
  const { mode, sync } = status;
  return (
    <ChannelCard title="ShipStation" mode={mode} error={sync?.lastError}>
      {mode === "off" ? (
        <span>Set SHIPSTATION_MODE in .env to get shipping costs.</span>
      ) : (
        <>
          <span>
            Sends each label as it&apos;s bought, with what it cost. Last webhook{" "}
            {sync?.lastEventAt ? formatDateTime(sync.lastEventAt) : "never"}
            {sync?.lastOkAt && <>, last re-check {formatDateTime(sync.lastOkAt)}</>}.
          </span>
          <span>Voided labels don&apos;t send a webhook: re-check to drop them from the cost.</span>
          {status.push.mode !== "off" && (
            <span>
              Lacey Factory store{status.push.mode === "shadow" ? " (trial, on hold)" : ""}: {status.push.counts.pushed ?? 0} sent
              {status.push.counts.problem ? `, ${status.push.counts.problem} need a fix` : ""}
              {status.push.counts.error ? `, ${status.push.counts.error} refused` : ""}
              {status.push.counts.canceled ? `, ${status.push.counts.canceled} canceled` : ""}. Every 5 minutes.
            </span>
          )}
          <ActionForm action={post("/api/orders/sync")} className="mt-2 flex flex-wrap items-end gap-2">
            <input type="hidden" name="source" value="shipstation" />
            <Field label="Since" hint={sync?.cursor ? "Empty: since the last re-check" : "Empty: the last 30 days"}>
              <Input name="since" type="date" className="w-44" />
            </Field>
            <SubmitButton variant="secondary">Re-check shipments</SubmitButton>
          </ActionForm>
        </>
      )}
      {sync?.lastError && <span className="font-semibold text-danger">Last problem: {sync.lastError}</span>}
    </ChannelCard>
  );
}

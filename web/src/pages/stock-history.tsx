// One stock item's ledger, opened from Inventory: every delivery, sale and
// adjustment, newest first, with the count on hand right after each.
import { formatMoney } from "@lacey-factory/shared/money";
import clsx from "clsx";
import type { ReactNode } from "react";
import { Link, useParams, useSearchParams } from "react-router";

import { type FabricHistory, type SteelHistory, useFabricHistory, useSteelHistory } from "../api";
import { Loading } from "../components/loading";
import { CHANNEL_LABEL } from "../components/orders-ui";
import { buttonClass, Card, Empty, formatDate, PageHeader } from "../components/ui";
import { useTitle } from "../title";

const KIND_LABEL = { steel: "Steel pole", box: "Shipping box", part: "Part" } as const;
const LOT_SOURCE = { invoice: "Received", opening_balance: "Opening balance", count_correction: "Count correction" } as const;
const ADJUSTMENT = {
  opening_balance: "Opening balance",
  count_correction: "Count correction",
  sale: "Sale / shipped",
  other: "Other adjustment",
} as const;

type Sale = NonNullable<SteelHistory["entries"][number]["sale"]>;
type Line = { key: string; on: string; title: ReactNode; detail: ReactNode[]; qty: number; balance: number; warn?: string };

function usePage() {
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1);
  const go = (p: number) => {
    const next = new URLSearchParams(params);
    if (p <= 1) next.delete("page");
    else next.set("page", String(p));
    setParams(next);
    window.scrollTo({ top: 0 });
  };
  return [page, go] as const;
}

export function SteelHistoryPage() {
  const { id = "" } = useParams();
  const [page, go] = usePage();
  const { data, error } = useSteelHistory(id, page);
  useTitle(data?.item.name ?? "Inventory");
  if (!data) return <Loading error={error} />;
  const { item } = data;
  const per = item.kind === "box" ? "box" : item.kind === "part" ? "each" : "pole";

  const lines: Line[] = data.entries.map((e) => {
    if (e.kind === "received") {
      return {
        ...e,
        title: e.source === "invoice" ? `Received${e.invoiceNumber ? ` · invoice #${e.invoiceNumber}` : ""}` : LOT_SOURCE[e.source!],
        detail: [e.supplier, e.unitCost != null && `${formatMoney(e.unitCost)} / ${per}`, e.source !== "invoice" && e.note, e.createdBy],
      };
    }
    if (e.kind === "sale" && e.sale) return saleLine(e, e.sale);
    return { ...e, title: "Count correction", detail: [e.note, e.createdBy] };
  });

  return (
    <HistoryLayout
      title={item.name}
      kind={KIND_LABEL[item.kind]}
      onHand={item.onHand}
      extra={item.reorderLevel != null ? `Reorder at ${item.reorderLevel}` : undefined}
      lines={lines}
      page={data.page}
      more={data.more}
      go={go}
    />
  );
}

export function FabricHistoryPage() {
  const { id = "" } = useParams();
  const [page, go] = usePage();
  const { data, error } = useFabricHistory(id, page);
  const name = data ? `${data.item.material} ${data.item.label}` : "Inventory";
  useTitle(name);
  if (!data) return <Loading error={error} />;

  const lines: Line[] = data.entries.map((e: FabricHistory["entries"][number]) => {
    switch (e.kind) {
      case "sewn":
        return { ...e, title: "Sewn in-house", detail: [e.createdBy] };
      case "summit":
        return { ...e, title: "Back from Summit", detail: [e.note, e.createdBy] };
      case "cut":
        return {
          ...e,
          title: e.roll ? (
            <>
              Cut from{" "}
              <Link to={`/rolls/${e.roll.id}`} className="text-brand underline underline-offset-4">
                {e.roll.appCode}
              </Link>
            </>
          ) : (
            "Cut"
          ),
          detail: [e.note, e.createdBy],
        };
      case "sale":
        return e.sale ? saleLine(e, e.sale) : { ...e, title: "Sale", detail: [] };
      default:
        return { ...e, title: ADJUSTMENT[e.reason ?? "other"], detail: [e.note, e.createdBy] };
    }
  });

  return (
    <HistoryLayout
      title={name}
      kind="Fabric"
      onHand={data.item.onHand}
      lines={lines}
      page={data.page}
      more={data.more}
      go={go}
    />
  );
}

function saleLine(e: { key: string; on: string; qty: number; balance: number; shortQty: number }, sale: Sale): Line {
  const channel = CHANNEL_LABEL[sale.source] ?? sale.source;
  return {
    ...e,
    title: sale.order ? (
      <>
        <Link to={`/orders/${sale.order.orderId}`} className="text-brand underline underline-offset-4">
          Order {sale.order.externalId}
        </Link>{" "}
        · {channel}
        {sale.order.marketplace && ` ${sale.order.marketplace}`}
      </>
    ) : (
      `Sale · ${channel}${sale.externalRef ? ` #${sale.externalRef}` : ""}`
    ),
    detail: [`${sale.qty} × ${sale.productName}`, !sale.order && sale.note],
    warn: e.shortQty > 0 ? `${e.shortQty} short: filled when stock comes in` : undefined,
  };
}

function HistoryLayout({
  title,
  kind,
  onHand,
  extra,
  lines,
  page,
  more,
  go,
}: {
  title: string;
  kind: string;
  onHand: number;
  extra?: string;
  lines: Line[];
  page: number;
  more: boolean;
  go: (p: number) => void;
}) {
  return (
    <>
      <PageHeader
        title={title}
        subtitle={
          <Link to="/inventory" className="font-semibold text-brand">
            ← Inventory
          </Link>
        }
      />
      <div className="flex flex-col gap-4">
        <Card>
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div>
              <div className="text-sm font-semibold text-muted">{kind}</div>
              {extra && <div className="text-sm text-muted">{extra}</div>}
            </div>
            <div className="text-right">
              <div className="text-sm font-semibold text-muted">On hand</div>
              <div className={clsx("text-4xl font-bold", onHand < 0 && "text-danger")}>{onHand}</div>
            </div>
          </div>
        </Card>

        <Card title="History">
          {lines.length === 0 ? (
            <Empty>Nothing has come in or gone out yet.</Empty>
          ) : (
            <ul className="-mx-4 divide-y divide-line sm:mx-0">
              {lines.map((l) => (
                <li key={l.key} className="flex items-start gap-4 px-4 py-3.5 sm:px-0">
                  <div className="w-24 shrink-0 pt-0.5 text-sm font-semibold whitespace-nowrap text-muted">{formatDate(l.on)}</div>
                  <div className="min-w-0 flex-1">
                    <div className="font-semibold">{l.title}</div>
                    {l.detail.some(Boolean) && <div className="text-sm text-muted">{l.detail.filter(Boolean).join(" · ")}</div>}
                    {l.warn && <div className="text-sm font-semibold text-danger">{l.warn}</div>}
                  </div>
                  <div className="shrink-0 text-right">
                    <div className={clsx("text-xl font-bold tabular-nums", l.qty < 0 ? "text-danger" : "text-brand")}>
                      {l.qty > 0 ? "+" : l.qty < 0 ? "−" : ""}
                      {Math.abs(l.qty)}
                    </div>
                    <div className={clsx("text-sm tabular-nums text-muted", l.balance < 0 && "text-danger")}>{l.balance} after</div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {(page > 1 || more) && (
            <div className="mt-4 flex items-center justify-between gap-3">
              {page > 1 ? (
                <button type="button" className={buttonClass("secondary")} onClick={() => go(page - 1)}>
                  ← Newer
                </button>
              ) : (
                <span />
              )}
              <span className="text-sm text-muted">Page {page}</span>
              {more ? (
                <button type="button" className={buttonClass("secondary")} onClick={() => go(page + 1)}>
                  Older →
                </button>
              ) : (
                <span />
              )}
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

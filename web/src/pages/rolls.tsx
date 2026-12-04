import { formatFeet } from "@lacey-factory/shared/feet";
import { ChevronRight, Plus } from "lucide-react";
import { Link, useSearchParams } from "react-router";

import { useApi } from "../api";
import { Loading } from "../components/loading";
import { ButtonLink, Card, Empty, formatDate, PageHeader, StatusBadge, Table } from "../components/ui";
import { useCan } from "../me";
import { useTitle } from "../title";

export function RollsPage() {
  useTitle("Rolls");
  const can = useCan();
  const [params] = useSearchParams();
  const show = params.get("show");
  const { data: all, error } = useApi("rolls");
  if (!all) return <Loading error={error} />;

  const open = all.filter((r) => r.status !== "closed");
  const rolls = show === "all" ? all : open;
  const closedCount = all.length - open.length;

  return (
    <>
      <PageHeader
        title="Rolls"
        subtitle="Oldest rolls first. Tap a roll to record a cut."
        action={can("rolls:register") && <ButtonLink href="/rolls/new"><Plus className="size-5" strokeWidth={3} aria-hidden />Register roll</ButtonLink>}
      />
      <Card>
        {rolls.length === 0 ? (
          <Empty>No open rolls.{can("rolls:register") && " Register one when it arrives."}</Empty>
        ) : (
          <>
          {/* Phones: each roll is one big tappable row. */}
          <ul className="-mx-4 -my-4 divide-y divide-line sm:hidden">
            {rolls.map(({ roll, materialName, remainingFt, status }) => (
              <li key={roll.id}>
                <Link
                  to={`/rolls/${roll.id}`}
                  className="flex min-h-20 items-center gap-3 px-4 py-3.5 active:bg-tint/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                      <span className="text-lg font-bold whitespace-nowrap">{roll.appCode}</span>
                      <StatusBadge status={status} />
                    </div>
                    <div className="mt-0.5 text-base leading-snug text-muted">{materialName}</div>
                  </div>
                  <div className="text-right">
                    <div className="text-xl font-bold tabular-nums">{formatFeet(remainingFt)}</div>
                    <div className="text-sm text-muted">left</div>
                  </div>
                  <ChevronRight className="size-6 shrink-0 text-control" aria-hidden />
                </Link>
              </li>
            ))}
          </ul>
          <div className="hidden sm:block">
          <Table>
            <thead>
              <tr>
                <th>Roll</th>
                <th>Material</th>
                <th>Received</th>
                <th>Size</th>
                <th className="text-right">Left</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {rolls.map(({ roll, materialName, remainingFt, status }) => (
                <tr key={roll.id} className="hover:bg-canvas">
                  <td>
                    <Link to={`/rolls/${roll.id}`} className="font-semibold text-brand underline-offset-2 hover:underline">
                      {roll.appCode}
                    </Link>
                    {roll.supplierRollNo && <div className="text-sm text-muted">Supplier #{roll.supplierRollNo}</div>}
                  </td>
                  <td>{materialName}</td>
                  <td>{formatDate(roll.receivedOn)}</td>
                  <td className="whitespace-nowrap">
                    {formatFeet(roll.widthFt)} × {formatFeet(roll.lengthFt)}
                  </td>
                  <td className="text-right font-semibold">{formatFeet(remainingFt)}</td>
                  <td>
                    <StatusBadge status={status} />
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
          </div>
          </>
        )}
        {closedCount > 0 && (
          <p className="mt-4 border-t border-line pt-2 sm:border-0">
            <Link className="inline-flex min-h-12 items-center font-semibold text-link underline underline-offset-4" to={show === "all" ? "/rolls" : "/rolls?show=all"}>
              {show === "all" ? "Hide closed rolls" : `Show ${closedCount} closed roll${closedCount === 1 ? "" : "s"}`}
            </Link>
          </p>
        )}
      </Card>
    </>
  );
}

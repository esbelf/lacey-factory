import { formatFeet, subtractFeet, sumFeet } from "@lacey-factory/shared/feet";
import { useMemo, useState } from "react";
import { Link } from "react-router";

import { post } from "../api";
import { FormMessage, PendingContext, SubmitButton, useSubmit } from "./action-form";
import { Field, Input } from "./ui";

/** piecesPerCut > 1: one cut length is split across the width into that many pieces. */
type Size = { id: string; label: string; cutLengthFt: number; piecesPerCut: number; productFamily: string | null };

/** Tap +/− per size; shows how much roll is left before saving. */
export function CutForm({
  rollId,
  sizes,
  remainingFt,
  today,
  canEditSettings,
}: {
  rollId: string;
  sizes: Size[];
  remainingFt: number;
  today: string;
  canEditSettings: boolean;
}) {
  const [qty, setQty] = useState<Record<string, number>>({});
  // Clear the counts after each successful save.
  const { state, pending, submit } = useSubmit(post(`/api/rolls/${rollId}/cuts`), () => setQty({}));

  const lines = sizes.filter((s) => (qty[s.id] ?? 0) > 0).map((s) => ({ cutSizeId: s.id, qty: qty[s.id] }));
  const needed = useMemo(
    () => sumFeet(sizes.map((s) => s.cutLengthFt * Math.ceil((qty[s.id] ?? 0) / s.piecesPerCut))),
    [sizes, qty],
  );
  const after = subtractFeet(remainingFt, needed);
  const set = (id: string, n: number) => setQty((q) => ({ ...q, [id]: Math.max(0, n) }));
  // Pieces of a split size must come in whole cuts (2, 4, … for kayak mats).
  const uneven = sizes.filter((s) => (qty[s.id] ?? 0) % s.piecesPerCut !== 0);

  if (sizes.length === 0) {
    return (
      <p className="text-muted">
        No sizes set up for this material yet.{" "}
        {canEditSettings ? (
          <>
            Add them in <Link className="underline" to="/settings">Settings</Link>.
          </>
        ) : (
          "Ask a regular worker to add them in Settings."
        )}
      </p>
    );
  }

  return (
    <PendingContext.Provider value={pending}>
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!pending) submit({ ...Object.fromEntries(new FormData(e.currentTarget)), lines });
      }}
    >

      <ul className="flex flex-col gap-2">
        {sizes.map((s) => {
          const n = qty[s.id] ?? 0;
          return (
            <li key={s.id} className={`flex items-center gap-3 rounded-xl border-2 p-3 ${n > 0 ? "border-brand bg-tint/40" : "border-line"}`}>
              <div className="min-w-0 flex-1">
                <div className="text-xl font-bold">{s.label}</div>
                <div className="text-base leading-snug text-muted">
                  {s.piecesPerCut > 1
                    ? `${formatFeet(s.cutLengthFt)} cut → ${s.piecesPerCut} pieces`
                    : `${formatFeet(s.cutLengthFt)} each`}
                </div>
                {s.productFamily && <div className="truncate text-sm text-muted">{s.productFamily}</div>}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button type="button" aria-label={`One less ${s.label}`} onClick={() => set(s.id, n - s.piecesPerCut)}
                  className="flex size-14 items-center justify-center rounded-xl border-2 border-brand bg-surface text-3xl font-bold text-brand active:bg-tint">−</button>
                <input
                  aria-label={`${s.label} quantity`}
                  inputMode="numeric"
                  className="h-14 w-16 rounded-xl border-2 border-control bg-surface text-center text-2xl font-bold focus:border-brand"
                  value={n}
                  onChange={(e) => set(s.id, parseInt(e.target.value || "0", 10) || 0)}
                />
                <button type="button" aria-label={`One more ${s.label}`} onClick={() => set(s.id, n + s.piecesPerCut)}
                  className="flex size-14 items-center justify-center rounded-xl bg-brand text-3xl font-bold text-white active:bg-brand-soft">+</button>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Cut on">
          <Input type="date" name="cutOn" defaultValue={today} required />
        </Field>
        <Field label="Notes (optional)">
          <Input name="notes" placeholder="e.g. cut by Chris" />
        </Field>
      </div>

      <div className={`rounded-xl border-l-[6px] p-4 text-lg ${after < 0 ? "border-danger bg-danger/10 text-danger" : "border-brand bg-canvas"}`}>
        Using <strong>{formatFeet(needed)}</strong> of {formatFeet(remainingFt)} left →{" "}
        <strong>{formatFeet(after)}</strong> after this cut
        {after < 0 && " — not enough roll"}
      </div>
      {uneven.map((s) => (
        <p key={s.id} className="rounded-xl border-l-[6px] border-danger bg-danger/10 p-4 font-semibold text-danger">
          {s.label} comes {s.piecesPerCut} pieces to a cut. Enter a multiple of {s.piecesPerCut}.
        </p>
      ))}

      <SubmitButton className="min-h-14 w-full text-xl sm:w-auto sm:self-start">Save cut</SubmitButton>
      <FormMessage state={state} />
    </form>
    </PendingContext.Provider>
  );
}

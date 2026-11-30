import clsx from "clsx";
import { Link } from "react-router";
import type { ComponentProps, ReactNode } from "react";

export function PageHeader({ title, subtitle, action }: { title: string; subtitle?: ReactNode; action?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-col gap-4 sm:mb-7 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="text-[1.75rem] leading-tight font-bold tracking-tight text-ink sm:text-[2rem]">{title}</h1>
        {subtitle && <p className="mt-1.5 max-w-[65ch] text-base text-muted">{subtitle}</p>}
      </div>
      {/* On phones the page's main action spans the width, right under the title. */}
      {action && <div className="flex flex-col items-start sm:block [&>a]:w-full [&>button]:w-full sm:[&>a]:w-auto sm:[&>button]:w-auto">{action}</div>}
    </div>
  );
}

export function Card({ title, children, className }: { title?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={clsx("rounded-2xl border border-line bg-surface p-4 shadow-[0_1px_2px_rgb(10_30_60/0.06)] sm:p-6", className)}>
      {title && (
        <h2 className="-mx-4 -mt-4 mb-4 rounded-t-2xl border-b border-line bg-tint/40 px-4 py-3 text-lg font-bold text-ink sm:-mx-6 sm:-mt-6 sm:mb-5 sm:px-6">
          {title}
        </h2>
      )}
      {children}
    </section>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="flex flex-col gap-1.5 text-[0.9375rem] font-semibold text-ink">
      {label}
      {children}
      {hint && <span className="text-sm font-normal text-muted">{hint}</span>}
    </label>
  );
}

const control =
  "h-12 min-w-0 rounded-xl border-2 border-control bg-surface px-3 text-[1.0625rem] font-medium text-ink placeholder:font-normal placeholder:text-muted/70 focus:border-brand disabled:bg-canvas";

export function Input(props: ComponentProps<"input">) {
  return <input {...props} className={clsx(control, props.className)} />;
}

export function Select(props: ComponentProps<"select">) {
  return <select {...props} className={clsx(control, props.className)} />;
}

export function ButtonLink({ href, children, variant = "primary" }: { href: string; children: ReactNode; variant?: "primary" | "secondary" }) {
  return (
    <Link to={href} className={buttonClass(variant)}>
      {children}
    </Link>
  );
}

export function buttonClass(variant: "primary" | "secondary" | "danger" | "ghost" = "primary") {
  return clsx(
    "inline-flex min-h-12 items-center justify-center gap-2 rounded-xl px-5 text-[1.0625rem] font-bold whitespace-nowrap select-none transition-[background-color,transform] duration-100 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100",
    // Primary is the one orange thing on screen: navy on orange reads at 6.3:1.
    variant === "primary" && "bg-accent text-brand shadow-[inset_0_-2px_0_rgb(10_30_60/0.18)] hover:bg-accent-strong",
    variant === "secondary" && "border-2 border-brand bg-surface text-brand hover:bg-tint/60",
    variant === "danger" && "border-2 border-danger bg-surface text-danger hover:bg-danger/10",
    // Still a full 48px tap target, just quiet.
    variant === "ghost" && "min-w-12 px-3 font-semibold text-muted underline decoration-control underline-offset-4 hover:text-danger hover:decoration-danger",
  );
}

export const STATUS_LABEL = { uncut: "Not cut", partially_cut: "Partly cut", closed: "Closed" } as const;

export function StatusBadge({ status }: { status: keyof typeof STATUS_LABEL }) {
  return (
    <span
      className={clsx(
        "inline-flex items-center rounded-lg px-2.5 py-1 text-sm font-bold whitespace-nowrap",
        status === "uncut" && "bg-brand text-white",
        status === "partially_cut" && "bg-warn text-brand",
        status === "closed" && "bg-canvas text-muted ring-1 ring-line ring-inset",
      )}
    >
      {STATUS_LABEL[status]}
    </span>
  );
}

export function Table({ children }: { children: ReactNode }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <table className="w-full border-collapse text-left text-base [&_td]:border-t [&_td]:border-line [&_td]:px-3 [&_td]:py-3.5 [&_th]:border-b-2 [&_th]:border-line [&_th]:px-3 [&_th]:py-2.5 [&_th]:text-sm [&_th]:font-bold [&_th]:whitespace-nowrap [&_th]:text-muted">
        {children}
      </table>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="rounded-xl border-2 border-dashed border-line px-6 py-8 text-center text-base text-muted">{children}</p>;
}

export function formatDate(d: string | null | undefined) {
  if (!d) return "—";
  const [y, m, day] = d.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, day)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

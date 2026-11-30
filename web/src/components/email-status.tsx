import clsx from "clsx";
import { useState } from "react";
import { Link } from "react-router";

import { post, useApi } from "../api";
import { useCan } from "../me";

/**
 * Admin only: shows whether eric@lakemat.com is connected, and a Connect Email
 * button when it isn't. Connecting sends the browser to Google's consent page.
 */
export function EmailStatus() {
  const can = useCan();
  const { data } = useApi("emailStatus", { enabled: can("email:connect"), staleTime: 60_000 });
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  if (!can("email:connect") || !data) return null;

  if (data.status === "connected") {
    return (
      <Link
        to="/inbox"
        title={`Reading supplier emails sent to ${data.email}`}
        className="flex h-11 items-center gap-2 rounded-xl px-3 font-semibold text-white/90 hover:bg-white/10"
      >
        <span className="h-2 w-2 rounded-full bg-success" aria-hidden />
        Email connected
      </Link>
    );
  }

  async function connect() {
    setBusy(true);
    setError(undefined);
    try {
      const r = await post("/api/email/connect")({});
      if (r.url) window.location.assign(r.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't start connecting.");
      setBusy(false);
    }
  }

  return (
    <span className="flex flex-col gap-2">
      <button
        type="button"
        onClick={connect}
        disabled={busy}
        title={error ?? `Let the app read supplier emails sent to ${data.email}`}
        className={clsx(
          "flex h-12 w-full items-center gap-2 rounded-xl px-4 font-bold disabled:opacity-60",
          data.status === "needs_reauth" ? "bg-warn text-brand" : "bg-white/10 text-white ring-2 ring-accent ring-inset hover:bg-white/15",
        )}
      >
        <span className={clsx("h-2 w-2 rounded-full", data.status === "needs_reauth" ? "bg-danger" : "bg-accent")} aria-hidden />
        {busy ? "Opening Google…" : data.status === "needs_reauth" ? "Reconnect email" : "Connect Email"}
      </button>
      {error && <span className="text-sm text-white">{error}</span>}
    </span>
  );
}

import type { ReactNode } from "react";

import { useLogout } from "../auth";
import { Logo } from "./logo";

export function Splash({ children }: { children: ReactNode }) {
  return (
    <main className="flex min-h-screen flex-col items-center justify-center gap-6 bg-brand px-4 text-center text-lg text-white">
      <Logo className="h-36" />
      <div>{children}</div>
    </main>
  );
}

export function Denied({ message }: { message?: string }) {
  const logout = useLogout();
  return (
    <main className="min-h-screen bg-brand text-white">
      <div className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-4">
      <Logo className="h-28 self-start" />
      <h1 className="text-2xl font-semibold">No access</h1>
      <p className="text-white/85">
        The factory app is only for the LakeMat team. Sign in with your @lakemat.com account, or ask Eric to add your
        email.
      </p>
      {message && <p className="text-sm text-white/75">({message})</p>}
      {logout && (
        <button type="button" onClick={logout} className="min-h-12 self-start text-white underline underline-offset-4">
          Sign in with a different account
        </button>
      )}
      </div>
    </main>
  );
}

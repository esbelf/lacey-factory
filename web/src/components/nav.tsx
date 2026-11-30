import type { Permission } from "@lacey-factory/shared/permissions";
import { ROLE_LABEL } from "@lacey-factory/shared/permissions";
import clsx from "clsx";
import {
  Boxes,
  Cylinder,
  Inbox,
  LogOut,
  Menu,
  ReceiptText,
  Scissors,
  Settings,
  Truck,
  UserCog,
  Users,
  X,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";

import { DEV_AUTH, DEV_EMAIL_KEY } from "../api";
import { useLogout } from "../auth";
import { useCan, useMe } from "../me";
import { EmailStatus } from "./email-status";

type NavItem = { href: string; label: string; icon: LucideIcon; need?: Permission };

/** Grouped by who uses them: floor pages come first so the factory crew sees only what they need. */
const GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: "Floor",
    items: [
      { href: "/rolls", label: "Rolls", icon: Cylinder },
      { href: "/cut", label: "To sew", icon: Scissors },
      { href: "/summit", label: "Summit", icon: Truck },
      { href: "/inventory", label: "Inventory", icon: Boxes },
    ],
  },
  {
    label: "Office",
    items: [
      { href: "/orders", label: "Orders", icon: ReceiptText, need: "orders" },
      { href: "/customers", label: "Customers", icon: Users, need: "orders" },
      { href: "/inbox", label: "Inbox", icon: Inbox, need: "invoices:review" },
    ],
  },
  {
    label: "Admin",
    items: [
      { href: "/settings", label: "Settings", icon: Settings, need: "settings" },
      { href: "/users", label: "Users", icon: UserCog, need: "users" },
    ],
  },
];

/**
 * App frame: a navy sidebar that is always docked on desktop (≥1024px) and
 * slides in from the left on phones and tablets when the Menu button is tapped.
 */
export function Shell({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  // Remember which page the drawer was opened on: navigating anywhere closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (v: boolean) => setOpenOn(v ? pathname : null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpenOn(null);
        menuButton.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panel.current?.querySelector<HTMLElement>("a[aria-current=page], a")?.focus();
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = overflow;
    };
  }, [open]);

  return (
    <div className="min-h-screen lg:pl-72">
      <header className="sticky top-0 z-30 flex h-16 items-center gap-3 bg-brand px-3 text-white shadow-[0_1px_0_rgb(255_255_255/0.08)] lg:hidden">
        <button
          ref={menuButton}
          type="button"
          onClick={() => setOpen(true)}
          aria-expanded={open}
          aria-controls="sidebar"
          className="flex h-12 items-center gap-2 rounded-xl bg-white/10 pr-4 pl-3 text-lg font-semibold active:bg-white/20"
        >
          <Menu className="size-6" aria-hidden />
          Menu
        </button>
        <Wordmark className="ml-auto pr-1" />
      </header>

      {/* Scrim behind the drawer on small screens. */}
      <div
        aria-hidden
        onClick={() => setOpen(false)}
        className={clsx(
          "fixed inset-0 z-40 bg-brand-strong/60 transition-opacity duration-200 lg:hidden",
          open ? "opacity-100" : "pointer-events-none opacity-0",
        )}
      />

      <aside
        id="sidebar"
        ref={panel}
        aria-label="Main menu"
        className={clsx(
          "fixed inset-y-0 left-0 z-50 flex w-[min(20rem,86vw)] flex-col bg-brand text-white transition-[translate,visibility] duration-200 ease-out lg:w-72 lg:translate-x-0 lg:visible",
          open ? "translate-x-0 visible" : "invisible -translate-x-full",
        )}
      >
        <div className="flex h-16 shrink-0 items-center justify-between px-5 lg:h-20">
          <Wordmark />
          <button
            type="button"
            onClick={() => {
              setOpen(false);
              menuButton.current?.focus();
            }}
            className="-mr-2 flex size-12 items-center justify-center rounded-xl active:bg-white/15 lg:hidden"
            aria-label="Close menu"
          >
            <X className="size-7" aria-hidden />
          </button>
        </div>
        <NavLinks />
        <Account />
      </aside>

      <main className="mx-auto max-w-6xl px-4 pt-5 pb-16 sm:px-6 lg:px-10 lg:pt-10">{children}</main>
    </div>
  );
}

function Wordmark({ className }: { className?: string }) {
  return (
    <Link to="/rolls" className={clsx("flex flex-col leading-none", className)}>
      <span className="text-[1.0625rem] font-bold tracking-tight">LakeMat</span>
      <span className="mt-1 text-sm font-semibold text-accent">Factory</span>
    </Link>
  );
}

function NavLinks() {
  const can = useCan();
  return (
    <nav className="flex-1 overflow-y-auto px-3 pb-4">
      {GROUPS.map((g) => {
        const items = g.items.filter((i) => !i.need || can(i.need));
        if (items.length === 0) return null;
        return (
          <div key={g.label} className="mt-4 first:mt-1">
            <h2 className="px-3 pb-1.5 text-sm font-semibold text-white/55">{g.label}</h2>
            <ul className="flex flex-col gap-1">
              {items.map(({ href, label, icon: Icon }) => (
                <li key={href}>
                  <NavLink
                    to={href}
                    className={({ isActive }) =>
                      clsx(
                        "relative flex h-14 items-center lg:h-12 gap-4 rounded-xl pr-3 pl-4 text-lg font-semibold",
                        isActive
                          ? "bg-white text-brand"
                          : "text-white/85 hover:bg-white/10 hover:text-white active:bg-white/15",
                      )
                    }
                  >
                    {({ isActive }) => (
                      <>
                        {isActive && <span className="absolute inset-y-2 left-0 w-1.5 rounded-full bg-accent" aria-hidden />}
                        <Icon className={clsx("size-6 shrink-0", isActive && "text-accent")} strokeWidth={2.25} aria-hidden />
                        {label}
                      </>
                    )}
                  </NavLink>
                </li>
              ))}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

function Account() {
  const me = useMe();
  const logout = useLogout();
  return (
    <div className="shrink-0 border-t border-white/15 px-4 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
      <div className="mb-3 empty:hidden">
        <EmailStatus />
      </div>
      {DEV_AUTH ? (
        <DevUserSwitch email={me?.email} />
      ) : (
        me && (
          <div className="min-w-0 px-1">
            <div className="truncate text-base font-semibold" title={me.email}>
              {me.email}
            </div>
            <div className="text-sm text-white/65">{ROLE_LABEL[me.role]}</div>
          </div>
        )
      )}
      {logout && (
        <button
          type="button"
          onClick={logout}
          className="mt-3 flex h-12 w-full items-center gap-3 rounded-xl px-3 text-base font-semibold text-white/85 ring-1 ring-white/25 hover:bg-white/10 hover:text-white"
        >
          <LogOut className="size-5" aria-hidden />
          Log out
        </button>
      )}
    </div>
  );
}

/** Local dev only: act as another email to try out roles. */
function DevUserSwitch({ email }: { email?: string }) {
  return (
    <form
      className="flex flex-col gap-1"
      onSubmit={(e) => {
        e.preventDefault();
        const v = String(new FormData(e.currentTarget).get("email") ?? "").trim();
        if (v) localStorage.setItem(DEV_EMAIL_KEY, v);
        else localStorage.removeItem(DEV_EMAIL_KEY);
        window.location.reload();
      }}
    >
      <label htmlFor="dev-email" className="text-sm text-white/65">
        Dev: acting as (Enter to switch)
      </label>
      <input
        id="dev-email"
        name="email"
        key={email}
        defaultValue={email}
        className="h-11 w-full rounded-lg border border-white/30 bg-white/5 px-3 text-base text-white"
      />
    </form>
  );
}

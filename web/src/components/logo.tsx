import clsx from "clsx";

import logo from "../assets/lacey-factory-logo.webp";

/** Orange and cyan: needs a dark (navy) background. Set the height with className. */
export function Logo({ className }: { className?: string }) {
  return <img src={logo} alt="Lacey Factory" width={480} height={337} className={clsx("w-auto", className)} />;
}

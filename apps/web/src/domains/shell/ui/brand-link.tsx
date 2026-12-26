import { Link } from "@tanstack/react-router";

import { Row } from "~/ui/surfaces/row";

// Localhost shows a hot-magenta variant so the dev tab/navbar is obvious among
// prod tabs (matches the conditional favicon in __root.tsx).
export const LOGO_SRC = import.meta.env.DEV
  ? "/favicon-dev.svg"
  : "/favicon.svg";

/** The Cubby mark in the public header and the phone Today bar. */
export function BrandLink() {
  return (
    <Link to="/" className="flex min-h-11 shrink-0 items-center md:min-h-0">
      <Row align="center" gap="sm">
        <img src={LOGO_SRC} alt="" className="size-5" />
        <span className="self-center font-heading text-base font-semibold tracking-[-0.025em] whitespace-nowrap text-foreground-strong">
          Cubby
        </span>
      </Row>
    </Link>
  );
}

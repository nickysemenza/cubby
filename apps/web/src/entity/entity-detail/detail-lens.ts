import {
  type DetailLens,
  detailLensSchema,
} from "@cubby/schemas/entity-definitions/definition-constants";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";
import { z } from "zod";

import { useHydrated } from "~/lib/hooks/use-hydrated";
import { useLocalStorage } from "~/lib/hooks/use-local-storage";
import { useScopedHotkeys } from "~/lib/hooks/use-scoped-hotkeys";

const LENS_PARAM = "lens";
const lensSearch = z.looseObject({
  [LENS_PARAM]: detailLensSchema.optional().catch(undefined),
});
const stickyLens = detailLensSchema.nullable();

/** The per-entity-kind sticky choice; a per-viewer convenience only. */
const stickyKey = (entity: string) => `cubby.detail-lens.${entity}`;

/**
 * A record page's lens, `summary` or `record`, and the switch between them.
 *
 * Resolution: a band fragment (`#purchases`) always opens Full Record so
 * every shared deep link keeps working; then an explicit `?lens=`; then the
 * member's last choice for this entity kind; then the entity's declared
 * default. The fragment and the sticky choice apply after hydration, so the
 * server and first client render agree.
 *
 * Switching replaces the history entry (Back leaves the record rather than
 * bouncing between lenses) and drops `?lens=` when it names the default.
 * `V` toggles the lens anywhere on the page outside fields and dialogs.
 */
export function useDetailLens(entity: string, defaultLens: DetailLens) {
  const hydrated = useHydrated();
  const navigate = useNavigate();
  const param = useLocation({
    select: (location) => lensSearch.safeParse(location.search).data?.lens,
  });
  const hash = useLocation({
    select: (location) => location.hash.replace(/^#/u, ""),
  });
  const [sticky, setSticky] = useLocalStorage(
    stickyKey(entity),
    stickyLens,
    null,
  );
  const lens: DetailLens =
    hydrated && hash !== ""
      ? "record"
      : (param ?? (hydrated ? sticky : null) ?? defaultLens);

  const setLens = useCallback(
    (next: DetailLens, sectionId?: string) => {
      setSticky(next);
      const url = new URL(window.location.href);
      if (next === defaultLens) url.searchParams.delete(LENS_PARAM);
      else url.searchParams.set(LENS_PARAM, next);
      // A fragment means Full Record; Summary never keeps one.
      const fragment = next === "record" && sectionId ? `#${sectionId}` : "";
      void navigate({
        href: `${url.pathname}${url.search}${fragment}`,
        replace: true,
        resetScroll: false,
        hashScrollIntoView: false,
      });
    },
    [defaultLens, navigate, setSticky],
  );

  useScopedHotkeys((event) => {
    if (event.key !== "v" && event.key !== "V") return false;
    if (event.shiftKey || event.repeat) return false;
    setLens(lens === "summary" ? "record" : "summary");
    return true;
  });

  return { lens, setLens };
}

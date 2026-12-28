import {
  PAGE_MACHINERY_IDS,
  RETAINED_SECTION_ALIASES,
  type PageSurface,
  type ResolvedRecordPage,
  sectionsOn,
} from "@cubby/schemas/record-page";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { browserEntityDetailLink } from "~/entity/entity-identity";
import { useHydrated } from "~/lib/hooks/use-hydrated";
import { landOn } from "~/ui/data-ink/table/indexed-sections";

import type { GenericDetailEntity } from "../detail-record";

/**
 * A section's full view has its own fragment: `#tab:products`. A list widened
 * to deeper levels says so, `#tab:products:descendants`, because the record's
 * own rows alone may leave no full view to open.
 */
const TAB_PREFIX = "tab:";
const WITH_DESCENDANTS = ":descendants";
export const fullViewTarget = (section: string, descendants = false) =>
  `${TAB_PREFIX}${section}${descendants ? WITH_DESCENDANTS : ""}`;

/** Fragments written before the generic sections took their own ids. */
const RENAMED: Readonly<Record<string, string>> = RETAINED_SECTION_ALIASES;

/** What "How Cubby knows this" holds; a link to either opens it. */
const MACHINERY_IDS: ReadonlySet<string> = new Set(PAGE_MACHINERY_IDS);

/** What a fragment asks for. `section` waits for the plan to say which tab. */
export type PageVisit =
  | { kind: "overview" | "all" | "machinery" | "gaps" }
  | { kind: "full"; id: string; descendants: boolean }
  | { kind: "section"; id: string };

interface PageLink {
  visit: PageVisit;
  /** DOM ids to focus, best first. */
  land: readonly string[];
}

/**
 * Keeps the target in place while sections above it load, until the reader
 * moves. A part its section has yet to draw takes over once it is there.
 */
function holdInPlace(
  target: HTMLElement,
  region: HTMLElement,
  better: () => HTMLElement | undefined,
) {
  if (typeof ResizeObserver === "undefined") return;
  let held = target;
  const observer = new ResizeObserver(() => {
    const next = better();
    if (next && next !== held) {
      held = next;
      landOn(held);
    } else held.scrollIntoView({ behavior: "instant", block: "start" });
  });
  const moves = ["wheel", "touchmove", "keydown", "pointerdown"] as const;
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const move of moves) window.removeEventListener(move, stop);
  };
  const timer = setTimeout(stop, 4_000);
  for (const move of moves)
    window.addEventListener(move, stop, { passive: true });
  observer.observe(region);
  return stop;
}

const drawn = (element: HTMLElement) => element.getClientRects().length > 0;

/**
 * Which part of a record page is open, from the URL fragment. A link opens
 * the tab or fold that holds its section, waits for it to be drawn, then
 * focuses it: on a cold load, on back and forward, and when the same link is
 * followed twice. An inspector keeps this to itself, because the fragment
 * belongs to the page behind it, and sends what it does not draw to the
 * record's full page.
 */
export function usePageLinks({
  entity,
  recordId,
  page,
  surface,
  extra,
  allTarget,
  workspace,
  domId,
  anchorOf,
}: {
  entity: GenericDetailEntity;
  recordId: string;
  page: Pick<ResolvedRecordPage, "sections">;
  surface: PageSurface;
  /** A view the page adds beside its resolved sections. */
  extra?: string;
  /** Focus target when opening `#all` (e.g. the tabpanel), so focus never drops. */
  allTarget?: string;
  workspace: RefObject<HTMLElement | null>;
  domId: (id: string) => string;
  /** What draws a quality check's own anchor. */
  anchorOf: (hash: string) => PageVisit | null;
}) {
  const hydrated = useHydrated();
  const navigate = useNavigate();
  const router = useRouter();
  const hash = useLocation({
    select: (location) => location.hash.replace(/^#/u, ""),
  });
  const owner = surface === "page";
  const [visit, setVisit] = useState<PageVisit>({ kind: "overview" });
  const landing = useRef<readonly string[] | null>(null);
  const waiting = useRef<(() => void) | undefined>(undefined);
  const held = useRef<(() => void) | undefined>(undefined);
  /** Whether the next fragment change moves focus; links do, tabs keep it. */
  const quiet = useRef(false);

  const resolve = (target: string): PageLink | null => {
    if (target === "" || target === "overview")
      return { visit: { kind: "overview" }, land: [] };
    if (target === "all")
      return { visit: { kind: "all" }, land: allTarget ? [allTarget] : [] };
    if (MACHINERY_IDS.has(target))
      return { visit: { kind: "machinery" }, land: [domId(target)] };
    if (target.startsWith(TAB_PREFIX)) {
      const descendants = target.endsWith(WITH_DESCENDANTS);
      const id = target.slice(
        TAB_PREFIX.length,
        descendants ? -WITH_DESCENDANTS.length : undefined,
      );
      return { visit: { kind: "full", id, descendants }, land: [domId(id)] };
    }
    const id = RENAMED[target] ?? target;
    if (id === extra || page.sections.some((section) => section.id === id))
      return { visit: { kind: "section", id }, land: [domId(id)] };
    const behind = anchorOf(target);
    return behind === null
      ? null
      : {
          visit: behind,
          land: "id" in behind ? [target, domId(behind.id)] : [target],
        };
  };
  /** Whether this surface can show the target; an inspector has no tabs. */
  const holds = (target: string): boolean => {
    if (owner) return true;
    const visit = resolve(target)?.visit;
    if (visit === undefined || visit.kind === "all" || visit.kind === "full")
      return false;
    if (visit.kind !== "section") return true;
    return sectionsOn(page, surface).some(
      (section) => section.id === visit.id && !section.tab,
    );
  };
  const follow = (target: string, focus: boolean) => {
    waiting.current?.();
    waiting.current = undefined;
    const link = resolve(target);
    if (link === null) {
      // Not a section: keep waiting for an element that may mount later.
      if (owner && focus && target !== "") landing.current = [target];
      return;
    }
    setVisit(link.visit);
    landing.current = focus && link.land.length > 0 ? link.land : null;
  };
  const latest = useRef({ follow, holds, hash, anchorOf });
  useEffect(() => {
    latest.current = { follow, holds, hash, anchorOf };
  });

  // The fragment decides on arrival and on every change, back and forward too.
  const arrived = useRef(false);
  useEffect(() => {
    if (!hydrated) return;
    const first = !arrived.current;
    arrived.current = true;
    if (first && hash === "") return;
    if (!owner && latest.current.anchorOf(hash) === null) return;
    // A tab that is only reopened, by a reload or by Back, takes no focus.
    const focus = !quiet.current && !(first && hash.startsWith(TAB_PREFIX));
    quiet.current = false;
    latest.current.follow(hash, focus);
  }, [hydrated, hash, owner]);

  // The router ignores a link to the fragment it is already on.
  useEffect(() => {
    if (!owner) return;
    const again = (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)
        return;
      const link =
        event.target instanceof Element
          ? event.target.closest<HTMLAnchorElement>("a[href]")
          : null;
      if (
        link &&
        link.hash.length > 1 &&
        link.pathname === window.location.pathname &&
        link.hash.slice(1) === latest.current.hash
      )
        latest.current.follow(latest.current.hash, true);
    };
    document.addEventListener("click", again);
    return () => document.removeEventListener("click", again);
  }, [owner]);

  // After every render: the target may only now have its tab, fold or place,
  // or it may mount asynchronously after a lazy chunk or query resolves.
  useEffect(() => {
    const root = workspace.current;
    if (landing.current === null || !root) return;
    const wanted = landing.current;
    const best = () =>
      wanted
        .map((id) => document.getElementById(id))
        .find(
          (element): element is HTMLElement =>
            element !== null && root.contains(element) && drawn(element),
        );
    const land = (element: HTMLElement) => {
      landing.current = null;
      waiting.current?.();
      waiting.current = undefined;
      held.current?.();
      landOn(element);
      held.current = holdInPlace(element, root, best);
    };
    const target = best();
    if (target) {
      land(target);
      return;
    }
    if (typeof MutationObserver === "undefined") return;
    waiting.current?.();
    const observer = new MutationObserver(() => {
      const mounted = best();
      if (mounted) land(mounted);
    });
    const timer = setTimeout(() => {
      stop();
      if (landing.current === wanted) landing.current = null;
    }, 10_000);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
    };
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden", "id", "style", "class"],
    });
    waiting.current = stop;
  });
  useEffect(
    () => () => {
      waiting.current?.();
      held.current?.();
    },
    [],
  );

  const open = useCallback(
    (target: string, { focus = true, replace = false } = {}) => {
      if (!latest.current.holds(target)) {
        void navigate({
          ...browserEntityDetailLink(entity, recordId),
          hash: target,
        });
        return;
      }
      if (!owner || latest.current.hash === target) {
        latest.current.follow(target, focus);
        return;
      }
      quiet.current = !focus;
      void navigate({
        to: ".",
        search: true,
        hash: target,
        replace,
        resetScroll: false,
        hashScrollIntoView: false,
      });
    },
    [navigate, owner, entity, recordId],
  );
  /** Where a link to the target leads when it is opened elsewhere. */
  const hrefOf = useCallback(
    (target: string) =>
      owner
        ? `#${target}`
        : router.buildLocation({
            ...browserEntityDetailLink(entity, recordId),
            hash: target,
          }).href,
    [router, owner, entity, recordId],
  );
  return { visit, open, hrefOf };
}

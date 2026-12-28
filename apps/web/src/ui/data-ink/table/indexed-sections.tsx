import { useLocation } from "@tanstack/react-router";
import { cn } from "cn";
import {
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
} from "react";

import { useHydrated } from "~/lib/hooks/use-hydrated";
import { formatCount } from "~/lib/number-format";
import { Unfolded } from "~/ui/surfaces/disclosure";

import "./record-workspace.css";

/**
 * One titled, anchored band: a gutter (title, count, actions) beside its
 * content, or a one-line dashed ghost cell when it holds nothing. Nothing
 * folds: every band's content is on the page.
 */
export interface IndexedSection {
  /** Stable DOM id and fragment. */
  id: string;
  title: string;
  /** Quiet line over the content. */
  description?: ReactNode;
  content: ReactNode;
  /** The gutter's commands. */
  headerAction?: ReactNode;
  /** Nothing to show: the band is a ghost. */
  empty?: boolean;
  /** Row count for rows already loaded; async lists report theirs through
   * `useSectionCount`. */
  count?: number;
  /** Still loading: one quiet line, content not mounted. */
  pending?: boolean;
  /** The section has no title of its own: no gutter. */
  bare?: boolean;
  /** Sits side by side with an adjacent paired band, in reading order. */
  pairs?: boolean;
}

/** A group heading and its bands. */
export interface IndexedSectionGroup {
  id: string;
  title: string;
  sections: IndexedSection[];
}

const SectionCountContext = createContext<
  ((count: number | undefined) => void) | null
>(null);

/** Reports loaded rows to the enclosing band's gutter; pending reads report
 * undefined. Outside a band it is a safe no-op. */
export function useSectionCount(count: number | undefined) {
  const setCount = useContext(SectionCountContext);
  useEffect(() => {
    setCount?.(count);
    return () => setCount?.(undefined);
  }, [setCount, count]);
}

/** A band with nothing to show: a ghost cell, whatever its declaration. */
const isEmpty = (section: IndexedSection, count = section.count) =>
  section.empty === true || count === 0 || section.content == null;

/**
 * The bands drawn at half width: consecutive paired bands, two by two. One
 * without a partner takes the full width, and a band never moves ahead of one
 * declared before it.
 */
function halfBands(sections: readonly IndexedSection[]): ReadonlySet<string> {
  const pairs = (section: IndexedSection | undefined) =>
    section?.pairs === true && !section.pending && !isEmpty(section);
  const half = new Set<string>();
  for (let index = 0; index + 1 < sections.length; index++) {
    const [section, partner] = [sections[index], sections[index + 1]];
    if (!section || !partner || !pairs(section) || !pairs(partner)) continue;
    half.add(section.id).add(partner.id);
    index++;
  }
  return half;
}

/**
 * One band. Its content sits on the band grid's single left edge beside the
 * gutter; while the band column (`record-bands`) is under 47.5rem the gutter
 * is a stacked header over the content. The element tree never changes with
 * state, so a band turning into a ghost keeps its content's state.
 */
function SectionBand({
  section,
  half,
}: {
  section: IndexedSection;
  half: boolean;
}) {
  const [reported, setReported] = useState<number | undefined>(undefined);
  const count = section.count ?? reported;
  const waiting = section.pending === true && count === undefined;
  const empty = isEmpty(section, count);
  const ghost = !section.bare && (empty || waiting);
  const titleId = `${section.id}-title`;
  return (
    <section
      id={section.id}
      tabIndex={-1}
      aria-labelledby={section.bare ? undefined : titleId}
      aria-label={section.bare ? section.title : undefined}
      aria-busy={waiting || undefined}
      data-detail-section
      data-section-title={section.title}
      data-band={
        section.bare ? "bare" : waiting ? "pending" : ghost ? "ghost" : "band"
      }
      data-span={ghost ? "ghost" : half ? "half" : "full"}
      hidden={empty && !waiting && (section.bare || !section.headerAction)}
      className="record-band"
    >
      {section.bare ? null : (
        <header className="record-band-gutter">
          <h3 id={titleId} className="record-band-title">
            {section.title}
          </h3>
          <span className="record-band-count">
            {waiting ? (
              <output>Loading…</output>
            ) : ghost ? (
              "None"
            ) : count !== undefined ? (
              formatCount(count)
            ) : null}
          </span>
          {section.headerAction != null ? (
            <div className="record-band-actions">{section.headerAction}</div>
          ) : null}
        </header>
      )}
      <div className="record-band-body" hidden={ghost}>
        {section.description != null ? (
          <p className="record-band-caption">{section.description}</p>
        ) : null}
        <SectionCountContext value={setReported}>
          <Unfolded>
            {section.empty || waiting ? null : section.content}
          </Unfolded>
        </SectionCountContext>
      </div>
    </section>
  );
}

/** Scrolls a section into view, moves focus to it and marks it briefly. */
export function landOn(target: HTMLElement) {
  target.scrollIntoView({ behavior: "instant", block: "start" });
  target.focus({ preventScroll: true });
  // The instant jump needs a landmark: its destination fades from the info tint.
  if (!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches)
    target.animate?.(
      [
        { backgroundColor: "var(--brand-info-surface)" },
        { backgroundColor: "transparent" },
      ],
      { duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
}

/**
 * One continuous page of grouped bands: Settings, Account, the analytical
 * pages and the Work queue's Summary. Each group is a sheet of bands on one
 * gutter edge, and the gutter titles are the page's only index: every band is
 * open, and a fragment selects one. A lone group's heading is for assistive
 * technology only; the page title already names it.
 */
export function IndexedSections({ groups }: { groups: IndexedSectionGroup[] }) {
  const root = useRef<HTMLDivElement>(null);
  const hydrated = useHydrated();
  const hash = useLocation({ select: (location) => location.hash });
  // A fragment selects a band; an unknown one leaves the page readable.
  useEffect(() => {
    if (!hydrated || !hash) return;
    const target = document.getElementById(hash.replace(/^#/u, ""));
    if (target && root.current?.contains(target)) landOn(target);
  }, [hydrated, hash]);
  return (
    <div ref={root} className="@container/record min-w-0">
      <div className="record-band-groups">
        {groups.map((group) => {
          const half = halfBands(group.sections);
          return (
            <section
              key={group.id}
              id={group.id}
              tabIndex={-1}
              aria-labelledby={`${group.id}-heading`}
              data-detail-group
              className="record-band-group"
            >
              <h2
                id={`${group.id}-heading`}
                className={cn(
                  "record-band-group-title",
                  groups.length === 1 && "sr-only",
                )}
              >
                {group.title}
              </h2>
              <div className="record-bands">
                {group.sections.map((section) => (
                  <SectionBand
                    key={section.id}
                    section={section}
                    half={half.has(section.id)}
                  />
                ))}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}

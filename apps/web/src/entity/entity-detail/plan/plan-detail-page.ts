import {
  PAGE_HEADER,
  PAGE_LIMITS,
  sectionShows,
  sectionsOn,
  type OutputKey,
  type PageSurface,
  type ResolvedRecordPage,
  type ResolvedSection,
  type SectionBody,
} from "@cubby/schemas/record-page";

/**
 * Lays out one record page. Pure and synchronous: the caller says how far each
 * read has got and which actions the member may take, and draws what comes
 * back. No renderer decides on its own whether a section shows.
 */

/** How far one read has got. Only `empty`, or a count of 0 without error, can hide a section. */
export type ReadLoad =
  | { state: "pending" }
  | {
      state: "error";
      /** An earlier read found another page, so the full view stays open. */
      hasMore?: boolean;
    }
  | {
      state: "empty";
      /** Nothing to list, but the report still states a figure ("0 changed"). */
      figure?: boolean;
    }
  | {
      state: "ready";
      /** Left out when nobody knows it: never a reason to draw 0. */
      count?: number;
      /** Something is asked about this output, so a count of 0 stays in place. */
      kept?: boolean;
      /** True when a paged list has another page beyond the overview slice. */
      hasMore?: boolean;
      /** True when a refresh failed while cached content remains visible. */
      error?: boolean;
    };

export interface DetailPageInput {
  page: ResolvedRecordPage;
  surface: PageSurface;
  /** `undefined` counts as pending. A `view:` output its component loads itself can stay so. */
  loadOf: (output: OutputKey) => ReadLoad | undefined;
  /**
   * What this member may do to this record now: record verbs, section actions,
   * `create:<entity>` and `include-descendants`.
   */
  can: (action: string) => boolean;
  /** Whether this record has a custom section at all; one it lacks takes no tab, slot or link in More. */
  applies?: (sectionId: string) => boolean;
  /** The opening order a workflow section uses. Fixed by the caller for the visit. */
  opening?: "live" | "finished";
  /** An empty section to show anyway: a link named it, or More's Add opened it. */
  reveal?: string;
}

/** Details and Connected arrive with what is left for them on this surface. */
type PlannedBody =
  | Exclude<SectionBody, { kind: "details" | "connected" }>
  | { kind: "details"; fields: readonly string[] }
  | {
      kind: "connected";
      relations: readonly string[];
      views: readonly string[];
    };

/** The curated connection views no other section of this surface draws. */
export const connectedViews = (
  page: ResolvedRecordPage,
  surface: PageSurface,
): string[] =>
  (page.remainder[surface].indirect ?? []).map((output) =>
    output.slice("records:".length),
  );

export interface PlannedSection {
  id: string;
  title: string;
  state: ReadLoad["state"];
  body: PlannedBody;
  /** Failed reads to offer a retry for, even beside content that loaded. */
  retry: readonly OutputKey[];
  count: number | null;
  /** The most rows, tiles or lines to draw here, applied by `overviewRows`; null draws everything. */
  rows: number | null;
  /** Where the rest is: this section's tab, or the full page from an inspector. */
  viewAll: "tab" | "record" | null;
  folded: boolean;
  /** Allowed actions to offer while the section is empty. */
  emptyActions: readonly string[];
  /** Set on a workflow section only. */
  opening: "live" | "finished" | null;
}

export type MoreItem =
  /** A tab past the limit, or a tab-only section named in an inspector, empty or not. */
  | { kind: "section"; id: string; title: string }
  /** An empty section with an action; choosing it reveals the section. */
  | { kind: "add"; id: string; title: string; actions: readonly string[] }
  /** Every section on one page, for the browser's own search. */
  | { kind: "all" };

interface LinkTarget {
  /** `record`: only the full page has it. `hidden`: pass its id as `reveal`. */
  place: "header" | "main" | "side" | "tab" | "record" | "hidden";
  /** Unfold it before focusing. */
  folded: boolean;
}

export interface DetailPagePlan {
  header: { draws: readonly OutputKey[]; actions: readonly string[] };
  main: readonly PlannedSection[];
  side: readonly PlannedSection[];
  /** After Overview, which is always first and not listed. */
  tabs: readonly PlannedSection[];
  /** Tabs past the limit: the same full view, reached from More. */
  moreTabs: readonly PlannedSection[];
  more: readonly MoreItem[];
  /** Every section on this surface, plus `header`. */
  linkTargets: Readonly<Record<string, LinkTarget>>;
  /** Empty sections drawn nowhere. The page keeps the ones that watch their own read. */
  hidden: readonly PlannedSection[];
}

/** Holding back this few rows or fewer costs more than drawing them. */
const SPARE_ROWS = 4;

/**
 * How many of `total` rows an overview limited to `limit` draws; null draws
 * them all. The one rule for held-back rows: the planner offers View all by
 * it, and every list cuts its rows and says so by it. An unknown total holds.
 */
export const overviewRows = (
  limit: number | null,
  total: number | null | undefined,
): number | null =>
  limit === null || (total != null && total <= limit + SPARE_ROWS)
    ? null
    : limit;

/**
 * How many rows an overview list reads: every row the rule could draw, so a
 * list that turns out to fit needs no second read and never grows on screen.
 */
export const overviewReadSize = (limit: number) => limit + SPARE_ROWS;

const MAIN_ORDER = ["answer", "content", "evidence"] as const;

const settle = (load: ReadLoad | undefined): ReadLoad => {
  if (load === undefined) return { state: "pending" };
  if (load.state === "ready" && load.count === 0 && !load.kept)
    return load.error ? { state: "error" } : { state: "empty" };
  return load;
};

const hasError = (load: ReadLoad): boolean =>
  load.state === "error" || (load.state === "ready" && load.error === true);

/** Ready beats error beats pending: only a section with nothing left to come is empty. */
const combine = (loads: readonly ReadLoad[]): ReadLoad["state"] =>
  (["ready", "error", "pending"] as const).find((state) =>
    loads.some((load) => load.state === state),
  ) ?? "empty";

export const planDetailPage = (input: DetailPageInput): DetailPagePlan => {
  const { page, surface, can } = input;
  const sections = sectionsOn(page, surface);
  const load = (output: OutputKey) => settle(input.loadOf(output));
  /** A figure is its report's number, which can outlast the report's rows. */
  const figureLoad = (output: OutputKey): ReadLoad => {
    const read = load(output);
    return read.state === "empty" && read.figure ? { state: "ready" } : read;
  };

  const bodyOf = ({ body }: ResolvedSection): PlannedBody => {
    switch (body.kind) {
      case "details":
        return { kind: "details", fields: page.remainder[surface].fields };
      case "connected":
        return {
          kind: "connected",
          relations: page.remainder[surface].relations,
          views: connectedViews(page, surface),
        };
      case "figures":
        return {
          kind: "figures",
          figures: body.figures.filter(
            ({ output }) => figureLoad(output).state !== "empty",
          ),
        };
      default:
        return body;
    }
  };

  const planned = (section: ResolvedSection): PlannedSection => {
    const shows = sectionShows(page, section, surface);
    // A table's own output comes first; the facts drawn above it follow.
    const [rowsOf] = section.body.kind === "figures" ? [] : section.draws;
    const rows = rowsOf === undefined ? null : load(rowsOf);
    const count = rows?.state === "ready" ? (rows.count ?? null) : null;
    const { keep, offer } = section.empty;
    // A photo strip's full view is a gallery, not the same rows continued.
    const held =
      count !== null &&
      (section.body.kind === "photos"
        ? section.limit !== null && count > section.limit
        : overviewRows(section.limit, count) !== null);
    const overflows =
      held ||
      ((rows?.state === "ready" || rows?.state === "error") &&
        rows.hasMore === true);
    return {
      id: section.id,
      title: section.title,
      state: combine(
        shows.map(section.body.kind === "figures" ? figureLoad : load),
      ),
      body: bodyOf(section),
      retry: [...shows, ...section.reads].filter((output) =>
        hasError(load(output)),
      ),
      count,
      rows: section.limit,
      viewAll: overflows ? (surface === "inspector" ? "record" : "tab") : null,
      folded: section.folded,
      emptyActions: [
        ...new Set([...(keep === null ? [] : [keep]), ...offer]),
      ].filter(can),
      opening:
        section.body.kind === "custom" && section.body.workflow
          ? (input.opening ?? null)
          : null,
    };
  };

  const main = new Map<string, PlannedSection[]>(
    MAIN_ORDER.map((weight) => [weight, []]),
  );
  const side: PlannedSection[] = [];
  const tabs: PlannedSection[] = [];
  const more: MoreItem[] = [];
  const hidden: PlannedSection[] = [];
  const linkTargets: Record<string, LinkTarget> = {
    [PAGE_HEADER]: { place: "header", folded: false },
  };

  for (const section of sections) {
    const plan = planned(section);
    const { id, title } = plan;
    const place = (where: LinkTarget["place"]) => {
      linkTargets[id] = {
        place: where,
        folded: where !== "tab" && plan.folded,
      };
    };
    const { body, empty } = section;
    if (body.kind === "custom" && input.applies?.(id) === false) {
      place("hidden");
      hidden.push(plan);
      continue;
    }
    const stays =
      plan.state !== "empty" ||
      // An answer report stays in the main column to show its own empty sentence.
      (body.kind === "report" && section.weight === "answer") ||
      // A workflow owner stays mounted, so its drafts survive a quiet moment.
      (body.kind === "custom" && body.workflow) ||
      input.reveal === id ||
      (empty.keep !== null && can(empty.keep));
    // An inspector never draws a tab-only section, so its Add has nowhere to open here.
    const elsewhere = section.tab && surface === "inspector";
    if (!stays) {
      place("hidden");
      hidden.push(plan);
      if (plan.emptyActions.length === 0) continue;
      if (elsewhere) more.push({ kind: "section", id, title });
      else more.push({ kind: "add", id, title, actions: plan.emptyActions });
      continue;
    }
    if (elsewhere) {
      place("record");
      more.push({ kind: "section", id, title });
      continue;
    }
    if (section.tab || plan.viewAll === "tab")
      tabs.push({ ...plan, rows: null, viewAll: null, folded: false });
    if (section.tab) {
      place("tab");
    } else if (section.weight === "reference") {
      place("side");
      side.push(plan);
    } else {
      place("main");
      main.get(section.weight)?.push(plan);
    }
  }

  const moreTabs = tabs.splice(PAGE_LIMITS.tabs - 1);
  return {
    header: { draws: page.header.draws, actions: page.actions.filter(can) },
    main: MAIN_ORDER.flatMap((weight) => main.get(weight) ?? []),
    side,
    tabs,
    moreTabs,
    more: [
      ...moreTabs.map(({ id, title }) => ({
        kind: "section" as const,
        id,
        title,
      })),
      ...more,
      ...(surface === "inspector" ? [] : [{ kind: "all" as const }]),
    ],
    linkTargets,
    hidden,
  };
};

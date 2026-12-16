import type { Progress } from "@cubby/recipebridge/cookbook";
import type {
  CookbookExtraction,
  CookbookRunReport,
} from "@cubby/schemas/cookbook";
import type { RunShortcode } from "@cubby/schemas/identifiers";
import type { CookbookBundleManifest } from "@cubby/schemas/import-recipe";

import type { CountedProgressState } from "~/ui/primitives/progress-eta";

/** Result of importing a single recipe into the DB. */
export type ImportResult =
  | { status: "importing" }
  | { status: "done"; id: string; hasImage?: boolean }
  | { status: "error"; message: string };

/** Photo work is independent from recipe persistence, so a failed photo can retry alone. */
export type PhotoResult =
  | { status: "ready" }
  | { status: "pending" }
  | {
      status: "attached" | "reused" | "skipped-existing";
      cleanupWarning?: string;
    }
  | { status: "missing-bytes"; message: string }
  | { status: "error"; message: string; cleanupWarning?: string };

/**
 * A cost/time estimate taken before the first model call. Copied out of the
 * crate's `Estimate` (a wasm-owned object) into plain values for rendering.
 */
export type BookEstimate = {
  chunks: number;
  lines: number;
  inputTokens: number;
  outputTokens: number;
  costLow: number;
  costHigh: number;
  wallMsLow: number;
  wallMsHigh: number;
  ladder: string[];
  concurrency: number;
  assumptions: string[];
};

/** Ordered stages shown on the book extraction card's progress strip. */
export type ExtractStageKey =
  | "open"
  | "triage"
  | "extract"
  | "images"
  | "ready";

/** Live counters tracked across section triage, chunk extraction, and image triage. */
export type ExtractLiveState = {
  /** True while waiting on `startCookbookExtractionRun` before WASM runs. */
  startingRun: boolean;
  /** Currently active mid-pipeline stage driven by RPC callbacks and WASM progress. */
  activeStage: "triage" | "extract" | "images";
  triage: {
    done: number;
    total: number;
    inFlight: number;
    started: boolean;
    startedAtMs?: number;
    updatedAtMs?: number;
  };
  images: {
    done: number;
    total: number;
    inFlight: number;
    started: boolean;
    startedAtMs?: number;
    updatedAtMs?: number;
  };
  /** Latest extract-phase WASM `Progress` snapshot, preserved after entering image triage. */
  extractProgress: Progress | null;
  /** Latest WASM `Progress` snapshot from any phase. */
  progress: Progress | null;
};

/**
 * Where a book is in the in-browser extraction pipeline.
 *
 * `opened` is a resting state, not a transient one: opening an EPUB and
 * estimating it are free, extracting it is not, so a book waits there until the
 * user clicks Extract. Cancelling returns a book to `opened` rather than to
 * `error` — nothing went wrong, and the kept bytes open a fresh book to retry
 * (the crate refuses to extract a cancelled book a second time).
 */
export type ExtractPhase =
  | { status: "opening" }
  | { status: "opened" }
  | {
      status: "extracting";
      progress: Progress | null;
      live: ExtractLiveState;
    }
  | { status: "ready"; live?: ExtractLiveState }
  | {
      status: "error";
      message: string;
      failedStage?: ExtractStageKey;
      live?: ExtractLiveState;
    };

/** Book-level metadata read from the EPUB's OPF (absent on the JSON path). */
type BookMeta = {
  author: string[];
  subjects: string[];
  /** Canonical GTIN-14 from the OPF's `<dc:identifier>`s; null if none is an ISBN. */
  isbn: string | null;
};

/** What the outline says about a book before anything is extracted. */
type BookOutlineView = {
  title: string;
  authors: string[];
  chapters: number;
  navRecipeTitles: number;
  lines: number;
  /** Number of spine documents / sections in the opened archive. */
  spineDocs: number;
};

/** One cookbook being reviewed/imported (one dropped .epub/.pdf, one JSON file, or one stored source). */
export type Book = {
  /** Group identity: the .epub/.pdf filename, the JSON filename, or a cookbook id. */
  source: string;
  /** Editable display/import name (the value stamped as the recipe's book). */
  name: string;
  /** SHA-256 of the opened source file, used to open the `file_import` Run and verify re-binds. */
  sourceSha256?: string;
  /** File kind for an opened browser cookbook archive. */
  sourceKind?: "epub" | "pdf";
  /** Run shortcode opened for the latest in-browser extraction (kept through ready/error). */
  runId?: RunShortcode;
  outline?: BookOutlineView;
  estimate?: BookEstimate;
  /** The extracted book tree; absent until extraction (or a load) produces one. */
  extraction?: CookbookExtraction;
  /** The run's diagnostics. Null for a JSON load, which has no run. */
  report?: CookbookRunReport | null;
  meta?: BookMeta;
  /** Cover image read from the EPUB (absent for JSON / from-source paths). */
  cover?: { bytes: Uint8Array; mime: string };
  /** Object URL for the cover, so the card can show it before import. */
  coverPreviewUrl?: string;
  /**
   * Set when this Book was re-opened from a cookbook's stored tree (the "add
   * from source" path). The cookbook already exists, so `importBook` skips
   * `upsertCookbook` and imports straight against this id.
   */
  cookbookId?: string;
  /** Current extraction differs from the tree persisted for cookbookId. */
  needsCookbookUpsert?: boolean;
  /** The original EPUB is open in this browser session, so photos can be read. */
  hasArchiveBytes?: boolean;
  bundleManifest?: CookbookBundleManifest;
  targetCookbookId?: string;
  /** Selected tree item ids (recipe items only). */
  selected: Set<string>;
  /** Per-recipe import status, by tree item id. */
  results: Map<string, ImportResult>;
  /** Per-recipe EPUB-photo outcome, separate from the recipe import result. */
  photos: Map<string, PhotoResult>;
  /** Transient object URLs for archive-image previews, by tree item id. */
  photoPreviewUrls: Map<string, string>;
  /** Active phase during book persistence (`saving` → `importing` → `photos`). */
  importStage?: "saving" | "importing" | "photos";
  /** Overall import progress while `importCookbookStream` runs; absent when idle. */
  importProgress?: CountedProgressState;
  /** Photo attachment progress, absent when no photo work is in flight. */
  photoProgress?: CountedProgressState;
  extract: ExtractPhase;
  expanded: boolean;
};

/** Callbacks the parent passes to each {@link Book} card. */
export type BookHandlers = {
  rename: (source: string, name: string) => void;
  target: (source: string, id: string) => void;
  toggleRecipe: (source: string, id: string) => void;
  toggleAll: (source: string) => void;
  toggleExpanded: (source: string) => void;
  remove: (source: string) => void;
  import: (source: string) => void | Promise<void>;
  retryPhoto: (source: string, id: string) => void | Promise<void>;
  bindOriginalEpub: (source: string, file: File) => void | Promise<void>;
  /** Start extraction for a book that is open and estimated. */
  extract: (source: string) => void;
  /** Stop an extraction in flight; the book returns to `opened`. */
  cancel: (source: string) => void;
  /** Re-open the book from its kept EPUB bytes and extract again. */
  retryExtraction: (source: string) => void | Promise<void>;
};

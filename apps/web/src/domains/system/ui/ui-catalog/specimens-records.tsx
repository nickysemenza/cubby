import type { AgentConversation } from "@cubby/schemas/agent-conversation";
import {
  imageShortcode,
  productCategoryShortcode,
  productShortcode,
} from "@cubby/schemas/identifiers";
import type { PhotoRunImage } from "@cubby/schemas/photo-import-run";
import { DEFAULT_PRODUCT_RATING_PROFILE } from "@cubby/schemas/product-rating-profiles";
import type {
  RankingTargetSummaryOut,
  RatedProductOut,
} from "@cubby/schemas/ranking";
import type {
  SearchableEntity,
  SearchResultGroup,
} from "@cubby/schemas/search";
import { useState } from "react";

import {
  ExperiencePhotoField,
  type ExperiencePhoto,
  PhotoLayout,
  type useExperiencePhoto,
} from "~/domains/ranking/ui/products/experience-photo";
import { CandidateList } from "~/domains/ranking/ui/products/product-target";
import { RatingsLink } from "~/domains/ranking/ui/products/ratings-link";
import {
  MovementPill,
  TargetCell,
} from "~/domains/ranking/ui/ranking-table-parts";
import { PhotoThumb } from "~/domains/run/ui/photo-run-photos";
import { RunStepTimeline } from "~/domains/run/ui/run-step-timeline";
import { RunTracing } from "~/domains/run/ui/run-tracing";
import type { RunStepView } from "~/domains/run/ui/run-view-model";
import { SearchInspectorPane } from "~/domains/search/ui/search-inspector-pane";
import {
  SearchScopeStrip,
  type SearchScopeCounts,
} from "~/domains/search/ui/search-scope-strip";
import { Button } from "~/ui/primitives/button";

import { SAMPLE_IMAGE_URL, useFixture } from "./sandbox-context";
import { Demo } from "./specimen-kit";

function interceptLinks(event: React.MouseEvent) {
  if (event.target instanceof Element && event.target.closest("a")) {
    event.preventDefault();
  }
}

const SAMPLE_PHOTO: ExperiencePhoto = {
  id: imageShortcode.parse("IMG-4K7M"),
  url: SAMPLE_IMAGE_URL,
};

type PhotoState = ReturnType<typeof useExperiencePhoto>;

/** The field's own states, held locally so no upload is ever started. */
function useSamplePhoto(
  initial: ExperiencePhoto | null,
  state: { isUploading?: boolean; failed?: boolean } = {},
): PhotoState {
  const [value, setValue] = useState(initial);
  return {
    value,
    isUploading: state.isUploading ?? false,
    failed: state.failed ?? false,
    upload: () => {
      setValue(SAMPLE_PHOTO);
    },
    retry: () => {
      setValue(SAMPLE_PHOTO);
    },
    clear: () => {
      setValue(null);
    },
  };
}

function ExperiencePhotoSpecimen() {
  const f = useFixture();
  const empty = useSamplePhoto(null);
  const attached = useSamplePhoto(SAMPLE_PHOTO);
  const uploading = useSamplePhoto(null, { isUploading: true });
  const failed = useSamplePhoto(null, { failed: true });
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="PhotoLayout with and without a photo" stack>
        <PhotoLayout
          url={SAMPLE_IMAGE_URL}
          title={f.productShort}
          heading={<h3 className="text-base font-semibold">{f.productName}</h3>}
        >
          <p className="text-sm text-muted-foreground">{f.sentence}</p>
        </PhotoLayout>
        <PhotoLayout
          url={null}
          title={f.productShort}
          heading={<h3 className="text-base font-semibold">{f.productName}</h3>}
        >
          <p className="text-sm text-muted-foreground">{f.sentence}</p>
        </PhotoLayout>
      </Demo>
      <Demo label="ExperiencePhotoField: empty and attached" stack>
        <ExperiencePhotoField photo={empty} description="One photo, optional" />
        <ExperiencePhotoField photo={attached} />
      </Demo>
      <Demo label="ExperiencePhotoField: uploading and failed" stack>
        <ExperiencePhotoField photo={uploading} />
        <ExperiencePhotoField photo={failed} />
      </Demo>
    </div>
  );
}

const CATEGORY_ID = productCategoryShortcode.parse("CAT-4K7M");

function ratedProduct(
  id: string,
  name: string,
  photo: boolean,
): RatedProductOut {
  return {
    id: productShortcode.parse(id),
    name,
    brand: "Sample Mills",
    size: "500 g",
    categoryId: CATEGORY_ID,
    attributes: {},
    photoUrl: photo ? SAMPLE_IMAGE_URL : null,
  };
}

function target(
  id: string,
  label: string,
  linked: boolean,
): RankingTargetSummaryOut {
  return {
    id,
    label,
    subtitle: linked ? "Sample brand · 500 g" : null,
    date: null,
    entityRef: linked ? productShortcode.parse("PRD-4K7M") : null,
    entityKind: "product",
    photoUrl: linked ? SAMPLE_IMAGE_URL : null,
    setType: null,
    seedRating: null,
  };
}

function RatingPiecesSpecimen() {
  const f = useFixture();
  const [picked, setPicked] = useState("Nothing picked yet");
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="CandidateList" stack>
        <p className="font-mono text-2xs text-muted-foreground">{picked}</p>
        <CandidateList
          candidates={[
            ratedProduct("PRD-4K7M", f.productShort, true),
            ratedProduct("PRD-9M2Q", f.productName, false),
          ]}
          profile={DEFAULT_PRODUCT_RATING_PROFILE}
          onPick={(product) => setPicked(`Picked ${product.name}`)}
        />
      </Demo>
      <Demo label="RatingsLink">
        <RatingsLink categoryId={CATEGORY_ID} />
      </Demo>
      <Demo label="TargetCell (linked and label only)" className="gap-x-6">
        <TargetCell target={target("t-1", f.productShort, true)} />
        <TargetCell target={target("t-2", f.sentence, false)} />
      </Demo>
      <Demo label="MovementPill (up, down, unchanged, no earlier session)">
        <MovementPill movement={3} />
        <MovementPill movement={-2} />
        <MovementPill movement={0} />
        <MovementPill movement={null} />
      </Demo>
    </div>
  );
}

const RUN_PHOTO: PhotoRunImage = {
  id: imageShortcode.parse("IMG-4K7M"),
  position: 1,
  capturedAt: null,
  capturedAtOffsetMinutes: null,
  targetState: "pending",
  skipReason: null,
  originalUrl: SAMPLE_IMAGE_URL,
  cutoutUrl: null,
  cutout: null,
  describe: null,
  describeStartedAt: null,
  describeCompletedAt: null,
  describeAttemptMs: null,
  describeWaitingMs: null,
  localAnalysisReady: false,
  cutoutReason: null,
  describeReason: null,
  description: "Sample shelf photo",
  recognizedText: null,
  deviceWorkState: null,
  deviceWorkError: null,
  deviceWorkAttempts: 0,
};

function step(
  overrides: Partial<RunStepView> &
    Pick<RunStepView, "key" | "label" | "phase">,
): RunStepView {
  return {
    position: 0,
    purpose: "Read each sample record once and note what it is.",
    unit: "records",
    mode: "count",
    action: null,
    total: 40,
    processed: 40,
    left: 0,
    fraction: 1,
    countedAt: "2026-12-17T18:00:00.000Z",
    boundary: null,
    rate: null,
    ratePaused: false,
    tallies: [],
    reasons: [],
    wait: null,
    page: null,
    errors: [],
    failed: 0,
    startedAt: "2026-12-17T18:00:00.000Z",
    endedAt: "2026-12-17T18:02:00.000Z",
    durationMs: 120_000,
    results: null,
    ...overrides,
  };
}

const RUN_STEPS: readonly RunStepView[] = [
  step({ key: "collect", label: "Collect inputs", phase: "done" }),
  step({
    key: "classify",
    label: "Classify records",
    phase: "running",
    action: "Classifying the next page",
    processed: 18,
    left: 22,
    fraction: 0.45,
    endedAt: null,
    durationMs: null,
    rate: { perMinute: 6, basis: "over 5 min", estimate: "about 4 min" },
    tallies: [{ key: "matched", label: "Matched", value: 12 }],
    page: {
      phases: [
        { phase: "read", ms: 400, share: 0.25 },
        { phase: "model_call", ms: 1_200, share: 0.75 },
      ],
      totalMs: 1_600,
      queries: 4,
      concurrency: { model_call: 3 },
    },
  }),
  step({
    key: "publish",
    label: "Publish suggestions",
    phase: "failed",
    processed: 2,
    left: 38,
    fraction: 0.05,
    failed: 1,
    errors: [
      {
        at: "2026-12-17T18:05:00.000Z",
        message: "Sample provider refused the request.",
      },
    ],
  }),
  step({
    key: "settle",
    label: "Settle totals",
    phase: "not_started",
    mode: "tally",
    total: null,
    processed: 0,
    startedAt: null,
    endedAt: null,
    durationMs: null,
  }),
];

const TRACING: NonNullable<AgentConversation["tracing"]> = {
  agents: [
    {
      traceId: "0123456789abcdef0123456789abcdef",
      spanId: "0123456789abcdef",
      conversationId: "sample-conversation",
    },
  ],
  workers: [{ traceId: "fedcba9876543210fedcba9876543210", stage: "dispatch" }],
};

function RunDetailSpecimen() {
  return (
    <div className="grid min-w-0 gap-4" onClickCapture={interceptLinks}>
      <Demo label="PhotoThumb (normal, dimmed, deleted)">
        <PhotoThumb image={RUN_PHOTO} size={64} />
        <PhotoThumb image={RUN_PHOTO} size={64} dimmed />
        <PhotoThumb image={undefined} size={64} />
      </Demo>
      <Demo label="RunStepTimeline" stack>
        <RunStepTimeline steps={RUN_STEPS} />
      </Demo>
      <Demo label="RunTracing (open to inspect)" stack>
        <RunTracing tracing={TRACING} />
      </Demo>
    </div>
  );
}

// Kinds without a hover preview, so the pane never reads a record.
const SEARCH_GROUP: SearchResultGroup = {
  kind: "entity",
  key: "sample-plant",
  linkedProduct: null,
  primary: {
    id: "PLANT-4K7M",
    entityKind: "plant",
    title: "Sample basil",
    subtitle: "Herb",
    typeHint: "Plant",
    imageUrl: null,
    facts: ["Full sun"],
    matchKind: "fuzzy",
    matchField: "body",
    matchReason: "Notes",
    matchTerms: ["basil"],
    matchSnippet: "Sown in spring; pinch the tips to keep basil bushy.",
  },
};

const SCOPE_COUNTS: SearchScopeCounts = new Map<
  SearchableEntity,
  { count: number; capped: boolean }
>([
  ["product", { count: 100, capped: true }],
  ["recipe", { count: 4, capped: false }],
  ["plant", { count: 1, capped: false }],
]);

function SearchChromeSpecimen() {
  const [scope, setScope] = useState<SearchableEntity | null>(null);
  const [selected, setSelected] = useState(true);
  return (
    <div className="grid min-w-0 gap-4">
      <Demo label="SearchScopeStrip with counts and overflow" stack>
        <SearchScopeStrip
          active={scope}
          counts={SCOPE_COUNTS}
          onSelect={setScope}
          showOverflowMenu
        />
        <SearchScopeStrip active={null} counts={null} onSelect={setScope} />
      </Demo>
      <Demo label="SearchInspectorPane (hidden on phones)" stack>
        <Button
          variant="outline"
          size="sm"
          className="self-start"
          onClick={() => setSelected(!selected)}
        >
          {selected ? "Clear selection" : "Select result"}
        </Button>
        <SearchInspectorPane
          variant="page"
          group={selected ? SEARCH_GROUP : null}
          livePreview={false}
          onSelect={() => {}}
        />
      </Demo>
    </div>
  );
}

export const recordSpecimens = {
  "experience-photo": ExperiencePhotoSpecimen,
  "rating-pieces": RatingPiecesSpecimen,
  "run-detail": RunDetailSpecimen,
  "search-chrome": SearchChromeSpecimen,
};

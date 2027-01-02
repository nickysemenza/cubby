import { browserEvidenceRunInput } from "@cubby/schemas/browser-repair";
import type { MailRunOutcomeCounts } from "@cubby/schemas/email-fields";
/**
 * The words a Run reads as on every surface: its what-title, the Why line
 * (from its cause, parent Run and input, relative to the viewer), the What
 * line (its kind and input scope), the outcome so far, the short state reason,
 * what waits on a member, and its progress as a `ProgressValue`. Pure: the Run
 * read binding (`repo/run.ts`) loads phrase inputs in its page batches, so no
 * phrase costs a query or a model call.
 */
import type { DisplayItem } from "@cubby/schemas/entity-definitions/label-field";
import { mailboxDiscoveryInput } from "@cubby/schemas/mailbox-research";
import type { ProgressValue } from "@cubby/schemas/progress";
import {
  isAiRefreshMailRun,
  isMailReclassifyRun,
  mailReclassifyRunInput,
  mailResearchRunInput,
  mailResearchSelection,
  orderMailImportRunInput,
  orderMailImportRunOrders,
  researchObjectivesRunInput,
  RUN_KINDS,
  RUN_PURPOSE_LABEL,
  runPurpose,
  runWorkLabel,
  shopSyncInput,
  sweepRunInput,
  reconciliationSelection,
  type MailResearchSelection,
  type RunPurpose,
} from "@cubby/schemas/run-fields";
import {
  runStatusEnded,
  type RunWorkProgress,
} from "@cubby/schemas/run-work-progress";
import { STALE_RUN_GRACE_MINUTES } from "@cubby/schemas/values/client-constants";
import { countLabel } from "@cubby/schemas/values/pluralize";
import {
  SYSTEM_UPKEEP_GOAL_ID,
  WORK_GOAL_LABEL,
  type WorkGoalId,
} from "@cubby/schemas/values/work-goals";
import { z } from "zod";

import { formatCount } from "~/lib/number-format";

const photoPhraseInput = z.object({
  kind: z.literal("photo_inventory"),
  batches: z.array(z.object({ imageCount: z.number().int() })),
});

/** Discriminated inputs read by Run presentation. Discovery and legacy account
 * work labels also select input by Run purpose. */
export const runPhraseInputKinds = [
  mailReclassifyRunInput,
  mailResearchRunInput,
  ...orderMailImportRunInput.options,
  photoPhraseInput,
  sweepRunInput,
].map((input) => input.shape.kind.value);

/** The stored Run columns the phrases read. */
export type RunPhraseRow = {
  purpose: string;
  trigger: string;
  cause: string | null;
  status: string;
  input: unknown;
  progress: unknown;
  actorUserId: string;
  actorName: string;
  vendorId: string | null;
  failureCode: string | null;
  dispatchError: string | null;
  ordersSeen: number;
  imported: number;
  updated: number;
  skipped: number;
};

/** A linked Run or import named in a phrase: its public code and its kind. */
type LinkedRecord = { entity: string; code: string; label: string | null };

/** Everything the page batches loaded for one Run. */
export type RunPhraseContext = {
  /** The user reading the response; "You" is relative to them. */
  viewerUserId: string | null;
  vendorName: string | null;
  partyName: string | null;
  parent: LinkedRecord | null;
  predecessor: LinkedRecord | null;
  /** The TransactionImport a statement Sweep names in `scope.importId`. */
  importRecord: LinkedRecord | null;
  /** Subjects of the Emails a Mail import holds, in roster order. */
  emailSubjects: readonly string[];
  /** The address of a mailbox discovery's mailbox, never its provider id. */
  mailboxLabel: string | null;
  successorCode: string | null;
  displayStatus: string;
  stalled: boolean;
  outcomeCounts: MailRunOutcomeCounts | null;
  workProgress: RunWorkProgress | null;
  wallTime: string;
};

const FAILED = new Set(["failed", "dispatch_failed"]);

const needsYouPhrase = (count: number, noun?: string) =>
  `${noun ? countLabel(count, noun, { formatted: true }) : formatCount(count)} ${count === 1 ? "needs" : "need"} you`;

const compatibleWorkPhases = (work: RunWorkProgress, requireTotals = false) => {
  const phases = [...work.completed, work.current];
  return phases.every(
    (phase) =>
      phase.unit === work.current.unit &&
      (!requireTotals || phase.total !== null),
  )
    ? phases
    : [work.current];
};

const purposeOf = (row: Pick<RunPhraseRow, "purpose">): RunPurpose | null =>
  runPurpose.safeParse(row.purpose).data ?? null;

const mailSelectionInput = z.object({
  kind: z.literal("mail_research"),
  selection: mailResearchSelection,
});

const mailSelectionOf = (input: unknown): MailResearchSelection | null =>
  mailSelectionInput.safeParse(input).data?.selection ?? null;

const discoveryScopeProgress = z.object({
  discoveryScope: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("query") }),
    z.object({
      kind: z.literal("mailbox"),
      mode: z.enum(["new_mail", "broad"]).optional(),
    }),
  ]),
});

const discoveryFlagsInput = z.object({
  controlled: z.unknown().optional(),
  backfillStep: z.literal(true).optional(),
});

function mailDiscoveryKind(
  row: Pick<RunPhraseRow, "input" | "progress">,
): "historical" | "new_mail" | "unspecified" {
  const flags = discoveryFlagsInput.safeParse(row.input).data;
  const scope = discoveryScopeProgress.safeParse(row.progress).data
    ?.discoveryScope;
  if (
    flags?.controlled !== undefined ||
    flags?.backfillStep === true ||
    scope?.kind === "query" ||
    (scope?.kind === "mailbox" && scope.mode === "broad")
  )
    return "historical";
  if (scope?.kind === "mailbox" && scope.mode === "new_mail") return "new_mail";
  return "unspecified";
}

const productRepairTargetInput = z.object({
  kind: z.string().optional(),
  targetKind: z.string().optional(),
});

const derivedRefreshFamilyInput = z.object({
  kind: z.literal("derived_refresh"),
  family: z.string(),
});

const shopSyncModeInput = z.object({
  mode: z.string(),
});

/** The subset of a Run row needed to derive its goal, subject and reason. */
type WorkIdentityRow = Pick<
  RunPhraseRow,
  | "purpose"
  | "trigger"
  | "cause"
  | "input"
  | "progress"
  | "actorUserId"
  | "actorName"
  | "vendorId"
>;

/** Optional loaded labels and lineage used by `deriveWorkIdentity`. */
type WorkIdentityContext = Partial<
  Pick<
    RunPhraseContext,
    | "viewerUserId"
    | "vendorName"
    | "partyName"
    | "parent"
    | "predecessor"
    | "importRecord"
    | "emailSubjects"
    | "mailboxLabel"
    | "workProgress"
  >
>;

/** A Run's household goal, what it works on, and why it ran. */
type WorkIdentity = {
  goalId: WorkGoalId;
  goalLabel: string;
  subject: string;
  reason: string | null;
};

const SWEEP_ENTITY_GOAL: Readonly<Record<string, WorkGoalId>> = {
  recipe: "nutrition",
  ingredient: "nutrition",
  meal: "nutrition",
  product: "research_products",
  email: "sort_retained_mail",
  purchase: "itemize_purchases",
  expense: "itemize_purchases",
  financialTransaction: "match_payments",
  ledgerTransfer: "match_payments",
  shipment: "parcels",
  image: "photos_and_search",
};

function accountSyncWorkGoal(
  input: unknown,
  vendorId: string | null,
): WorkGoalId {
  const kind = z.object({ kind: z.string() }).safeParse(input).data?.kind;
  switch (kind) {
    case "mail_research":
    case "order_mail_import":
      return "import_order_email";
    case "charge_hunts":
      return "match_payments";
    case "research_objectives": {
      const objectives =
        researchObjectivesRunInput.safeParse(input).data?.objectives;
      return objectives?.some((entry) => entry.kind === "charge_hunt")
        ? "match_payments"
        : "itemize_purchases";
    }
    case "order_backfill":
      return "itemize_purchases";
    default:
      return vendorId ? "itemize_purchases" : "sort_retained_mail";
  }
}

function sweepWorkGoal(input: unknown): WorkGoalId {
  const sweep = sweepRunInput.safeParse(input).data;
  if (!sweep) return SYSTEM_UPKEEP_GOAL_ID;
  const { families } = sweep;
  if (
    families.every(
      (entry) =>
        entry.family === "reconciliation" ||
        entry.family === "statement_transaction" ||
        entry.family === "transfer_pair",
    )
  )
    return "match_payments";
  if (families.length !== 1 || families[0]?.family !== "field")
    return SYSTEM_UPKEEP_GOAL_ID;
  const targets = families[0].scope.targets;
  if (!targets || targets.length === 0) return SYSTEM_UPKEEP_GOAL_ID;
  const goals = new Set(
    targets.map((target) => SWEEP_ENTITY_GOAL[target.entity]),
  );
  if (goals.size !== 1) return SYSTEM_UPKEEP_GOAL_ID;
  const [only] = goals;
  return only ?? SYSTEM_UPKEEP_GOAL_ID;
}

/**
 * Which household goal a Run serves, told apart by `input` and `progress` when
 * one purpose serves more than one goal. Runs that serve no household goal
 * directly map to `system_upkeep` ("System upkeep").
 */
function deriveWorkGoal(
  row: Pick<WorkIdentityRow, "purpose" | "input" | "progress" | "vendorId">,
): WorkGoalId {
  const purpose = purposeOf(row);
  if (!purpose) return SYSTEM_UPKEEP_GOAL_ID;
  switch (purpose) {
    case "mail_discovery":
      return mailDiscoveryKind(row) === "historical"
        ? "find_old_order_email"
        : "read_new_mail";
    case "mail_search":
      return "find_old_order_email";
    case "mail_reclassify":
      return "sort_retained_mail";
    case "mail_import":
      return "import_order_email";
    case "shop_sync": {
      const mode =
        shopSyncInput.safeParse(row.input).data?.mode ??
        shopSyncModeInput.safeParse(row.input).data?.mode;
      return mode === "tracking" ? "parcels" : "shop_order_history";
    }
    case "purchase_repair": {
      const repair = productRepairTargetInput.safeParse(row.input).data;
      return repair?.targetKind === "product" ||
        repair?.kind === "included_product_research" ||
        repair?.kind === "product_research"
        ? "research_products"
        : "itemize_purchases";
    }
    case "product_enrichment":
      return "research_products";
    case "purchase_validation":
    case "file_import":
      return "itemize_purchases";
    case "account_sync":
      return accountSyncWorkGoal(row.input, row.vendorId);
    case "photo_inventory":
      return "photos_and_search";
    case "background": {
      if (isMailReclassifyRun(row)) return "sort_retained_mail";
      const evidence = browserEvidenceRunInput.safeParse(row.input).data;
      if (evidence?.approval.kind === "carrier_tracking") return "parcels";
      if (evidence?.approval.kind === "missing_order")
        return "itemize_purchases";
      return SYSTEM_UPKEEP_GOAL_ID;
    }
    case "ai_refresh":
      return isAiRefreshMailRun(row)
        ? "sort_retained_mail"
        : SYSTEM_UPKEEP_GOAL_ID;
    case "sweep":
      return sweepWorkGoal(row.input);
    case "derived_refresh": {
      const family = derivedRefreshFamilyInput.safeParse(row.input).data
        ?.family;
      if (family === "recipes") return "nutrition";
      if (
        family === "search" ||
        family === "embeddings" ||
        family === "orphans"
      )
        return "photos_and_search";
      return SYSTEM_UPKEEP_GOAL_ID;
    }
    case "maintenance":
    case "ai_suggest":
    case "connection_discovery":
    case "agent_work":
    case "member_session":
      return SYSTEM_UPKEEP_GOAL_ID;
    default: {
      const exhaustive: never = purpose;
      return exhaustive;
    }
  }
}

const kindLabel = (purpose: string | null) => {
  const parsed = runPurpose.safeParse(purpose);
  return parsed.success ? RUN_PURPOSE_LABEL[parsed.data] : "Run";
};

/** `categoryId` → `category`, `brandName` → `brand name`. */
const fieldWords = (key: string) =>
  key
    .replace(/Id$/u, "")
    .replace(/([a-z])([A-Z])/gu, "$1 $2")
    .toLowerCase();

const sweepTargets = (input: unknown) => {
  const sweep = sweepRunInput.safeParse(input);
  if (!sweep.success) return null;
  const field = sweep.data.families.find((entry) => entry.family === "field");
  const statement = sweep.data.families.find(
    (entry) => entry.family === "statement_transaction",
  );
  const targets =
    field?.family === "field" ? (field.scope.targets ?? null) : null;
  const reconciliation = sweep.data.families.find(
    (entry) => entry.family === "reconciliation",
  );
  return {
    reconciliation: reconciliation
      ? reconciliationSelection(reconciliation.scope).length
      : 0,
    reconciliationUnit:
      reconciliation && "records" in reconciliation.scope
        ? "reconciliation record"
        : "reconciliation scope",
    statement:
      statement?.family === "statement_transaction" ? statement.scope : null,
    targets,
  };
};

const photoBatches = (input: unknown) => {
  const parsed = photoPhraseInput.safeParse(input);
  if (!parsed.success) return null;
  return {
    photos: parsed.data.batches.reduce(
      (sum, batch) => sum + batch.imageCount,
      0,
    ),
    batches: parsed.data.batches.length,
  };
};

const mailSourceCount = (input: unknown) => {
  const research = mailResearchRunInput.safeParse(input);
  if (research.success) return research.data.sources.length;
  const orders = orderMailImportRunInput.safeParse(input);
  return orders.success ? orderMailImportRunOrders(orders.data).length : null;
};

function mailImportRunTitle(
  mailCount: number | null,
  context: WorkIdentityContext,
): string {
  const subjects = context.emailSubjects ?? [];
  if (subjects.length > 0) {
    const shown = subjects.slice(0, 2).join(", ");
    const more = (mailCount ?? subjects.length) - Math.min(subjects.length, 2);
    return `${countLabel(mailCount ?? subjects.length, "email", { formatted: true })}: ${shown}${more > 0 ? `, +${more}` : ""}`;
  }
  const emails =
    mailCount === null
      ? "order email"
      : countLabel(mailCount, "order email", { formatted: true });
  return `Import ${emails}${context.vendorName ? ` from ${context.vendorName}` : ""}`;
}

function mailDiscoveryRunTitle(
  row: WorkIdentityRow,
  context: WorkIdentityContext,
): string {
  const input = mailboxDiscoveryInput.safeParse(row.input);
  const mailbox = input.success
    ? (context.mailboxLabel ?? input.data.mailboxId)
    : null;
  const scoped = z
    .object({ discoveryScope: z.object({ kind: z.literal("query") }) })
    .safeParse(row.progress).success;
  return mailbox
    ? `${scoped ? "Search" : "Scan"} inbox ${mailbox}`
    : "Scan inbox";
}

function sweepRunTitle(
  input: unknown,
  total: number | null,
  unit: string | null,
): string {
  const scope = sweepTargets(input);
  const counted =
    total !== null && unit
      ? ` for ${countLabel(total, unit, { formatted: true })}`
      : "";
  if (scope?.reconciliation && !scope.targets) {
    return "Reconcile selected records";
  }
  if (scope?.statement && !scope.targets) {
    return total !== null
      ? `Categorize ${countLabel(total, "statement line", { formatted: true })}`
      : "Categorize statement lines";
  }
  const [target] = scope?.targets ?? [];
  if (scope?.targets?.length === 1 && target && target.fields.length === 1) {
    return `Sweep ${fieldWords(target.entity)} ${fieldWords(target.fields[0]!)}${counted}`;
  }
  return total !== null && unit
    ? `Sweep ${countLabel(total, unit, { formatted: true })}`
    : "Sweep suggestions";
}

function photoInventoryRunTitle(input: unknown): string {
  const photos = photoBatches(input)?.photos ?? null;
  return photos
    ? `Review ${countLabel(photos, "photo", { formatted: true })}`
    : "Review photos";
}

/** "{Verb} {object}": what the Run does, never who ran it. */
function runTitle(row: WorkIdentityRow, context: WorkIdentityContext): string {
  const purpose = purposeOf(row);
  const total = context.workProgress?.current.total ?? null;
  const unit = context.workProgress?.current.unit ?? null;
  const mailCount = mailSourceCount(row.input);
  if (purpose === "mail_import" || mailCount !== null) {
    return mailImportRunTitle(mailCount, context);
  }
  if (purpose === "mail_discovery") return mailDiscoveryRunTitle(row, context);
  if (purpose === "sweep") return sweepRunTitle(row.input, total, unit);
  if (purpose === "photo_inventory") return photoInventoryRunTitle(row.input);
  return `${runWorkLabel(row)} · ${context.vendorName ?? context.partyName ?? row.actorName}`;
}

const linkItem = (title: string, record: LinkedRecord | null): DisplayItem => ({
  entity: record?.entity ?? null,
  id: record?.code ?? null,
  title,
  subtitle: null,
  trailing: null,
});

const MAIL_SELECTION_WHY_LABEL = {
  new_mail: "Found by a check for new mail",
  confirmed_sender: "Saved mail whose sender is now confirmed",
  recheck: "Re-check of saved mail",
  backlog: "Saved mail waiting to be read",
} as const satisfies Record<MailResearchSelection, string>;

/**
 * Why the Run exists, from its recorded cause and lineage. Null when the cause
 * was never recorded; clients draw that as not recorded, never as automatic.
 */
export function runWhyLine(
  row: WorkIdentityRow,
  context: WorkIdentityContext,
): DisplayItem | null {
  if (context.predecessor)
    return linkItem(
      `Retry of ${context.predecessor.code}`,
      context.predecessor,
    );
  const parentKind = context.parent ? kindLabel(context.parent.label) : null;
  switch (row.cause) {
    case "member_request":
      return linkItem(
        context.viewerUserId === row.actorUserId
          ? "You started this"
          : `${row.actorName} started this`,
        null,
      );
    case "import_completed": {
      const after = context.parent ?? context.importRecord ?? null;
      return after
        ? linkItem(
            `After ${context.parent ? parentKind : "import"} ${after.code}`,
            after,
          )
        : linkItem("After an import", null);
    }
    case "source_discovered": {
      if (context.parent)
        return linkItem(
          `Found by ${parentKind} ${context.parent.code}`,
          context.parent,
        );
      const selection = mailSelectionOf(row.input);
      if (selection) return linkItem(MAIL_SELECTION_WHY_LABEL[selection], null);
      if (
        purposeOf(row) === "mail_import" ||
        mailSourceCount(row.input) !== null
      )
        return linkItem("From saved mail", null);
      return linkItem("Found automatically", null);
    }
    case "retry":
      return linkItem("Retry", null);
    case "scheduled":
      return linkItem("Scheduled", null);
    case "evidence_changed":
      return context.parent
        ? linkItem(`Evidence changed on ${context.parent.code}`, context.parent)
        : linkItem("Evidence changed", null);
    default:
      return null;
  }
}

/**
 * Pure server derivation of a Run's household goal, subject, and reason.
 * Uses only the Run row and already-loaded page context — never queries.
 */
export function deriveWorkIdentity(
  row: WorkIdentityRow,
  context: WorkIdentityContext = {},
): WorkIdentity {
  const goalId = deriveWorkGoal(row);
  return {
    goalId,
    goalLabel: WORK_GOAL_LABEL[goalId],
    subject: runTitle(row, context),
    reason: runWhyLine(row, context)?.title ?? null,
  };
}

/** The Run columns a push subtitle reads, for a Run and its ancestry. */
export type PushSubtitleRunRow = Pick<
  RunPhraseRow,
  "purpose" | "input" | "progress" | "vendorId"
> & {
  id: string;
  parentRunId: string | null;
  predecessorRunId: string | null;
};

type PushSource = { goalId: WorkGoalId; text: string };

const MAIL_SELECTION_PUSH_TEXT = {
  new_mail: "From a check for new mail",
  confirmed_sender: "From saved mail, sender now confirmed",
  recheck: "From a re-check of saved mail",
  backlog: "From saved mail waiting to be read",
} as const satisfies Record<MailResearchSelection, string>;

/** Where a result came from when only its goal is known. Upkeep explains nothing. */
const GOAL_PUSH_TEXT = {
  find_old_order_email: "From a search of past mail",
  read_new_mail: "From a mailbox check",
  sort_retained_mail: "From sorting saved mail",
  import_order_email: "From order email",
  shop_order_history: "From Shop",
  itemize_purchases: "From looking up order details",
  match_payments: "From matching payments",
  research_products: "From product research",
  nutrition: "From nutrition research",
  parcels: "From a delivery check",
  photos_and_search: "From your photos",
  questions_for_you: null,
  system_upkeep: null,
} as const satisfies Record<WorkGoalId, string | null>;

const ownPushText = (
  row: PushSubtitleRunRow,
  goalId: WorkGoalId,
): string | null => {
  if (goalId === "read_new_mail" && mailDiscoveryKind(row) === "new_mail")
    return MAIL_SELECTION_PUSH_TEXT.new_mail;
  if (goalId === "shop_order_history") {
    const mode = shopSyncModeInput.safeParse(row.input).data?.mode;
    if (mode === "backfill") return "From Shop order history";
    if (mode === "incremental") return "From a check for new Shop orders";
  }
  return GOAL_PUSH_TEXT[goalId];
};

/** A Run's own source, or its nearest ancestor's when its input records none. */
function pushSource(
  id: string | null,
  runs: ReadonlyMap<string, PushSubtitleRunRow>,
  seen: ReadonlySet<string> = new Set(),
): PushSource | null {
  const row = id && !seen.has(id) ? runs.get(id) : undefined;
  if (!row || !purposeOf(row)) return null;
  const goalId = deriveWorkGoal(row);
  const selection = mailSelectionOf(row.input);
  if (selection) return { goalId, text: MAIL_SELECTION_PUSH_TEXT[selection] };
  const text = ownPushText(row, goalId);
  if (text && goalId !== "import_order_email") return { goalId, text };
  const path = new Set([...seen, row.id]);
  const inherited =
    pushSource(row.predecessorRunId, runs, path) ??
    pushSource(row.parentRunId, runs, path);
  if (!text) return inherited;
  return { goalId, text: inherited?.text ?? text };
}

/**
 * The push line saying where a digest's results came from, from every
 * contributing Run and its ancestry. Undefined when any source is unknown.
 */
export function derivePushSubtitle(
  runIds: readonly (string | null)[],
  lineage: readonly PushSubtitleRunRow[],
): string | undefined {
  const runs = new Map(lineage.map((row) => [row.id, row]));
  const sources: PushSource[] = [];
  for (const id of runIds) {
    const source = pushSource(id, runs);
    if (!source) return undefined;
    sources.push(source);
  }
  const first = sources[0];
  if (!first) return undefined;
  if (sources.every(({ text }) => text === first.text)) return first.text;
  return sources.every(({ goalId }) => goalId === first.goalId)
    ? (GOAL_PUSH_TEXT[first.goalId] ?? undefined)
    : "From several sources";
}

/** The kind and the input it covers, for the detail header. */
export function runWhatLine(
  row: RunPhraseRow,
  context: RunPhraseContext,
): string | null {
  const purpose = purposeOf(row);
  const sources = mailSourceCount(row.input);
  if (sources !== null)
    return `${countLabel(sources, "retained Email", { formatted: true })} checked for purchases${context.vendorName ? ` from ${context.vendorName}` : ""}`;
  if (purpose === "mail_discovery") {
    const input = mailboxDiscoveryInput.safeParse(row.input);
    if (!input.success) return RUN_KINDS.mail_discovery.description;
    const policy =
      input.data.executionPolicy === "import"
        ? "relevant mail goes to Email import"
        : "classification only";
    return `New mail in ${context.mailboxLabel ?? input.data.mailboxId}; ${policy}`;
  }
  if (purpose === "sweep") {
    const scope = sweepTargets(row.input);
    const parts = [
      ...(scope?.reconciliation
        ? [
            countLabel(scope.reconciliation, scope.reconciliationUnit, {
              formatted: true,
            }),
          ]
        : []),
      ...(scope?.statement
        ? [
            context.importRecord
              ? `Statement lines from import ${context.importRecord.code}`
              : "Statement lines",
          ]
        : []),
      ...(scope?.targets ?? []).map(
        (target) =>
          `${fieldWords(target.entity)} ${target.fields.map(fieldWords).join(", ")}`,
      ),
    ];
    const total = context.workProgress?.current.total ?? null;
    const unit = context.workProgress?.current.unit;
    return parts.length
      ? `${parts.join("; ")}${total !== null && unit ? `: ${countLabel(total, unit, { formatted: true })}` : ""}`
      : "Every declared decision field";
  }
  if (purpose === "photo_inventory") {
    const info = photoBatches(row.input);
    return info && info.photos > 0
      ? `${countLabel(info.photos, "photo", { formatted: true })} in ${countLabel(info.batches, "batch", { formatted: true })}`
      : null;
  }
  if (
    purpose === "purchase_repair" &&
    z.object({ mode: z.literal("investigate") }).safeParse(row.input).success
  )
    return "Pi gathers evidence and reports findings for review. Nothing is applied automatically.";
  return purpose ? RUN_KINDS[purpose].description : null;
}

const joined = (parts: readonly (string | null | false)[]) =>
  parts.filter((part): part is string => Boolean(part)).join(" · ");

/**
 * What the Run changed, from its recorded counts and end state: "2 imported ·
 * 1 needs you before it failed". While it runs the last phrase says "so far".
 */
export function runOutcomeLine(
  row: RunPhraseRow,
  context: RunPhraseContext,
): string | null {
  const purpose = purposeOf(row);
  const ended = runStatusEnded(row.status);
  const outcomes = context.outcomeCounts;
  const work = context.workProgress;
  let counts = "";
  if (outcomes) {
    counts = joined([
      outcomes.imported > 0 &&
        `${countLabel(outcomes.imported, "email", { formatted: true })} imported`,
      outcomes.linked > 0 && `${formatCount(outcomes.linked)} linked`,
      outcomes.unrelated > 0 && `${formatCount(outcomes.unrelated)} unrelated`,
      outcomes.needsMember > 0 && needsYouPhrase(outcomes.needsMember),
      outcomes.waiting + outcomes.needsResearch > 0 &&
        `${formatCount(outcomes.waiting + outcomes.needsResearch)} waiting`,
    ]);
  } else if (purpose === "mail_discovery") {
    const progress = z
      .object({
        saved: z.number().int().default(0),
        unrelated: z.number().int().default(0),
      })
      .safeParse(row.progress);
    if (progress.success)
      counts = joined([
        progress.data.saved > 0 &&
          `${countLabel(progress.data.saved, "email", { formatted: true })} saved`,
        progress.data.unrelated > 0 &&
          `${formatCount(progress.data.unrelated)} skipped`,
      ]);
  } else if (purpose === "purchase_repair" && row.updated > 0) {
    // A repair counts each direct write: an itemization, an order page or a
    // Product link.
    counts = `${countLabel(row.updated, "change", { formatted: true })} made`;
  } else if (row.ordersSeen + row.imported + row.updated + row.skipped > 0) {
    counts = joined([
      row.imported > 0 &&
        `${countLabel(row.imported, "order", { formatted: true })} imported`,
      row.updated > 0 && `${formatCount(row.updated)} updated`,
      row.skipped > 0 && `${formatCount(row.skipped)} skipped`,
    ]);
  } else if (work) {
    const phases = compatibleWorkPhases(work);
    const processed = phases.reduce((sum, phase) => sum + phase.processed, 0);
    const failures = phases.reduce((sum, phase) => sum + phase.failures, 0);
    counts = joined([
      processed > 0 &&
        `${countLabel(processed, work.current.unit, { formatted: true })} checked`,
      failures > 0 && `${formatCount(failures)} failed`,
    ]);
  }
  if (FAILED.has(row.status))
    return counts
      ? `${counts} before it failed`
      : "Nothing changed before it failed";
  if (!counts) return ended ? "Nothing changed" : "Nothing changed yet";
  if (
    purpose === "purchase_repair" &&
    row.status === "completed" &&
    row.dispatchError
  )
    return `${counts} before Pi stopped`;
  return ended ? counts : `${counts} so far`;
}

const DRIZZLE_FAILED_QUERY = /Failed query:\s*[\s\S]*$/iu;
const DRIZZLE_CAUSE_LINE = /\bcause:\s*([^\n]+)/iu;
const DRIZZLE_SQLSTATE = /\bSQLSTATE\s+([0-9A-Z]{5})(?::\s*([^\n]+))?/iu;

/**
 * Strip raw Drizzle SQL dumps (`Failed query: select ... params: ...`) from
 * user-facing Run failure summaries while keeping any concise prefix or root
 * cause (such as a statement timeout or dropped connection).
 */
export function sanitizeRunErrorText(raw: string): string {
  const trimmed = raw.trim();
  const queryIndex = trimmed.search(DRIZZLE_FAILED_QUERY);
  if (queryIndex < 0) return trimmed;
  const prefix = trimmed
    .slice(0, queryIndex)
    .replace(/[:\s(\-[{]+$/u, "")
    .trim();
  const tail = trimmed.slice(queryIndex);
  const cause = DRIZZLE_CAUSE_LINE.exec(tail)?.[1]?.trim();
  const sqlstateReason = DRIZZLE_SQLSTATE.exec(tail)?.[2]?.trim();

  if (cause && !DRIZZLE_FAILED_QUERY.test(cause)) {
    return prefix ? `${prefix}: ${cause}` : cause;
  }
  if (sqlstateReason) {
    return prefix ? `${prefix}: ${sqlstateReason}` : sqlstateReason;
  }
  if (/statement timeout|57014/iu.test(tail)) {
    return prefix
      ? `${prefix}: Database statement timed out`
      : "Database statement timed out";
  }
  if (
    /connection terminated|connection to the origin database was lost|econnreset|timeout exceeded when trying to connect/iu.test(
      tail,
    )
  ) {
    return prefix
      ? `${prefix}: Database connection lost`
      : "Database connection lost";
  }
  return prefix || "Database query failed";
}

const firstSentence = (text: string) => {
  const line = text.split(/\n|(?<=\.)\s/u)[0]!.trim();
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
};

/**
 * The muted text after the state label: the failure, what it is doing now,
 * how long it took, or its retry. A wait and a stall draw from their own
 * fields, so the reason never repeats them.
 */
export function runStateReason(
  row: RunPhraseRow,
  context: RunPhraseContext,
): string | null {
  const status = context.displayStatus;
  if (status === "retried")
    return context.successorCode ? `Retried as ${context.successorCode}` : null;
  if (FAILED.has(status))
    return row.dispatchError
      ? firstSentence(sanitizeRunErrorText(row.dispatchError))
      : (row.failureCode?.replaceAll("_", " ") ?? null);
  if (status === "needs_review") {
    const members = context.outcomeCounts?.needsMember ?? 0;
    return members > 0 ? needsYouPhrase(members, "email") : null;
  }
  if (status === "completed")
    return context.wallTime && context.wallTime !== "In progress"
      ? `in ${context.wallTime}`
      : null;
  if (status === "running" && !context.stalled)
    return context.workProgress?.current.label ?? null;
  return null;
}

/** What waits on a member, for the detail side column. */
export function runOpenItems(
  row: RunPhraseRow,
  context: RunPhraseContext,
): DisplayItem[] {
  const items: DisplayItem[] = [];
  const members = context.outcomeCounts?.needsMember ?? 0;
  if (members > 0)
    items.push({
      entity: null,
      id: null,
      title: needsYouPhrase(members, "Email"),
      subtitle: "Settle them in Results",
      trailing: null,
    });
  if (context.displayStatus === "needs_review" && members === 0)
    items.push({
      entity: null,
      id: null,
      title: "Results to review",
      subtitle: null,
      trailing: null,
    });
  if (FAILED.has(context.displayStatus))
    items.push({
      entity: null,
      id: null,
      title: "The run failed",
      subtitle: runStateReason(row, context),
      trailing: null,
    });
  if (context.displayStatus === "waiting_for_funding")
    items.push({
      entity: null,
      id: null,
      title: "Waiting for AI funding",
      subtitle:
        "Wait for the next funding window, or reconnect an included credit source",
      trailing: null,
    });
  if (context.stalled)
    items.push({
      entity: null,
      id: null,
      title: `No progress for ${STALE_RUN_GRACE_MINUTES} minutes`,
      subtitle: "Diagnostics show the stalled work",
      trailing: null,
    });
  return items;
}

/**
 * The Run's progress as counts: every recorded work phase when they share one
 * unit, else the current phase; a Mail import without work samples counts its
 * Emails by outcome. Remaining items are active while it runs (one at a time),
 * failed when it failed, and queued otherwise.
 */
export function runProgressMeter(
  row: RunPhraseRow,
  context: RunPhraseContext,
  researchResults = 0,
): ProgressValue | null {
  if (researchResults)
    return progressFromCounts(row, context, {
      done: researchResults,
      failed: 0,
      total: researchResults,
      unit: researchResults === 1 ? "result" : "results",
    });
  const work = context.workProgress;
  if (work) {
    const counted = compatibleWorkPhases(work, true);
    const failed = counted.reduce((sum, phase) => sum + phase.failures, 0);
    const processed = counted.reduce((sum, phase) => sum + phase.processed, 0);
    const total = counted.every((phase) => phase.total !== null)
      ? counted.reduce((sum, phase) => sum + (phase.total ?? 0), 0)
      : null;
    return progressFromCounts(row, context, {
      done: Math.max(0, processed - failed),
      failed,
      total,
      unit: work.current.unit,
    });
  }
  const outcomes = context.outcomeCounts;
  if (outcomes) {
    const settled = outcomes.imported + outcomes.linked + outcomes.unrelated;
    const total =
      mailSourceCount(row.input) ??
      settled +
        outcomes.waiting +
        outcomes.needsResearch +
        outcomes.needsMember;
    return progressFromCounts(row, context, {
      done: settled + outcomes.needsMember,
      failed: 0,
      total,
      unit: "emails",
    });
  }
  return null;
}

function progressFromCounts(
  row: RunPhraseRow,
  context: RunPhraseContext,
  counts: { done: number; failed: number; total: number | null; unit: string },
): ProgressValue {
  const remaining =
    counts.total === null
      ? 0
      : Math.max(0, counts.total - counts.done - counts.failed);
  const running = row.status === "running";
  const active = running && !context.stalled ? Math.min(1, remaining) : 0;
  const stalled = running && context.stalled ? Math.min(1, remaining) : 0;
  const failedRest = FAILED.has(row.status) ? remaining : 0;
  return {
    done: counts.done,
    failed: counts.failed + failedRest,
    active,
    stalled,
    queued: remaining - active - stalled - failedRest,
    total: counts.total,
    unit: counts.unit,
  };
}

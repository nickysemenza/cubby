import type { TaskCreateInput } from "@cubby/schemas/entity-contracts/task";
import { resolveExpenseLineKind } from "@cubby/schemas/expense-line-kind";
import type { FieldResolutions } from "@cubby/schemas/field-resolution";
import { z } from "zod";

import { isStandaloneExpenseDiscard } from "~/domains/expense/server/policy/expense-discard";
import { resolveDraftExpenseFields } from "~/domains/expense/server/repo/expense-inheritance";
import { resolveDraftEvidenceFields } from "~/domains/purchase/server/repo/purchase-evidence-policy";
import type { Database } from "~/server/db";
import { resolveDraftInheritedFields } from "~/server/generic/derived/repo/inherited-resolution";

type Draft = Record<string, z.infer<typeof z.json>>;

export interface DraftSuggestionResolvers {
  resolveExpense: typeof resolveDraftExpenseFields;
  resolveTask: (
    db: Database,
    draft: Partial<TaskCreateInput>,
  ) => Promise<FieldResolutions>;
}

export const draftSuggestionResolvers: DraftSuggestionResolvers = {
  resolveExpense: resolveDraftExpenseFields,
  resolveTask: (db, draft) => resolveDraftInheritedFields(db, "task", draft),
};

type SuggestionBasis = Readonly<Record<string, string | null>>;

function numberFromBasis(value: string | null | undefined): number | null {
  const number = value?.trim() ? Number(value) : NaN;
  return Number.isFinite(number) ? number : null;
}

function expenseDraftFromBasis(basis: SuggestionBasis): Draft {
  const { cost, productQuantity, future, ...draft } = basis;
  return {
    ...draft,
    cost: numberFromBasis(cost),
    productQuantity: numberFromBasis(productQuantity),
    ...(future != null && {
      future: future === "true" ? true : future === "false" ? false : future,
    }),
  };
}

type DraftPolicy = {
  /** Saved fields beyond the declared suggestion bases that preview sends as context. */
  contextKeys: readonly string[];
  /** Whether a create must resolve an effective trade. */
  requiresTrade: (draft: Draft) => boolean;
  normalize: (draft: Draft) => Draft;
  resolve: (
    db: Database,
    draft: Draft,
    ports: DraftSuggestionResolvers,
  ) => Promise<FieldResolutions>;
  previewTarget: (field: string, draft: Draft) => boolean;
};

const policies = {
  expense: {
    contextKeys: [],
    requiresTrade: (draft) =>
      (draft.lineKind === undefined ||
        draft.lineKind === "principal" ||
        draft.lineKind === "auto") &&
      !isStandaloneExpenseDiscard(draft),
    normalize: (draft) => ({
      ...draft,
      lineKind: resolveExpenseLineKind(draft),
    }),
    resolve: (db, draft, ports) => ports.resolveExpense(db, draft),
    previewTarget: (field, draft) =>
      field === "trade"
        ? !isStandaloneExpenseDiscard(draft)
        : field !== "projectId" ||
          draft.lineKind === undefined ||
          draft.lineKind === "principal",
  },
  task: {
    contextKeys: ["assigneeId", "assigneeMode"],
    requiresTrade: () => true,
    normalize: (draft) => draft,
    // SAFETY: callers validate draft values before entering the resolver.
    resolve: (db, draft, ports) => ports.resolveTask(db, draft),
    previewTarget: () => true,
  },
} satisfies Record<string, DraftPolicy>;

function policyFor(entity: string): DraftPolicy | undefined {
  return Object.entries(policies).find(([key]) => key === entity)?.[1];
}

/** The fields any draft policy reads; other keys pass through untouched. */
export const inheritanceDraftSchema = z.looseObject({
  name: z.string().nullable().optional(),
  lineKind: z.string().optional(),
  cost: z.number().nullable().optional(),
  future: z.boolean().optional(),
  projectId: z.string().nullable().optional(),
  projectMode: z.string().optional(),
  subjectProductId: z.string().nullable().optional(),
  subjectProductMode: z.string().optional(),
  assigneeId: z.string().nullable().optional(),
  assigneeMode: z.enum(["inherit", "explicit"]).optional(),
  parentTaskId: z.string().nullable().optional(),
  productId: z.string().nullable().optional(),
  productQuantity: z.number().nullable().optional(),
  purchaseId: z.string().nullable().optional(),
  trade: z.string().nullable().optional(),
});

export function hasDraftPolicy(entity: string): boolean {
  return policyFor(entity) !== undefined;
}

/** Extra saved context keys for a draft entity; undefined without a policy. */
export function draftContextKeys(
  entity: string,
): readonly string[] | undefined {
  return policyFor(entity)?.contextKeys;
}

export function draftRequiresTrade(entity: string, draft: Draft): boolean {
  return policyFor(entity)?.requiresTrade(draft) ?? false;
}

const evidenceEntities = ["purchase", "financialTransaction"] as const;
const isEvidenceEntity = (
  entity: string,
): entity is (typeof evidenceEntities)[number] =>
  evidenceEntities.some((candidate) => candidate === entity);

/**
 * Field suggestions resolve a draft through its inheritance policy, or for an
 * evidence-backed record through its saved source evidence.
 */
export function resolveFieldSuggestionDraft(
  db: Database,
  input: {
    entity: string;
    entityId?: string;
    draft: SuggestionBasis;
  },
): Promise<FieldResolutions> {
  const inheritance = resolveSuggestionDraft(
    db,
    input.entity,
    input.entity === "expense"
      ? expenseDraftFromBasis(input.draft)
      : input.draft,
  );
  if (inheritance) return inheritance;
  if (isEvidenceEntity(input.entity))
    return resolveDraftEvidenceFields(db, {
      entity: input.entity,
      entityId: input.entityId,
      basis: input.draft,
    });
  return Promise.resolve({});
}

export function normalizeSuggestionDraft<T extends Draft>(
  entity: string,
  draft: T,
): T {
  // SAFETY: normalization preserves the draft keys and only replaces lineKind.
  return (policyFor(entity)?.normalize(draft) ?? draft) as T;
}

export function resolveSuggestionDraft(
  db: Database,
  entity: string,
  draft: Draft,
  ports: DraftSuggestionResolvers = draftSuggestionResolvers,
): Promise<FieldResolutions> | undefined {
  return policyFor(entity)?.resolve(db, draft, ports);
}

export function allowsPreviewSuggestionTarget(
  entity: string,
  field: string,
  draft: Draft,
): boolean {
  return policyFor(entity)?.previewTarget(field, draft) ?? true;
}

export function allowsLiveSuggestionTarget(
  entity: string,
  field: string,
  basis: SuggestionBasis,
): boolean {
  return (
    entity !== "expense" ||
    field !== "trade" ||
    policies.expense.previewTarget(field, expenseDraftFromBasis(basis))
  );
}

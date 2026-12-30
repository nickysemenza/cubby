import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type {
  MealFoodAmount,
  MealPreparationYieldBasis,
  MealRecipeYieldContainer,
  MealRecipeYieldDetails,
} from "@cubby/schemas/meal";
import type { RecipeDecisions } from "@cubby/schemas/recipe-shared";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isEqual } from "es-toolkit";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";

import { useEntityMetadata } from "~/entity/metadata";
import { buildRecordComboboxItem } from "~/entity/picker/combobox-builders";
import { Picker } from "~/entity/picker/picker";
import { product as productOperations } from "~/integrations/tanstack-query/generated/domains/product.gen";
import { formatDateSpan } from "~/lib/date-span";
import { calculateFoodAmount } from "~/lib/meal-food-nutrition";
import { formatCount } from "~/lib/number-format";
import {
  proposeAdditionalSharedGrams,
  recipeYieldGramRange,
  totalNetGramsForYieldDetails,
} from "~/lib/preparation-yield";
import { draftNumber, NumberInput, numberDraft } from "~/ui/forms/number-input";
import { RemoveButton } from "~/ui/forms/remove-button";
import { AddIcon } from "~/ui/icons/add.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { WeightIcon } from "~/ui/icons/weight.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Textarea } from "~/ui/primitives/textarea";
import { Disclosure } from "~/ui/surfaces/disclosure";
import { Overlay } from "~/ui/surfaces/overlay";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { FoodAmountEditor, formatFoodAmount } from "../food-amount-editor";
import { amountRange } from "../meal-measurement";
import {
  MealNutritionEstimates,
  ServingYieldWarnings,
} from "../meal-nutrition";
import {
  formatLineDecisionLabel,
  removeLineDecision,
  summarizeRecipeDecisions,
} from "../recipe-decision-summary";
import { MealRecipeProductChoices } from "./product-choices";
import {
  mealLabel,
  type MealPreparation,
  type PreparationEaterOption,
  type PreparationSaveRequest,
  type PreparationTargetOption,
} from "./types";

type PortionDraft = {
  id: string;
  targetMealId: PreparationTargetOption["id"] | null;
  eaterId: PreparationEaterOption["id"] | null;
  amount: MealFoodAmount | null;
};

const portionKey = (targetMealId: string, eaterId: string) =>
  `${targetMealId}:${eaterId}`;

function isCompleteDraft(row: PortionDraft): row is PortionDraft & {
  targetMealId: NonNullable<PortionDraft["targetMealId"]>;
  eaterId: NonNullable<PortionDraft["eaterId"]>;
} {
  return row.targetMealId != null && row.eaterId != null;
}

function draftIsValid(row: PortionDraft): boolean {
  return isCompleteDraft(row) && row.amount != null;
}

function hasDuplicateDraft(rows: PortionDraft[]): boolean {
  const keys = rows
    .filter(isCompleteDraft)
    .map((row) => portionKey(row.targetMealId, row.eaterId));
  return new Set(keys).size !== keys.length;
}

function removeCommand(
  portion: MealPreparation["portions"][number],
): PreparationSaveRequest["changes"][number] {
  return {
    action: "remove",
    mealId: portion.targetMeal.id,
    ledgerPartyId: portion.eater.id,
  };
}

function setCommand(
  existing: boolean,
  row: PortionDraft & {
    targetMealId: NonNullable<PortionDraft["targetMealId"]>;
    eaterId: NonNullable<PortionDraft["eaterId"]>;
  },
): PreparationSaveRequest["changes"][number] {
  return {
    action: "set",
    mealId: row.targetMealId,
    ledgerPartyId: row.eaterId,
    amount: row.amount!,
    ...(existing ? {} : { intakeIntent: "planned" as const }),
  };
}

type ContainerDraft = {
  id: string;
  productIds: ProductShortcode[];
  label: string;
  grossGrams: string;
  tareGrams: string;
};

type TareProductOption = {
  id: ProductShortcode;
  name: string;
  tareGrams: number;
};

function toContainerDrafts(
  yieldDetails: MealRecipeYieldDetails | null | undefined,
): ContainerDraft[] {
  if (!yieldDetails?.containers.length) {
    return [
      {
        id: "container-0",
        productIds: [],
        label: "",
        grossGrams: "",
        tareGrams: "",
      },
    ];
  }
  return yieldDetails.containers.map((container, index) => ({
    id: `container-${index}`,
    productIds: [...(container.productIds ?? [])],
    label: container.label,
    grossGrams: String(container.grossGrams),
    tareGrams: String(container.tareGrams),
  }));
}

function buildYieldDetailsFromDrafts(
  drafts: readonly ContainerDraft[],
  approxVolumeMl: string,
): { value: MealRecipeYieldDetails | null; valid: boolean } {
  const containers: MealRecipeYieldContainer[] = [];
  for (const draft of drafts) {
    const gross = Number(draft.grossGrams);
    const tare = draft.tareGrams === "" ? 0 : Number(draft.tareGrams);
    const label = draft.label.trim() || "Container";
    if (
      draft.grossGrams === "" ||
      !Number.isFinite(gross) ||
      !Number.isFinite(tare) ||
      tare < 0 ||
      gross <= tare
    ) {
      return { value: null, valid: false };
    }
    containers.push({
      ...(draft.productIds.length > 0 ? { productIds: draft.productIds } : {}),
      label,
      grossGrams: gross,
      tareGrams: tare,
    });
  }
  if (containers.length === 0) return { value: null, valid: false };
  const volNum = Number(approxVolumeMl);
  if (approxVolumeMl !== "" && (!Number.isFinite(volNum) || volNum <= 0)) {
    return { value: null, valid: false };
  }
  return {
    valid: true,
    value: {
      containers,
      ...(approxVolumeMl !== "" ? { approximateVolumeMl: volNum } : {}),
    },
  };
}

function preparationMetadataChanges(
  opening: MealPreparation,
  source: MealPreparation,
  {
    cookNote,
    expectedYield,
    actualYield,
    useContainers,
    containers,
    approxVolumeMl,
    containerNetTotal,
    containerYieldDetails,
    sharedNumber,
    closed,
  }: {
    cookNote: string;
    expectedYield: string;
    actualYield: string;
    useContainers: boolean;
    containers: ContainerDraft[];
    approxVolumeMl: string;
    containerNetTotal: number | null;
    containerYieldDetails: MealRecipeYieldDetails | null;
    sharedNumber: number;
    closed: boolean;
  },
) {
  const expectedNumber = Number(expectedYield);
  const yieldNumber = Number(actualYield);
  const note = cookNote.trim() || null;
  const estimatedYieldGrams = expectedYield === "" ? null : expectedNumber;
  const hadContainers = (opening.yieldDetails?.containers.length ?? 0) > 0;
  const containersChanged =
    useContainers !== hadContainers ||
    (useContainers &&
      (!isEqual(containers, toContainerDrafts(opening.yieldDetails)) ||
        approxVolumeMl !==
          String(opening.yieldDetails?.approximateVolumeMl ?? "")));
  const actualYieldGrams = useContainers
    ? containerNetTotal
    : actualYield === ""
      ? null
      : yieldNumber;
  const metadata: Partial<PreparationSaveRequest> = {
    ...(estimatedYieldGrams !== opening.estimatedYieldGrams
      ? { estimatedYieldGrams }
      : {}),
    ...(containersChanged ||
    (!useContainers && actualYieldGrams !== opening.actualYieldGrams)
      ? { actualYieldGrams }
      : {}),
    ...(containersChanged
      ? {
          yieldDetails: useContainers ? containerYieldDetails : null,
        }
      : {}),
    ...(note !== (opening.cookNote?.trim() || null) ? { cookNote: note } : {}),
    ...(sharedNumber !== opening.sharedGrams
      ? { sharedGrams: sharedNumber }
      : {}),
    ...(closed !== (opening.closedAt != null) ? { closed } : {}),
  };
  const metadataConflict =
    ("estimatedYieldGrams" in metadata &&
      opening.estimatedYieldGrams !== source.estimatedYieldGrams) ||
    ("actualYieldGrams" in metadata &&
      (opening.actualYieldGrams !== source.actualYieldGrams ||
        !isEqual(opening.yieldDetails, source.yieldDetails))) ||
    ("cookNote" in metadata && opening.cookNote !== source.cookNote) ||
    ("sharedGrams" in metadata && opening.sharedGrams !== source.sharedGrams) ||
    ("closed" in metadata && opening.closedAt !== source.closedAt);
  return { metadata, metadataConflict };
}

export function PortionSheet({
  source,
  currentMealId,
  targetMeals,
  eaters,
  open,
  onOpenChange,
  onSave,
  isSaving = false,
  onUpdateDecisions,
  decisionDraft,
  decisionPreview,
  isUpdatingDecisions = false,
}: {
  source: MealPreparation;
  currentMealId: PreparationTargetOption["id"];
  targetMeals: PreparationTargetOption[];
  eaters: PreparationEaterOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSave: (request: PreparationSaveRequest) => void | Promise<void>;
  isSaving?: boolean;
  decisionDraft?: RecipeDecisions;
  decisionPreview?: ReactNode;
  onUpdateDecisions?: (decisions: RecipeDecisions) => void | Promise<void>;
  isUpdatingDecisions?: boolean;
}) {
  const [opening] = useState(source);
  const firstTarget =
    targetMeals.find(
      (meal) => meal.id === currentMealId && meal.mealKind !== null,
    )?.id ??
    targetMeals.find((meal) => meal.mealKind !== null)?.id ??
    null;
  const firstEater = eaters[0]?.id ?? null;
  const draftSequence = useRef(0);
  const newDraft = (): PortionDraft => ({
    id: `${source.mealRecipeId}:draft:${draftSequence.current++}`,
    targetMealId: firstTarget,
    eaterId: firstEater,
    amount: null,
  });
  const [expectedYield, setExpectedYield] = useState(
    source.estimatedYieldGrams == null
      ? ""
      : String(source.estimatedYieldGrams),
  );
  const [actualYield, setActualYield] = useState(
    source.actualYieldGrams == null ? "" : String(source.actualYieldGrams),
  );
  const [useContainers, setUseContainers] = useState(
    () => (source.yieldDetails?.containers.length ?? 0) > 0,
  );
  const [containers, setContainers] = useState<ContainerDraft[]>(() =>
    toContainerDrafts(source.yieldDetails),
  );
  const [approxVolumeMl, setApproxVolumeMl] = useState(
    source.yieldDetails?.approximateVolumeMl == null
      ? ""
      : String(source.yieldDetails.approximateVolumeMl),
  );
  const [cookNote, setCookNote] = useState(source.cookNote ?? "");
  const [sharedGrams, setSharedGrams] = useState(
    source.sharedGrams > 0 ? String(source.sharedGrams) : "",
  );
  const [closed, setClosed] = useState(source.closedAt != null);
  const kitchenEquipmentQuery = useQuery({
    ...productOperations.kitchenEquipment.queryOptions(undefined),
    enabled: open && useContainers,
  });
  const tareProducts: TareProductOption[] = useMemo(
    () =>
      (kitchenEquipmentQuery.data ?? []).flatMap((item) =>
        item.tareGrams != null && item.tareGrams > 0
          ? [{ id: item.id, name: item.name, tareGrams: item.tareGrams }]
          : [],
      ),
    [kitchenEquipmentQuery.data],
  );
  const skipped = source.portions.filter(
    ({ intakeState }) => intakeState === "skipped",
  );
  const [rows, setRows] = useState<PortionDraft[]>(() => {
    const editable = source.portions.filter(
      ({ intakeState }) => intakeState !== "skipped",
    );
    return editable.length
      ? editable.map((portion) => ({
          id: portionKey(portion.targetMeal.id, portion.eater.id),
          targetMealId: portion.targetMeal.id,
          eaterId: portion.eater.id,
          amount: portion.amount,
        }))
      : source.portions.length
        ? []
        : [newDraft()];
  });

  useEffect(() => {
    setRows((current) =>
      current.map((row) => ({
        ...row,
        targetMealId: row.targetMealId ?? firstTarget,
        eaterId: row.eaterId ?? firstEater,
      })),
    );
  }, [firstEater, firstTarget]);

  const containerYieldResult = useMemo(
    () =>
      useContainers
        ? buildYieldDetailsFromDrafts(containers, approxVolumeMl)
        : null,
    [approxVolumeMl, containers, useContainers],
  );
  const containerNetTotal = containerYieldResult?.value
    ? totalNetGramsForYieldDetails(containerYieldResult.value)
    : null;
  const yieldNumber = useContainers
    ? (containerNetTotal ?? Number.NaN)
    : Number(actualYield);
  const yieldIsValid = useContainers
    ? Boolean(containerYieldResult?.valid && containerNetTotal != null)
    : actualYield === "" || (yieldNumber > 0 && Number.isInteger(yieldNumber));
  const expectedNumber = Number(expectedYield);
  const expectedIsValid =
    expectedYield === "" ||
    (expectedNumber > 0 && Number.isInteger(expectedNumber));
  const draftYieldBasis: MealPreparationYieldBasis =
    yieldIsValid && yieldNumber > 0
      ? { kind: "actual", lowerGrams: yieldNumber, upperGrams: null }
      : expectedIsValid && expectedNumber > 0
        ? { kind: "estimated", lowerGrams: expectedNumber, upperGrams: null }
        : recipeYieldBasis(source);
  const sharedNumber = sharedGrams === "" ? 0 : Number(sharedGrams);
  const sharedIsValid =
    sharedGrams === "" || (Number.isInteger(sharedNumber) && sharedNumber >= 0);
  const hasInvalidPortion = rows.some((row) => !draftIsValid(row));
  const hasDuplicatePortion = hasDuplicateDraft(rows);
  const overlapsSkipped = rows.some((row) =>
    skipped.some(
      (portion) =>
        portion.targetMeal.id === row.targetMealId &&
        portion.eater.id === row.eaterId,
    ),
  );
  const currentKeys = new Set(
    rows
      .filter(isCompleteDraft)
      .map((row) => portionKey(row.targetMealId, row.eaterId)),
  );
  const removed = opening.portions
    .filter(
      (portion) =>
        portion.intakeState !== "skipped" &&
        !currentKeys.has(portionKey(portion.targetMeal.id, portion.eater.id)),
    )
    .map(removeCommand);
  const findPortion = (
    batch: MealPreparation,
    mealId: string,
    eaterId: string,
  ) =>
    batch.portions.find(
      (portion) =>
        portion.targetMeal.id === mealId && portion.eater.id === eaterId,
    );
  const changed = rows.filter(isCompleteDraft).flatMap((row) => {
    const original = findPortion(opening, row.targetMealId, row.eaterId);
    return original && amountsEqual(original.amount, row.amount)
      ? []
      : [setCommand(!!original, row)];
  });
  const changes = [...removed, ...changed];
  const portionConflict = changes.some(({ mealId, ledgerPartyId }) => {
    const original = findPortion(opening, mealId, ledgerPartyId);
    const current = findPortion(source, mealId, ledgerPartyId);
    return (
      original?.intakeState !== current?.intakeState ||
      !amountsEqual(original?.amount ?? null, current?.amount ?? null)
    );
  });

  const { metadata, metadataConflict } = preparationMetadataChanges(
    opening,
    source,
    {
      cookNote,
      expectedYield,
      actualYield,
      useContainers,
      containers,
      approxVolumeMl,
      containerNetTotal,
      containerYieldDetails: containerYieldResult?.value ?? null,
      sharedNumber,
      closed,
    },
  );
  const hasConflict = portionConflict || metadataConflict;
  const canSave =
    yieldIsValid &&
    expectedIsValid &&
    sharedIsValid &&
    !hasInvalidPortion &&
    !hasDuplicatePortion &&
    !overlapsSkipped &&
    !hasConflict &&
    !isSaving;

  const sourceDate = useMemo(() => {
    return formatDateSpan(source.sourceMeal.date, null);
  }, [source.sourceMeal.date]);

  const updateRow = (index: number, patch: Partial<PortionDraft>) => {
    setRows((current) =>
      current.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  };

  const submit = () => {
    if (!canSave) return;
    return onSave({
      ...metadata,
      mealRecipeId: source.mealRecipeId,
      ...(source.revision === undefined
        ? {}
        : { expectedRevision: source.revision }),
      changes,
    });
  };

  return (
    <Overlay
      open={open}
      onOpenChange={onOpenChange}
      size="md"
      title={`Portions · ${source.recipe.name}`}
      description={`Prepared ${sourceDate} · ${source.preparedHere ? "cooked here" : "from another meal"}`}
      onCancel={() => onOpenChange(false)}
      primary={{
        label: "Save portions",
        pending: isSaving,
        disabled: !canSave,
        onClick: submit,
      }}
    >
      <Stack gap="lg">
        <ServingYieldWarnings warnings={source.warnings} />
        {hasConflict && (
          <Description role="alert">
            This batch changed while you were editing. Reopen it to review the
            latest portions and yield.
          </Description>
        )}
        <YieldFields
          source={source}
          draftYieldBasis={draftYieldBasis}
          hasPortionChanges={changes.length > 0}
          expectedYield={expectedYield}
          actualYield={actualYield}
          expectedNumber={expectedNumber}
          actualNumber={yieldNumber}
          expectedIsValid={expectedIsValid}
          actualIsValid={yieldIsValid}
          onExpectedChange={setExpectedYield}
          onActualChange={setActualYield}
          useContainers={useContainers}
          onToggleContainers={() => {
            setUseContainers((prev) => !prev);
          }}
          containers={containers}
          onContainersChange={setContainers}
          approxVolumeMl={approxVolumeMl}
          onApproxVolumeChange={setApproxVolumeMl}
          containerNetTotal={containerNetTotal}
          tareProducts={tareProducts}
          cookNote={cookNote}
          onCookNoteChange={setCookNote}
          sharedGrams={sharedGrams}
          sharedIsValid={sharedIsValid}
          onSharedGramsChange={setSharedGrams}
          closed={closed}
          onClosedChange={setClosed}
          onUpdateDecisions={onUpdateDecisions}
          decisionDraft={decisionDraft}
          isUpdatingDecisions={isUpdatingDecisions}
        />
        {decisionPreview}
        {skipped.length > 0 && (
          <Description size="xs">
            Skipped portions stay as recorded.{" "}
            {overlapsSkipped &&
              "Choose another person or meal for the new portion."}
          </Description>
        )}
        <PeopleFields
          source={{
            ...source,
            yieldBasis: draftYieldBasis,
          }}
          currentMealId={currentMealId}
          rows={rows}
          eaters={eaters}
          targetMeals={targetMeals}
          onAdd={() => setRows((current) => [...current, newDraft()])}
          onRemove={(index) =>
            setRows((current) =>
              current.filter((_, rowIndex) => rowIndex !== index),
            )
          }
          onUpdate={updateRow}
        />
      </Stack>
    </Overlay>
  );
}

function YieldFields({
  source,
  draftYieldBasis,
  hasPortionChanges,
  expectedYield,
  actualYield,
  expectedNumber,
  actualNumber,
  expectedIsValid,
  actualIsValid,
  onExpectedChange,
  onActualChange,
  useContainers,
  onToggleContainers,
  containers,
  onContainersChange,
  approxVolumeMl,
  onApproxVolumeChange,
  containerNetTotal,
  tareProducts,
  cookNote,
  onCookNoteChange,
  sharedGrams,
  sharedIsValid,
  onSharedGramsChange,
  closed,
  onClosedChange,
  onUpdateDecisions,
  decisionDraft,
  isUpdatingDecisions = false,
}: {
  source: MealPreparation;
  draftYieldBasis: MealPreparationYieldBasis;
  hasPortionChanges: boolean;
  expectedYield: string;
  actualYield: string;
  expectedNumber: number;
  actualNumber: number;
  expectedIsValid: boolean;
  actualIsValid: boolean;
  onExpectedChange: (value: string) => void;
  onActualChange: (value: string) => void;
  useContainers: boolean;
  onToggleContainers: () => void;
  containers: ContainerDraft[];
  onContainersChange: (next: ContainerDraft[]) => void;
  approxVolumeMl: string;
  onApproxVolumeChange: (value: string) => void;
  containerNetTotal: number | null;
  tareProducts: TareProductOption[];
  cookNote: string;
  onCookNoteChange: (value: string) => void;
  sharedGrams: string;
  sharedIsValid: boolean;
  onSharedGramsChange: (value: string) => void;
  closed: boolean;
  onClosedChange: (value: boolean) => void;
  decisionDraft?: RecipeDecisions;
  onUpdateDecisions?: (decisions: RecipeDecisions) => void | Promise<void>;
  isUpdatingDecisions?: boolean;
}) {
  const [reweighOpen, setReweighOpen] = useState(false);
  const [reweighGross, setReweighGross] = useState("");
  const decisionSummary = useMemo(
    () => summarizeRecipeDecisions(decisionDraft ?? source.decisions),
    [decisionDraft, source.decisions],
  );
  const primaryContainer =
    useContainers && containers[0]
      ? {
          label: containers[0].label || "Container",
          tareGrams: Number(containers[0].tareGrams),
        }
      : null;
  const producedGramsForReweigh =
    actualIsValid && expectedIsValid && draftYieldBasis.upperGrams == null
      ? draftYieldBasis.lowerGrams
      : null;
  const reweighNet = useMemo(() => {
    if (reweighGross === "") return null;
    const gross = Number(reweighGross);
    if (!Number.isFinite(gross)) return null;
    return gross - (primaryContainer?.tareGrams ?? 0);
  }, [primaryContainer?.tareGrams, reweighGross]);
  const proposedSharedAddition = useMemo(() => {
    if (hasPortionChanges || reweighNet == null || reweighNet < 0) return null;
    const currentShared = sharedGrams === "" ? 0 : Number(sharedGrams) || 0;
    const consumed = source.sourceSummary?.consumedGrams;
    if (consumed == null || !sharedIsValid) return null;
    return proposeAdditionalSharedGrams({
      producedGrams: producedGramsForReweigh,
      consumedGrams: consumed,
      currentSharedGrams: currentShared,
      reweighedRemainingGrams: reweighNet,
    });
  }, [
    hasPortionChanges,
    producedGramsForReweigh,
    reweighNet,
    sharedGrams,
    sharedIsValid,
    source.sourceSummary?.consumedGrams,
  ]);

  const updateContainer = (index: number, patch: Partial<ContainerDraft>) => {
    onContainersChange(
      containers.map((row, rowIndex) =>
        rowIndex === index ? { ...row, ...patch } : row,
      ),
    );
  };

  const toggleProductOnContainer = (
    index: number,
    productOption: TareProductOption,
  ) => {
    const current = containers[index];
    if (!current) return;
    const exists = current.productIds.includes(productOption.id);
    const nextIds = exists
      ? current.productIds.filter((id) => id !== productOption.id)
      : [...current.productIds, productOption.id];
    const selected = nextIds
      .map((id) => tareProducts.find((item) => item.id === id))
      .filter((item): item is TareProductOption => item != null);
    const summedTare = selected.reduce((sum, item) => sum + item.tareGrams, 0);
    updateContainer(index, {
      productIds: nextIds,
      label: selected.map((item) => item.name).join(" + "),
      tareGrams: selected.length > 0 ? String(Math.round(summedTare)) : "",
    });
  };

  return (
    <Stack gap="sm">
      <Row align="center" justify="between" gap="sm">
        <Stack gap={null}>
          <span className="text-sm font-medium">Yield</span>
          <Description size="xs">
            Measure the cooked batch once; cost and nutrition stay tied to this
            recipe occurrence.
          </Description>
        </Stack>
        <Button
          type="button"
          variant={useContainers ? "secondary" : "outline"}
          size="sm"
          onClick={onToggleContainers}
        >
          <WeightIcon className="size-3.5" />
          {useContainers ? "Enter net directly" : "Use containers"}
        </Button>
      </Row>
      {useContainers ? (
        <Panel tone="muted" className="py-3">
          <Stack gap="sm">
            {containers.map((row, index) => {
              const gross = Number(row.grossGrams);
              const tare = row.tareGrams === "" ? 0 : Number(row.tareGrams);
              const net =
                row.grossGrams !== "" &&
                Number.isFinite(gross) &&
                Number.isFinite(tare)
                  ? gross - tare
                  : null;
              return (
                <Stack
                  key={row.id}
                  gap="xs"
                  className={
                    index > 0 ? "border-t border-border pt-2" : undefined
                  }
                >
                  <Row align="center" justify="between" gap="xs">
                    <span className="text-xs font-medium text-foreground">
                      Container {index + 1}
                    </span>
                    {containers.length > 1 ? (
                      <RemoveButton
                        aria-label={`Remove container ${index + 1}`}
                        onClick={() =>
                          onContainersChange(
                            containers.filter((_, i) => i !== index),
                          )
                        }
                      />
                    ) : null}
                  </Row>
                  {tareProducts.length > 0 ? (
                    <Row gap="xs" wrap align="center">
                      {tareProducts.map((item) => {
                        const active = row.productIds.includes(item.id);
                        return (
                          <Button
                            key={item.id}
                            type="button"
                            size="sm"
                            variant={active ? "default" : "outline"}
                            className="h-7 px-2 text-xs"
                            onClick={() =>
                              toggleProductOnContainer(index, item)
                            }
                          >
                            {item.name} ({formatCount(item.tareGrams, 0)} g)
                          </Button>
                        );
                      })}
                    </Row>
                  ) : null}
                  <div className="grid grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)] gap-2">
                    <Stack gap="xs">
                      <Label
                        htmlFor={`${source.mealRecipeId}-c-label-${index}`}
                      >
                        Container
                      </Label>
                      <Input
                        id={`${source.mealRecipeId}-c-label-${index}`}
                        placeholder="e.g. 4 qt + lid"
                        value={row.label}
                        onChange={(e) =>
                          updateContainer(index, { label: e.target.value })
                        }
                      />
                    </Stack>
                    <Stack gap="xs">
                      <Label htmlFor={`${source.mealRecipeId}-c-tare-${index}`}>
                        Empty (g)
                      </Label>
                      <NumberInput
                        id={`${source.mealRecipeId}-c-tare-${index}`}
                        min={0}
                        className="tabular-nums"
                        placeholder="0"
                        value={draftNumber(row.tareGrams)}
                        onValueChange={(value) =>
                          updateContainer(index, {
                            tareGrams: numberDraft(value),
                          })
                        }
                      />
                    </Stack>
                    <Stack gap="xs">
                      <Label
                        htmlFor={`${source.mealRecipeId}-c-gross-${index}`}
                      >
                        Scale reads (g)
                      </Label>
                      <NumberInput
                        id={`${source.mealRecipeId}-c-gross-${index}`}
                        min={1}
                        className="tabular-nums"
                        placeholder="Gross"
                        value={draftNumber(row.grossGrams)}
                        onValueChange={(value) =>
                          updateContainer(index, {
                            grossGrams: numberDraft(value),
                          })
                        }
                        aria-invalid={net != null && net <= 0}
                      />
                    </Stack>
                  </div>
                  {net != null ? (
                    <Description
                      size="xs"
                      className={
                        net <= 0 ? "text-destructive" : "font-mono tabular-nums"
                      }
                    >
                      {net <= 0
                        ? "Scale reading must be greater than empty container weight."
                        : `${formatCount(gross, 0)} g − ${formatCount(tare, 0)} g = ${formatCount(net, 0)} g food`}
                    </Description>
                  ) : null}
                </Stack>
              );
            })}
            <Row align="center" justify="between" gap="sm" wrap>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  onContainersChange([
                    ...containers,
                    {
                      id: `container-${Date.now()}`,
                      productIds: [],
                      label: "",
                      grossGrams: "",
                      tareGrams: "",
                    },
                  ])
                }
              >
                <AddIcon className="size-3.5" />
                Add container
              </Button>
              {containerNetTotal != null ? (
                <span className="font-mono text-sm font-medium text-foreground tabular-nums">
                  Total food: {formatCount(containerNetTotal, 0)} g
                </span>
              ) : null}
            </Row>
            <Row
              align="center"
              gap="sm"
              className="border-t border-border pt-2"
            >
              <Label
                htmlFor={`${source.mealRecipeId}-approx-vol`}
                className="text-xs text-muted-foreground"
              >
                Approx. volume (mL, optional)
              </Label>
              <NumberInput
                id={`${source.mealRecipeId}-approx-vol`}
                min={1}
                className="w-28 tabular-nums"
                placeholder="e.g. 4500"
                value={draftNumber(approxVolumeMl)}
                onValueChange={(value) =>
                  onApproxVolumeChange(numberDraft(value))
                }
              />
            </Row>
          </Stack>
        </Panel>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          <Stack gap="xs">
            <Label htmlFor={`${source.mealRecipeId}-expected`}>
              Expected (g)
            </Label>
            <NumberInput
              id={`${source.mealRecipeId}-expected`}
              min={1}
              className="h-11 tabular-nums"
              value={draftNumber(expectedYield)}
              onValueChange={(value) => onExpectedChange(numberDraft(value))}
              aria-invalid={!expectedIsValid}
            />
          </Stack>
          <Stack gap="xs">
            <Label htmlFor={`${source.mealRecipeId}-actual`}>Made (g)</Label>
            <NumberInput
              id={`${source.mealRecipeId}-actual`}
              min={1}
              className="h-11 tabular-nums"
              placeholder="After cooking"
              value={draftNumber(actualYield)}
              onValueChange={(value) => onActualChange(numberDraft(value))}
              aria-invalid={!actualIsValid}
            />
          </Stack>
        </div>
      )}
      {source.preparedHere ? (
        <Stack gap="xs">
          <Label htmlFor={`${source.mealRecipeId}-cook-note`}>
            Cook note (optional)
          </Label>
          <Textarea
            id={`${source.mealRecipeId}-cook-note`}
            rows={2}
            placeholder="Pot used, timing tweak, or held-back garnish..."
            maxLength={2000}
            value={cookNote}
            onChange={(e) => onCookNoteChange(e.target.value)}
          />
        </Stack>
      ) : null}
      {source.preparedHere ? (
        <Disclosure
          summary="Shared with guests & leftovers"
          meta={
            [
              sharedGrams !== "" && Number(sharedGrams) > 0
                ? `${sharedGrams} g shared`
                : null,
              closed ? "Finished" : null,
            ]
              .filter(Boolean)
              .join(" · ") || undefined
          }
          defaultOpen={source.sharedGrams > 0 || source.closedAt != null}
          className="text-xs"
        >
          <Stack gap="sm" className="border-t border-border pt-2">
            <Row align="end" gap="sm" wrap>
              <Stack gap="xs" className="w-40">
                <Label htmlFor={`${source.mealRecipeId}-shared`}>
                  Shared / guests (g)
                </Label>
                <NumberInput
                  id={`${source.mealRecipeId}-shared`}
                  min={0}
                  className="tabular-nums"
                  placeholder="0"
                  value={draftNumber(sharedGrams)}
                  onValueChange={(value) =>
                    onSharedGramsChange(numberDraft(value))
                  }
                  aria-invalid={!sharedIsValid}
                />
              </Stack>
              {producedGramsForReweigh != null ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setReweighOpen((prev) => !prev)}
                >
                  <WeightIcon className="size-3.5" />
                  {reweighOpen ? "Hide reweigh" : "Reweigh what's left"}
                </Button>
              ) : null}
            </Row>
            {reweighOpen ? (
              <Panel tone="muted" className="py-2">
                <Stack gap="xs">
                  <Description size="xs">
                    {primaryContainer
                      ? `Weigh remaining food in ${primaryContainer.label} (−${formatCount(primaryContainer.tareGrams, 0)} g tare).`
                      : "Enter remaining food weight on the scale."}
                  </Description>
                  <Row align="center" gap="sm" wrap>
                    <NumberInput
                      min={0}
                      className="w-32 tabular-nums"
                      placeholder="Scale reads (g)"
                      value={draftNumber(reweighGross)}
                      onValueChange={(value) =>
                        setReweighGross(numberDraft(value))
                      }
                    />
                    {reweighNet != null ? (
                      <span className="font-mono text-xs text-muted-foreground tabular-nums">
                        {reweighNet < 0
                          ? "Less than empty container"
                          : `${formatCount(reweighNet, 0)} g left over`}
                      </span>
                    ) : null}
                  </Row>
                  {proposedSharedAddition != null ? (
                    <Row align="center" justify="between" gap="sm" wrap>
                      <span className="text-xs text-foreground">
                        Leaves{" "}
                        <strong className="font-mono tabular-nums">
                          {formatCount(proposedSharedAddition, 0)} g
                        </strong>{" "}
                        unaccounted (personal intake stays unchanged).
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        onClick={() => {
                          const currentShared =
                            sharedGrams === "" ? 0 : Number(sharedGrams) || 0;
                          onSharedGramsChange(
                            String(currentShared + proposedSharedAddition),
                          );
                          setReweighOpen(false);
                          setReweighGross("");
                        }}
                      >
                        Add {formatCount(proposedSharedAddition, 0)} g to shared
                      </Button>
                    </Row>
                  ) : null}
                </Stack>
              </Panel>
            ) : null}
            <Row align="center" gap="xs">
              <Checkbox
                id={`${source.mealRecipeId}-closed`}
                checked={closed}
                onCheckedChange={onClosedChange}
              />
              <Label
                htmlFor={`${source.mealRecipeId}-closed`}
                className="cursor-pointer text-xs font-normal"
              >
                Mark batch finished (hide from Add leftovers)
              </Label>
            </Row>
          </Stack>
        </Disclosure>
      ) : null}
      {expectedYield !== "" &&
      (useContainers ? containerNetTotal != null : actualYield !== "") &&
      actualIsValid &&
      expectedIsValid ? (
        <Description size="xs">
          Made {actualNumber} g vs {expectedYield} g estimated
          {actualNumber === expectedNumber
            ? " · on estimate"
            : ` · ${Math.abs(actualNumber - expectedNumber)} g ${actualNumber > expectedNumber ? "over" : "under"}`}
        </Description>
      ) : null}
      <Description size="xs">
        {draftYieldBasis.kind === "missing"
          ? "Made yield unlocks per-gram cost and nutrition estimates."
          : `Basis: ${yieldBasisLabel(draftYieldBasis)}.`}
      </Description>
      {(source.recipeServings || source.recipeYield) && (
        <Description size="xs">
          Recipe declares{" "}
          {[
            source.recipeServings
              ? source.recipeServingsUpper != null &&
                source.recipeServingsUpper !== source.recipeServings
                ? `${amountRange(source.recipeServings, source.recipeServingsUpper, 2).text} servings`
                : countLabel(source.recipeServings, "serving")
              : null,
            source.recipeYield ? formatFoodAmount(source.recipeYield) : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          .
        </Description>
      )}
      {decisionSummary.total > 0 && (
        <Panel tone="muted" className="py-2">
          <Stack gap="xs">
            <Row align="center" justify="between" gap="sm">
              <span className="text-xs font-medium text-foreground">
                Active recipe choices ({decisionSummary.total})
              </span>
              {onUpdateDecisions ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-6 px-1.5 text-2xs"
                  disabled={isUpdatingDecisions}
                  onClick={() => void onUpdateDecisions({})}
                >
                  Reset choices
                </Button>
              ) : null}
            </Row>
            <Row gap="xs" wrap align="center">
              {decisionSummary.entries.map(([linePath, entry]) => {
                const label = formatLineDecisionLabel(entry);
                return (
                  <Badge
                    key={linePath}
                    variant={
                      entry.subRecipeMode === "on_hand"
                        ? "positive"
                        : entry.excluded
                          ? "outline"
                          : "secondary"
                    }
                    size="sm"
                    className="gap-1 font-sans tracking-normal normal-case"
                  >
                    <span>{label}</span>
                    {onUpdateDecisions ? (
                      <button
                        type="button"
                        aria-label={`Clear ${label}`}
                        disabled={isUpdatingDecisions}
                        onClick={() =>
                          void onUpdateDecisions(
                            removeLineDecision(
                              decisionDraft ?? source.decisions,
                              linePath,
                            ),
                          )
                        }
                        className="inline-flex items-center rounded-sm hover:text-foreground disabled:opacity-50"
                      >
                        <CloseIcon className="size-3" />
                      </button>
                    ) : null}
                  </Badge>
                );
              })}
            </Row>
          </Stack>
        </Panel>
      )}
      {onUpdateDecisions && (
        <Disclosure summary="Ingredient products">
          <MealRecipeProductChoices
            source={source}
            decisions={decisionDraft ?? source.decisions}
            disabled={isUpdatingDecisions}
            onUpdate={onUpdateDecisions}
          />
        </Disclosure>
      )}
      <Disclosure
        summary="Recipe nutrition details"
        meta={
          decisionSummary.affectsNutrition ? "Adjusted for choices" : undefined
        }
        className="text-xs"
      >
        <div className="border-t pt-2">
          <MealNutritionEstimates totals={source.totals} />
        </div>
      </Disclosure>
    </Stack>
  );
}

function recipeYieldBasis(source: MealPreparation): MealPreparationYieldBasis {
  const range = recipeYieldGramRange(source.recipeYield);
  return range
    ? {
        kind: "recipe",
        lowerGrams: range.lower * source.scale,
        upperGrams: range.upper == null ? null : range.upper * source.scale,
      }
    : { kind: "missing", lowerGrams: null, upperGrams: null };
}

function PeopleFields({
  source,
  currentMealId,
  rows,
  eaters,
  targetMeals,
  onAdd,
  onRemove,
  onUpdate,
}: {
  source: MealPreparation;
  currentMealId: PreparationTargetOption["id"];
  rows: PortionDraft[];
  eaters: PreparationEaterOption[];
  targetMeals: PreparationTargetOption[];
  onAdd: () => void;
  onRemove: (index: number) => void;
  onUpdate: (index: number, patch: Partial<PortionDraft>) => void;
}) {
  const indexedRows = rows.map((row, index) => ({ row, index }));
  const currentRows = indexedRows.filter(
    ({ row }) => row.targetMealId === currentMealId,
  );
  const otherRows = indexedRows.filter(
    ({ row }) => row.targetMealId !== currentMealId,
  );
  const renderRow = ({ row, index }: (typeof indexedRows)[number]) => (
    <PortionDraftRow
      key={row.id}
      source={source}
      row={row}
      index={index}
      eaters={eaters}
      targetMeals={targetMeals}
      canRemove={rows.length > 1 || source.portions.length > 0}
      onRemove={() => onRemove(index)}
      onUpdate={(patch) => onUpdate(index, patch)}
    />
  );

  return (
    <Stack gap="sm">
      <Row align="center" justify="between">
        <Stack gap={null}>
          <span className="text-sm font-medium">Who ate how much?</span>
          <Description size="xs">
            Enter the amount for this meal. Portions saved to another meal stay
            with that meal's date.
          </Description>
        </Stack>
        <Button type="button" variant="outline" size="sm" onClick={onAdd}>
          <AddIcon className="size-4" />
          Add person
        </Button>
      </Row>
      <Stack gap="sm">
        {currentRows.map(renderRow)}
        {otherRows.length ? (
          <Panel tone="muted">
            <Disclosure
              summary="Other meals"
              meta={otherRows.length}
              keepMounted
            >
              <Stack gap="sm" className="pt-1">
                {otherRows.map(renderRow)}
              </Stack>
            </Disclosure>
          </Panel>
        ) : null}
      </Stack>
    </Stack>
  );
}

function PortionDraftRow({
  source,
  row,
  index,
  eaters,
  targetMeals,
  canRemove,
  onRemove,
  onUpdate,
}: {
  source: MealPreparation;
  row: PortionDraft;
  index: number;
  eaters: PreparationEaterOption[];
  targetMeals: PreparationTargetOption[];
  canRemove: boolean;
  onRemove: () => void;
  onUpdate: (patch: Partial<PortionDraft>) => void;
}) {
  const queryClient = useQueryClient();
  useEntityMetadata("meal");
  useEntityMetadata("ledgerParty");
  const suggestedUnits = useMemo(
    () => (source.recipeYield ? [source.recipeYield.unit] : []),
    [source.recipeYield],
  );
  const eaterItems = useMemo(
    () =>
      eaters.map((eater) =>
        buildRecordComboboxItem(queryClient, "ledgerParty", eater),
      ),
    [eaters, queryClient],
  );
  const mealItems = useMemo(
    () =>
      targetMeals.map((meal) => {
        // `mealLabel` already names the day; the row's date projection would
        // repeat it.
        const { id, shortcode, thumb } = buildRecordComboboxItem(
          queryClient,
          "meal",
          meal,
        );
        return {
          id,
          shortcode,
          thumb,
          name:
            meal.mealKind === null
              ? `${mealLabel(meal)} · ${meal.mealKindEmptyLabel}`
              : mealLabel(meal),
          ...(meal.mealKind === null
            ? { disabledReason: `Meal kind: ${meal.mealKindEmptyLabel}` }
            : {}),
        };
      }),
    [targetMeals, queryClient],
  );
  return (
    <div className="space-y-2 border border-[var(--border)] bg-sheet p-3">
      <Row align="center" justify="between" gap="sm">
        <span className="text-xs font-medium text-muted-foreground">
          Person {index + 1}
        </span>
        <RemoveButton
          type="button"
          size="icon"
          aria-label={`Remove person ${index + 1}`}
          onClick={onRemove}
          disabled={!canRemove}
        />
      </Row>
      <div className="grid gap-2 sm:grid-cols-[1fr_1fr_minmax(11rem,0.9fr)]">
        <Picker
          mode="choose"
          entity="ledgerParty"
          items={eaterItems}
          value={eaterItems.find((item) => item.id === row.eaterId) ?? null}
          setValue={(item) => onUpdate({ eaterId: item?.id ?? null })}
          label="Eater"
          placeholder="Choose person"
          className="min-w-0"
        />
        <Picker
          mode="choose"
          entity="meal"
          items={mealItems}
          value={mealItems.find((item) => item.id === row.targetMealId) ?? null}
          setValue={(item) => onUpdate({ targetMealId: item?.id ?? null })}
          label="Meal"
          placeholder="Choose meal"
          className="min-w-0"
        />
        <FoodAmountEditor
          id={`${source.mealRecipeId}-amount-${index}`}
          amount={row.amount}
          onChange={(amount) => onUpdate({ amount })}
          sourceKind="recipe"
          nutritionProvenance={{ source: "recipe", detail: null, usda: null }}
          suggestedUnits={suggestedUnits}
          estimate={
            row.amount
              ? calculateFoodAmount(row.amount, {
                  kind: "recipe",
                  batch: source.totals,
                  yieldBasis: source.yieldBasis,
                  recipeYield: source.recipeYield,
                  servings: source.recipeServings,
                  servingsUpper: source.recipeServingsUpper,
                  scale: source.scale,
                })
              : null
          }
        />
      </div>
    </div>
  );
}

function amountsEqual(
  first: MealFoodAmount | null,
  second: MealFoodAmount | null,
): boolean {
  return (
    first === second ||
    (first != null &&
      second != null &&
      first.value === second.value &&
      first.unit === second.unit)
  );
}

function yieldBasisLabel(basis: MealPreparationYieldBasis): string {
  const labels = {
    actual: "actual measured yield",
    estimated: "estimated mass yield",
    recipe: "recipe mass yield",
    missing: "no mass yield recorded",
  } as const;
  return labels[basis.kind];
}

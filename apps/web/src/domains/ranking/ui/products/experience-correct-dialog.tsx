import type { ProductShortcode } from "@cubby/schemas/identifiers";
import type {
  ProductExperienceOut,
  RankingExperienceChangeOut,
} from "@cubby/schemas/ranking";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { useEntityActionCommands } from "~/entity/editing/use-entity-commands";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { Picker } from "~/ui/forms/picker";
import { Button } from "~/ui/primitives/button";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Description } from "~/ui/primitives/description";
import { QueryError } from "~/ui/primitives/error-display";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  experienceContext,
  type ProductScope,
  productTitle,
} from "./product-rating-format";
import {
  CandidateList,
  factsDraft,
  FactsFields,
  knownTarget,
  type ProductTarget,
  ProductTargetFields,
  sameFacts,
  statedAttributes,
  useProductTarget,
} from "./product-target";

/** Moves experiences to the Product they really were, with the swap offered as Undo. */
export function useMoveExperiences(
  { profile }: ProductScope,
  /** Set where the failure is shown in place instead of as a toast. */
  onError?: () => void,
) {
  const undo = useMutation({
    ...ranking.moveExperiences.mutationOptions(),
    onSuccess: () => {
      toast.success("Correction undone");
    },
  });
  return useMutation({
    ...ranking.moveExperiences.mutationOptions(),
    ...(onError ? { onError } : {}),
    onSuccess: (result, { experienceIds, fromProductId }) => {
      const moved = result.experiences[0]?.product;
      if (result.status !== "saved" || !moved) return;
      toast.success(`Moved to ${productTitle(moved, profile)}`, {
        action: {
          label: "Undo",
          onClick: () =>
            undo.mutate({
              experienceIds,
              fromProductId: moved.id,
              target: { productId: fromProductId },
            }),
        },
      });
    },
  });
}

/** Corrects the Product itself, so every experience of it follows. */
function FixProduct({
  experience: { product },
  scope: { profile },
  formId,
  onPending,
  onError,
  onDone,
}: {
  experience: ProductExperienceOut;
  scope: ProductScope;
  formId: string;
  onPending: (pending: boolean) => void;
  onError: (message: string | undefined) => void;
  onDone: () => void;
}) {
  const commands = useEntityActionCommands("product");
  const [opened] = useState(() => factsDraft(product));
  const [draft, setDraft] = useState(opened);

  const save = async () => {
    if (sameFacts(opened, draft)) {
      onDone();
      return;
    }
    // Only what changed here is written, over whatever the Product says now.
    const attributes = Object.entries(draft.attributes).filter(
      ([key, value]) => value.trim() !== (opened.attributes[key] ?? ""),
    );
    const next: Partial<Pick<typeof product, "name" | "size" | "attributes">> =
      {};
    const previous: typeof next = {};
    if (draft.name.trim() !== opened.name) {
      next.name = draft.name.trim();
      previous.name = product.name;
    }
    if (draft.size.trim() !== opened.size) {
      next.size = draft.size.trim() || null;
      previous.size = product.size;
    }
    if (attributes.length > 0) {
      next.attributes = statedAttributes({
        ...product.attributes,
        ...Object.fromEntries(attributes),
      });
      previous.attributes = product.attributes;
    }
    onPending(true);
    onError(undefined);
    try {
      await commands.updateAction({ id: product.id, data: next }, "full");
      toast.success(`${profile.labels.product} corrected`, {
        action: {
          label: "Undo",
          onClick: () => {
            void commands
              .updateAction({ id: product.id, data: previous }, "full")
              .then(() => toast.success("Correction undone"))
              .catch((error: unknown) => toast.error(getErrorMessage(error)));
          },
        },
      });
      onDone();
    } catch (error) {
      onError(getErrorMessage(error));
    } finally {
      onPending(false);
    }
  };

  return (
    <form
      id={formId}
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <Stack gap="md">
        <Description>
          Changes the Product everywhere, for all of its{" "}
          {profile.labels.experiences}. Change its{" "}
          {profile.labels.brand.toLowerCase()} on{" "}
          <EntityRefLink entity="product" id={product.id} name={product.name} />
        </Description>
        <FactsFields
          profile={profile}
          value={draft}
          onChange={setDraft}
          brand={false}
        />
      </Stack>
    </form>
  );
}

/** Which of a Product's experiences were really another one. */
function MoveFields({
  experience,
  scope,
  chosen,
  onChange,
}: {
  experience: ProductExperienceOut;
  scope: ProductScope;
  chosen: readonly string[];
  onChange: (ids: string[]) => void;
}) {
  const history = useQuery(
    ranking.experiences.queryOptions({
      productId: experience.product.id,
      limit: 100,
    }),
  );
  if (history.isError)
    return (
      <QueryError
        query={history}
        title={`other ${scope.profile.labels.experiences}`}
      />
    );
  // The read also lists Products that share this rank; those stay put.
  const same = (history.data?.items ?? []).filter(
    ({ product }) => product.id === experience.product.id,
  );
  if (same.length < 2) return null;
  return (
    <fieldset className="min-w-0">
      <legend className="mb-1 text-sm font-medium">Applies to</legend>
      {same.map((entry) => (
        <label
          key={entry.id}
          className="flex min-h-9 cursor-pointer items-center gap-2 text-sm max-md:min-h-11"
        >
          <Checkbox
            checked={chosen.includes(entry.id)}
            onCheckedChange={(checked) =>
              onChange(
                checked
                  ? [...chosen, entry.id]
                  : chosen.filter((id) => id !== entry.id),
              )
            }
          />
          {experienceContext(entry)}
        </label>
      ))}
      <Description size="xs">
        Notes and scores move with the ones you choose.
      </Description>
    </fieldset>
  );
}

/** Fix a Product's facts, or move experiences onto the Product they really were. */
export function ExperienceCorrectDialog({
  experience,
  scope,
  onClose,
  onCorrected,
}: {
  experience: ProductExperienceOut;
  scope: ProductScope;
  onClose: () => void;
  /** Saved, and which Product the experience is on now. */
  onCorrected?: (productId: ProductShortcode) => void;
}) {
  const formId = useId();
  // The Product as it was when this opened, so a move names where the member
  // saw it and the server refuses one that already left.
  const [opened] = useState(experience);
  const { profile } = scope;
  const { labels } = profile;
  const [mode, setMode] = useState<"fix" | "move">("fix");
  const [fixing, setFixing] = useState(false);
  const [fixError, setFixError] = useState<string>();
  const [chosen, setChosen] = useState<string[]>([opened.id]);
  const target = useProductTarget({ scope, initialFacts: opened.product });
  const [candidates, setCandidates] = useState<
    RankingExperienceChangeOut["candidates"] | null
  >(null);
  const move = useMoveExperiences(scope, () => undefined);

  const unchanged = target.chosenId
    ? target.chosenId === opened.product.id
    : sameFacts(target.draft, factsDraft(opened.product));

  const done = (productId: ProductShortcode = opened.product.id) => {
    onCorrected?.(productId);
    onClose();
  };
  const submitMove = (to: ProductTarget) =>
    move.mutate(
      {
        experienceIds: chosen,
        fromProductId: opened.product.id,
        target: to,
      },
      {
        onSuccess: (result) => {
          if (result.status === "choose") {
            setCandidates(result.candidates);
            return;
          }
          const moved = result.experiences[0]?.product.id;
          done(moved);
        },
      },
    );
  const moveError = move.error ? getErrorMessage(move.error) : undefined;
  const pending = fixing || move.isPending;

  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="md"
      title={`Correct ${labels.product.toLowerCase()}`}
      description={productTitle(opened.product, profile)}
      pending={pending}
      error={mode === "fix" ? fixError : moveError}
      {...(candidates
        ? {
            footer: (
              <Row justify="between" gap="sm">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => setCandidates(null)}
                >
                  Back
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending}
                  onClick={() => submitMove(target.target(true))}
                >
                  None of these, add new
                </Button>
              </Row>
            ),
          }
        : {
            primary: {
              label: "Save correction",
              form: formId,
              pending,
              disabled:
                mode === "move" &&
                (unchanged || chosen.length === 0 || !target.ready),
            },
          })}
    >
      {candidates ? (
        <CandidateList
          candidates={candidates}
          profile={profile}
          disabled={pending}
          onPick={({ id }) => submitMove(knownTarget(scope, id))}
        />
      ) : (
        <Stack gap="md">
          <Picker
            mode="segmented"
            compact
            label="What to correct"
            value={mode}
            onValueChange={(value) => {
              if (value === "fix" || value === "move") setMode(value);
            }}
            options={[
              { value: "fix", label: "Fix the details" },
              {
                value: "move",
                label: `It was another ${labels.product.toLowerCase()}`,
              },
            ]}
          />
          {mode === "fix" ? (
            <FixProduct
              experience={experience}
              scope={scope}
              formId={formId}
              onPending={setFixing}
              onError={setFixError}
              onDone={done}
            />
          ) : (
            <form
              id={formId}
              onSubmit={(event) => {
                event.preventDefault();
                if (event.target !== event.currentTarget) return;
                submitMove(target.target(false));
              }}
            >
              <Stack gap="md">
                <ProductTargetFields target={target} disabled={pending} />
                <MoveFields
                  experience={opened}
                  scope={scope}
                  chosen={chosen}
                  onChange={setChosen}
                />
              </Stack>
            </form>
          )}
        </Stack>
      )}
    </Overlay>
  );
}

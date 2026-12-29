import type {
  LedgerPartyShortcode,
  PlaceShortcode,
} from "@cubby/schemas/identifiers";
import type { ProductExperienceOut } from "@cubby/schemas/ranking";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { useMemberParties } from "~/entity/components/use-member-parties";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { householdLocalDate } from "~/lib/household-date";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { FormFieldGroup } from "~/ui/forms/form-field-group";
import { SideBySideFields } from "~/ui/forms/form-utils";
import { Checkbox } from "~/ui/primitives/checkbox";
import { Overlay } from "~/ui/surfaces/overlay";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { ExperiencePhotoField, useExperiencePhoto } from "./experience-photo";
import { PickerBoundary } from "./picker-boundary";
import {
  type ProductScope,
  productTitle,
  sentenceCase,
} from "./product-rating-format";

/** When, where and with whom. */
export interface Occasion {
  date: string | null;
  place: ComboboxItem<PlaceShortcode> | null;
  members: readonly LedgerPartyShortcode[];
}

export function OccasionFields({
  value,
  onChange,
  me,
  disabled = false,
}: {
  value: Occasion;
  onChange: (value: Occasion) => void;
  me: LedgerPartyShortcode | null;
  disabled?: boolean;
}) {
  const parties = useMemberParties();
  return (
    <Stack gap="md">
      <SideBySideFields>
        <FormFieldGroup label="Date">
          {({ controlId }) => (
            <DatePickerInput
              id={controlId}
              value={value.date}
              clearable
              max={householdLocalDate()}
              disabled={disabled}
              onChange={(date) => onChange({ ...value, date })}
            />
          )}
        </FormFieldGroup>
        <FormFieldGroup label="Place">
          {({ controlId }) => (
            <PickerBoundary controlId={controlId}>
              <EntityReferencePicker
                entity="place"
                inputId={controlId}
                label="Place"
                placeholder="Optional"
                creatable
                clearable
                disabled={disabled}
                value={value.place}
                setValue={(place) => onChange({ ...value, place })}
              />
            </PickerBoundary>
          )}
        </FormFieldGroup>
      </SideBySideFields>
      <fieldset className="min-w-0" disabled={disabled}>
        <legend className="mb-1 text-sm font-medium">Who tried it</legend>
        <Row gap="md" wrap>
          {parties.map((party) => (
            <label
              key={party.id}
              className="flex min-h-9 cursor-pointer items-center gap-2 text-sm max-md:min-h-11"
            >
              <Checkbox
                checked={value.members.includes(party.id)}
                disabled={disabled}
                onCheckedChange={(checked) =>
                  onChange({
                    ...value,
                    members: checked
                      ? [...value.members, party.id]
                      : value.members.filter((id) => id !== party.id),
                  })
                }
              />
              <MemberAvatar ledgerPartyId={party.id} name={party.name} />
              <span>
                {party.name}
                {party.id === me ? (
                  <span className="text-muted-foreground"> (you)</span>
                ) : null}
              </span>
            </label>
          ))}
        </Row>
      </fieldset>
    </Stack>
  );
}

/** Change the occasion, never which Product it was. */
export function ExperienceEditDialog({
  experience,
  scope,
  me,
  onClose,
}: {
  experience: ProductExperienceOut;
  scope: ProductScope;
  me: LedgerPartyShortcode | null;
  onClose: () => void;
}) {
  const formId = useId();
  const { labels } = scope.profile;
  const photo = useExperiencePhoto(experience.photo);
  const before = experience.participants.map(
    (participant) => participant.ledgerPartyId,
  );
  const [occasion, setOccasion] = useState<Occasion>({
    date: experience.date,
    place: experience.place,
    members: before,
  });
  const save = useMutation({
    ...ranking.updateExperience.mutationOptions(),
    // The dialog shows its own failure.
    onError: () => undefined,
    onSuccess: () => {
      toast.success(`${sentenceCase(labels.experience)} updated`);
      onClose();
    },
  });
  return (
    <Overlay
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      size="md"
      title={`Edit ${labels.experience}`}
      description={productTitle(experience.product, scope.profile)}
      error={save.error ? getErrorMessage(save.error) : undefined}
      primary={{
        label: "Save",
        form: formId,
        pending: save.isPending,
        disabled: occasion.members.length === 0 || photo.isUploading,
      }}
    >
      <form
        id={formId}
        onSubmit={(event) => {
          event.preventDefault();
          // A dialog opened from a field submits through this form's tree.
          if (event.target !== event.currentTarget) return;
          const placeId = occasion.place?.id ?? null;
          const imageId = photo.value?.id ?? null;
          save.mutate({
            experienceId: experience.id,
            ...(occasion.date === experience.date
              ? {}
              : { date: occasion.date }),
            ...(placeId === (experience.place?.id ?? null) ? {} : { placeId }),
            ...(imageId === (experience.photo?.id ?? null) ? {} : { imageId }),
            participants: occasion.members
              .filter((id) => !before.includes(id))
              .map((ledgerPartyId) => ({ ledgerPartyId })),
            removeParticipantIds: before.filter(
              (id) => !occasion.members.includes(id),
            ),
          });
        }}
      >
        <Stack gap="md">
          <ExperiencePhotoField photo={photo} disabled={save.isPending} />
          <OccasionFields
            value={occasion}
            onChange={setOccasion}
            me={me}
            disabled={save.isPending}
          />
        </Stack>
      </form>
    </Overlay>
  );
}

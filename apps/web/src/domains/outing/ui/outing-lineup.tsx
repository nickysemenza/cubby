import type {
  ArtistShortcode,
  LedgerPartyShortcode,
  OutingShortcode,
  PlaceShortcode,
} from "@cubby/schemas/identifiers";
import {
  OUTING_SET_TYPE_LABELS,
  outingSetTypeValues,
  type OutingSetOut,
  type OutingSetType,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useRef, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { formatPlainDate } from "~/lib/date-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type MemberEditorProps, useOutingFieldId } from "./outing-editor";

const SET_TYPE_OPTIONS: readonly PickerOption[] = outingSetTypeValues.map(
  (value) => ({
    value,
    label: OUTING_SET_TYPE_LABELS[value],
  }),
);

interface SetDraft {
  id?: string;
  date: string;
  sortOrder: number;
  setType: OutingSetType;
  stage: string;
  placeOverride: ComboboxItem<PlaceShortcode> | null;
  placeholderLabel: string;
  publicSlug: string;
  artists: Array<{ id: ArtistShortcode; name: string }>;
}

function emptySetDraft(defaultDate: string, nextSortOrder: number): SetDraft {
  return {
    date: defaultDate,
    sortOrder: nextSortOrder,
    setType: "live",
    stage: "",
    placeOverride: null,
    placeholderLabel: "",
    publicSlug: "",
    artists: [],
  };
}

function setDraftFromOut(set: OutingSetOut): SetDraft {
  return {
    id: set.id,
    date: set.date,
    sortOrder: set.sortOrder,
    setType: set.setType,
    stage: set.stage ?? "",
    placeOverride:
      set.placeOverrideId && set.placeOverrideName
        ? { id: set.placeOverrideId, name: set.placeOverrideName }
        : null,
    placeholderLabel: set.placeholderLabel ?? "",
    publicSlug: set.publicSlug ?? "",
    artists: set.artists.map((artist) => ({
      id: artist.artistId,
      name: artist.artistName,
    })),
  };
}

function setDisplayName(set: OutingSetOut): string {
  if (set.artists.length > 0) {
    return set.artists.map((artist) => artist.artistName).join(" b2b ");
  }
  return set.placeholderLabel ?? "Unbilled set";
}

function SetRatingInlineForm({
  outingId,
  set,
  memberOptions,
  defaultMemberId,
  onDone,
}: {
  outingId: OutingShortcode;
  set: OutingSetOut;
  memberOptions: PickerOption[];
  defaultMemberId: LedgerPartyShortcode | null;
  onDone: () => void;
}) {
  const fieldId = useOutingFieldId();
  const initialMemberId =
    defaultMemberId ?? set.attendances[0]?.ledgerPartyId ?? null;
  const initialRow = set.attendances.find(
    (row) => row.ledgerPartyId === initialMemberId,
  );
  const [memberId, setMemberId] = useState<LedgerPartyShortcode | null>(
    initialMemberId,
  );
  const [rating, setRating] = useState<number | null>(
    initialRow?.rating ?? null,
  );
  const [notes, setNotes] = useState(initialRow?.notes ?? "");

  const upsertSetAttendance = useMutation({
    ...outing.upsertSetAttendance.mutationOptions(),
    onSuccess: () => {
      toast.success("Set attendance saved");
      onDone();
    },
    onError: (error) => {
      showErrorToast(error);
    },
  });

  const handleMemberChange = (next: string | null) => {
    const nextId = (next as LedgerPartyShortcode | null) ?? null;
    setMemberId(nextId);
    const existing = set.attendances.find(
      (row) => row.ledgerPartyId === nextId,
    );
    setRating(existing?.rating ?? null);
    setNotes(existing?.notes ?? "");
  };

  return (
    <Panel tone="muted" className="mt-2">
      <Stack gap="sm">
        <Row align="end" wrap gap="sm">
          <Stack gap="xs" className="min-w-36 flex-1">
            <Label htmlFor={fieldId("member")}>Member</Label>
            <Picker
              inputId={fieldId("member")}
              mode="choose"
              options={memberOptions}
              value={memberId}
              onValueChange={handleMemberChange}
              placeholder="Pick member"
            />
          </Stack>
          <Stack gap="xs" className="w-28">
            <Label htmlFor={fieldId("rating")}>Rating (optional, 1–10)</Label>
            <NumberInput
              id={fieldId("rating")}
              value={rating}
              onValueChange={setRating}
              min={1}
              max={10}
              step={0.5}
              placeholder="8.5"
            />
          </Stack>
          <Stack gap="xs" className="min-w-44 flex-[2]">
            <Label htmlFor={fieldId("notes")}>Set notes</Label>
            <Input
              id={fieldId("notes")}
              value={notes}
              onChange={(event) => setNotes(event.target.value)}
              placeholder="Highlight, encore, sound quality…"
            />
          </Stack>
        </Row>
        <Row justify="end" gap="xs">
          <Button type="button" variant="ghost" size="sm" onClick={onDone}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!memberId || upsertSetAttendance.isPending}
            onClick={() => {
              if (!memberId) return;
              upsertSetAttendance.mutate({
                outingId,
                setAttendance: {
                  outingSetId: set.id,
                  ledgerPartyId: memberId,
                  rating,
                  notes: notes.trim() || null,
                },
              });
            }}
          >
            Save attendance
          </Button>
        </Row>
      </Stack>
    </Panel>
  );
}

export function OutingLineup({
  outingRecord,
  memberOptions,
  defaultMemberId,
}: MemberEditorProps) {
  const fieldId = useOutingFieldId();

  const [setDraft, setSetDraft] = useState<SetDraft | null>(null);
  const setDraftRef = useRef<SetDraft | null>(null);
  setDraftRef.current = setDraft;
  const [artistPickerValue, setArtistPickerValue] =
    useState<ComboboxItem<ArtistShortcode> | null>(null);
  const [ratingSetId, setRatingSetId] = useState<string | null>(null);
  const [pendingDeleteSet, setPendingDeleteSet] = useState<OutingSetOut | null>(
    null,
  );

  const upsertSet = useMutation({
    ...outing.upsertSet.mutationOptions(),
    onError: (error) => {
      showErrorToast(error);
    },
  });

  const deleteSet = useMutation({
    ...outing.deleteSet.mutationOptions(),
    onSuccess: () => {
      toast.success("Set removed");
    },
    onError: (error) => {
      showErrorToast(error);
    },
  });

  const openNewSetForm = () => {
    setSetDraft(
      emptySetDraft(outingRecord.startDate, outingRecord.sets.length),
    );
    setArtistPickerValue(null);
  };

  const submitSet = () => {
    const submitted = setDraft;
    if (!submitted) return;
    if (
      submitted.artists.length === 0 &&
      submitted.placeholderLabel.trim().length === 0
    ) {
      toast.error("Add at least one artist or a placeholder label");
      return;
    }
    const isEdit = Boolean(submitted.id);
    upsertSet.mutate(
      {
        outingId: outingRecord.id,
        set: {
          ...(submitted.id ? { id: submitted.id } : {}),
          date: submitted.date,
          sortOrder: submitted.sortOrder,
          setType: submitted.setType,
          stage: submitted.stage.trim() || null,
          placeOverrideId: submitted.placeOverride?.id ?? null,
          placeholderLabel: submitted.placeholderLabel.trim() || null,
          publicSlug: submitted.publicSlug.trim() || null,
          artists: submitted.artists.map((artist, position) => ({
            artistId: artist.id,
            position,
          })),
        },
      },
      {
        onSuccess: () => {
          toast.success(isEdit ? "Set updated" : "Set added");
          if (setDraftRef.current === submitted) {
            setSetDraft(null);
            setArtistPickerValue(null);
          }
        },
      },
    );
  };

  return (
    <Stack gap="sm">
      <Row align="center" justify="between" wrap gap="xs">
        <Row align="baseline" gap="xs">
          <h3 className="text-sm font-medium text-foreground-strong">
            Sets & lineup
          </h3>
          {outingRecord.sets.length > 0 && (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {countLabel(outingRecord.sets.length, "set")}
            </span>
          )}
        </Row>
        <Row align="center" gap="xs">
          <Link
            to="/rankings"
            className="text-xs font-medium text-link hover:underline"
          >
            Rank shows
          </Link>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="text-xs text-link"
            onClick={openNewSetForm}
          >
            <AddIcon />
            Add set
          </Button>
        </Row>
      </Row>
      <Stack gap="sm">
        {setDraft && (
          <Panel
            tone="muted"
            title={setDraft.id ? "Edit set" : "New set"}
            headingAs="h4"
          >
            <Stack gap="sm">
              <Stack gap="xs">
                <Label htmlFor={fieldId("artists")}>
                  Artists (in billing order)
                </Label>
                {setDraft.artists.length > 0 && (
                  <Row wrap gap="xs">
                    {setDraft.artists.map((artist, idx) => (
                      <Badge
                        key={artist.id}
                        variant="outline"
                        className="gap-1 pr-1"
                      >
                        <span>{artist.name}</span>
                        <button
                          type="button"
                          aria-label={`Remove ${artist.name}`}
                          className="inline-flex items-center text-muted-foreground hover:text-foreground"
                          onClick={() =>
                            setSetDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    artists: prev.artists.filter(
                                      (_, i) => i !== idx,
                                    ),
                                  }
                                : prev,
                            )
                          }
                        >
                          <CloseIcon className="size-3" />
                        </button>
                      </Badge>
                    ))}
                  </Row>
                )}
                <EntityReferencePicker
                  inputId={fieldId("artists")}
                  entity="artist"
                  label="Add billed artist"
                  placeholder="Search artist to add…"
                  value={artistPickerValue}
                  setValue={(item) => {
                    if (!item) return;
                    setSetDraft((prev) => {
                      if (!prev) return prev;
                      if (prev.artists.some((a) => a.id === item.id)) {
                        return prev;
                      }
                      return {
                        ...prev,
                        artists: [
                          ...prev.artists,
                          { id: item.id, name: item.name },
                        ],
                      };
                    });
                    setArtistPickerValue(null);
                  }}
                />
              </Stack>

              <Row wrap gap="sm">
                <Stack gap="xs" className="min-w-40 flex-1">
                  <Label htmlFor={fieldId("date")}>Date</Label>
                  <DatePickerInput
                    id={fieldId("date")}
                    value={setDraft.date}
                    onChange={(next) => {
                      if (next) {
                        setSetDraft((prev) =>
                          prev ? { ...prev, date: next } : prev,
                        );
                      }
                    }}
                  />
                </Stack>
                <Stack gap="xs" className="min-w-32 flex-1">
                  <Label htmlFor={fieldId("set-type")}>Set type</Label>
                  <Picker
                    inputId={fieldId("set-type")}
                    mode="choose"
                    options={SET_TYPE_OPTIONS}
                    value={setDraft.setType}
                    onValueChange={(next) => {
                      if (next) {
                        setSetDraft((prev) =>
                          prev
                            ? { ...prev, setType: next as OutingSetType }
                            : prev,
                        );
                      }
                    }}
                  />
                </Stack>
                <Stack gap="xs" className="w-24">
                  <Label htmlFor={fieldId("order")}>Order</Label>
                  <NumberInput
                    id={fieldId("order")}
                    value={setDraft.sortOrder}
                    onValueChange={(next) =>
                      setSetDraft((prev) =>
                        prev
                          ? { ...prev, sortOrder: Math.max(0, next ?? 0) }
                          : prev,
                      )
                    }
                    min={0}
                    step={1}
                  />
                </Stack>
              </Row>

              <Row wrap gap="sm">
                <Stack gap="xs" className="min-w-40 flex-1">
                  <Label htmlFor={fieldId("stage")}>Stage</Label>
                  <Input
                    id={fieldId("stage")}
                    value={setDraft.stage}
                    onChange={(event) =>
                      setSetDraft((prev) =>
                        prev ? { ...prev, stage: event.target.value } : prev,
                      )
                    }
                    placeholder="Optional stage name"
                  />
                </Stack>
                <Stack gap="xs" className="min-w-48 flex-1">
                  <Label htmlFor={fieldId("venue-override")}>
                    Venue override
                  </Label>
                  <EntityReferencePicker
                    inputId={fieldId("venue-override")}
                    entity="place"
                    label="Venue override"
                    placeholder="Inherits outing place"
                    clearable
                    value={setDraft.placeOverride}
                    setValue={(item) =>
                      setSetDraft((prev) =>
                        prev ? { ...prev, placeOverride: item } : prev,
                      )
                    }
                  />
                </Stack>
              </Row>

              <Row wrap gap="sm">
                <Stack gap="xs" className="min-w-40 flex-1">
                  <Label htmlFor={fieldId("placeholder-label")}>
                    Placeholder label (if unbilled)
                  </Label>
                  <Input
                    id={fieldId("placeholder-label")}
                    value={setDraft.placeholderLabel}
                    onChange={(event) =>
                      setSetDraft((prev) =>
                        prev
                          ? { ...prev, placeholderLabel: event.target.value }
                          : prev,
                      )
                    }
                    placeholder="e.g. Secret guest"
                  />
                </Stack>
                <Stack gap="xs" className="min-w-40 flex-1">
                  <Label htmlFor={fieldId("public-slug")}>Public slug</Label>
                  <Input
                    id={fieldId("public-slug")}
                    readOnly={outingRecord.sets.some(
                      (set) => set.id === setDraft.id && set.publicSlug != null,
                    )}
                    value={setDraft.publicSlug}
                    onChange={(event) =>
                      setSetDraft((prev) =>
                        prev
                          ? { ...prev, publicSlug: event.target.value }
                          : prev,
                      )
                    }
                    placeholder="Optional frozen slug"
                  />
                </Stack>
              </Row>

              <Row justify="end" gap="xs">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setSetDraft(null)}
                >
                  Cancel
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={upsertSet.isPending}
                  onClick={submitSet}
                >
                  {setDraft.id ? "Save set" : "Add set"}
                </Button>
              </Row>
            </Stack>
          </Panel>
        )}

        {outingRecord.sets.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No sets logged on this outing yet.
          </p>
        ) : (
          <RecordList aria-label="Sets & lineup">
            {outingRecord.sets.map((set) => (
              <RecordRow
                key={set.id}
                primary={
                  <Row align="center" wrap gap="xs">
                    {set.artists.length > 0 ? (
                      set.artists.map((artist, idx) => (
                        <Row key={artist.artistId} align="center" gap="xs">
                          {idx > 0 && (
                            <span className="text-xs text-muted-foreground">
                              b2b
                            </span>
                          )}
                          <EntityRefLink
                            entity="artist"
                            id={artist.artistId}
                            name={artist.artistName}
                          />
                        </Row>
                      ))
                    ) : (
                      <Badge variant="outline">
                        {set.placeholderLabel ?? "Unbilled set"}
                      </Badge>
                    )}
                    <Badge variant="secondary" size="xs">
                      {OUTING_SET_TYPE_LABELS[set.setType]}
                    </Badge>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">
                      {formatPlainDate(set.date)}
                    </span>
                    {set.stage && (
                      <Badge variant="outline" size="xs">
                        {set.stage}
                      </Badge>
                    )}
                    {set.placeOverrideId && set.placeOverrideName && (
                      <EntityRefLink
                        entity="place"
                        id={set.placeOverrideId}
                        name={set.placeOverrideName}
                      />
                    )}
                  </Row>
                }
                secondary={
                  set.attendances.length > 0 ? (
                    <Row wrap gap="xs">
                      {set.attendances.map((att) => (
                        <Badge
                          key={att.ledgerPartyId}
                          variant="outline"
                          size="sm"
                          className="gap-1"
                        >
                          <span>{att.ledgerPartyName}</span>
                          {att.rating != null && (
                            <span className="font-semibold">
                              {att.rating}/10
                            </span>
                          )}
                          {att.notes && (
                            <span className="max-w-56 truncate text-muted-foreground">
                              · {att.notes}
                            </span>
                          )}
                        </Badge>
                      ))}
                    </Row>
                  ) : undefined
                }
                actions={
                  <Row align="center" gap="xs">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={() =>
                        setRatingSetId((current) =>
                          current === set.id ? null : set.id,
                        )
                      }
                    >
                      Log attendance
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label="Edit set"
                      onClick={() => setSetDraft(setDraftFromOut(set))}
                    >
                      <EditIcon />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      className="hover:bg-destructive-surface hover:text-destructive"
                      aria-label={`Remove ${setDisplayName(set)} set`}
                      disabled={deleteSet.isPending}
                      onClick={() => setPendingDeleteSet(set)}
                    >
                      <DeleteIcon />
                    </Button>
                  </Row>
                }
                detail={
                  ratingSetId === set.id ? (
                    <SetRatingInlineForm
                      outingId={outingRecord.id}
                      set={set}
                      memberOptions={memberOptions}
                      defaultMemberId={defaultMemberId}
                      onDone={() => setRatingSetId(null)}
                    />
                  ) : undefined
                }
                clip={false}
              />
            ))}
          </RecordList>
        )}
      </Stack>
      <ConfirmDialog
        open={pendingDeleteSet !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDeleteSet(null);
        }}
        irreversible={true}
        title={
          pendingDeleteSet
            ? `Remove ${setDisplayName(pendingDeleteSet)}?`
            : "Remove set?"
        }
        description="This removes the set and any logged member ratings or notes for it."
        action="Remove set"
        pendingAction="Removing…"
        pending={deleteSet.isPending}
        onConfirm={() => {
          if (!pendingDeleteSet) return;
          const target = pendingDeleteSet;
          deleteSet.mutate(
            {
              outingId: outingRecord.id,
              setId: target.id,
            },
            {
              onSuccess: () => {
                setPendingDeleteSet((current) =>
                  current?.id === target.id ? null : current,
                );
              },
            },
          );
        }}
      />
    </Stack>
  );
}

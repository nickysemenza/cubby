import type {
  ArtistShortcode,
  ExpenseShortcode,
  LedgerPartyShortcode,
  OutingShortcode,
  PlaceShortcode,
} from "@cubby/schemas/identifiers";
import {
  OUTING_SET_TYPE_LABELS,
  OUTING_TIER_LABELS,
  outingSetTypeValues,
  outingTierValues,
  type OutingAttendanceOut,
  type OutingSetOut,
  type OutingSetType,
  type OutingTier,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useId, useMemo, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import type { DetailSlotComponent } from "~/entity/entity-detail/detail-slots";
import { entityListFor } from "~/entity/entity-list-query";
import { EntityReferencePicker } from "~/entity/picker/entity-reference-picker";
import { rippleFor } from "~/integrations/tanstack-query/cache-tags";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { invalidateOperationTags } from "~/integrations/tanstack-query/operation-cache";
import { authClient } from "~/lib/auth-client";
import { formatPlainDate } from "~/lib/date-format";
import { formatCurrency } from "~/lib/number-format";
import { DatePickerInput } from "~/ui/data-ink/date-picker-input";
import type { ComboboxItem } from "~/ui/forms/combobox-types";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { CloseIcon } from "~/ui/icons/close.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { LinkIcon } from "~/ui/icons/link.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Input } from "~/ui/primitives/input";
import { Label } from "~/ui/primitives/label";
import { Spinner } from "~/ui/primitives/spinner";
import { Switch } from "~/ui/primitives/switch";
import { Textarea } from "~/ui/primitives/textarea";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

interface MemberOption {
  id: LedgerPartyShortcode;
  name: string;
}

const SET_TYPE_OPTIONS: readonly PickerOption[] = outingSetTypeValues.map(
  (value) => ({
    value,
    label: OUTING_SET_TYPE_LABELS[value],
  }),
);

const TIER_OPTIONS: readonly PickerOption[] = [
  { value: "", label: "No tier" },
  ...outingTierValues.map((value) => ({
    value,
    label: OUTING_TIER_LABELS[value],
  })),
];

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function formatCents(cents: number): string {
  return formatCurrency(cents / 100);
}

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

interface AttendanceDraft {
  ledgerPartyId: LedgerPartyShortcode | null;
  tier: OutingTier | null;
  rating: number | null;
  historicalTicketDollars: number | null;
  publishToSite: boolean;
  review: string;
}

function attendanceDraftFromOut(att: OutingAttendanceOut): AttendanceDraft {
  return {
    ledgerPartyId: att.ledgerPartyId,
    tier: att.tier,
    rating: att.rating,
    historicalTicketDollars:
      att.historicalTicketPriceCents != null
        ? att.historicalTicketPriceCents / 100
        : null,
    publishToSite: att.publishToSite,
    review: att.review ?? "",
  };
}

function SetRatingInlineForm({
  outingId,
  set,
  members,
  defaultMemberId,
  onDone,
}: {
  outingId: OutingShortcode;
  set: OutingSetOut;
  members: readonly MemberOption[];
  defaultMemberId: LedgerPartyShortcode | null;
  onDone: () => void;
}) {
  const queryClient = useQueryClient();
  const initialMemberId =
    defaultMemberId ??
    set.attendances[0]?.ledgerPartyId ??
    members[0]?.id ??
    null;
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

  const memberOptions: PickerOption[] = useMemo(
    () => members.map((member) => ({ value: member.id, label: member.name })),
    [members],
  );

  const upsertSetAttendance = useMutation({
    ...outing.upsertSetAttendance.mutationOptions(),
    onSuccess: () => {
      void invalidateOperationTags(queryClient, rippleFor(["outing"]));
      toast.success("Set rating saved");
      onDone();
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not save set rating"));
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
            <Label>Member</Label>
            <Picker
              mode="choose"
              options={memberOptions}
              value={memberId}
              onValueChange={handleMemberChange}
              placeholder="Pick member"
            />
          </Stack>
          <Stack gap="xs" className="w-28">
            <Label>Rating (1–10)</Label>
            <NumberInput
              value={rating}
              onValueChange={setRating}
              min={1}
              max={10}
              step={0.5}
              placeholder="8.5"
            />
          </Stack>
          <Stack gap="xs" className="min-w-44 flex-[2]">
            <Label>Set notes</Label>
            <Input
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
            Save set rating
          </Button>
        </Row>
      </Stack>
    </Panel>
  );
}

export const OutingSetsAttendanceSlot: DetailSlotComponent<"outing"> = ({
  record: outingRecord,
}) => {
  const queryClient = useQueryClient();
  const session = authClient.useSession();
  const publishSwitchId = useId();

  const partiesQuery = useQuery(
    entityListFor("ledgerParty").queryOptions({
      filters: {},
      pagination: { pageIndex: 0, pageSize: 50 },
    }),
  );

  const expensesQuery = useQuery(
    outing.expenses.queryOptions({ outingId: outingRecord.id }),
  );

  const members: MemberOption[] = useMemo(
    () =>
      (partiesQuery.data?.items ?? [])
        .filter((party) => party.kind === "member")
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((party) => ({ id: party.id, name: party.name })),
    [partiesQuery.data?.items],
  );

  const defaultMemberId: LedgerPartyShortcode | null = useMemo(() => {
    const signedInName = session.data?.user?.name?.trim().toLowerCase();
    if (signedInName) {
      const matched = members.find(
        (member) => member.name.trim().toLowerCase() === signedInName,
      );
      if (matched) return matched.id;
    }
    return members[0]?.id ?? null;
  }, [members, session.data?.user?.name]);

  const memberOptions: PickerOption[] = useMemo(
    () => members.map((member) => ({ value: member.id, label: member.name })),
    [members],
  );

  // Set form state
  const [setDraft, setSetDraft] = useState<SetDraft | null>(null);
  const [artistPickerValue, setArtistPickerValue] =
    useState<ComboboxItem<ArtistShortcode> | null>(null);
  const [ratingSetId, setRatingSetId] = useState<string | null>(null);

  // Attendance form state
  const [attendanceDraft, setAttendanceDraft] =
    useState<AttendanceDraft | null>(null);

  // Expense linker state
  const [expenseToLink, setExpenseToLink] =
    useState<ComboboxItem<ExpenseShortcode> | null>(null);

  const invalidateOuting = () => {
    void invalidateOperationTags(queryClient, rippleFor(["outing"]));
  };

  const upsertSet = useMutation({
    ...outing.upsertSet.mutationOptions(),
    onSuccess: () => {
      invalidateOuting();
      toast.success(setDraft?.id ? "Set updated" : "Set added");
      setSetDraft(null);
      setArtistPickerValue(null);
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not save set"));
    },
  });

  const deleteSet = useMutation({
    ...outing.deleteSet.mutationOptions(),
    onSuccess: () => {
      invalidateOuting();
      toast.success("Set removed");
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not remove set"));
    },
  });

  const upsertAttendance = useMutation({
    ...outing.upsertAttendance.mutationOptions(),
    onSuccess: () => {
      invalidateOuting();
      toast.success("Attendance saved");
      setAttendanceDraft(null);
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not save attendance"));
    },
  });

  const deleteAttendance = useMutation({
    ...outing.deleteAttendance.mutationOptions(),
    onSuccess: () => {
      invalidateOuting();
      toast.success("Attendance removed");
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not remove attendance"));
    },
  });

  const setExpenses = useMutation({
    ...outing.setExpenses.mutationOptions(),
    onSuccess: () => {
      invalidateOuting();
      setExpenseToLink(null);
      toast.success("Outing expenses updated");
    },
    onError: (error) => {
      toast.error(errorMessage(error, "Could not update outing expenses"));
    },
  });

  const openNewSetForm = () => {
    setSetDraft(
      emptySetDraft(outingRecord.startDate, outingRecord.sets.length),
    );
    setArtistPickerValue(null);
  };

  const openAttendanceForm = (existing?: OutingAttendanceOut) => {
    if (existing) {
      setAttendanceDraft(attendanceDraftFromOut(existing));
      return;
    }
    const existingForDefault = defaultMemberId
      ? outingRecord.attendances.find(
          (row) => row.ledgerPartyId === defaultMemberId,
        )
      : undefined;
    if (existingForDefault) {
      setAttendanceDraft(attendanceDraftFromOut(existingForDefault));
      return;
    }
    setAttendanceDraft({
      ledgerPartyId: defaultMemberId,
      tier: null,
      rating: null,
      historicalTicketDollars: null,
      publishToSite: false,
      review: "",
    });
  };

  const submitSet = () => {
    if (!setDraft) return;
    if (
      setDraft.artists.length === 0 &&
      setDraft.placeholderLabel.trim().length === 0
    ) {
      toast.error("Add at least one artist or a placeholder label");
      return;
    }
    upsertSet.mutate({
      outingId: outingRecord.id,
      set: {
        ...(setDraft.id ? { id: setDraft.id } : {}),
        date: setDraft.date,
        sortOrder: setDraft.sortOrder,
        setType: setDraft.setType,
        stage: setDraft.stage.trim() || null,
        placeOverrideId: setDraft.placeOverride?.id ?? null,
        placeholderLabel: setDraft.placeholderLabel.trim() || null,
        publicSlug: setDraft.publicSlug.trim() || null,
        artists: setDraft.artists.map((artist, position) => ({
          artistId: artist.id,
          position,
        })),
      },
    });
  };

  const submitAttendance = () => {
    if (!attendanceDraft?.ledgerPartyId) {
      toast.error("Choose a household member");
      return;
    }
    const historicalTicketPriceCents =
      attendanceDraft.historicalTicketDollars != null
        ? Math.round(attendanceDraft.historicalTicketDollars * 100)
        : null;
    upsertAttendance.mutate({
      outingId: outingRecord.id,
      attendance: {
        ledgerPartyId: attendanceDraft.ledgerPartyId,
        tier: attendanceDraft.tier,
        rating: attendanceDraft.rating,
        review: attendanceDraft.review.trim() || null,
        publishToSite: attendanceDraft.publishToSite,
        historicalTicketPriceCents,
      },
    });
  };

  const expenseData = expensesQuery.data;

  return (
    <Stack gap="md">
      {/* Sets / Lineup */}
      <Panel
        tone="record"
        title="Sets & lineup"
        headingAs="h3"
        caption={countLabel(outingRecord.sets.length, "set")}
        actions={
          <Row align="center" gap="xs">
            <Link
              to="/rankings"
              className="text-xs font-medium text-link hover:underline"
            >
              Rank shows
            </Link>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={openNewSetForm}
            >
              <AddIcon />
              Add set
            </Button>
          </Row>
        }
      >
        <Stack gap="sm">
          {setDraft && (
            <Panel
              tone="muted"
              title={setDraft.id ? "Edit set" : "New set"}
              headingAs="h4"
            >
              <Stack gap="sm">
                <Stack gap="xs">
                  <Label>Artists (in billing order)</Label>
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
                    <Label>Date</Label>
                    <DatePickerInput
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
                    <Label>Set type</Label>
                    <Picker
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
                    <Label>Order</Label>
                    <NumberInput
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
                    <Label>Stage</Label>
                    <Input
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
                    <Label>Venue override</Label>
                    <EntityReferencePicker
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
                    <Label>Placeholder label (if unbilled)</Label>
                    <Input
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
                    <Label>Public slug</Label>
                    <Input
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
            <EmptyState size="inline">
              No sets logged on this outing yet.
            </EmptyState>
          ) : (
            <Stack as="ul" gap="xs">
              {outingRecord.sets.map((set) => (
                <li
                  key={set.id}
                  className="rounded-control border border-border/60 bg-sheet px-3 py-2 text-sm"
                >
                  <Row align="start" justify="between" wrap gap="sm">
                    <Stack gap="xs" className="min-w-0 flex-1">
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
                        <span className="font-mono text-xs text-muted-foreground">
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

                      {set.attendances.length > 0 && (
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
                      )}
                    </Stack>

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
                        Rate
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
                        aria-label="Remove set"
                        disabled={deleteSet.isPending}
                        onClick={() =>
                          deleteSet.mutate({
                            outingId: outingRecord.id,
                            setId: set.id,
                          })
                        }
                      >
                        <DeleteIcon />
                      </Button>
                    </Row>
                  </Row>

                  {ratingSetId === set.id && (
                    <SetRatingInlineForm
                      outingId={outingRecord.id}
                      set={set}
                      members={members}
                      defaultMemberId={defaultMemberId}
                      onDone={() => setRatingSetId(null)}
                    />
                  )}
                </li>
              ))}
            </Stack>
          )}
        </Stack>
      </Panel>

      {/* Attendance, Ratings & Dual-Layer Ticket Cost */}
      <Panel
        tone="record"
        title="Attendance & ticket cost"
        headingAs="h3"
        caption={countLabel(outingRecord.attendances.length, "attendee")}
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => openAttendanceForm()}
          >
            <AddIcon />
            Log attendance
          </Button>
        }
      >
        <Stack gap="sm">
          {attendanceDraft && (
            <Panel tone="muted" title="Member attendance" headingAs="h4">
              <Stack gap="sm">
                <Row wrap gap="sm">
                  <Stack gap="xs" className="min-w-40 flex-1">
                    <Label>Member</Label>
                    <Picker
                      mode="choose"
                      options={memberOptions}
                      value={attendanceDraft.ledgerPartyId}
                      onValueChange={(next) => {
                        const partyId =
                          (next as LedgerPartyShortcode | null) ?? null;
                        const existing = outingRecord.attendances.find(
                          (row) => row.ledgerPartyId === partyId,
                        );
                        setAttendanceDraft(
                          existing
                            ? attendanceDraftFromOut(existing)
                            : { ...attendanceDraft, ledgerPartyId: partyId },
                        );
                      }}
                      placeholder="Select member"
                    />
                  </Stack>
                  <Stack gap="xs" className="w-28">
                    <Label>Tier</Label>
                    <Picker
                      mode="choose"
                      options={TIER_OPTIONS}
                      value={attendanceDraft.tier ?? ""}
                      onValueChange={(next) =>
                        setAttendanceDraft((prev) =>
                          prev
                            ? {
                                ...prev,
                                tier: next ? (next as OutingTier) : null,
                              }
                            : prev,
                        )
                      }
                    />
                  </Stack>
                  <Stack gap="xs" className="w-28">
                    <Label>Rating (1–10)</Label>
                    <NumberInput
                      value={attendanceDraft.rating}
                      onValueChange={(next) =>
                        setAttendanceDraft((prev) =>
                          prev ? { ...prev, rating: next } : prev,
                        )
                      }
                      min={1}
                      max={10}
                      step={0.5}
                      placeholder="9.0"
                    />
                  </Stack>
                  <Stack gap="xs" className="w-36">
                    <Label>Historical ticket ($)</Label>
                    <NumberInput
                      value={attendanceDraft.historicalTicketDollars}
                      onValueChange={(next) =>
                        setAttendanceDraft((prev) =>
                          prev
                            ? { ...prev, historicalTicketDollars: next }
                            : prev,
                        )
                      }
                      min={0}
                      step={1}
                      startAdornment="$"
                      placeholder="Fallback"
                    />
                  </Stack>
                </Row>

                <Label htmlFor={publishSwitchId} className="cursor-pointer">
                  <Switch
                    id={publishSwitchId}
                    size="sm"
                    checked={attendanceDraft.publishToSite}
                    onCheckedChange={(checked) =>
                      setAttendanceDraft((prev) =>
                        prev ? { ...prev, publishToSite: checked } : prev,
                      )
                    }
                  />
                  <span>Publish to site</span>
                </Label>

                <Stack gap="xs">
                  <Label>Review</Label>
                  <Textarea
                    value={attendanceDraft.review}
                    onChange={(event) =>
                      setAttendanceDraft((prev) =>
                        prev ? { ...prev, review: event.target.value } : prev,
                      )
                    }
                    placeholder="Personal recap or notes…"
                  />
                </Stack>

                <Row justify="end" gap="xs">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setAttendanceDraft(null)}
                  >
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={
                      !attendanceDraft.ledgerPartyId ||
                      upsertAttendance.isPending
                    }
                    onClick={submitAttendance}
                  >
                    Save attendance
                  </Button>
                </Row>
              </Stack>
            </Panel>
          )}

          {outingRecord.attendances.length === 0 ? (
            <EmptyState size="inline">
              No member attendance recorded yet.
            </EmptyState>
          ) : (
            <Stack as="ul" gap="xs">
              {outingRecord.attendances.map((att) => (
                <li
                  key={att.ledgerPartyId}
                  className="rounded-control border border-border/60 bg-sheet px-3 py-2 text-sm"
                >
                  <Row align="start" justify="between" wrap gap="sm">
                    <Stack gap="xs" className="min-w-0 flex-1">
                      <Row align="center" wrap gap="xs">
                        <EntityRefLink
                          entity="ledgerParty"
                          id={att.ledgerPartyId}
                          name={att.ledgerPartyName}
                        />
                        {att.tier && (
                          <Badge variant="plum" size="xs">
                            {OUTING_TIER_LABELS[att.tier]}
                          </Badge>
                        )}
                        {att.rating != null && (
                          <Badge variant="secondary" size="xs">
                            {att.rating}/10
                          </Badge>
                        )}
                        {att.publishToSite && (
                          <Badge variant="positive" size="xs">
                            Published
                          </Badge>
                        )}
                        {att.effectiveTicketPriceCents != null && (
                          <Badge
                            variant={
                              att.ticketPriceSource === "expense"
                                ? "info"
                                : "outline"
                            }
                            size="xs"
                          >
                            {formatCents(att.effectiveTicketPriceCents)}{" "}
                            {att.ticketPriceSource === "expense"
                              ? "· ledger"
                              : "· historical"}
                          </Badge>
                        )}
                      </Row>

                      {att.hasDualTicketPrice &&
                        att.confirmedTicketPriceCents != null &&
                        att.historicalTicketPriceCents != null && (
                          <Row align="center" gap="xs">
                            <WarningIcon className="size-3.5 shrink-0 text-warning" />
                            <Description size="xs" className="text-warning-ink">
                              Confirmed ledger share (
                              {formatCents(att.confirmedTicketPriceCents)})
                              overrides historical fallback (
                              {formatCents(att.historicalTicketPriceCents)}).
                            </Description>
                          </Row>
                        )}

                      {att.review && (
                        <Description size="sm" className="whitespace-pre-wrap">
                          {att.review}
                        </Description>
                      )}
                    </Stack>

                    <Row align="center" gap="xs">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Edit ${att.ledgerPartyName} attendance`}
                        onClick={() => openAttendanceForm(att)}
                      >
                        <EditIcon />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={`Remove ${att.ledgerPartyName} attendance`}
                        disabled={deleteAttendance.isPending}
                        onClick={() =>
                          deleteAttendance.mutate({
                            outingId: outingRecord.id,
                            ledgerPartyId: att.ledgerPartyId,
                          })
                        }
                      >
                        <DeleteIcon />
                      </Button>
                    </Row>
                  </Row>
                </li>
              ))}
            </Stack>
          )}
        </Stack>
      </Panel>

      {/* Linked Expenses & Merch */}
      <Panel
        tone="record"
        title="Linked expenses & merch"
        headingAs="h3"
        caption={
          expenseData
            ? countLabel(expenseData.expenses.length, "expense line")
            : undefined
        }
      >
        <Stack gap="sm">
          <Row align="center" gap="xs">
            <div className="min-w-0 flex-1">
              <EntityReferencePicker
                entity="expense"
                label="Link expense to outing"
                placeholder="Search an expense line to link…"
                value={expenseToLink}
                setValue={setExpenseToLink}
              />
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!expenseToLink || setExpenses.isPending}
              onClick={() => {
                if (!expenseToLink) return;
                setExpenses.mutate({
                  outingId: outingRecord.id,
                  assignExpenseIds: [expenseToLink.id],
                  unassignExpenseIds: [],
                });
              }}
            >
              <LinkIcon />
              Link
            </Button>
          </Row>

          {expensesQuery.isPending ? (
            <Row align="center" gap="xs">
              <Spinner />
              <Description size="xs">Loading linked expenses…</Description>
            </Row>
          ) : !expenseData || expenseData.expenses.length === 0 ? (
            <EmptyState size="inline">
              No spend-ledger expenses linked to this outing yet.
            </EmptyState>
          ) : (
            <Stack as="ul" gap="xs">
              {expenseData.expenses.map((exp) => (
                <li
                  key={exp.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border/60 bg-sheet px-2.5 py-1.5 text-sm"
                >
                  <Row align="center" wrap gap="xs">
                    {exp.date && (
                      <span className="font-mono text-xs text-muted-foreground">
                        {formatPlainDate(exp.date)}
                      </span>
                    )}
                    <EntityRefLink
                      entity="expense"
                      id={exp.id}
                      name={exp.name}
                    />
                    <Badge variant="outline" size="xs">
                      {exp.lineKind}
                    </Badge>
                    {exp.purchaseId && (
                      <EntityRefLink entity="purchase" id={exp.purchaseId} />
                    )}
                    {exp.productId && exp.productName && (
                      <EntityRefLink
                        entity="product"
                        id={exp.productId}
                        name={exp.productName}
                      />
                    )}
                  </Row>
                  <Row align="center" gap="xs">
                    {exp.costCents != null && (
                      <span className="font-mono text-xs font-medium">
                        {formatCents(exp.costCents)}
                      </span>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      aria-label={`Unlink ${exp.name}`}
                      disabled={setExpenses.isPending}
                      onClick={() =>
                        setExpenses.mutate({
                          outingId: outingRecord.id,
                          assignExpenseIds: [],
                          unassignExpenseIds: [exp.id],
                        })
                      }
                    >
                      <CloseIcon />
                    </Button>
                  </Row>
                </li>
              ))}
            </Stack>
          )}

          {expenseData && expenseData.merchProducts.length > 0 && (
            <Stack gap="xs">
              <Description size="xs">Derived merch products</Description>
              <Row wrap gap="xs">
                {expenseData.merchProducts.map((merch) => (
                  <EntityRefLink
                    key={merch.productId}
                    entity="product"
                    id={merch.productId}
                    name={merch.productName}
                    qualifier={formatCents(merch.totalCents)}
                  />
                ))}
              </Row>
            </Stack>
          )}
        </Stack>
      </Panel>
    </Stack>
  );
};

import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  OUTING_TIER_LABELS,
  outingTierValues,
  type OutingAttendanceOut,
  type OutingTier,
} from "@cubby/schemas/outing-fields";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { RecordList, RecordRow } from "~/ui/domain/record-list";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { showErrorToast } from "~/ui/primitives/error-toast";
import { Label } from "~/ui/primitives/label";
import { Switch } from "~/ui/primitives/switch";
import { Textarea } from "~/ui/primitives/textarea";
import { ConfirmDialog } from "~/ui/surfaces/confirm-dialog";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  type MemberEditorProps,
  formatCents,
  useOutingFieldId,
} from "./outing-editor";

const TIER_OPTIONS: readonly PickerOption[] = [
  { value: "", label: "No tier" },
  ...outingTierValues.map((value) => ({
    value,
    label: OUTING_TIER_LABELS[value],
  })),
];

interface AttendanceDraft {
  ledgerPartyId: LedgerPartyShortcode | null;
  tier: OutingTier | null;
  rating: number | null;
  publishToSite: boolean;
  review: string;
}

function blankAttendanceDraft(
  ledgerPartyId: LedgerPartyShortcode | null,
): AttendanceDraft {
  return {
    ledgerPartyId,
    tier: null,
    rating: null,
    publishToSite: false,
    review: "",
  };
}

function attendanceDraftFromOut(att: OutingAttendanceOut): AttendanceDraft {
  return {
    ledgerPartyId: att.ledgerPartyId,
    tier: att.tier,
    rating: att.rating,
    publishToSite: att.publishToSite,
    review: att.review ?? "",
  };
}

export function OutingAttendance({
  outingRecord,
  memberOptions,
  defaultMemberId,
}: MemberEditorProps) {
  const fieldId = useOutingFieldId();

  const [attendanceDraft, setAttendanceDraft] =
    useState<AttendanceDraft | null>(null);
  const [pendingDelete, setPendingDelete] =
    useState<OutingAttendanceOut | null>(null);

  const upsertAttendance = useMutation({
    ...outing.upsertAttendance.mutationOptions(),
    onSuccess: () => {
      toast.success("Attendance saved");
    },
  });

  const deleteAttendance = useMutation({
    ...outing.deleteAttendance.mutationOptions(),
    onSuccess: () => {
      toast.success("Attendance removed");
    },
    onError: (error) => {
      showErrorToast(error);
    },
  });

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
    setAttendanceDraft(blankAttendanceDraft(defaultMemberId));
  };

  const submitAttendance = async () => {
    const submitted = attendanceDraft;
    if (!submitted?.ledgerPartyId) {
      toast.error("Choose a household member");
      return;
    }
    try {
      await upsertAttendance.mutateAsync({
        outingId: outingRecord.id,
        attendance: {
          ledgerPartyId: submitted.ledgerPartyId,
          tier: submitted.tier,
          rating: submitted.rating,
          review: submitted.review.trim() || null,
          publishToSite: submitted.publishToSite,
        },
      });
      setAttendanceDraft((current) => (current === submitted ? null : current));
    } catch (error) {
      showErrorToast(error);
    }
  };

  return (
    <Stack gap="sm" className="border-t border-hairline pt-4">
      <Row align="center" justify="between" wrap gap="xs">
        <Row align="baseline" gap="xs">
          <h3 className="text-sm font-medium text-foreground-strong">
            Attendance & ticket cost
          </h3>
          {outingRecord.attendances.length > 0 && (
            <span className="font-mono text-xs text-muted-foreground tabular-nums">
              {countLabel(outingRecord.attendances.length, "attendee")}
            </span>
          )}
        </Row>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="text-xs text-link"
          onClick={() => openAttendanceForm()}
        >
          <AddIcon />
          Log attendance
        </Button>
      </Row>
      <Stack gap="sm">
        {attendanceDraft && (
          <Panel tone="muted" title="Member attendance" headingAs="h4">
            <Stack gap="sm">
              <Row wrap gap="sm">
                <Stack gap="xs" className="min-w-40 flex-1">
                  <Label htmlFor={fieldId("member")}>Member</Label>
                  <Picker
                    inputId={fieldId("member")}
                    mode="choose"
                    options={memberOptions}
                    value={attendanceDraft.ledgerPartyId}
                    onValueChange={(next) => {
                      const partyId =
                        (next as LedgerPartyShortcode | null) ?? null;
                      if (partyId === attendanceDraft.ledgerPartyId) return;
                      const existing = outingRecord.attendances.find(
                        (row) => row.ledgerPartyId === partyId,
                      );
                      setAttendanceDraft(
                        existing
                          ? attendanceDraftFromOut(existing)
                          : blankAttendanceDraft(partyId),
                      );
                    }}
                    placeholder="Select member"
                  />
                </Stack>
                <Stack gap="xs" className="w-28">
                  <Label htmlFor={fieldId("tier")}>Tier</Label>
                  <Picker
                    inputId={fieldId("tier")}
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
                  <Label htmlFor={fieldId("rating")}>
                    Rating (optional, 1–10)
                  </Label>
                  <NumberInput
                    id={fieldId("rating")}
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
              </Row>

              <Label htmlFor={fieldId("publish")} className="cursor-pointer">
                <Switch
                  id={fieldId("publish")}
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
                <Label htmlFor={fieldId("review")}>Review</Label>
                <Textarea
                  id={fieldId("review")}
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
                    !attendanceDraft.ledgerPartyId || upsertAttendance.isPending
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
          <p className="text-sm text-muted-foreground">
            No member attendance recorded yet.
          </p>
        ) : (
          <RecordList aria-label="Attendance & ticket cost">
            {outingRecord.attendances.map((att) => (
              <RecordRow
                key={att.ledgerPartyId}
                primary={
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
                      <Badge variant="info" size="xs">
                        {formatCents(att.effectiveTicketPriceCents)}
                      </Badge>
                    )}
                  </Row>
                }
                secondary={
                  att.review ? (
                    <Description size="sm" className="whitespace-pre-wrap">
                      {att.review}
                    </Description>
                  ) : undefined
                }
                actions={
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
                      className="hover:bg-destructive-surface hover:text-destructive"
                      aria-label={`Remove ${att.ledgerPartyName} attendance`}
                      disabled={deleteAttendance.isPending}
                      onClick={() => setPendingDelete(att)}
                    >
                      <DeleteIcon />
                    </Button>
                  </Row>
                }
                clip={false}
              />
            ))}
          </RecordList>
        )}
      </Stack>
      <ConfirmDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => {
          if (!open) setPendingDelete(null);
        }}
        irreversible={true}
        title={
          pendingDelete
            ? `Remove ${pendingDelete.ledgerPartyName}’s attendance?`
            : "Remove attendance?"
        }
        description="This removes their tier, rating, and review for this outing."
        action="Remove attendance"
        pendingAction="Removing…"
        pending={deleteAttendance.isPending}
        onConfirm={() => {
          if (!pendingDelete) return;
          const target = pendingDelete;
          deleteAttendance.mutate(
            {
              outingId: outingRecord.id,
              ledgerPartyId: target.ledgerPartyId,
            },
            {
              onSuccess: () => {
                setPendingDelete((current) =>
                  current?.ledgerPartyId === target.ledgerPartyId
                    ? null
                    : current,
                );
              },
            },
          );
        }}
      />
    </Stack>
  );
}

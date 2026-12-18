import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import {
  OUTING_TIER_LABELS,
  outingTierValues,
  type OutingAttendanceOut,
  type OutingTier,
} from "@cubby/schemas/outing-fields";
import { getErrorMessage } from "@cubby/schemas/values/error-utils";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";
import { toast } from "sonner";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { outing } from "~/integrations/tanstack-query/generated/domains/outing.gen";
import { NumberInput } from "~/ui/forms/number-input";
import { Picker } from "~/ui/forms/picker";
import type { PickerOption } from "~/ui/forms/picker-option";
import { AddIcon } from "~/ui/icons/add.gen";
import { DeleteIcon } from "~/ui/icons/delete.gen";
import { EditIcon } from "~/ui/icons/edit.gen";
import { WarningIcon } from "~/ui/icons/warning.gen";
import { Badge } from "~/ui/primitives/badge";
import { Button } from "~/ui/primitives/button";
import { Description } from "~/ui/primitives/description";
import { EmptyState } from "~/ui/primitives/empty-state";
import { Label } from "~/ui/primitives/label";
import { Switch } from "~/ui/primitives/switch";
import { Textarea } from "~/ui/primitives/textarea";
import { Panel } from "~/ui/surfaces/panel";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import { type MemberEditorProps, formatCents } from "./outing-editor";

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

export function OutingAttendance({
  outingRecord,
  memberOptions,
  defaultMemberId,
}: MemberEditorProps) {
  const publishSwitchId = useId();

  const [attendanceDraft, setAttendanceDraft] =
    useState<AttendanceDraft | null>(null);

  const upsertAttendance = useMutation({
    ...outing.upsertAttendance.mutationOptions(),
    onSuccess: () => {
      toast.success("Attendance saved");
      setAttendanceDraft(null);
    },
    onError: (error) => {
      toast.error(getErrorMessage(error));
    },
  });

  const deleteAttendance = useMutation({
    ...outing.deleteAttendance.mutationOptions(),
    onSuccess: () => {
      toast.success("Attendance removed");
    },
    onError: (error) => {
      toast.error(getErrorMessage(error));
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
    setAttendanceDraft({
      ledgerPartyId: defaultMemberId,
      tier: null,
      rating: null,
      historicalTicketDollars: null,
      publishToSite: false,
      review: "",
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

  return (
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
                  <Label>Rating (optional, 1–10)</Label>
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
  );
}

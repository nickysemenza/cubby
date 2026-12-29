import type { LedgerPartyShortcode } from "@cubby/schemas/identifiers";
import type { ProductExperienceOut } from "@cubby/schemas/ranking";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useId, useState } from "react";
import { toast } from "sonner";

import { MemberAvatar } from "~/entity/components/member-avatar";
import { ranking } from "~/integrations/tanstack-query/generated/domains/ranking.gen";
import { roundTo } from "~/lib/round-to";
import { NumberInput } from "~/ui/forms/number-input";
import { Button } from "~/ui/primitives/button";
import { Label } from "~/ui/primitives/label";
import { Textarea } from "~/ui/primitives/textarea";
import { Row } from "~/ui/surfaces/row";
import { Stack } from "~/ui/surfaces/stack";

import {
  formatScore,
  hasEntry,
  type Participant,
} from "./product-rating-format";

/** A note and an optional score, for one member. */
export interface NoteDraft {
  note: string;
  score: number | null;
}

export const EMPTY_NOTE: NoteDraft = { note: "", score: null };

/** What a save sends: blank text clears the note, and scores keep one decimal. */
export const noteEntry = (draft: NoteDraft) => ({
  note: draft.note.trim() || null,
  score: draft.score === null ? null : roundTo(draft.score, 1),
});

export function NoteFields({
  value,
  onChange,
  disabled = false,
}: {
  value: NoteDraft;
  onChange: (value: NoteDraft) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Label htmlFor={`${id}-note`}>My note</Label>
        <Textarea
          id={`${id}-note`}
          value={value.note}
          maxLength={5000}
          disabled={disabled}
          placeholder="What stood out?"
          onChange={(event) => onChange({ ...value, note: event.target.value })}
        />
      </Stack>
      <Stack gap="xs">
        <Label htmlFor={`${id}-score`}>My score (optional)</Label>
        <NumberInput
          id={`${id}-score`}
          className="w-40"
          min={1}
          max={10}
          step={0.5}
          stepButtons
          disabled={disabled}
          placeholder="1–10"
          endAdornment="/ 10"
          value={value.score}
          onValueChange={(score) => onChange({ ...value, score })}
        />
      </Stack>
    </Stack>
  );
}

/** One member's saved words and score. */
function ParticipantEntry({
  participant,
  label,
  action,
}: {
  participant: Participant;
  label?: string;
  action?: ReactNode;
}) {
  return (
    <Stack gap="xs">
      <Row align="center" gap="sm" wrap>
        <MemberAvatar
          ledgerPartyId={participant.ledgerPartyId}
          name={participant.name}
        />
        <span className="text-sm font-medium">{label ?? participant.name}</span>
        {participant.score !== null ? (
          <span className="font-mono text-sm text-muted-foreground tabular-nums">
            {formatScore(participant.score)}
          </span>
        ) : null}
        {action ? <span className="ml-auto">{action}</span> : null}
      </Row>
      {participant.note !== null ? (
        <p className="text-sm/relaxed wrap-anywhere whitespace-pre-line text-foreground">
          {participant.note}
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">No note yet.</p>
      )}
    </Stack>
  );
}

function NoteEditor({
  experienceId,
  me,
  mine,
  onDone,
}: {
  experienceId: string;
  me: LedgerPartyShortcode;
  mine: Participant | undefined;
  /** Absent while there is nothing saved to go back to. */
  onDone?: () => void;
}) {
  const [draft, setDraft] = useState<NoteDraft>({
    note: mine?.note ?? "",
    score: mine?.score ?? null,
  });
  const restore = useMutation(ranking.updateExperience.mutationOptions());
  const save = useMutation({
    ...ranking.updateExperience.mutationOptions(),
    onSuccess: () => {
      toast.success("Note saved", {
        action: {
          label: "Undo",
          onClick: () =>
            restore.mutate({
              experienceId,
              ...(mine
                ? {
                    participants: [
                      {
                        ledgerPartyId: me,
                        note: mine.note,
                        score: mine.score,
                      },
                    ],
                  }
                : { removeParticipantIds: [me] }),
            }),
        },
      });
      onDone?.();
    },
  });
  const entry = noteEntry(draft);
  const changed =
    entry.note !== (mine?.note ?? null) ||
    entry.score !== (mine?.score ?? null);
  return (
    <form
      aria-label="My note"
      onSubmit={(event) => {
        event.preventDefault();
        if (changed && !save.isPending)
          save.mutate({
            experienceId,
            participants: [{ ledgerPartyId: me, ...entry }],
          });
      }}
    >
      <Stack gap="sm">
        <NoteFields
          value={draft}
          onChange={setDraft}
          disabled={save.isPending}
        />
        <Row gap="sm">
          <Button type="submit" size="sm" disabled={!changed || save.isPending}>
            {save.isPending ? "Saving…" : "Save my note"}
          </Button>
          {onDone ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={save.isPending}
              onClick={onDone}
            >
              Cancel
            </Button>
          ) : null}
        </Row>
      </Stack>
    </form>
  );
}

/** Everyone else's words, then the signed-in member's own editor. */
export function ExperienceNotes({
  experience,
  me,
}: {
  experience: ProductExperienceOut;
  me: LedgerPartyShortcode | null;
}) {
  const [editing, setEditing] = useState(false);
  const mine = experience.participants.find(
    (participant) => participant.ledgerPartyId === me,
  );
  const saved = hasEntry(mine);
  return (
    <Stack gap="md" className="divide-y divide-hairline-soft [&>*+*]:pt-3">
      {experience.participants
        .filter((participant) => participant !== mine)
        .map((participant) => (
          <ParticipantEntry
            key={participant.ledgerPartyId}
            participant={participant}
          />
        ))}
      {me === null ? (
        <p className="text-sm text-muted-foreground">
          Your sign-in isn’t linked to a household member, so you can’t add a
          note.
        </p>
      ) : mine && saved && !editing ? (
        <ParticipantEntry
          participant={mine}
          label="My note"
          action={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setEditing(true)}
            >
              Edit
            </Button>
          }
        />
      ) : (
        <NoteEditor
          experienceId={experience.id}
          me={me}
          mine={mine}
          onDone={saved ? () => setEditing(false) : undefined}
        />
      )}
    </Stack>
  );
}

import { HIGH_CONFIDENCE_PROBABILITY } from "@cubby/schemas/ai-evaluation";
import { shortcodeEntities } from "@cubby/schemas/entity-roster";
import type { FieldOrigin } from "@cubby/schemas/field-authority";
import { fieldValueOf } from "@cubby/schemas/field-envelope";
import {
  FIELD_RESET_LABEL,
  FIELD_VETO_LABEL,
} from "@cubby/schemas/field-envelope-presentation";
import type { FieldExplanationOutput } from "@cubby/schemas/field-explanation";
import { useMutation } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { z } from "zod";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { fieldAuthority } from "~/integrations/tanstack-query/generated/domains/fieldAuthority.gen";
import { formatInstant } from "~/lib/date-format";
import { RecordPillHost } from "~/ui/domain/record-pill";
import { Button } from "~/ui/primitives/button";
import { ActionFailureNotice } from "~/ui/primitives/error-display";

const suggestable = z.enum(shortcodeEntities);
const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;
const day = (at: string) => formatInstant(at, "monthDay");

type Action = "keep" | "clear" | "release";
const RESULT = {
  keep: "Kept.",
  clear: "Cleared. Cubby will try again.",
  release:
    "Cubby decides this now. Your value stays until it finds a better one.",
} satisfies Record<Action, string>;

export function writerName(
  writer: NonNullable<FieldOrigin["writer"]>,
  viewer: string | undefined,
) {
  if (writer.kind === "cubby") return "Cubby";
  if (writer.kind === "import") return "an import";
  if (writer.kind === "member")
    return writer.name && writer.name !== viewer ? writer.name : "you";
  return writer.name ?? "an agent";
}

/** The decision heading already names the writer. Only add new information. */
function originText(origin: FieldOrigin) {
  if (origin.released)
    return origin.at
      ? `You let Cubby decide · ${day(origin.at)}`
      : "You let Cubby decide";
  const parts: string[] = [];
  if (origin.at) parts.push(day(origin.at));
  if (origin.keptAt) parts.push(`kept by you ${day(origin.keptAt)}`);
  else if (origin.writer?.kind === "cubby" && origin.confidence !== null)
    parts.push(`${percent(origin.confidence)} sure`);
  return parts.join(" · ");
}

/**
 * Who set a suggested field's value and the actions that hand it over:
 * Keep or "Wrong, clear it" on Cubby's value, Let Cubby decide on a person's.
 * Every action goes through field authority.
 */
export function FieldOriginLine({
  data,
  origin,
  guess,
  resetOffered = false,
}: {
  data: FieldExplanationOutput;
  origin: FieldOrigin;
  /** The guess value, rendered by the caller as the field displays it. */
  guess: ReactNode;
  /** The chain already offers Let Cubby decide as the field's reset. */
  resetOffered?: boolean;
}) {
  const [done, setDone] = useState<Action | null>(null);
  const authority = useMutation(
    fieldAuthority.apply.mutationOptions({
      onSuccess: (_, input) => setDone(input.action),
    }),
  );
  const entity = suggestable.safeParse(data.subject.entityKind).data;
  const assignment = data.envelope.current.assignment;
  const saved = assignment?.kind === "value";
  const details = saved ? originText(origin) : null;
  // An inherited or default value is explained by the chain, not as unset.
  const empty = !saved && fieldValueOf(data.envelope) === null;
  const run = (action: Action) => {
    if (!entity) return;
    setDone(null);
    authority.mutate({
      entity,
      id: data.subject.entityId,
      field: data.field,
      action,
    });
  };
  const canAct =
    entity !== undefined && done === null && origin.apply === "auto";
  return (
    <div className="grid gap-1 text-xs">
      {details ? <p className="text-muted-foreground">{details}</p> : null}
      {origin.guess && origin.apply === "review" ? (
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-muted-foreground">
          <span className="font-medium">Prediction</span>
          <span className="text-foreground">{guess}</span>
          {!origin.guess.unscored && (
            <span>{percent(origin.guess.confidence)} confidence</span>
          )}
          {origin.guess.model ? <span>{origin.guess.model}</span> : null}
          {origin.guess.predictedAt ? (
            <time dateTime={origin.guess.predictedAt}>
              {day(origin.guess.predictedAt)}
            </time>
          ) : null}
          <span>Review only</span>
          {origin.guess.run ? (
            <RecordPillHost host="strip">
              <EntityRefLink
                entity="run"
                id={origin.guess.run}
                name="View run"
              />
            </RecordPillHost>
          ) : null}
        </div>
      ) : empty && origin.guess ? (
        <p className="text-muted-foreground">
          Not set. Cubby's guess is{" "}
          <span className="text-foreground">{guess}</span>
          {entity === "product"
            ? ". Review it in the field editor."
            : origin.guess.unscored
              ? "."
              : `, ${percent(origin.guess.confidence)} sure.`}
          {origin.apply === "auto"
            ? ` It saves on its own at ${percent(HIGH_CONFIDENCE_PROBABILITY)}.`
            : null}
        </p>
      ) : null}
      {saved && canAct && origin.holder === "cubby" && entity !== "product" ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="link"
            size="xs"
            disabled={authority.isPending}
            onClick={() => run("keep")}
          >
            Keep
          </Button>
          {/* A handed-back value is the member's: Keep takes it back, there is nothing to clear. */}
          {origin.released ? null : (
            <Button
              variant="link"
              size="xs"
              disabled={authority.isPending}
              onClick={() => run("clear")}
            >
              {FIELD_VETO_LABEL}
            </Button>
          )}
        </div>
      ) : null}
      {saved &&
      canAct &&
      origin.holder === "person" &&
      !origin.fillOnly &&
      !resetOffered ? (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="link"
            size="xs"
            disabled={authority.isPending}
            onClick={() => run("release")}
          >
            {FIELD_RESET_LABEL}
          </Button>
        </div>
      ) : null}
      {/* Rendered before it changes so assistive tech announces the result. */}
      <output className="text-muted-foreground">
        {done ? RESULT[done] : null}
      </output>
      {authority.error ? (
        <ActionFailureNotice
          title="Couldn't apply change"
          error={authority.error}
        />
      ) : null}
    </div>
  );
}

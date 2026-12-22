import type { NeedsYouQuestionWire } from "@cubby/schemas/needs-you";
import { countLabel } from "@cubby/schemas/values/pluralize";
import { useState } from "react";

import { EntityRefLink } from "~/entity/components/entity-ref-link";
import { Button } from "~/ui/primitives/button";

import { questionParts } from "./needs-you-parts";

/**
 * The parts of one question, each with its reason and its answers. One part is
 * answered by its button. Several share one save, which takes any of them. The
 * choices stay after a refused save, and one that is no longer offered drops.
 */
export function NeedsYouAnswers({
  item,
  pending,
  onAnswer,
}: {
  item: NeedsYouQuestionWire;
  pending: boolean;
  onAnswer: (action: { id: string }, actionIds: string[]) => void;
}) {
  const parts = questionParts(item);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const chosen = parts.flatMap(({ choices }) =>
    choices.flatMap(({ id }) => (picked.has(id) ? id : [])),
  );
  const single = parts.length === 1;
  const pick = (id: string, among: readonly { id: string }[]) => {
    if (single) return onAnswer({ id }, [id]);
    const next = new Set(picked);
    for (const other of among) next.delete(other.id);
    if (!picked.has(id)) next.add(id);
    setPicked(next);
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      {parts.map(({ title, reason, choices }) => (
        <fieldset
          key={choices[0]?.id}
          className="flex min-w-0 flex-col gap-1.5"
        >
          <legend className="text-sm font-medium text-foreground-strong">
            {title}
          </legend>
          <p className="text-xs text-muted-foreground">{reason}</p>
          <div className="flex min-w-0 flex-col items-start gap-1.5">
            {choices.map(({ id, label, product }) => (
              <div
                key={id}
                className="flex max-w-full min-w-0 flex-wrap items-center gap-x-2 gap-y-1"
              >
                <Button
                  size="sm"
                  variant={picked.has(id) ? "default" : "outline"}
                  aria-pressed={single ? undefined : picked.has(id)}
                  disabled={pending}
                  className="h-auto min-h-(--control-height-sm) max-w-full shrink py-1 text-left whitespace-normal"
                  onClick={() => pick(id, choices)}
                >
                  {label}
                </Button>
                {product ? (
                  <EntityRefLink entity={product.entity} id={product.id} />
                ) : null}
              </div>
            ))}
          </div>
        </fieldset>
      ))}
      {single ? null : (
        <Button
          size="sm"
          className="self-start"
          disabled={pending || chosen.length === 0}
          onClick={() => onAnswer({ id: chosen[0]! }, chosen)}
        >
          {chosen.length
            ? `Save ${countLabel(chosen.length, "answer")}`
            : "Save answers"}
        </Button>
      )}
    </div>
  );
}

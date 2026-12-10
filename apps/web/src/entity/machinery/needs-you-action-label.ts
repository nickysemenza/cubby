import type {
  NeedsYouActionWire,
  NeedsYouQuestionWire,
} from "@cubby/schemas/needs-you";
import { useQueries } from "@tanstack/react-query";

import {
  isTitledReferenceEntity,
  referenceTitleQueryOptions,
} from "~/entity/components/ref-link/reference-title";

import { comparedRefs } from "./needs-you-parts";

/** A compared record and its name, once known. */
export type NamedRef = { id: string; name: string | null };

/**
 * An answer's label with each compared record's code replaced by its name:
 * "Matches PUR-0001" reads "Matches Corner Cafe". The server writes the label
 * with codes. A code stays while its name is unknown, and beside a name two
 * compared records share.
 */
export function namedActionLabel(
  label: string,
  refs: readonly NamedRef[],
): string {
  let named = label;
  for (const ref of refs) {
    if (!ref.name || !named.includes(ref.id)) continue;
    const shared = refs.some(
      (other) => other.id !== ref.id && other.name === ref.name,
    );
    named = named.replaceAll(
      ref.id,
      shared ? `${ref.name} · ${ref.id}` : ref.name,
    );
  }
  return named;
}

/**
 * Labels for a question's answers, naming the records they mention. A name the
 * server sent is used as is; the rest share the pills' batched title read, so
 * a card whose pills are on screen costs no extra request.
 */
export function useActionLabels(
  item: NeedsYouQuestionWire | undefined,
): (action: NeedsYouActionWire) => string {
  const mentioned = (
    item ? [item.primaryRef, ...comparedRefs(item)] : []
  ).filter((ref) =>
    item?.actions.some((action) => action.label.includes(ref.id)),
  );
  const names = useQueries({
    queries: mentioned.map((ref) => ({
      ...referenceTitleQueryOptions(
        // SAFETY: `enabled` keeps a non-list entity's query from running.
        ref.entity as never,
        ref.id,
      ),
      enabled: !ref.label && isTitledReferenceEntity(ref.entity),
    })),
    combine: (results) => results.map((result) => result.data?.title ?? null),
  });
  const refs = mentioned.map((ref, index) => ({
    id: ref.id,
    name: ref.label ?? names[index] ?? null,
  }));
  return (action) => namedActionLabel(action.label, refs);
}

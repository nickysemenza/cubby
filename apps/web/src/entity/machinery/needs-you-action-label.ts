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
  const named = new Map<string, string>();
  for (const ref of refs) {
    if (!ref.name || !label.includes(ref.id)) continue;
    const shared = refs.some(
      (other) => other.id !== ref.id && other.name === ref.name,
    );
    named.set(ref.id, shared ? `${ref.name} · ${ref.id}` : ref.name);
  }
  if (!named.size) return label;
  const codes = [...named.keys()]
    .sort((a, b) => b.length - a.length)
    .map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return label.replace(
    new RegExp(codes.join("|"), "g"),
    (id) => named.get(id) ?? id,
  );
}

/**
 * Labels for a question's answers, naming the records they mention. A name the
 * server sent is used as is; the rest share the pills' batched title read, so
 * a card whose pills are on screen costs no extra request.
 */
export function useActionLabels(
  item: NeedsYouQuestionWire | undefined,
): (action: NeedsYouActionWire) => string {
  const compared = item ? [item.primaryRef, ...comparedRefs(item)] : [];
  const checkSharedNames = compared.some((ref) =>
    item?.actions.some((action) => action.label.includes(ref.id)),
  );
  const lookups = checkSharedNames
    ? compared.flatMap((ref) =>
        !ref.label && isTitledReferenceEntity(ref.entity)
          ? [
              {
                id: ref.id,
                query: referenceTitleQueryOptions(ref.entity, ref.id),
              },
            ]
          : [],
      )
    : [];
  const names = useQueries({
    queries: lookups.map(({ query }) => query),
    combine: (results) =>
      new Map(
        lookups.map(({ id }, index) => [
          id,
          results[index]?.data?.title ?? null,
        ]),
      ),
  });
  const refs = compared.map((ref) => ({
    id: ref.id,
    name: ref.label ?? names.get(ref.id) ?? null,
  }));
  return (action) => namedActionLabel(action.label, refs);
}

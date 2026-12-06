import type { ScopeInputRef } from "@cubby/schemas/kernel/machinery";
import { sql } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import type { scopeState } from "~/server/db/kernel-schema";
import type { RepositoryQueryClient } from "~/server/db/repository-access.boundary";

import type { Computed } from "./compute";
import type { Binding, Key, ScopeRef } from "./define";
import { requestIdentityOf, type AskEnvelope } from "./envelope";
import { DRIFT_GAP_INPUTS } from "./held-gap";
import { scopeDecisionKey } from "./keys";
import { acceptedContentKey, type KeyLedger } from "./reads";
import { int8Map } from "./sql-scalars";

type Basis = NonNullable<typeof scopeState.$inferSelect.reconciliationBasis>;
type StoredRequest = {
  inputHash: string;
  /** The live Ask's envelope; absent once the Answer carries the identity. */
  envelope: AskEnvelope | null;
  identity: string | null;
  outputRevision: string;
  pending: boolean;
};
type RetainedRequest = Omit<StoredRequest, "identity"> & { identity: string };
type History = {
  key: string;
  basis: Basis | null;
  bindings: Binding[];
  reconciledAt: string | null;
  hasOpenGap: boolean;
  decisionChanged: boolean;
  requests: RetainedRequest[];
  revisions: Record<Key, number>;
  answered: string[];
};

export function hasAcceptedOutput(
  owned: Computed["owned"] | undefined,
  bindings: Computed["storedBindings"],
): boolean {
  return (
    (owned?.some((row) => !row.target.projection) ?? false) ||
    bindings.some(
      (binding) =>
        binding.basis !== "baseline" ||
        !binding.eventKey.startsWith("baseline:empty:"),
    )
  );
}

/**
 * Only the scope's previous inputs and live Ask links can supply a retained
 * Answer. An Answer carries its request identity and output revision, so an
 * answered Ask may be pruned; one written before those columns reads its Ask.
 */
export async function readScopeHistory(
  q: Pick<RepositoryQueryClient, "execute">,
  scopes: readonly ScopeRef[],
) {
  const result = await q.execute<
    Omit<History, "revisions" | "requests"> & {
      revisions: unknown;
      requests: StoredRequest[];
    }
  >(sql`
    SELECT wanted.key, s."reconciliationBasis" AS basis,
      coalesce((
        SELECT jsonb_agg(jsonb_build_object(
          'fact', jsonb_build_object('kind', b."factKind", 'id', b."factId"),
          'eventKey', b."eventKey", 'basis', b.basis,
          'scope', jsonb_build_object('kind', wanted.kind, 'key', wanted.key)
        ))
        FROM "EvidenceBinding" b WHERE (b."scopeKind", b."scopeKey") = (wanted.kind, wanted.key)
      ), '[]'::jsonb) AS bindings,
      (coalesce(s.gaps <> '[]'::jsonb, false) AND EXISTS (SELECT FROM jsonb_array_elements(s.gaps) gap
        WHERE NOT (gap->>'input' = ANY(${textArrayParam([...DRIFT_GAP_INPUTS])})))) AS "hasOpenGap",
      to_char(s."reconciledAt", 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "reconciledAt",
      s."reconciliationBasis"->'facts' IS NULL AND EXISTS (
        SELECT 1 FROM "ScopeDep" dep JOIN "Decision" d ON d.subject = substr(dep.key, 10)
        WHERE (dep."scopeKind", dep."scopeKey") = (s."scopeKind", s."scopeKey")
          AND dep.key LIKE 'decision:%' AND d.at > s."reconciledAt"
      ) AS "decisionChanged",
      coalesce(requests.envelopes, '[]'::jsonb) AS requests,
      coalesce((
        SELECT jsonb_object_agg(needed.key, coalesce(r.rev, 0)) FROM (
          SELECT wanted."decisionKey" AS key
          UNION
          SELECT entry->>0 FROM jsonb_array_elements(nullif(coalesce(
            s."reconciliationBasis"->'revisions', s."reconciliationBasis"->'evidence'
          ), 'null'::jsonb)) entry
          WHERE entry->>0 LIKE ANY(ARRAY['row:%', 'index:%', 'decision:%', 'scope-decision:%', 'answer:%', 'binding:%'])
        ) needed LEFT JOIN "KeyRev" r USING (key)
      ), '{}'::jsonb) AS revisions,
      coalesce(requests.answered, ARRAY[]::text[]) AS answered
    FROM jsonb_to_recordset(${JSON.stringify(
      scopes.map((scope) => ({
        ...scope,
        decisionKey: scopeDecisionKey(scope),
      })),
    )}::jsonb) AS wanted(kind text, key text, "decisionKey" text)
    LEFT JOIN "ScopeState" s ON (s."scopeKind", s."scopeKey") = (wanted.kind, wanted.key)
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('inputHash', used.hash, 'envelope', a.input,
                'identity', result."requestIdentity",
                'outputRevision', coalesce(result."outputRevision", a.input->>'outputRevision'),
                'pending', result."inputHash" IS NULL)
                ORDER BY (result."inputHash" IS NULL), used.priority,
                  coalesce(result."createdAt", a."createdAt") DESC)
               FILTER (WHERE coalesce(result."outputRevision", a.input->>'outputRevision') IS NOT NULL
                 AND (result."requestIdentity" IS NOT NULL OR a.id IS NOT NULL)
                 AND (result."inputHash" IS NOT NULL OR (used.linked AND a."cancelledAt" IS NULL))) AS envelopes,
        array_agg(used.hash) FILTER (
          WHERE used.missing AND result."inputHash" IS NOT NULL
            AND (result."requestIdentity" IS NOT NULL OR a.id IS NOT NULL)
        ) AS answered
      FROM (
        SELECT accepted.hash, 0 AS priority, false AS linked, false AS missing
        FROM jsonb_array_elements_text(s."reconciliationBasis"->'answers') accepted(hash)
        UNION ALL
        SELECT entry->>'inputHash' AS hash, 1 AS priority, false AS linked,
          coalesce((entry->>'missing')::boolean, false) AS missing
        FROM jsonb_array_elements(s.inputs) entry WHERE entry->>'kind' = ${"answer" satisfies ScopeInputRef["kind"]}
        UNION ALL
        SELECT a."inputHash", 2, true, (result."inputHash" IS NULL OR result."createdAt" > s."reconciledAt")
          AND (s."reconciledAt" IS NULL OR EXISTS (
            SELECT 1 FROM jsonb_array_elements(s.inputs) entry
            WHERE entry->>'inputHash' = a."inputHash" AND entry->>'missing' = 'true'
          ))
        FROM "AskScope" l JOIN "Ask" a ON a.id = l."askId"
        LEFT JOIN "Answer" result ON result."inputHash" = a."inputHash"
        WHERE (l."scopeKind", l."scopeKey") = (wanted.kind, wanted.key)
          AND l."cancelledAt" IS NULL
      ) used
      LEFT JOIN "Answer" result ON result."inputHash" = used.hash
      -- An Answer with its own identity needs no Ask; a pending request does.
      LEFT JOIN "Ask" a ON a."inputHash" = used.hash AND result."requestIdentity" IS NULL
    ) requests ON true`);
  return new Map(
    result.rows.map((row): [string, History] => [
      row.key,
      {
        ...row,
        requests: row.requests.flatMap(({ identity, ...request }) => {
          const known =
            identity ??
            (request.envelope && requestIdentityOf(request.envelope));
          return known ? [{ ...request, identity: known }] : [];
        }),
        revisions: int8Map.parse(row.revisions),
      },
    ]),
  );
}

export function retainedRequest(
  history: History | undefined,
  envelope: AskEnvelope,
) {
  if (!history?.requests.length) return undefined;
  const identity = requestIdentityOf(envelope);
  return history.requests.find((request) => request.identity === identity);
}

const exactInput = (key: Key) =>
  key.startsWith("row:") ||
  key.startsWith("index:") ||
  key.startsWith("decision:") ||
  key.startsWith("answer:") ||
  key.startsWith("binding:") ||
  key.startsWith("scope-decision:");

/** A newly consulted input is not proof that anything changed. */
export function changesAcceptedInput(
  history: History,
  ledger: KeyLedger,
  scope: ScopeRef,
  sharedLookup: (key: Key) => boolean,
) {
  if (history.answered.length || history.decisionChanged) return true;
  const prior =
    history.basis?.revisions ??
    history.basis?.evidence?.flatMap(([key, rev]): [Key, number][] =>
      exactInput(key) && /^\d+$/.test(rev) ? [[key, Number(rev)]] : [],
    ) ??
    [];
  const facts = ledger.observationsOf(scope.key);
  const recorded = new Map(history.basis?.facts);
  if (
    prior.some(
      ([key, rev]) =>
        !sharedLookup(key) &&
        !(
          facts.has(acceptedContentKey(key)) &&
          recorded.has(acceptedContentKey(key))
        ) &&
        (history.revisions[key] ?? 0) !== rev,
    )
  )
    return true;
  const cutoff = Date.parse(history.reconciledAt ?? "");
  // A loader may depend on a shared answer before it can construct its own
  // question. A new model cache entry alone is not evidence that reopens history.
  if (
    ledger
      .loaderAnswersOf(scope.key)
      .some(
        ({ inputHash, createdAt, kind }) =>
          createdAt >= cutoff &&
          !history.basis?.answers?.includes(inputHash) &&
          (kind.producer !== "model" ||
            history.requests.some(
              (request) => request.inputHash === inputHash,
            )),
      )
  )
    return true;
  return changesAcceptedEvidence(history, ledger, scope, sharedLookup);
}

export function changesAcceptedEvidence(
  history: History,
  ledger: KeyLedger,
  scope: ScopeRef,
  sharedLookup: (key: Key) => boolean,
) {
  const facts = ledger.observationsOf(scope.key);
  const previous = new Map(history.basis?.facts);
  const knownContent = new Set([...previous.values()].flat());
  const cutoff = Date.parse(history.reconciledAt ?? "");
  for (const [key, observed] of facts) {
    if (sharedLookup(key)) continue;
    const recorded = previous.get(key);
    if (key.startsWith(acceptedContentKey(""))) {
      if (
        recorded &&
        (recorded.length !==
          new Set(observed.map(({ content }) => content)).size ||
          observed.some(({ content }) => !recorded.includes(content)))
      )
        return true;
      continue;
    }
    const older = recorded
      ? null
      : new Set(
          observed
            .filter((fact) => fact.createdAt <= cutoff)
            .map((fact) => fact.content),
        );
    if (
      observed.some(
        (fact) =>
          !knownContent.has(fact.content) &&
          (recorded !== undefined ||
            (fact.createdAt > cutoff && !older?.has(fact.content))),
      )
    )
      return true;
    if (recorded && !key.startsWith("predicate:")) {
      const current = new Set(observed.map((fact) => fact.content));
      if (recorded.some((content) => !current.has(content))) return true;
    }
  }
  return false;
}

export function acceptanceBasis(
  computed: Computed,
  published?: ReadonlyMap<Key, number>,
): Basis {
  // A legacy stamp can preserve its exact revisions. Actual acceptance is
  // what authorizes comparison against the newly declared projections.
  const observations = computed.stampOnly
    ? new Map(
        [...computed.observations].filter(
          ([key]) => !key.startsWith(acceptedContentKey("")),
        ),
      )
    : computed.observations;
  return {
    facts: [...observations].map(([key, facts]) => [
      key,
      [...new Set(facts.map((fact) => fact.content))].sort(),
    ]),
    answers: computed.answers.map(({ inputHash }) => inputHash),
    revisions: [...computed.keys]
      .filter(
        ([key]) =>
          !observations.has(key) &&
          !observations.has(acceptedContentKey(key)) &&
          exactInput(key) &&
          (computed.localKeys.has(key) ||
            key.startsWith("decision:") ||
            key.startsWith("scope-decision:") ||
            key.startsWith("answer:")),
      )
      .map(([key, rev]) => [key, published?.get(key) ?? rev]),
  };
}

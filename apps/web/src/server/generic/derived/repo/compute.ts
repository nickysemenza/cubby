import {
  storedFieldDecision,
  type StoredFieldDecision,
} from "@cubby/schemas/derived-value";
import { storedResultSchemas } from "@cubby/schemas/entity-stored-results";

/**
 * The compute seam for stored derived values. An adapter receives a batch of
 * record ids and returns each live record's value; an id absent from the
 * result has no value (deleted, or not applicable) and its stored row is
 * removed. Adapters read authoritative inputs only, never another stored
 * derived value unless the declaration lists it in `dependsOn`.
 */
import type { Database } from "~/server/db/database";
import type { DerivedWrite } from "~/server/generic/derived/repo/write-targets";

export interface DerivedComputed {
  /** The published value; JSON. */
  readonly value: unknown;
  /** The typed projection lists sort and filter on. */
  readonly sort: number | string | null;
  /** Override the default computed mechanism when an assignment or resolver decides. */
  readonly decision?: StoredFieldDecision;
}

/** An absent scalar is a successful empty computation; omitted records remain missing. */
export function computedDecision(
  computed: DerivedComputed,
): StoredFieldDecision {
  const hasValue = computed.value !== null && computed.value !== undefined;
  const decision = storedFieldDecision.parse(
    computed.decision ?? {
      outcome: hasValue
        ? { kind: "value" }
        : { kind: "empty", reason: "unset" },
      provenance: { kind: "computed" },
    },
  );
  if ((decision.outcome.kind === "value") !== hasValue)
    throw new Error("Derived outcome does not match its published value");
  return decision;
}

/** Both publication and live comparison validate the declaration's complete result. */
export function validateComputedResult({
  target,
  computed,
}: {
  target: string;
  computed: DerivedComputed;
}): DerivedComputed & { readonly decision: StoredFieldDecision } {
  const schema = storedResultSchemas[target];
  const selected = schema
    ? { ...computed, value: schema.parse(computed.value) }
    : computed;
  return { ...selected, decision: computedDecision(selected) };
}

export type DerivedCompute = {
  (
    db: Database,
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, DerivedComputed>>;
  /** Maximum same-adapter records sharing a preparation page; omitted keeps the conservative default. */
  readonly preparationBatchSize?: number;
};

/** What a publisher knows about the records it did not pass. */
export interface DerivedPublishOptions {
  /**
   * The caller visits every live record of the declaration, one page at a
   * time, so a sink whose records affect each other may publish `ids` alone.
   * Omitted, the sink must also publish every record `ids` affect: a targeted
   * refresh has no later page to do it. The daily rebuild omits it too, because
   * it alone repairs inputs without write capture, such as linked mail.
   */
  readonly exhaustivePass?: boolean;
}

/**
 * An adapter whose output lives in its own table (search documents, recipe
 * totals, conversion coverage) rather than `DerivedValue`. `prepare` runs
 * outside the publication transaction; `publish` writes the selected ids
 * and reports how many follow-up Passes it started.
 */
export interface DerivedSink<Prepared = unknown> {
  readonly kind: "sink";
  readonly preparationBatchSize?: number;
  prepare(db: Database, ids: readonly string[]): Promise<Prepared>;
  /**
   * The records `writes` reach through inputs declared `peers`, or null when
   * a write no longer names them. Given every such write of a drain at once,
   * because one source save writes several of the tables. Lists at most one
   * past `limit`.
   */
  peers?(
    db: Database,
    writes: readonly DerivedWrite[],
    limit: number,
  ): Promise<string[] | null>;
  /** `tx` is the publication transaction's repository handle. */
  publish(
    tx: Database,
    ids: readonly string[],
    prepared: Prepared,
    followUpLimit?: number,
    options?: DerivedPublishOptions,
  ): Promise<number | void>;
}

export type DerivedAdapter = DerivedCompute | DerivedSink;

/** A sink adapter with its prepared type erased for the registry. */
export const derivedSink = <Prepared>(
  sink: Omit<DerivedSink<Prepared>, "kind">,
): DerivedSink => {
  return {
    kind: "sink",
    preparationBatchSize: sink.preparationBatchSize,
    prepare: sink.prepare,
    peers: sink.peers,
    // SAFETY: publish receives this sink's own preparation result for the same page.
    publish: (tx, ids, prepared, followUpLimit, options) =>
      sink.publish(tx, ids, prepared as Prepared, followUpLimit, options),
  };
};

export const isDerivedSink = (
  adapter: DerivedAdapter,
): adapter is DerivedSink =>
  typeof adapter === "object" && adapter.kind === "sink";

export type DerivedComputes = Readonly<Record<string, DerivedAdapter>>;

const MAX_PREPARATION_BATCH = 250;
const DEFAULT_PREPARATION_BATCH = 50;

/** One page of a compute: its declared batch size, clamped to 1–250. */
export function preparationBatchSize(
  compute: Pick<DerivedAdapter, "preparationBatchSize"> | undefined,
): number {
  return Math.min(
    MAX_PREPARATION_BATCH,
    Math.max(1, compute?.preparationBatchSize ?? DEFAULT_PREPARATION_BATCH),
  );
}

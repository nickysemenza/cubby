import { entitySchema } from "@cubby/schemas/entity";
import { sql, type SQL } from "drizzle-orm";

import { textArrayParam } from "~/server/db/helpers/array-param";
import { notDeleted } from "~/server/db/helpers/predicates";
import { uuidArrayParam } from "~/server/db/helpers/query";
import { sqlEnumConstant } from "~/server/db/sql-enum";
import {
  acceptedOccurrences,
  amountPayments,
  bookingAttachments,
  bookingExpenses,
  bookingExternalIds,
  bookingLinks,
  expenseAttributions,
  openRemainder,
  orderPayments,
  purchaseAllocations,
  purchaseExpenses,
  purchasePayments,
  purchaseRemainderBands,
  purchaseShipments,
  transactionAllocations,
  transactionAmounts,
  transactionCandidates,
  unlinkedProductExpenses,
  vendorPurchases,
} from "~/server/domains/financial-transaction/repo/money-read-indexes";
import { purchaserMembers } from "~/server/domains/purchase-money/repo/purchaser-read-indexes";
import {
  everyScopeRule,
  noScopes,
  rowRule,
  unsettledScopes,
  valuesAsScopeKeys,
  type DependentRule,
  type Dependents,
} from "~/server/kernel/declare";
import { entityShortcodes } from "~/server/kernel/identity-keys";

import { orderEvidence, retainedPaymentEvidence } from "./order-evidence";

/**
 * Reverse dependencies of `purchaseEvent` scopes (ADR 0029, "Invalidation
 * and publication"). Order scopes are keyed by their order scope key
 * (`order:vendor:`, `order:occurrence:`, `order:source:`), payment scopes by
 * their payment key and charge scopes by the FinancialTransaction id.
 *
 * Every rule over-approximates the reads it inverts: a woken scope whose
 * inputs did not change finishes as a no-op visit, while a missed scope would
 * keep a stale result. Order evidence resolves through the order and payment
 * keys observations share; booking records through the Purchase they belong
 * to; movements through the charge, its peers and the Purchases it settles.
 */

const FINANCIAL_TRANSACTION_ENTITY_SQL = sqlEnumConstant(
  entitySchema,
  "financialTransaction",
);
const PURCHASE_SCOPE = "purchaseEvent";
const PURCHASE_SCOPE_SQL = sql.raw("'purchaseEvent'");
/** A charge's Purchase candidates lie within this many days of it. */
export const PURCHASE_CANDIDATE_DAYS = 14;
/** A keyed payment settles within this many days of its order or charge. */
export const KEYED_PAYMENT_DAYS = 3;
/**
 * A charge looks up peer charges near its own day and near each candidate
 * order's day: every peer lies within this many days of the charge.
 */
const PEER_DAYS = PURCHASE_CANDIDATE_DAYS + KEYED_PAYMENT_DAYS + 1;

const AMOUNT_DAY = /^\d+:\d{4}-\d{2}-\d{2}$/u;
const VENDOR_VALUE = /^[0-9a-f-]{36}:/iu;
const SIGNED_AMOUNT = /^-?\d+$/u;
const PAYMENT_AMOUNT = "payment:amount:USD:";
const PAYMENT_AMOUNT_SQL = sql.raw("'payment:amount:USD:'");
const PAYMENT_AMOUNT_LEN_SQL = sql.raw(String(PAYMENT_AMOUNT.length + 1));

/** A parenthesized `SELECT` usable after `IN` or `FROM`. */
const select = (values: SQL) => sql`(${values})`;

/** The union of scope-key `SELECT`s; each operand may carry its own `WITH`. */
const union = (...parts: SQL[]) =>
  sql.join(
    parts.map((part) => sql`(${part})`),
    sql` UNION `,
  );

/** Known scopes among the text keys a `SELECT` of text returns. */
const known = (keys: SQL) => sql`
  SELECT candidate.key FROM (${keys}) AS candidate(key)
  WHERE candidate.key IS NOT NULL AND (
    EXISTS (
      SELECT 1 FROM "ScopeState" known_state
      WHERE known_state."scopeKind" = ${PURCHASE_SCOPE_SQL} AND known_state."scopeKey" = candidate.key
    ) OR EXISTS (
      SELECT 1 FROM "ScopeDirty" known_dirty
      WHERE known_dirty."scopeKind" = ${PURCHASE_SCOPE_SQL} AND known_dirty."scopeKey" = candidate.key
    ))`;

/** Known charge scopes among FinancialTransaction ids (a `SELECT` of uuid). */
const chargesAmong = (ids: SQL) =>
  known(sql`SELECT id::text FROM ${select(ids)} AS charge(id)`);

/**
 * Known unbooked charge scopes dated within `days` of one of `dates` (a
 * `SELECT` of date). Each date column is ranged through its own index over
 * the distinct days; an OR of both columns would scan charges per day.
 */
const chargesNear = (dates: SQL, days: number) => {
  const span = sql.raw(String(days));
  return known(sql`
    WITH near AS MATERIALIZED (
      SELECT DISTINCT day FROM ${select(dates)} AS given(day) WHERE day IS NOT NULL
    ), dated AS MATERIALIZED (
      SELECT charge.id FROM near
      JOIN "FinancialTransaction" charge
        ON charge."transactionDate" BETWEEN near.day - ${span}::integer AND near.day + ${span}::integer
      UNION
      SELECT charge.id FROM near
      JOIN "FinancialTransaction" charge
        ON charge."postedDate" BETWEEN near.day - ${span}::integer AND near.day + ${span}::integer
    )
    SELECT dated.id::text FROM dated
    WHERE NOT EXISTS (
      SELECT 1 FROM "FinancialTransactionAllocation" booked
      WHERE booked."transactionId" = dated.id AND ${notDeleted("booked")})`);
};

/**
 * Known charge scopes moving one of `amounts` (a `SELECT` of bigint) either
 * way. No index serves an amount on any day, so an empty amount set skips the
 * charge scan instead of filtering every row against nothing.
 */
const chargesOfAmounts = (amounts: SQL) =>
  known(sql`
    WITH charge_amount AS MATERIALIZED (
      SELECT DISTINCT abs(amount) AS amount FROM ${select(amounts)} AS given(amount)
      WHERE amount IS NOT NULL
    )
    SELECT charge.id::text FROM "FinancialTransaction" charge
    WHERE EXISTS (SELECT 1 FROM charge_amount)
      AND abs(charge."amountMinor") IN (SELECT amount FROM charge_amount)`);

/**
 * Every order and payment key reachable from `seeds` (a `SELECT` of text)
 * through observations sharing them, and through the payment amounts of
 * their retained payments. A payment closure reads exactly this roster: the
 * orders naming a key, then those orders' other keys.
 */
const reach = (seeds: SQL) => sql`
  WITH RECURSIVE closure(key) AS (
    SELECT seed.key FROM ${select(seeds)} AS seed(key)
    UNION
    SELECT next.key FROM closure
    JOIN "SourceOrderObservation" observed ON observed."factKeys" @> ARRAY[closure.key]
    CROSS JOIN LATERAL (
      SELECT fact.key FROM unnest(observed."factKeys") AS fact(key)
      WHERE starts_with(fact.key, 'order:') OR starts_with(fact.key, 'payment:')
      UNION
      SELECT ${PAYMENT_AMOUNT_SQL} || paid."amountMinor"::text FROM "PurchasePaymentEvidence" paid
      WHERE paid."orderObservationId" = observed.id
    ) AS next(key)
  )
  SELECT key FROM closure`;

/** Order and payment keys of observations (a `SELECT` of uuid). */
const keysOfObservations = (ids: SQL) => sql`
  SELECT fact.key FROM "SourceOrderObservation" observed
  CROSS JOIN unnest(observed."factKeys") AS fact(key)
  WHERE observed.id IN ${select(ids)}
    AND (starts_with(fact.key, 'order:') OR starts_with(fact.key, 'payment:'))`;

/**
 * Scopes binding one of the `kind` facts `ids` (a `SELECT` of uuid), and the
 * charges of the bank events those bindings name.
 */
const bindersOf = (ids: SQL, kind: string) => sql`
  SELECT found.key FROM "EvidenceBinding" bound
  CROSS JOIN LATERAL (VALUES
    (bound."scopeKind" = ${PURCHASE_SCOPE_SQL}, bound."scopeKey"),
    (starts_with(bound."eventKey", 'bank:'), substr(bound."eventKey", length('bank:') + 1))
  ) AS found(is_scope, key)
  WHERE bound."factKind" = ${kind}
    AND bound."factId" IN (SELECT id::text FROM ${select(ids)} AS fact(id))
    AND found.is_scope AND found.key IS NOT NULL
    AND (
      bound."scopeKind" = ${PURCHASE_SCOPE_SQL}
      OR EXISTS (
        SELECT 1 FROM "ScopeState" known_state
        WHERE known_state."scopeKind" = ${PURCHASE_SCOPE_SQL} AND known_state."scopeKey" = found.key
      ) OR EXISTS (
        SELECT 1 FROM "ScopeDirty" known_dirty
        WHERE known_dirty."scopeKind" = ${PURCHASE_SCOPE_SQL} AND known_dirty."scopeKey" = found.key
      ))`;

/**
 * Scopes reading order evidence reachable from `seeds` (a `SELECT` of order,
 * payment or identity keys): the known order and payment scopes it reaches,
 * charges of its payment amounts, scopes binding its observations, and the
 * scopes reading the Purchases those observations name.
 */
function scopesOfOrderKeys(seeds: SQL): SQL {
  return sql`
    WITH reached AS MATERIALIZED (${reach(seeds)}),
    observation AS MATERIALIZED (
      SELECT observed.id, observed."purchaseId" FROM "SourceOrderObservation" observed
      WHERE observed."factKeys" && ARRAY(SELECT key FROM reached)
    )
    ${union(
      known(sql`SELECT key FROM reached`),
      chargesOfAmounts(sql`
        SELECT substr(key, ${PAYMENT_AMOUNT_LEN_SQL})::bigint FROM reached
        WHERE starts_with(key, ${PAYMENT_AMOUNT_SQL}) AND substr(key, ${PAYMENT_AMOUNT_LEN_SQL}) ~ '^-?[0-9]+$'`),
      bindersOf(sql`SELECT id FROM observation`, orderEvidence.kind),
      scopesOfPurchases(sql`SELECT "purchaseId" FROM observation`, {
        orders: false,
      }),
    )}`;
}

/**
 * Scopes reading charges by the payment amounts of `seeds` (a `SELECT` of
 * `payment:amount:` keys): the known order and payment scopes those amounts
 * reach, and the scopes binding the reached observations. Only a payment
 * closure looks a charge up by amount (`transactionAmounts`) and then reads
 * its row, allocations and decisions; an order scope reads a charge its
 * observations are bound to.
 *
 * A charge's own write changes no order evidence and no Purchase, so unlike
 * {@link scopesOfOrderKeys} this wakes neither the other charges of those
 * amounts across history nor the scopes reading the reached Purchases (their
 * candidate charges and their Vendors' unbooked charges): those read the
 * charge only through its peers, allocations and decisions, which the rules
 * over transactions resolve directly.
 */
function scopesOfPaymentAmounts(seeds: SQL): SQL {
  return sql`
    WITH reached AS MATERIALIZED (${reach(seeds)})
    ${union(
      known(sql`SELECT key FROM reached`),
      bindersOf(
        sql`SELECT observed.id FROM "SourceOrderObservation" observed
          WHERE observed."factKeys" && ARRAY(SELECT key FROM reached)`,
        orderEvidence.kind,
      ),
    )}`;
}

/** A coarse merchant key: lower-case ASCII letters and digits only. */
const coarse = (text: SQL) =>
  sql`regexp_replace(lower(coalesce(${text}, '')), '[^a-z0-9]', '', 'g')`;

/**
 * Unbooked charges that may name one of the Vendors `vendors` (a `SELECT` of
 * uuid): a statement merchant or description containing one of its names or
 * aliases, a decision on the charge naming it, or an answered Ask of the
 * charge mentioning one of its names. Only an unbooked charge searches a
 * Vendor's open remainders.
 *
 * Most writes name no Vendor with an open remainder: the uncorrelated
 * `EXISTS (pattern)` is a one-time filter, so those skip the unbooked-charge
 * scan and its per-charge Decision and Answer probes entirely. Otherwise the
 * statement text is matched first, and only the charges it leaves probe their
 * decisions and answered Asks.
 */
const unbookedChargesOfVendors = (vendors: SQL) => sql`
  WITH seller AS MATERIALIZED (
    SELECT named.id, ${coarse(sql`spelled.value`)} AS name FROM "Vendor" named
    CROSS JOIN LATERAL unnest(array_append(named.aliases, named.name)) AS spelled(value)
    WHERE named.id IN ${select(vendors)}
  ), pattern AS MATERIALIZED (
    SELECT '%' || name || '%' AS pattern FROM seller WHERE length(name) > 0
    UNION SELECT '%' || id::text || '%' FROM seller
  ), unbooked AS MATERIALIZED (
    SELECT charge.id,
      ${coarse(sql`charge.merchant`)} LIKE ANY (ARRAY(SELECT pattern FROM pattern))
        OR ${coarse(sql`charge."rawDescription"`)} LIKE ANY (ARRAY(SELECT pattern FROM pattern)) AS named
    FROM "FinancialTransaction" charge
    WHERE EXISTS (SELECT 1 FROM pattern)
      AND charge."amountMinor" > 0 AND ${notDeleted("charge")}
      AND NOT EXISTS (
        SELECT 1 FROM "FinancialTransactionAllocation" booked
        WHERE booked."transactionId" = charge.id AND ${notDeleted("booked")})
  )
  ${known(sql`
    SELECT unbooked.id::text FROM unbooked WHERE unbooked.named
    UNION
    SELECT unbooked.id::text FROM unbooked
    WHERE NOT unbooked.named AND (
      EXISTS (
        SELECT 1 FROM "Decision" chosen
        WHERE chosen.subject IN ('purchaseEvent:' || unbooked.id::text, 'financialTransaction:' || unbooked.id::text)
          AND (chosen.value::text LIKE ANY (ARRAY(SELECT pattern FROM pattern))
            OR ${coarse(sql`chosen.value::text`)} LIKE ANY (ARRAY(SELECT pattern FROM pattern))))
      OR EXISTS (
        SELECT 1 FROM "AskScope" asked
        JOIN "Ask" question ON question.id = asked."askId"
        JOIN "Answer" answered ON answered."inputHash" = question."inputHash"
        WHERE asked."scopeKind" = ${PURCHASE_SCOPE_SQL} AND asked."scopeKey" = unbooked.id::text
          AND ${coarse(sql`answered.output::text`)} LIKE ANY (ARRAY(SELECT pattern FROM pattern))))`)}`;

/** The scopes owning one of the `entity` records `ids` (a `SELECT` of uuid). */
// includes-merged-record-key -- dependent invalidation wakes all owning scopes across merged history
const ownersOf = (entity: string, ids: SQL) => sql`
  SELECT owner."scopeKey" AS key FROM "RecordKey" owner
  WHERE owner."scopeKind" = ${PURCHASE_SCOPE_SQL} AND owner.entity = ${sql.raw(`'${entity}'`)}
    AND owner."entityId" IN ${select(ids)}`;

/**
 * Scopes reading decisions on `subjects` (a `SELECT` of text): the subject's
 * own scope (`purchaseEvent:<key>`), the charge of a `financialTransaction:`
 * or `bank:` subject, and the scopes whose identity decisions pair it with
 * another subject.
 */
function scopesOfSubjects(subjects: SQL): SQL {
  return sql`
    WITH subject AS MATERIALIZED (SELECT subject.name FROM ${select(subjects)} AS subject(name)),
    paired AS MATERIALIZED (
      SELECT name FROM subject
      UNION SELECT chosen.other FROM "Decision" chosen
        WHERE chosen.subject IN (SELECT name FROM subject) AND chosen.other IS NOT NULL
      UNION SELECT chosen.subject FROM "Decision" chosen
        WHERE chosen.other IN (SELECT name FROM subject)
    )
    ${union(
      known(sql`
        SELECT substr(name, length('purchaseEvent:') + 1) FROM paired WHERE starts_with(name, 'purchaseEvent:')
        UNION
        SELECT substr(name, length('financialTransaction:') + 1) FROM paired WHERE starts_with(name, 'financialTransaction:')`),
      // includes-merged-record-key -- dependent invalidation maps bank subjects across merged bankEvent keys
      known(sql`
        SELECT owner."entityId"::text FROM paired
        JOIN "RecordKey" owner ON owner."scopeKind" = 'bankEvent' AND owner.entity = ${FINANCIAL_TRANSACTION_ENTITY_SQL}
          AND owner."scopeKey" = substr(paired.name, length('bank:') + 1)
        WHERE starts_with(paired.name, 'bank:')`),
    )}`;
}

/**
 * Scopes that can read one of the Purchases `purchases` (a `SELECT` of uuid)
 * or a record of its booking: the scopes owning it, its Expenses, attributions
 * or allocations; its own scope; scopes whose decisions name it; charges
 * allocated to it; charges whose candidate window reaches its date; unbooked
 * charges of its Vendor while it holds an open remainder; and, unless the
 * caller already resolved them, the order evidence naming it.
 */
function scopesOfPurchases(
  purchases: SQL,
  { orders = true }: { orders?: boolean } = {},
): SQL {
  const parts = [
    ownersOf("purchase", sql`SELECT id FROM held`),
    ownersOf(
      "expense",
      sql`SELECT line.id FROM "Expense" line WHERE line."purchaseId" IN (SELECT id FROM held)`,
    ),
    ownersOf(
      "ExpenseAttribution",
      sql`SELECT share.id FROM "ExpenseAttribution" share
        JOIN "Expense" line ON line.id = share."expenseId"
        WHERE line."purchaseId" IN (SELECT id FROM held)`,
    ),
    ownersOf(
      "FinancialTransactionAllocation",
      sql`SELECT paid.id FROM "FinancialTransactionAllocation" paid WHERE paid."purchaseId" IN (SELECT id FROM held)`,
    ),
    known(sql`
      SELECT id::text FROM held
      UNION
      SELECT 'work:purchase:' || id::text FROM held`),
    scopesOfSubjects(sql`SELECT 'purchase:' || id::text FROM held`),
    chargesAmong(
      sql`SELECT paid."transactionId" FROM "FinancialTransactionAllocation" paid WHERE paid."purchaseId" IN (SELECT id FROM held)`,
    ),
    chargesNear(
      sql`SELECT bought.date FROM "Purchase" bought WHERE bought.id IN (SELECT id FROM held) AND bought.date IS NOT NULL`,
      PURCHASE_CANDIDATE_DAYS,
    ),
    unbookedChargesOfVendors(sql`
      SELECT bought."vendorId" FROM "Purchase" bought
      WHERE bought.id IN (SELECT id FROM held) AND ${openRemainder(sql`bought.id`)} > 0`),
  ];
  if (orders)
    parts.push(
      scopesOfOrderKeys(sql`
        ${keysOfObservations(sql`SELECT observed.id FROM "SourceOrderObservation" observed WHERE observed."purchaseId" IN (SELECT id FROM held)`)}
        UNION
        ${keysOfObservations(sql`SELECT paid."orderObservationId" FROM "PurchasePaymentEvidence" paid WHERE paid."purchaseId" IN (SELECT id FROM held)`)}
        UNION
        SELECT ${PAYMENT_AMOUNT_SQL} || paid."amountMinor"::text FROM "PurchasePaymentEvidence" paid WHERE paid."purchaseId" IN (SELECT id FROM held)`),
    );
  return sql`
    WITH held AS MATERIALIZED (
      SELECT id FROM ${select(purchases)} AS held(id) WHERE id IS NOT NULL
    )
    ${union(...parts)}`;
}

/**
 * Scopes reading one of the FinancialTransactions `transactions` (a `SELECT`
 * of uuid): its charge scope, peer charges of its absolute amount near its
 * day, the scopes reading the Purchases it settles, decisions on it, and the
 * payment closures reaching its amount.
 */
function scopesOfTransactions(
  transactions: SQL,
  { purchases = true }: { purchases?: boolean } = {},
): SQL {
  const parts = [
    chargesAmong(sql`SELECT id FROM tx_ids`),
    known(sql`
      SELECT peer.id::text FROM moved
      CROSS JOIN generate_series(${sql.raw(String(-PEER_DAYS))}::integer, ${sql.raw(String(PEER_DAYS))}::integer) AS shift(days)
      JOIN "FinancialTransaction" peer
        ON (abs(peer."amountMinor")::text || ':' || (coalesce(peer."transactionDate", peer."postedDate") - DATE '1970-01-01')::text)
          = abs(moved.amount)::text || ':' || (moved.day - DATE '1970-01-01' + shift.days)::text
      WHERE moved.day IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "FinancialTransactionAllocation" booked
          WHERE booked."transactionId" = peer.id AND ${notDeleted("booked")})`),
    scopesOfSubjects(
      sql`SELECT 'financialTransaction:' || id::text FROM moved`,
    ),
    scopesOfPaymentAmounts(sql`
      SELECT ${PAYMENT_AMOUNT_SQL} || amount::text FROM moved
      UNION SELECT ${PAYMENT_AMOUNT_SQL} || (-amount)::text FROM moved`),
  ];
  if (purchases)
    parts.push(
      scopesOfPurchases(
        sql`SELECT paid."purchaseId" FROM "FinancialTransactionAllocation" paid WHERE paid."transactionId" IN (SELECT id FROM moved)`,
      ),
    );
  return sql`
    WITH tx_ids AS MATERIALIZED (
      SELECT id FROM ${select(transactions)} AS t(id) WHERE id IS NOT NULL
    ),
    moved AS MATERIALIZED (
      SELECT movement.id, movement."amountMinor" AS amount,
        coalesce(movement."transactionDate", movement."postedDate") AS day
      FROM "FinancialTransaction" movement
      WHERE movement.id IN (SELECT id FROM tx_ids)
    )
    ${union(...parts)}`;
}

/** Scopes reading Expenses (a `SELECT` of uuid). */
const scopesOfExpenses = (expenses: SQL) => sql`
  WITH exp_ids AS MATERIALIZED (
    SELECT id FROM ${select(expenses)} AS e(id) WHERE id IS NOT NULL
  ),
  exp_rows AS MATERIALIZED (
    SELECT line.id, line."purchaseId", line."bookingTransactionCode"
    FROM "Expense" line WHERE line.id IN (SELECT id FROM exp_ids)
  ),
  exp_tx AS MATERIALIZED (
    SELECT booked.id FROM "FinancialTransaction" booked
    WHERE booked.shortcode IN (SELECT "bookingTransactionCode" FROM exp_rows WHERE "bookingTransactionCode" IS NOT NULL)
  ),
  exp_pur AS MATERIALIZED (
    SELECT "purchaseId" AS id FROM exp_rows WHERE "purchaseId" IS NOT NULL
    UNION
    SELECT paid."purchaseId" FROM "FinancialTransactionAllocation" paid
    WHERE paid."transactionId" IN (SELECT id FROM exp_tx)
  )
  ${union(
    scopesOfPurchases(sql`SELECT id FROM exp_pur`),
    ownersOf("expense", sql`SELECT id FROM exp_ids`),
    known(sql`SELECT 'work:expense:' || id::text FROM exp_ids`),
    scopesOfSubjects(sql`SELECT 'expense:' || id::text FROM exp_ids`),
    scopesOfTransactions(sql`SELECT id FROM exp_tx`, { purchases: false }),
  )}`;

/** Scopes reading the booking records of entities (Purchase, Expense or charge ids). */
const scopesOfBookings = (ids: SQL) => sql`
  WITH booking_ids AS MATERIALIZED (
    SELECT id FROM ${select(ids)} AS b(id) WHERE id IS NOT NULL
  ),
  b_exp AS MATERIALIZED (
    SELECT line.id, line."purchaseId", line."bookingTransactionCode"
    FROM "Expense" line WHERE line.id IN (SELECT id FROM booking_ids)
  ),
  b_tx AS MATERIALIZED (
    SELECT id FROM booking_ids
    UNION
    SELECT booked.id FROM "FinancialTransaction" booked
    WHERE booked.shortcode IN (SELECT "bookingTransactionCode" FROM b_exp WHERE "bookingTransactionCode" IS NOT NULL)
  ),
  b_pur AS MATERIALIZED (
    SELECT id FROM booking_ids
    UNION
    SELECT "purchaseId" FROM b_exp WHERE "purchaseId" IS NOT NULL
    UNION
    SELECT paid."purchaseId" FROM "FinancialTransactionAllocation" paid
    WHERE paid."transactionId" IN (SELECT id FROM b_tx)
  )
  ${union(
    scopesOfPurchases(sql`SELECT id FROM b_pur`),
    ownersOf("expense", sql`SELECT id FROM b_exp`),
    scopesOfSubjects(sql`SELECT 'expense:' || id::text FROM b_exp`),
    scopesOfTransactions(sql`SELECT id FROM b_tx`, { purchases: false }),
  )}`;

/** Scopes reading Products (a `SELECT` of uuid), through the Expenses naming them. */
const scopesOfProducts = (products: SQL) =>
  scopesOfExpenses(
    sql`SELECT line.id FROM "Expense" line WHERE line."productId" IN ${select(products)}`,
  );

/** Scopes reading Vendors (a `SELECT` of uuid). */
const scopesOfVendors = (vendors: SQL) =>
  union(
    scopesOfPurchases(
      sql`SELECT bought.id FROM "Purchase" bought WHERE bought."vendorId" IN ${select(vendors)}`,
    ),
    unbookedChargesOfVendors(vendors),
    scopesOfOrderKeys(sql`
      SELECT fact.key FROM "SourceOrderObservation" observed
      CROSS JOIN unnest(observed."factKeys") AS fact(key)
      WHERE observed."vendorId" IN ${select(vendors)}
        AND (starts_with(fact.key, 'order:') OR starts_with(fact.key, 'payment:'))`),
  );

/**
 * Scopes whose decisions name an identity that is merged, deleted or gone:
 * only such an identity's change can alter how an earlier decision resolves.
 * `names` is a `SELECT` of ids and shortcodes; `ids` a `SELECT` of uuids.
 */
const scopesNamingRetiredIdentities = (names: SQL, ids: SQL) =>
  scopesOfSubjects(sql`
    SELECT chosen.subject FROM "Decision" chosen
    WHERE EXISTS (
        SELECT 1 FROM ${select(ids)} AS retired(id)
        LEFT JOIN "Entity" entity ON entity.id = retired.id
        WHERE entity.id IS NULL OR entity."mergedIntoId" IS NOT NULL OR entity."deletedAt" IS NOT NULL)
      AND EXISTS (
        SELECT 1 FROM ${select(names)} AS named(name)
        WHERE chosen.value::text LIKE '%' || named.name || '%')`);

const uuids = (ids: readonly string[]) =>
  sql`SELECT unnest(${uuidArrayParam(ids)})`;

/** A rule over uuid values resolved through `scopes`. */
const idRule = (family: string, scopes: (ids: SQL) => SQL): DependentRule =>
  rowRule(family, (ids) => scopes(uuids(ids)));

/** One shared rule over multiple uuid families, expanding `scopes` once. */
const idFamiliesRule = (
  families: readonly [string, ...string[]],
  scopes: (ids: SQL) => SQL,
): DependentRule => ({
  ...rowRule(families[0], (ids) => scopes(uuids(ids))),
  alsoFamilies: families.slice(1),
});

/**
 * One rule over `families` whose values, prefixed with `prefix`, seed the
 * order evidence reach. Families sharing a prefix share one rule: the reach
 * and every scope it resolves distribute over a union of seeds, so one
 * expansion of the combined seeds wakes exactly the scopes separate rules
 * would, without repeating the recursive reach per family.
 */
const orderKeyRule = (
  families: readonly [string, ...string[]],
  prefix: string = families[0],
): DependentRule => ({
  family: families[0],
  alsoFamilies: families.slice(1),
  scopes: (values) =>
    scopesOfOrderKeys(
      sql`SELECT ${prefix} || value FROM unnest(${textArrayParam(values)}) AS value`,
    ),
});

/** A rule over signed movement amounts resolved through `scopes`. */
const amountRule = (
  family: string,
  scopes: (amounts: SQL) => SQL,
): DependentRule => ({
  family,
  scopes: (values) => {
    const amounts = values.filter((value) => SIGNED_AMOUNT.test(value));
    return amounts.length
      ? scopes(sql`SELECT unnest(${textArrayParam(amounts)}::bigint[])`)
      : noScopes;
  },
});

/** A rule over decision subjects `<prefix><value>`. */
const subjectRule = (family: string, prefix: string): DependentRule => ({
  family,
  scopes: (values) =>
    scopesOfSubjects(
      sql`SELECT ${prefix} || value FROM unnest(${textArrayParam(values)}) AS value`,
    ),
});

const ofObservations = (ids: SQL) =>
  union(
    scopesOfOrderKeys(keysOfObservations(ids)),
    bindersOf(ids, orderEvidence.kind),
  );

const ofPayments = (ids: SQL) => sql`
  WITH pay_ids AS MATERIALIZED (
    SELECT id FROM ${select(ids)} AS p(id) WHERE id IS NOT NULL
  )
  ${union(
    scopesOfPurchases(
      sql`SELECT paid."purchaseId" FROM "PurchasePaymentEvidence" paid WHERE paid.id IN (SELECT id FROM pay_ids)`,
    ),
    scopesOfOrderKeys(sql`
      SELECT ${PAYMENT_AMOUNT_SQL} || paid."amountMinor"::text FROM "PurchasePaymentEvidence" paid WHERE paid.id IN (SELECT id FROM pay_ids)
      UNION
      ${keysOfObservations(sql`SELECT paid."orderObservationId" FROM "PurchasePaymentEvidence" paid WHERE paid.id IN (SELECT id FROM pay_ids)`)}`),
    bindersOf(sql`SELECT id FROM pay_ids`, retainedPaymentEvidence.kind),
  )}`;

/** Movements an occurrence (a `SELECT` of uuid) is accepted into or owned as. */
// includes-merged-record-key -- dependent invalidation follows occurrence ownership across merged keys
const occurrenceTransactions = (occurrences: SQL) => sql`
  SELECT occurrence."acceptedTransactionId" FROM "SourceTransactionRecord" occurrence
  WHERE occurrence.id IN ${select(occurrences)} AND occurrence."acceptedTransactionId" IS NOT NULL
  UNION
  SELECT owner."entityId" FROM "RecordKey" owner
  WHERE owner."scopeKind" = 'bankEvent' AND owner.entity = ${FINANCIAL_TRANSACTION_ENTITY_SQL}
    AND owner."scopeKey" IN (SELECT id::text FROM ${select(occurrences)} AS occurrence(id))`;

export const purchaseEventDependents: Dependents = {
  rules: [
    // Order evidence by the keys observations share.
    orderKeyRule(["order:", "decision:order:", "binding:event:order:"]),
    orderKeyRule(["payment:", "decision:payment:", "binding:event:payment:"]),
    orderKeyRule(["order-identity:"]),
    orderKeyRule(["order-claim-purchase:"]),
    idFamiliesRule(
      [
        "row:SourceOrderObservation:",
        "decision:orderObservation:",
        `binding:fact:${orderEvidence.kind}:`,
        `index:${orderPayments.name}:`,
      ],
      ofObservations,
    ),
    idFamiliesRule(
      [
        "row:PurchasePaymentEvidence:",
        `binding:fact:${retainedPaymentEvidence.kind}:`,
      ],
      ofPayments,
    ),
    rowRule(
      "row:ManualEntry:",
      (ids) => sql`
        SELECT entry.payload->>'purchaseEvent' AS key FROM "ManualEntry" entry
        WHERE entry.id = ANY(${uuidArrayParam(ids)})
          AND entry.payload->>'purchaseEvent' IS NOT NULL`,
    ),
    // Manual entries name their scope; decisions pair scopes and charges.
    { family: "purchaseEvent:", scopes: valuesAsScopeKeys },
    subjectRule("purchaseEvent:", "purchaseEvent:"),
    subjectRule(`decision:${PURCHASE_SCOPE}:`, "purchaseEvent:"),
    subjectRule("decision:bank:", "bank:"),
    // Researched seller shortlists only affect unsettled charges searching for a Vendor.
    {
      family: "decision:statementSeller:",
      scopes: () => unsettledScopes(PURCHASE_SCOPE),
    },
    everyScopeRule(PURCHASE_SCOPE, "decision:cashPurchaser:"),
    // Mail behind an order observation.
    idFamiliesRule(["row:Email:", "decision:email:"], (ids) =>
      ofObservations(
        sql`SELECT observed.id FROM "SourceOrderObservation" observed WHERE observed."emailId" IN ${select(ids)}`,
      ),
    ),
    idFamiliesRule(
      ["row:OrderMailEvent:", "index:orderMailEvent.original:"],
      (ids) =>
        ofObservations(sql`
          SELECT observed.id FROM "SourceOrderObservation" observed
          JOIN "Email" mail ON mail.id = observed."emailId"
          WHERE mail."orderMailId" IN ${select(ids)}
            OR mail."orderMailId" IN (SELECT event."orderMailId" FROM "OrderMailEvent" event WHERE event.id IN ${select(ids)})`),
    ),
    // Purchases and the records booked under them.
    idFamiliesRule(
      [
        "row:Purchase:",
        "decision:purchase:",
        "record:purchase:",
        `index:${purchaseExpenses.name}:`,
        `index:${purchaseAllocations.name}:`,
        `index:${purchasePayments.name}:`,
        `index:${purchaseShipments.name}:`,
      ],
      (ids) => scopesOfPurchases(ids),
    ),
    idFamiliesRule(
      [
        "row:Expense:",
        "decision:expense:",
        `index:${expenseAttributions.name}:`,
      ],
      scopesOfExpenses,
    ),
    idFamiliesRule(
      ["row:ExpenseAttribution:", "decision:ExpenseAttribution:"],
      (ids) =>
        scopesOfExpenses(
          sql`SELECT share."expenseId" FROM "ExpenseAttribution" share WHERE share.id IN ${select(ids)}`,
        ),
    ),
    idFamiliesRule(
      [
        "row:FinancialTransactionAllocation:",
        "decision:FinancialTransactionAllocation:",
      ],
      (ids) => sql`
        WITH alloc_ids AS MATERIALIZED (
          SELECT id FROM ${select(ids)} AS a(id) WHERE id IS NOT NULL
        ),
        alloc_rows AS MATERIALIZED (
          SELECT paid."purchaseId", paid."transactionId"
          FROM "FinancialTransactionAllocation" paid WHERE paid.id IN (SELECT id FROM alloc_ids)
        ),
        alloc_pur AS MATERIALIZED (
          SELECT "purchaseId" AS id FROM alloc_rows
          UNION
          SELECT paid."purchaseId" FROM "FinancialTransactionAllocation" paid
          WHERE paid."transactionId" IN (SELECT "transactionId" FROM alloc_rows)
        )
        ${union(
          scopesOfPurchases(sql`SELECT id FROM alloc_pur`),
          scopesOfTransactions(sql`SELECT "transactionId" FROM alloc_rows`, {
            purchases: false,
          }),
        )}`,
    ),
    idRule("row:Shipment:", (ids) =>
      scopesOfPurchases(
        sql`SELECT sent."purchaseId" FROM "Shipment" sent WHERE sent.id IN ${select(ids)}`,
      ),
    ),
    amountRule(`index:${amountPayments.name}:`, (amounts) =>
      union(
        scopesOfOrderKeys(
          sql`SELECT ${PAYMENT_AMOUNT_SQL} || amount::text FROM ${select(amounts)} AS moved(amount)`,
        ),
        chargesOfAmounts(amounts),
      ),
    ),
    // Only payment closures look charges up by amount.
    amountRule(`index:${transactionAmounts.name}:`, (amounts) =>
      scopesOfPaymentAmounts(sql`
        SELECT ${PAYMENT_AMOUNT_SQL} || amount::text FROM ${select(amounts)} AS moved(amount)
        UNION SELECT ${PAYMENT_AMOUNT_SQL} || (-amount)::text FROM ${select(amounts)} AS moved(amount)`),
    ),
    // Booking attachments, external ids and links of a Purchase, Expense or charge.
    idFamiliesRule(
      [
        `index:${bookingAttachments.name}:`,
        `index:${bookingExternalIds.name}:`,
        `index:${bookingLinks.name}:`,
      ],
      scopesOfBookings,
    ),
    idRule("row:EntityAttachment:", (ids) =>
      scopesOfBookings(
        sql`SELECT attached."entityId" FROM "EntityAttachment" attached WHERE attached.id IN ${select(ids)}`,
      ),
    ),
    idRule("row:EntityExternalId:", (ids) =>
      scopesOfBookings(
        sql`SELECT external."entityId" FROM "EntityExternalId" external WHERE external.id IN ${select(ids)}`,
      ),
    ),
    idRule("row:EntityLink:", (ids) =>
      scopesOfBookings(sql`
        SELECT link."fromEntityId" FROM "EntityLink" link WHERE link.id IN ${select(ids)}
        UNION SELECT link."toEntityId" FROM "EntityLink" link WHERE link.id IN ${select(ids)}`),
    ),
    // Products of order lines.
    idFamiliesRule(
      ["row:Product:", `index:${unlinkedProductExpenses.name}:`],
      scopesOfProducts,
    ),
    // Movements: a charge, its peers, its allocations and accepting statements.
    idFamiliesRule(
      [
        "binding:event:bank:",
        "row:FinancialTransaction:",
        "decision:financialTransaction:",
        "record:financialTransaction:",
        `index:${transactionAllocations.name}:`,
        `index:${acceptedOccurrences.name}:`,
        "index:manualAllocation.transaction:",
        "index:decisionAllocation.transaction:",
      ],
      scopesOfTransactions,
    ),
    {
      family: `index:${bookingExpenses.name}:`,
      scopes: (codes) =>
        scopesOfTransactions(
          sql`SELECT booked.id FROM "FinancialTransaction" booked WHERE booked.shortcode = ANY(${textArrayParam(codes)})`,
        ),
    },
    idRule("row:SourceTransactionRecord:", (ids) =>
      scopesOfTransactions(
        occurrenceTransactions(
          sql`SELECT observation."eventId" FROM "SourceTransactionRecord" observation WHERE observation.id IN ${select(ids)}
            UNION
            SELECT id FROM ${select(ids)} AS row_id(id)`,
        ),
      ),
    ),
    {
      family: `index:${transactionCandidates.name}:`,
      scopes: (values) => {
        const windows = values.filter((value) => AMOUNT_DAY.test(value));
        return windows.length
          ? known(sql`
              SELECT peer.id::text FROM unnest(${textArrayParam(windows)}) AS value
              CROSS JOIN generate_series(${sql.raw(String(-PEER_DAYS))}::integer, ${sql.raw(String(PEER_DAYS))}::integer) AS shift(days)
              JOIN "FinancialTransaction" peer
                ON (abs(peer."amountMinor")::text || ':' || (coalesce(peer."transactionDate", peer."postedDate") - DATE '1970-01-01')::text)
                  = split_part(value, ':', 1) || ':' || (split_part(value, ':', 2)::date - DATE '1970-01-01' + shift.days)::text
              WHERE NOT EXISTS (
                SELECT 1 FROM "FinancialTransactionAllocation" booked
                WHERE booked."transactionId" = peer.id AND ${notDeleted("booked")})`)
          : noScopes;
      },
    },
    // A Purchase entering or leaving a Vendor's day or open-remainder band.
    {
      family: `index:${vendorPurchases.name}:`,
      scopes: (values) => {
        const days = values.filter((value) => VENDOR_VALUE.test(value));
        return days.length
          ? chargesNear(
              sql`SELECT substr(value, 38)::date FROM unnest(${textArrayParam(days)}) AS value`,
              PURCHASE_CANDIDATE_DAYS,
            )
          : noScopes;
      },
    },
    {
      family: `index:${purchaseRemainderBands.name}:`,
      scopes: (values) => {
        const bands = values.filter((value) => VENDOR_VALUE.test(value));
        return bands.length
          ? unbookedChargesOfVendors(
              sql`SELECT substr(value, 1, 36)::uuid FROM unnest(${textArrayParam(bands)}) AS value`,
            )
          : noScopes;
      },
    },
    idFamiliesRule(["row:Vendor:", "decision:vendor:"], scopesOfVendors),
    // Identities a decision names or redirects through.
    idRule(
      "row:Entity:",
      (ids) => sql`
        WITH ent_ids AS MATERIALIZED (
          SELECT id FROM ${select(ids)} AS e(id) WHERE id IS NOT NULL
        )
        ${union(
          scopesOfBookings(sql`SELECT id FROM ent_ids`),
          scopesNamingRetiredIdentities(
            sql`SELECT entity.shortcode FROM "Entity" entity WHERE entity.id IN (SELECT id FROM ent_ids)
              UNION SELECT id::text FROM ent_ids`,
            sql`SELECT id FROM ent_ids`,
          ),
        )}`,
    ),
    {
      family: `index:${entityShortcodes.name}:`,
      scopes: (codes) => sql`
        WITH ent_codes AS MATERIALIZED (
          SELECT code FROM unnest(${textArrayParam(codes)}) AS c(code)
        ),
        ent_rows AS MATERIALIZED (
          SELECT entity.id FROM "Entity" entity WHERE entity.shortcode IN (SELECT code FROM ent_codes)
        )
        ${union(
          scopesOfBookings(sql`SELECT id FROM ent_rows`),
          scopesNamingRetiredIdentities(
            sql`SELECT code FROM ent_codes UNION SELECT id::text FROM ent_rows`,
            sql`SELECT id FROM ent_rows`,
          ),
        )}`,
    },
    // Reference data read across every scope.
    ...[
      "row:FinancialAccount:",
      "index:financialAccount.statementCore:",
      "row:LedgerParty:",
      `index:${purchaserMembers.name}:`,
      "row:SpendingCategory:",
      "row:VendorAccount:",
      "vendor:",
      "beneficiary:",
    ].map((family) => everyScopeRule(PURCHASE_SCOPE, family)),
  ],
  // Predicate reads (`table:`, `column:`) are each paired with index or
  // owner keys resolved above; Decision and RecordKey rows are read by
  // subject and owner keys.
  unread: ["table:", "column:", "row:Decision:", "row:RecordKey:"],
};

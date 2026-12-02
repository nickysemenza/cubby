import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import type { NeedsYouPage } from "@cubby/schemas/kernel/work";

import type { Database } from "~/server/db/database";
import {
  PURCHASE_LINK_QUESTION_REASON,
  PURCHASER_QUESTION_REASON,
  readEmailImportQuestionReasons,
  readPublishedEmailImportHold,
} from "~/server/domains/email/repo/import-question-policy";
import { purchaseLinkQuestionActions } from "~/server/domains/purchase-import/repo/email-purchase-decision";
import { purchaserQuestionActions } from "~/server/domains/purchase-import/repo/purchaser-evidence";

/** Refresh actions for the Email questions returned on the page. */
export async function hydrateEmailImportHolds(
  db: Database,
  memberPartyId: LedgerPartyId | null,
  page: NeedsYouPage,
): Promise<NeedsYouPage> {
  if (!memberPartyId) return page;
  const holds = page.items.filter(
    (item) =>
      item.entity === "email" &&
      item.reconciler === "emailState" &&
      item.holdKind === "identity_ambiguity" &&
      (item.firstGap === PURCHASE_LINK_QUESTION_REASON ||
        item.firstGap.startsWith(PURCHASER_QUESTION_REASON)),
  );
  if (!holds.length) return page;
  const current = new Map(
    (
      await readEmailImportQuestionReasons(db, {
        shortcodes: holds.map((item) => item.shortcode),
      })
    ).map(({ shortcode, reason }) => [shortcode, reason] as const),
  );
  const codes = (matches: (reason: string) => boolean) =>
    holds
      .filter(
        (item) =>
          current.get(item.shortcode) === item.firstGap &&
          matches(item.firstGap),
      )
      .map((item) => item.shortcode);
  const [links, purchasers] = await Promise.all([
    purchaseLinkQuestionActions(
      db,
      codes((reason) => reason === PURCHASE_LINK_QUESTION_REASON),
      memberPartyId,
    ),
    purchaserQuestionActions(
      db,
      codes((reason) => reason.startsWith(PURCHASER_QUESTION_REASON)),
    ),
  ]);
  const removed = new Map<string, Set<string>>();
  const items = page.items.flatMap((item) => {
    if (!holds.includes(item)) return [item];
    const actions =
      current.get(item.shortcode) === item.firstGap
        ? (links.get(item.shortcode) ?? purchasers.get(item.shortcode))
        : undefined;
    if (actions?.length) return [{ ...item, actions }];
    const stale = removed.get(item.cluster.key) ?? new Set<string>();
    stale.add(item.shortcode);
    removed.set(item.cluster.key, stale);
    return [];
  });
  if (!removed.size) return { ...page, items };
  const exhausted = new Set(
    holds
      .filter(
        (item) => removed.get(item.cluster.key)?.size === item.cluster.count,
      )
      .map((item) => item.cluster.key),
  );
  return {
    ...page,
    count:
      page.count -
      [...removed.values()].reduce((total, codes) => total + codes.size, 0),
    clusterCount: page.clusterCount - exhausted.size,
    items: items.map((item) => {
      const stale = removed.get(item.cluster.key);
      return stale
        ? {
            ...item,
            cluster: {
              ...item.cluster,
              count: item.cluster.count - stale.size,
              sample: item.cluster.sample.filter((code) => !stale.has(code)),
            },
          }
        : item;
    }),
  };
}

/** Recheck the displayed Email hold against its current evidence and authority. */
export async function readEmailImportHold(
  db: Database,
  memberPartyId: LedgerPartyId | null,
  shortcode: string,
) {
  if (!memberPartyId) return null;
  const gap = await readPublishedEmailImportHold(db, memberPartyId, shortcode);
  if (!gap) return null;
  const proofs =
    gap.input === PURCHASE_LINK_QUESTION_REASON
      ? await purchaseLinkQuestionActions(db, [shortcode], memberPartyId)
      : await purchaserQuestionActions(db, [shortcode]);
  const actions = proofs.get(shortcode);
  return actions?.length
    ? { input: gap.input, since: gap.since, actions }
    : null;
}

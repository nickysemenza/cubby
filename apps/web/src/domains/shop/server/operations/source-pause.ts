import type { LedgerPartyId } from "@cubby/schemas/identifiers";
import { sha256Hex } from "@cubby/schemas/values/sha256";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { z } from "zod";

import type { SourcePauseReview } from "~/contracts/source-pause-schemas";
import { assertDirectMember } from "~/domains/ledger-party/server/repo/target-member";
import type { Database } from "~/server/db/database";
import { getDb, withTransactionDatabase } from "~/server/db/helpers/core";
import { notDeleted } from "~/server/db/helpers/predicates";
import { run } from "~/server/db/schema";
import type { AuthenticatedRequestContext } from "~/server/http/request-context";

import type {
  ShopSourcePauseChange,
  ShopSourcePauseInput,
  ShopStatus,
} from "../../shop.contract";
import {
  lockShopSource,
  readShopSourceControl,
  writeShopSourceControl,
} from "../repo/source-pause";
import { memberShopAccount } from "./member-account";

const reviewProgress = z.object({
  waitingUntil: z.iso.datetime({ offset: true }).optional(),
  deferredUntil: z.iso.datetime({ offset: true }).optional(),
});

async function reviewShopSource(
  db: Database,
  party: LedgerPartyId,
  connection: Pick<ShopStatus, "connected" | "accountEmail">,
) {
  const [control, active] = await Promise.all([
    readShopSourceControl(db, party),
    getDb(db)
      .select({
        id: run.shortcode,
        status: run.status,
        trigger: run.trigger,
        input: run.input,
        progress: run.progress,
      })
      .from(run)
      .where(
        and(
          eq(run.ledgerPartyId, party),
          eq(run.purpose, "shop_sync"),
          inArray(run.status, ["running", "paused_auth", "paused"]),
          notDeleted(run),
          isNull(run.retiredAt),
        ),
      )
      .orderBy(run.shortcode),
  ]);
  const paused = Boolean(control?.pauseReason);
  const scans: SourcePauseReview["scans"] = active.map(
    ({ id, status, input, progress, trigger }) => {
      const mode = z.object({ mode: z.string() }).safeParse(input).data?.mode;
      const deadlines = reviewProgress.safeParse(progress).data;
      return {
        id,
        label:
          mode === "tracking"
            ? "Shop package refresh"
            : mode === "backfill"
              ? "Shop history scan"
              : "Shop recent orders scan",
        status: `${status} · ${trigger === "scheduled" ? "scheduled" : "requested"}`,
        retryAt: deadlines?.waitingUntil ?? deadlines?.deferredUntil ?? null,
      };
    },
  );
  scans.push(
    {
      id: null,
      label: "Next scheduled Shop recent orders scan",
      status: paused ? "Paused" : "Pauses",
      retryAt: null,
    },
    {
      id: null,
      label: "Next scheduled Shop package refresh",
      status: paused ? "Paused" : "Pauses",
      retryAt: null,
    },
  );
  return {
    revision: await sha256Hex(
      JSON.stringify([
        party,
        connection.connected,
        connection.accountEmail,
        control,
        scans,
      ]),
    ),
    connection: connection.connected
      ? ("connected" as const)
      : ("disconnected" as const),
    paused,
    pauseReason: control?.pauseReason ?? null,
    scans,
    records: [],
    recordCount: 0,
    effects: [
      "Pauses new scheduled Shop order scans and package refreshes for this account.",
      "Existing scans, retries, requested Shop reads and links from saved orders can continue.",
    ],
    resumeEffects: [
      "The next scheduled Shop sweep can start new scans. Saved orders and retry deadlines stay in place.",
    ],
  };
}

export async function shopSourcePauseReview(
  context: AuthenticatedRequestContext,
  { member }: ShopSourcePauseInput,
) {
  assertDirectMember(context.actorContext);
  const { party, account } = await memberShopAccount(context, member);
  return reviewShopSource(context.db, party.id, await account.status());
}

export async function setShopSourcePause(
  context: AuthenticatedRequestContext,
  input: ShopSourcePauseChange,
) {
  assertDirectMember(context.actorContext);
  const { party, account } = await memberShopAccount(context, input.member);
  return withTransactionDatabase(context.db, async (tx) => {
    await lockShopSource(tx, party.id);
    const connection = await account.status();
    const review = await reviewShopSource(tx, party.id, connection);
    if (
      review.revision !== input.revision ||
      review.paused === (input.intent === "pause")
    )
      throw new Error(
        "The Shop source changed. Refresh the review and try again.",
      );
    if (input.intent === "pause" && !connection.connected)
      throw new Error("Connect Shop before pausing its scheduled scans.");
    await writeShopSourceControl(
      tx,
      party.id,
      input.intent === "pause" ? input.reason : null,
    );
    return reviewShopSource(tx, party.id, connection);
  });
}

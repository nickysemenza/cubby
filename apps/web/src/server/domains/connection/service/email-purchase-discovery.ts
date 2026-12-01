import type { EntityRef } from "@cubby/schemas/entity";
import { createLogger } from "@cubby/worker-tracing";
import { z } from "zod";

import { describeErrorCauses } from "~/lib/error-diagnostics";
import type { Database } from "~/server/db";
import { retrieveEmailConnectionCandidates } from "~/server/domains/connection/repo/email-connections";
import {
  prepareCurrentEmailPurchaseLinkClosures,
  publishCurrentEmailLinkClosures,
  type EmailLinkClosurePlan,
} from "~/server/domains/connection/repo/email-link-closure";
import { readEmailPurchaseDiscoveryPage } from "~/server/domains/connection/repo/email-purchase-cursor";
import {
  prepareEntityConnectionEvidence,
  publishPreparedEntityConnections,
  type PreparedEntityConnection,
} from "~/server/domains/connection/repo/entity-connections";
import {
  definePass,
  rethrowPassPageControl,
  withPassPageTransaction,
} from "~/server/kernel/api";

const log = createLogger("email-purchase-discovery");

/** The next UTC hour, so a finished pass lands with cron and the derived pass. */
function nextUtcHour(now = Date.now()) {
  const next = new Date(now);
  next.setUTCMinutes(0, 0, 0);
  next.setUTCHours(next.getUTCHours() + 1);
  return next;
}

function discoveryError(error: unknown) {
  rethrowPassPageControl(error);
  log.warn("Email purchase discovery skipped an Email", {
    error: describeErrorCauses(error),
  });
}

async function prepareEmailPurchaseConnections(
  db: Database,
  source: EntityRef,
): Promise<{
  suggestions: PreparedEntityConnection[];
  closures: EmailLinkClosurePlan[];
}> {
  if (source.entityKind !== "email" && source.entityKind !== "purchase")
    return { suggestions: [], closures: [] };
  const candidates = await retrieveEmailConnectionCandidates(db, source);
  const [suggestions, closures] = await Promise.all([
    candidates.length
      ? prepareEntityConnectionEvidence(db, candidates)
      : Promise.resolve([]),
    prepareCurrentEmailPurchaseLinkClosures(db, source),
  ]);
  return { suggestions, closures };
}

/**
 * Publishes the Suggestions that propose a retained Email's purchase link.
 * Retrieval is deterministic SQL over the Email purchase evidence policy; no
 * model runs and no Run is created.
 */
export async function discoverEmailPurchaseConnections(
  db: Database,
  source: EntityRef,
) {
  const prepared = await prepareEmailPurchaseConnections(db, source);
  await publishCurrentEmailLinkClosures(db, prepared.closures);
  if (prepared.suggestions.length)
    await publishPreparedEntityConnections(db, prepared.suggestions);
}

/** One resumable deterministic census over retained Email evidence. */
export const emailPurchaseDiscoveryPass = definePass({
  name: "email.purchase-discovery",
  window: "routine",
  async run(db, raw, claim) {
    const cursor = z
      .object({ after: z.uuid().nullable().default(null) })
      .parse(raw ?? {});
    const { emails, after } = await withPassPageTransaction(
      db,
      (tx) => readEmailPurchaseDiscoveryPage(tx, cursor.after),
      claim,
    );
    const prepared: {
      suggestions: PreparedEntityConnection[];
      closures: EmailLinkClosurePlan[];
    }[] = [];
    let checkpoint = after;
    let processed: string | null = null;
    for (const email of emails) {
      // Reserve time for a preparation transaction already in flight and for
      // publication under the write gate.
      if (processed && claim.deadline.getTime() - Date.now() <= 45_000) {
        checkpoint = processed;
        break;
      }
      try {
        const group = await withPassPageTransaction(
          db,
          (tx) =>
            prepareEmailPurchaseConnections(tx, {
              entityKind: "email",
              entityId: email.shortcode,
            }),
          claim,
          10_000,
        );
        if (group.suggestions.length || group.closures.length)
          prepared.push(group);
      } catch (error) {
        discoveryError(error);
      }
      processed = email.id;
    }
    return {
      cursor: { after: checkpoint },
      done: false,
      availableAt: checkpoint ? new Date() : nextUtcHour(),
      ...(prepared.length
        ? {
            async publish(tx: Database) {
              for (const group of prepared) {
                try {
                  await publishCurrentEmailLinkClosures(tx, group.closures);
                  if (group.suggestions.length)
                    await publishPreparedEntityConnections(
                      tx,
                      group.suggestions,
                    );
                } catch (error) {
                  discoveryError(error);
                }
              }
            },
          }
        : {}),
    };
  },
});

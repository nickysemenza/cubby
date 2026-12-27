import {
  browserClipInput,
  type BrowserClipInput,
  type BrowserClipOut,
} from "@cubby/schemas/browser-companion";
import type { BrowserCommandObservation } from "@cubby/schemas/browser-repair";
import { buildActorContext } from "@cubby/schemas/context";
import { eq } from "drizzle-orm";

import type { BrowserExtractedOrder } from "~/server/ai/policy/prompts/browser-clip";
import type { Database } from "~/server/db";
import {
  browserAgentCommand,
  browserCompanionGrant,
} from "~/server/db/browser-companion-schema";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { run } from "~/server/db/schema";

import { pageConflictCues } from "../policy/ai-receipt-extraction";
import { GrantFenceError } from "../repo/grants";
import { bookSavedOrder, enrichSavedOrder } from "./book-saved-order";
import { createCaptureHandlers, type ActiveGrant } from "./capture-endpoint";
import { captureDepsForDatabase } from "./capture-routes";
import { ClipRefusal } from "./clip-handler";
import { savedOrderPage } from "./saved-order-page";

const STATUS = { grant_revoked: 401, not_found: 404 } as const;

/**
 * Capture's endpoint, with every order Run it starts worked off at once: the
 * page the Run stored is read by `read` and booked as verified. It answers what
 * the clip and the booking came to together. Every other answer is Capture's
 * own, so a test sees both what never starts a Run and what one leaves behind.
 */
export function bookingCaptureHandlers(
  db: Database,
  {
    read,
    ...readers
  }: {
    read: (page: { pageUrl: string }) => Promise<BrowserExtractedOrder | null>;
  } & Parameters<typeof captureDepsForDatabase>[1],
  options: Parameters<typeof captureDepsForDatabase>[2],
) {
  const endpoint = createCaptureHandlers(
    captureDepsForDatabase(db, readers, options),
  );
  const q = repositoryQueries(db);

  /** The page the Run's agent would read, with what an unattended save drops. */
  async function savedBy(runShortcode: string, clip: BrowserClipInput) {
    const [started] = await q
      .select({ id: run.id, input: run.input, userId: run.actorUserId })
      .from(run)
      .where(eq(run.shortcode, runShortcode));
    const [seed] = await q
      .select({ observation: browserAgentCommand.observation })
      .from(browserAgentCommand)
      .where(eq(browserAgentCommand.runId, started!.id));
    const input = started!.input as {
      authority: "member" | "passive";
      fingerprint: string;
      targetGrantId: string;
    };
    const stored = seed!.observation as BrowserCommandObservation;
    const { identifiers, links, images, positions } =
      await savedOrderPage(clip);
    return {
      ...input,
      userId: started!.userId,
      page:
        input.authority === "member"
          ? stored
          : {
              ...stored,
              identifiers,
              links,
              images,
              ...(positions && { positions }),
            },
    };
  }

  async function book(
    clip: BrowserClipInput,
    out: BrowserClipOut,
  ): Promise<BrowserClipOut> {
    const saved = await savedBy(out.runShortcode!, clip);
    const { page, authority, fingerprint } = saved;
    const [row] = await q
      .select()
      .from(browserCompanionGrant)
      .where(eq(browserCompanionGrant.id, saved.targetGrantId as never));
    const grant: ActiveGrant = {
      grantId: row!.id,
      member: { userId: saved.userId, ledgerPartyId: row!.ledgerPartyId },
      memberName: "Synthetic member",
      deviceLabel: "Synthetic browser",
    };
    const order = await read({ pageUrl: page.finalUrl });
    if (!order) return out;
    const actor = buildActorContext(saved.userId, "api", {
      writeSource: "chrome_capture",
    });
    const booked = await bookSavedOrder(db, actor, grant, {
      authority,
      page,
      fingerprint,
      order,
      doubts: pageConflictCues({
        title: page.title,
        compactText: page.text,
        tables: page.tables,
      }),
      enrichOnly: clip.intent === "enrich",
    });
    const enriched = await enrichSavedOrder(db, actor, grant, booked, {
      pageUrl: page.finalUrl,
      linkUnlinkedProducts:
        clip.intent === "enrich" && clip.trigger === "manual",
    });
    return {
      ...out,
      stage: booked.stage,
      deduped: booked.kind === "repeated",
      entity: booked.purchaseShortcode
        ? {
            kind: "purchase",
            shortcode: booked.purchaseShortcode,
            title: null,
          }
        : null,
      reviewReasons: booked.reviewReasons,
      ...(enriched && {
        enrichment: enriched,
        attachedMedia: enriched.attachedMedia,
      }),
    };
  }

  return {
    ...endpoint,
    clip: {
      ...endpoint.clip,
      POST: async (context: Parameters<typeof endpoint.clip.POST>[0]) => {
        const body: unknown = await context.request.clone().json();
        const response = await endpoint.clip.POST(context);
        if (!response.ok) return response;
        const out = (await response.clone().json()) as BrowserClipOut;
        if (!out.runShortcode) return response;
        try {
          return Response.json(await book(browserClipInput.parse(body), out));
        } catch (error) {
          if (!(
            error instanceof ClipRefusal || error instanceof GrantFenceError
          ))
            throw error;
          const { code, message } = error;
          return Response.json(
            { error: code, message },
            { status: STATUS[code as keyof typeof STATUS] ?? 409 },
          );
        }
      },
    },
  };
}

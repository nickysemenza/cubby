import {
  memberBrowserReceipt,
  type memberBrowserCommand,
} from "@cubby/schemas/browser-repair";
import type { RunId } from "@cubby/schemas/identifiers";
import { sha256Hex, sha256Uuid } from "@cubby/schemas/values/sha256";
import { and, eq } from "drizzle-orm";
import type { z } from "zod";

import { executeAtomicOperation } from "~/domains/run/server/repo/operation";
import type { Database } from "~/server/db";
import {
  browserAgentCommand as command,
  browserCompanionGrant as grant,
} from "~/server/db/browser-companion-schema";
import { getDb } from "~/server/db/helpers/core";
import { repositoryQueries } from "~/server/db/repository-access.boundary";
import { createAppError } from "~/server/errors/app-error";

import { browserPageReference as reference } from "../policy/browser-page-reference";
import { browserDisplayLabel } from "../policy/browser-policy";
import {
  enqueueBrowserCommand,
  loadActivePurchaseRepairRun,
  readBrowserCommand,
} from "./browser-command-lifecycle";

const refused = (message: string) =>
  createAppError("RUN_CONTROL_REFUSED", message);

// Only scan this dispatch's bounded set of commands. Never return the private
// command ID, claim credentials, raw image addresses or coordinator task ID.
async function memberCommand(
  db: Database,
  runId: RunId,
  generation: string | null,
  pageRef: string,
) {
  if (!generation) throw refused("This private repair is not active.");
  const rows = await repositoryQueries(db)
    .select({
      id: command.id,
      status: command.status,
      browser: { id: grant.id, deviceLabel: grant.deviceLabel },
      expiresAt: command.expiresAt,
    })
    .from(command)
    .leftJoin(
      grant,
      and(
        eq(grant.id, command.targetGrantId),
        eq(grant.userId, command.userId),
        eq(grant.ledgerPartyId, command.ledgerPartyId),
      ),
    )
    .where(and(eq(command.runId, runId), eq(command.generation, generation)));
  for (const row of rows) {
    if ((await reference(row.id)) === pageRef)
      return {
        ...row,
        deviceLabel: row.browser
          ? await browserDisplayLabel(row.browser)
          : null,
      };
  }
  throw refused("Unknown page reference for this active Run.");
}

export async function readMemberPage(
  db: Database,
  runId: RunId,
  generation: string | null,
  pageRef: string,
) {
  const row = await memberCommand(db, runId, generation, pageRef);
  const read = await readBrowserCommand(db, runId, { commandId: row.id });
  const page = read.status === "completed" ? read.observation : null;
  const expired =
    (read.status === "pending" || read.status === "claimed") &&
    row.expiresAt.getTime() <= Date.now();
  return {
    pageRef,
    deviceLabel: row.deviceLabel,
    status: expired ? ("expired" as const) : read.status,
    errorCode: expired
      ? "timeout"
      : page?.challenge.detected
        ? "challenge"
        : read.errorCode,
    observation:
      page && !page.challenge.detected
        ? {
            ...page,
            images: page.images.map(({ src: _source, ...image }) => image),
          }
        : null,
  };
}

export async function requestMemberPage(
  db: Database,
  runId: RunId,
  generation: string | null,
  input: z.output<typeof memberBrowserCommand>,
) {
  if (!generation) throw refused("This private repair is not active.");
  // The caller locks this Run for the transaction. A cache hit has no
  // command row of its own, so retain its reference across cache expiry.
  const commandId = await sha256Uuid(
    JSON.stringify(["member-browser", runId, generation, input.requestKey]),
  );
  return executeAtomicOperation(
    db,
    {
      runId,
      operationId: "browser:" + commandId,
      kind: "run.browser",
      payload: input,
      subject: "Browser visit",
    },
    async (ledger) => {
      const q = getDb(db);
      const saved = await ledger.replay(
        q,
        memberBrowserReceipt.pick({ pageRef: true }),
      );
      if (saved) {
        const { pageRef, status, deviceLabel } = await readMemberPage(
          db,
          runId,
          generation,
          saved.pageRef,
        );
        return { pageRef, status, deviceLabel };
      }
      const result = await enqueueMemberPage(
        db,
        runId,
        generation,
        input,
        commandId,
      );
      if (result.commandId !== commandId)
        await ledger.complete(q, { pageRef: result.pageRef });
      return {
        pageRef: result.pageRef,
        status: result.status,
        deviceLabel: result.deviceLabel,
      };
    },
  );
}

async function enqueueMemberPage(
  db: Database,
  runId: RunId,
  generation: string,
  input: z.output<typeof memberBrowserCommand>,
  commandId: string,
) {
  let url: string | null | undefined;
  if (input.kind === "read") {
    url =
      input.url ??
      (await loadActivePurchaseRepairRun(db, runId))?.input.initialUrl;
  } else {
    const { observation } = await readMemberPage(
      db,
      runId,
      generation,
      input.pageRef,
    );
    if (!observation || observation.challenge.detected)
      throw refused("Choose an accessible completed page.");
    if (input.kind === "follow") {
      const links = observation.links.filter(
        (link) => link.ref === input.linkRef,
      );
      if (links.length === 1) url = links[0]?.href;
    } else url = observation.finalUrl;
  }
  if (!url)
    throw refused("Supply a permitted starting URL or a unique observed link.");
  const result = await enqueueBrowserCommand(db, runId, {
    commandId,
    generation,
    piTaskId: "member:" + (await sha256Hex(JSON.stringify(input))),
    kind: input.kind,
    url,
    ...(input.kind === "reread" && input.sectionHint
      ? { sectionHint: input.sectionHint }
      : {}),
  });
  if (result.status === "refused") throw refused(result.reason);
  const pageRef = await reference(result.commandId);
  const row = await memberCommand(db, runId, generation, pageRef);
  return {
    commandId: result.commandId,
    pageRef,
    status: row.status,
    deviceLabel: row.deviceLabel,
  };
}

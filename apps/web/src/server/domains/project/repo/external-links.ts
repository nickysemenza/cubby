/**
 * A project's Google Drive folder, stored as an `EntityExternalId` row and
 * exposed as the `googleDriveFolderUrl` field. The folder row's `externalId`
 * is its folder id, parsed from the URL.
 */

import { GOOGLE_DRIVE_SOURCE } from "@cubby/schemas/external-id";
import type { ProjectId } from "@cubby/schemas/identifiers";
import { type SQL, sql } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { type RepositoryQueryTransaction as DrizzleTransaction } from "~/server/db/repository-access.boundary";
import { setSingleExternalId } from "~/server/generic/entity-links/repo/entity-external-ids";

const DRIVE_FOLDER = { source: GOOGLE_DRIVE_SOURCE, kind: "folder" } as const;

type ProjectExternalUrls = {
  googleDriveFolderUrl: string | null;
};

/**
 * The project's live primary Drive folder URL: list reads select it as a
 * column and write receipts select it for the same key. The row is named
 * literally because Drizzle unqualifies a column chunk in a single-table
 * selection, which would bind `id` to the link row.
 */
const projectExternalUrlSql = (slot: {
  source: string;
  kind: string;
}): SQL<string | null> =>
  sql<
    string | null
  >`(SELECT link.url FROM "EntityExternalId" link WHERE link."entityId" = "Project".id AND link.source = ${slot.source} AND link.kind = ${slot.kind} AND link."isPrimary" = true AND ${notDeleted("link")} LIMIT 1)`;

export const projectExternalUrlColumns = {
  googleDriveFolderUrl: projectExternalUrlSql(DRIVE_FOLDER),
};

const driveFolderIdFromUrl = (url: string): string | null =>
  /\/folders\/([A-Za-z0-9_-]+)/u.exec(new URL(url).pathname)?.[1] ?? null;

/**
 * Apply `googleDriveFolderUrl` writes; `undefined` leaves the field alone.
 * Inputs are already validated provider URLs.
 */
export async function setProjectExternalUrls(
  tx: DrizzleTransaction,
  projectId: ProjectId,
  urls: Partial<ProjectExternalUrls>,
): Promise<void> {
  const owner = { entityId: projectId, entityKind: "project" as const };
  if (urls.googleDriveFolderUrl !== undefined) {
    const url = urls.googleDriveFolderUrl;
    await setSingleExternalId(
      tx,
      owner,
      DRIVE_FOLDER,
      url === null
        ? null
        : { externalId: driveFolderIdFromUrl(url) ?? url, url },
    );
  }
}

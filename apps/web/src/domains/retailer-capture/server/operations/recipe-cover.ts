import { BROWSER_MEDIA_MAX_BYTES } from "@cubby/schemas/browser-companion";
import type { ImageShortcode } from "@cubby/schemas/identifiers";
import { parseEntityId } from "@cubby/schemas/identifiers";
import { ALLOWED_IMAGE_TYPES } from "@cubby/schemas/image";

import { recipeHasImages } from "~/domains/image/server/repo/image";
import {
  importRecipeImageFromUrl,
  productionRecipeImageImportPort,
} from "~/domains/image/server/repo/image-import";
import { fencedRecipeImagePort } from "~/domains/recipe/server/operations/recipe-import.server";
import { findLiveRecipeByShortcode } from "~/domains/recipe/server/repo/source-url";
import type { Database } from "~/server/db";
import {
  assertResponseContentType,
  fetchExternalResponse,
  readResponseWithLimit,
} from "~/server/external-fetch";
import { resolveLiveShortcode } from "~/server/generic/shortcode/repo/shortcode-resolver";
import { createLogger } from "~/server/observability/log";
import {
  BACKGROUND_JOB_MESSAGE_VERSION,
  enqueueBackgroundJob,
} from "~/server/worker/background-jobs";

import { effectiveDeniedDomains } from "../policy/browser-policy";
import { ClipRefusal } from "../policy/clip-refusal";
import { fenceGrant, type CaptureMember } from "../repo/grants";
import { readMemberSettings } from "../repo/settings";
import { pickHeroImage } from "./clip-ai";
import { safeImageUrl } from "./clip-handler";

const log = createLogger("recipe-cover");

/** Leaves an open popup time to finish the photo before the job looks. */
const COVER_JOB_DELAY_SECONDS = 60;

type CoverGrant = { member: CaptureMember; grantId: string };
type CoverRequest = { recipeShortcode: string; coverUrls: readonly string[] };

/** Makes sure a saved recipe gets its photo when the browser is gone. */
export async function queueRecipeCover(
  grant: CoverGrant,
  { recipeShortcode, coverUrls }: CoverRequest,
): Promise<void> {
  try {
    await enqueueBackgroundJob(
      {
        version: BACKGROUND_JOB_MESSAGE_VERSION,
        kind: "recipe_cover",
        recipeShortcode,
        coverUrls: [...coverUrls],
        grantId: grant.grantId,
        ...grant.member,
      },
      { delaySeconds: COVER_JOB_DELAY_SECONDS },
    );
  } catch (error) {
    // The recipe is saved; an open popup still adds the photo.
    log.error("recipe cover not queued", { recipeShortcode, error });
  }
}

/**
 * Fetches the page's photos for a saved recipe without one and attaches the
 * best. `unfetched` means no address could be read, so only the browser can
 * help. Every address and redirect passes the member's block list, and a
 * recipe deleted meanwhile, or given a photo, is left alone.
 */
export async function addRecipeCover(
  db: Database,
  grant: CoverGrant,
  { recipeShortcode, coverUrls }: CoverRequest,
  via: "popup" | "job",
): Promise<{
  outcome: "saved" | "present" | "unsuitable" | "unfetched" | "gone";
  imageId?: ImageShortcode;
}> {
  const recipe = await findLiveRecipeByShortcode(db, recipeShortcode);
  if (!recipe) return { outcome: "gone" };
  if (recipe.hasCover) return { outcome: "present" };
  const denied = effectiveDeniedDomains(
    await readMemberSettings(db, grant.member),
  );
  const allowed = (url: string) => {
    if (!safeImageUrl(url, denied))
      throw new Error("The photo is at an address Cubby never reads.");
    return url;
  };
  const { best, read } = await pickHeroImage({
    db,
    expectedTitle: recipe.title,
    kind: "recipe",
    candidates: coverUrls,
    load: async (url) => {
      let finalUrl = allowed(url);
      const response = await fetchExternalResponse(url, {
        onRedirect: (target) => (finalUrl = allowed(target.href)),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The photo answered ${response.status}.`);
      }
      return {
        key: finalUrl,
        contentType: assertResponseContentType(
          response,
          ALLOWED_IMAGE_TYPES,
        ).split(";")[0]!,
        bytes: await readResponseWithLimit(response, BROWSER_MEDIA_MAX_BYTES),
      };
    },
  });
  const imported = best
    ? await importRecipeImageFromUrl(
        db,
        parseEntityId("recipe", recipe.id),
        best,
        fencedRecipeImagePort(productionRecipeImageImportPort, async (tx) => {
          await fenceGrant(tx, grant);
          const id = await resolveLiveShortcode(tx, recipeShortcode, "recipe");
          if (!id || (await recipeHasImages(tx, parseEntityId("recipe", id))))
            throw new ClipRefusal("conflict", "The recipe needs no photo now.");
        }),
      )
    : null;
  // The popup and the job may both be fetching: the slower one is refused
  // because the recipe has its photo by now, which is no failure.
  const now =
    best && !imported
      ? await findLiveRecipeByShortcode(db, recipeShortcode)
      : recipe;
  const outcome = imported
    ? "saved"
    : !now
      ? "gone"
      : now.hasCover
        ? "present"
        : read > 0 && !best
          ? "unsuitable"
          : "unfetched";
  log.info("recipe cover", { via, outcome, offered: coverUrls.length, read });
  return { outcome, ...(imported ? { imageId: imported.imageId } : {}) };
}

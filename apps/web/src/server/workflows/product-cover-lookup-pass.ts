import { PRODUCT_COVER_LOOKUP_PASS } from "~/server/domains/product/repo/cover-lookup";
import {
  PRODUCT_COVER_LOOKUP_PAGE_SIZE,
  productCoverLookupPorts,
  runProductCoverLookupPage,
} from "~/server/domains/product/service/cover-lookup";
import { WorkSupersededError } from "~/server/errors/work-errors";
import { rethrowPassPageControl } from "~/server/kernel/api";
import { kernelSliceExpired, passPageLimit } from "~/server/kernel/context";
import { definePass } from "~/server/kernel/declare";

/** The `product.cover-lookup` Pass: automatic catalog covers, outside saves. */
export const productCoverLookupPass = definePass({
  name: PRODUCT_COVER_LOOKUP_PASS,
  // A create's wake while a page runs must queue another page: the running
  // page may already have found nothing due before that request committed.
  activeStart: "restart-now",
  gateLane: "catalog",
  async run(db, _cursor, claim) {
    const page = await runProductCoverLookupPage(
      db,
      productCoverLookupPorts(db),
      claim.fenced,
      {
        limit: passPageLimit(PRODUCT_COVER_LOOKUP_PAGE_SIZE),
        expired: kernelSliceExpired,
        beforeItem: async () => {
          if (!(await claim.renew())) throw new WorkSupersededError();
        },
        rethrowControl: rethrowPassPageControl,
      },
    );
    const itemError = page.failures.length
      ? new AggregateError(
          page.failures,
          page.failures.map((failure) => failure.message).join("; "),
        )
      : undefined;
    if (page.more) return { cursor: null, done: false, itemError };
    if (page.nextAt)
      return {
        cursor: null,
        done: false,
        availableAt: page.nextAt,
        itemError,
      };
    return { cursor: null, done: true, itemError };
  },
});

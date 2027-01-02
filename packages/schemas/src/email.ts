import { z } from "zod";

import { emailLinkState } from "./email-fields";
import {
  emailShortcode,
  expenseShortcode,
  productShortcode,
  purchaseShortcode,
  vendorAccountShortcode,
  vendorShortcode,
} from "./identifiers";
import { oneOrMany, oneOrManyValues } from "./pagination";
import { emailFilterFields as emailBaseFilterFields } from "./generated/entity-contracts.email.gen";

/** A scope filter's declared `singleValue`: one record, as a scalar or a one-element list. */
const oneScopeValue = <T extends z.ZodTypeAny>(code: T) =>
  oneOrMany(code).refine(
    (value) => (oneOrManyValues(value)?.length ?? 0) <= 1,
    "Scope an Email list by one record.",
  );

/**
 * The derived Emails-section scopes (ADR 0011): Emails related to a Purchase
 * by accepted import evidence, reviewed decisions or a live suggestion; a
 * Vendor's also include its sender-proof mail; an account's are its Vendor's
 * owned by the account's member. A Product's, Expense's or Email's are its
 * Purchases' Emails (#2264). `linkState` narrows by the scope-relative state
 * the list shows.
 */
export const mailCoverageStage = z.enum([
  "known",
  "classified",
  "retained",
  "linked",
]);

export const emailFilterFields = {
  ...emailBaseFilterFields,
  pendingRelevance: z.boolean().optional(),
  relevanceAfter: emailShortcode.optional(),
  coverageVendorId: oneScopeValue(vendorShortcode).optional(),
  coverageStage: oneOrMany(mailCoverageStage).optional(),
  purchaseId: oneScopeValue(purchaseShortcode).optional(),
  vendorId: oneScopeValue(vendorShortcode).optional(),
  vendorAccountId: oneScopeValue(vendorAccountShortcode).optional(),
  importAccountId: oneScopeValue(vendorAccountShortcode)
    .optional()
    .describe(
      "Unlinked related Emails attributed to this Vendor account in the Import order email queue (by stored vendor or configured order-email sender, for the account's member).",
    ),
  productId: oneScopeValue(productShortcode).optional(),
  expenseId: oneScopeValue(expenseShortcode).optional(),
  samePurchaseEmailId: oneScopeValue(emailShortcode).optional(),
  linkState: oneOrMany(emailLinkState).optional(),
};
export const emailFiltersSchema = z.object(emailFilterFields);
export type EmailFilters = z.infer<typeof emailFiltersSchema>;

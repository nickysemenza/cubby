import { fieldValueOf } from "@cubby/schemas/field-envelope";

import { detailSlot, named } from "~/domains/plugin-helpers";
import {
  EMAIL_PAIR_READ_FIELDS,
  reclassifyEmailsAvailability,
  useDismissEmailForPurchaseAction,
  useLinkEmailToPurchaseAction,
  useReclassifyEmailsAction,
} from "~/entity/actions/email-entity-actions";
import { defineEntityAction } from "~/entity/actions/entity-action-definition";
import { emailDetailFields } from "~/entity/display/detail-field-renderers/email";
import { emailListRenderers } from "~/entity/display/list-renderers/email";
import { defineEntityWebPlugin } from "~/entity/plugin-types";
import { implemented } from "~/entity/presentation-coverage";

export const plugin = defineEntityWebPlugin("email")({
  detailSlots: {
    diagnostics: detailSlot<"email">(
      () => named(import("./email-diagnostics"), "EmailDiagnostics"),
      (email) => fieldValueOf(email.fields.ownedByViewer) === true,
    ),
  },
  detailFieldRenderers: {
    "email-import-outcome": implemented(
      emailDetailFields["email-import-outcome"],
    ),
  },
  listRenderers: {
    "purchase-links": implemented(emailListRenderers["purchase-links"]),
  },
  entityActions: [
    defineEntityAction({
      id: "reclassify-emails",
      verb: "reclassify",
      entities: ["email"],
      arity: "both",
      surfaces: ["selection"],
      group: "organize",
      priority: 500,
      availability: reclassifyEmailsAvailability,
      use: useReclassifyEmailsAction,
    }),
    defineEntityAction({
      id: "link-email-purchase",
      verb: "linkToPurchase",
      entities: ["email"],
      arity: "single",
      surfaces: ["row"],
      readFields: EMAIL_PAIR_READ_FIELDS,
      group: "primary",
      priority: 10,
      use: useLinkEmailToPurchaseAction,
    }),
    defineEntityAction({
      id: "dismiss-email-purchase",
      verb: "dismissForPurchase",
      entities: ["email"],
      arity: "single",
      surfaces: ["row"],
      readFields: EMAIL_PAIR_READ_FIELDS,
      group: "primary",
      priority: 11,
      use: useDismissEmailForPurchaseAction,
    }),
  ],
});

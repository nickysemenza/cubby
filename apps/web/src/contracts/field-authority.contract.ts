import {
  fieldAuthorityActionInput,
  fieldAuthorityActionOut,
  fieldGuessInput,
  fieldGuessOut,
  fieldResearchBasisInput,
  fieldResearchBasisOut,
  fieldResearchInput,
  fieldResearchOut,
} from "@cubby/schemas/field-authority";

import type { RippleKey } from "~/contracts/cache-policy";
import { defineContract, mutation, query } from "~/contracts/define";

/** Every root a field write by Cubby or a member can change. */
const FIELD_WRITE_INVALIDATES = [
  "product",
  "expense",
  "purchase",
  "vendor",
  "task",
  "project",
  "inventory",
  "location",
  "meal",
  "planting",
  "gardenEntry",
  "productCategory",
  "spendingCategory",
  "cookbook",
  "financialAccount",
  "financialTransaction",
  "machinery",
] as const satisfies readonly RippleKey[];

/** Who decides a field Cubby fills: its stored guess, keep/clear/release, and Member session research. */
export const fieldAuthorityContract = defineContract(
  "fieldAuthority",
  {
    guess: query({
      description:
        "Cubby's current answer for one field of a saved record, shown first in the field's picker. Null when Cubby has no answer or a person holds the field.",
      input: fieldGuessInput,
      output: fieldGuessOut,
    }),
    apply: mutation({
      native: {
        method: "applyFieldAuthority",
        doc: "Keep Cubby's value, clear a wrong one, or let Cubby decide a field.",
      },
      description:
        "Keep a value Cubby set (it becomes yours), clear a wrong value Cubby set so it can try again, or release your value so Cubby may decide this field.",
      input: fieldAuthorityActionInput,
      output: fieldAuthorityActionOut,
      invalidates: FIELD_WRITE_INVALIDATES,
    }),
    researchBasis: query({
      description:
        "The question a Member session answers for one field Cubby fills: its basis token as stored now, the stored value, and whether another record's value decides it (research is then refused). Read it before researching and pass the basis to field_authority.research.",
      input: fieldResearchBasisInput,
      output: fieldResearchBasisOut,
    }),
    research: mutation({
      description:
        "A Member session records its researched value for a field Cubby fills, with the sources it read and its sourced finding as notes, appended in the same write. Refused when the field's research basis changed since it was read, or when another record's value decides the field. Cubby applies it under the same rule as its own answers (saved on its own at confidence 0.85 or above, otherwise left for review in the record's machinery); it is never a member's decision, so a person's value or veto still wins. Gives up Cubby's own queued or unknown Asks for the same question.",
      input: fieldResearchInput,
      output: fieldResearchOut,
      invalidates: FIELD_WRITE_INVALIDATES,
    }),
  },
  { exposure: "capability", mcpToolGroup: "field_authority" },
);

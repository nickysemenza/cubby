import { outingRawOut } from "@cubby/schemas/entity-contracts/outing";
import {
  artistShortcode,
  expenseShortcode,
  ledgerPartyShortcode,
  outingShortcode,
  placeShortcode,
  productShortcode,
  purchaseShortcode,
} from "@cubby/schemas/identifiers";
import {
  outingAttendanceInput,
  outingSetAttendanceInput,
  outingSetInput,
} from "@cubby/schemas/outing-fields";
import { z } from "zod";

import { defineContract, mutation, query } from "~/contracts/define";

export const outingContract = defineContract(
  "outing",
  {
    upsertSet: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        set: outingSetInput,
      }),
      output: z.object({
        setId: z.uuid(),
        outing: outingRawOut,
      }),
      invalidates: ["outing"],
      description:
        "Create or update one set (and its ordered artist billing credits) on an Outing.",
    }),
    deleteSet: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        setId: z.uuid(),
      }),
      output: z.object({
        outing: outingRawOut,
      }),
      invalidates: ["outing"],
      description:
        "Soft-delete a set from an Outing and void any ranking comparisons referencing it.",
    }),
    upsertAttendance: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        attendance: outingAttendanceInput,
      }),
      output: z.object({
        outing: outingRawOut,
      }),
      invalidates: ["outing"],
      description:
        "Create or update a member's attendance, tier, rating, review, or site publishing flag on an Outing. Ticket costs come from the expense ledger.",
    }),
    deleteAttendance: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        ledgerPartyId: ledgerPartyShortcode,
      }),
      output: z.object({
        outing: outingRawOut,
      }),
      invalidates: ["outing"],
      description: "Remove a member's attendance record from an Outing.",
    }),
    upsertSetAttendance: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        setAttendance: outingSetAttendanceInput,
      }),
      output: z.object({
        outing: outingRawOut,
      }),
      invalidates: ["outing"],
      description:
        "Create or update a member's rating and notes on a specific set within an Outing.",
    }),
    setExpenses: mutation({
      exposure: "capability",
      input: z.strictObject({
        outingId: outingShortcode,
        assignExpenseIds: z.array(expenseShortcode).max(100).default([]),
        unassignExpenseIds: z.array(expenseShortcode).max(100).default([]),
      }),
      output: z.object({
        updatedCount: z.number().int().min(0),
      }),
      invalidates: ["outing", "expense"],
      description:
        "Assign or unassign Expense lines to/from an Outing (order-level ticket and merch line picker).",
    }),
    setProductArtists: mutation({
      exposure: "capability",
      input: z.strictObject({
        productId: productShortcode,
        artistIds: z.array(artistShortcode).max(50),
        undoEntryKey: z.string().min(1).optional(),
      }),
      output: z.object({
        artistIds: z.array(artistShortcode),
        auditEntryKey: z.string().nullable(),
      }),
      invalidates: ["product", "artist"],
      description:
        "Replace the set of Artists linked to a Product (merch, vinyl, poster, or gear). Pass auditEntryKey as undoEntryKey with the prior artistIds to revert when no later edit intervened.",
    }),
    placeOutings: query({
      exposure: "capability",
      readPolicy: "strong",
      input: z.strictObject({
        placeId: placeShortcode,
        includeDescendants: z.boolean().default(true),
      }),
      output: z.object({
        placeId: placeShortcode,
        includeDescendants: z.boolean(),
        childPlaces: z.array(
          z.object({
            id: placeShortcode,
            name: z.string(),
            kind: z.string(),
            locality: z.string().nullable(),
          }),
        ),
        outings: z.array(
          z.object({
            id: outingShortcode,
            name: z.string(),
            kind: z.string(),
            startDate: z.string(),
            endDate: z.string().nullable(),
            placeName: z.string().nullable(),
          }),
        ),
      }),
      cache: {
        tags: [["place"], ["outing"]],
        profile: "live-status",
      },
      description:
        "List child places and outings at a Place, optionally rolling up descendant sub-venues deduplicated by outing.",
    }),
    artistActivity: query({
      exposure: "capability",
      readPolicy: "strong",
      input: z.strictObject({
        artistId: artistShortcode,
      }),
      output: z.object({
        artistId: artistShortcode,
        directSetCount: z.number().int().min(0),
        totalCreditedSetCount: z.number().int().min(0),
        sets: z.array(
          z.object({
            setId: z.uuid(),
            date: z.string(),
            setType: z.string(),
            stage: z.string().nullable(),
            outingId: outingShortcode,
            outingName: z.string(),
            outingKind: z.string(),
            placeName: z.string().nullable(),
            direct: z.boolean(),
          }),
        ),
      }),
      cache: {
        tags: [["artist"], ["outing"]],
        profile: "live-status",
      },
      description:
        "List all sets credited to an Artist directly or through parent group memberships.",
    }),
    expenses: query({
      exposure: "capability",
      readPolicy: "strong",
      input: z.strictObject({
        outingId: outingShortcode,
      }),
      output: z.object({
        outingId: outingShortcode,
        expenses: z.array(
          z.object({
            id: expenseShortcode,
            name: z.string(),
            date: z.string().nullable(),
            costCents: z.number().int().nullable(),
            lineKind: z.string(),
            purchaseId: purchaseShortcode.nullable(),
            productId: productShortcode.nullable(),
            productName: z.string().nullable(),
          }),
        ),
        merchProducts: z.array(
          z.object({
            productId: productShortcode,
            productName: z.string(),
            totalCents: z.number().int(),
          }),
        ),
      }),
      cache: {
        tags: [["outing"], ["expense"], ["product"], ["purchase"]],
        profile: "live-status",
      },
      description:
        "List expenses linked to an Outing along with derived merch products.",
    }),
  },
  {
    exposure: "capability",
    readPolicy: "strong",
    mcpToolGroup: "outing",
  },
);

import { ledgerPartyRawOut as rawLedgerPartyOut } from "@cubby/schemas/entity-contracts/ledgerParty";
import { z } from "zod";

import { ledgerPartySchemaBindings } from "~/entity/generated/entity-schema-bindings.ledgerParty.gen";
import {
  asActor,
  defineRepository,
  mergeInputFor,
  mergeWithReadback,
} from "~/server/entity-kernel/repo/repository";

import {
  createLedgerParty,
  deleteLedgerParties,
  ledgerPartyScaffold,
  readLedgerParty,
  mergeLedgerParties,
  updateLedgerParty,
} from "./ledger-party";

const mergeInput = mergeInputFor(ledgerPartySchemaBindings.id);

const ledgerPartyMergeSummary = z.object({
  deletedIds: z.array(ledgerPartySchemaBindings.id),
  merged: z.number().int().nonnegative(),
  attributionEdgesRepointed: z.number().int().nonnegative(),
  accountEdgesRepointed: z.number().int().nonnegative(),
  inventoryEdgesRepointed: z.number().int().nonnegative(),
  transferEdgesRepointed: z.number().int().nonnegative(),
  portionEdgesRepointed: z.number().int().nonnegative(),
  foodEntryEdgesRepointed: z.number().int().nonnegative(),
  deviceEdgesRepointed: z.number().int().nonnegative(),
  carriedFields: z.array(z.string()),
});

export const ledgerPartyRepository = defineRepository("ledgerParty", {
  schemas: ledgerPartySchemaBindings,
  scaffold: ledgerPartyScaffold,
  create: asActor(createLedgerParty.read),
  update: asActor(updateLedgerParty.read),
  delete: (ctx, ids) => deleteLedgerParties(ctx.db, ids, ctx.actorContext),
  merge: {
    input: mergeInput,
    output: z.object({
      ledgerParty: rawLedgerPartyOut,
      mergeSummary: ledgerPartyMergeSummary,
    }),
    item: (output) => output.ledgerParty,
    summary: (output) => output.mergeSummary,
    execute: mergeWithReadback(
      mergeLedgerParties,
      readLedgerParty,
      (ledgerParty, mergeSummary) => ({ ledgerParty, mergeSummary }),
    ),
  },
});

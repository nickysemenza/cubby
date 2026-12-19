import { outingContract } from "~/domains/outing/outing.contract";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import {
  deleteOutingAttendance,
  deleteOutingSet,
  getArtistActivity,
  getOutingExpenses,
  getPlaceOutings,
  setOutingExpenses,
  setProductArtists,
  upsertOutingAttendance,
  upsertOutingSet,
  upsertOutingSetAttendance,
} from "./repo/outing";

export const outingHandlers = implementOperationDomain(outingContract, {
  upsertSet: (context, input) =>
    upsertOutingSet(context.db, input, context.actorContext),
  deleteSet: (context, input) =>
    deleteOutingSet(context.db, input, context.actorContext),
  upsertAttendance: (context, input) =>
    upsertOutingAttendance(context.db, input, context.actorContext),
  deleteAttendance: (context, input) =>
    deleteOutingAttendance(context.db, input, context.actorContext),
  upsertSetAttendance: (context, input) =>
    upsertOutingSetAttendance(context.db, input, context.actorContext),
  setExpenses: (context, input) =>
    setOutingExpenses(context.db, input, context.actorContext),
  setProductArtists: (context, input) =>
    setProductArtists(context.db, input, context.actorContext),
  placeOutings: (context, input) => getPlaceOutings(context.db, input),
  artistActivity: (context, input) => getArtistActivity(context.db, input),
  expenses: (context, input) => getOutingExpenses(context.db, input),
});

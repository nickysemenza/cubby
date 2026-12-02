import { suggestionsContract } from "~/contracts/suggestions.contract";
import {
  listSuggestionPage,
  suggestionCountsByFamily,
} from "~/server/generic/suggestions/repo/suggestion-list";
import { workRead } from "~/server/generic/work-queue/repo/work-read";
import { implementOperationDomain } from "~/server/operation-runtime/operation-domain.server";

import { listAutomaticDecisions } from "../repo/automatic-decisions";

export const suggestionsHandlers = implementOperationDomain(
  suggestionsContract,
  {
    automaticDecisions: (context, input) =>
      workRead(context.db, (db) => listAutomaticDecisions(db, input)),
    list: (context, input) =>
      workRead(context.db, (db) => listSuggestionPage(db, input)),
    counts: (context, input) =>
      workRead(context.db, (db) => suggestionCountsByFamily(db, input)),
  },
);

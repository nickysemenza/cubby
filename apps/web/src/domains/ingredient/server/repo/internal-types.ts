import { and } from "drizzle-orm";

import { notDeleted } from "~/server/db/helpers/predicates";
import { ingredient } from "~/server/db/schema";
import { nameOrAliasSql } from "~/server/lib/name-alias-match";

export const buildIngredientWhere = (
  name: string,
  otherSearchNames: readonly string[] = [],
) =>
  and(
    notDeleted(ingredient),
    nameOrAliasSql({
      name: ingredient.name,
      aliases: ingredient.aliases,
      names: [name, ...otherSearchNames],
    }),
  );

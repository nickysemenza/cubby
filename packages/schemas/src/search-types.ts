import { z } from "zod";
import { searchableEntities } from "./generated/entity-roster.gen";

const searchTypeOptions = ["all", ...searchableEntities] as const;
export const searchTypeSchema = z.enum(searchTypeOptions);
export type SearchType = z.infer<typeof searchTypeSchema>;

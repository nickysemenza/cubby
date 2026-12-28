import type { ParseableSchema } from "@cubby/schemas/parseable-schema";
import type { z } from "zod";

import { createAppError } from "./app-error";

const formatValidationMessage = (error: z.ZodError): string =>
  error.issues
    .map((issue) =>
      issue.path.length > 0
        ? `${issue.path.map(String).join(".")}: ${issue.message}`
        : issue.message,
    )
    .join(", ");

export const parseInput = <S extends ParseableSchema, TInput>(
  schema: S,
  input: TInput,
): z.output<S> => {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  throw createAppError(
    "INVALID_INPUT",
    formatValidationMessage(result.error),
    result.error,
  );
};

import { describe, expect, it } from "vite-plus/test";
import { z } from "zod";

import { AppError } from "./app-error";
import { parseInput } from "./parse-input";

describe("parseInput", () => {
  it("returns parsed data for valid input", () => {
    const schema = z.object({ value: z.string().trim() });

    expect(parseInput(schema, { value: " valid " })).toEqual({
      value: "valid",
    });
  });

  it("formats nested paths and root issues and retains the Zod error", () => {
    const schema = z
      .object({
        items: z.array(
          z.object({ name: z.string().min(1, "Name is required") }),
        ),
      })
      .superRefine((_value, context) => {
        context.addIssue({ code: "custom", message: "Check the items" });
      });

    expect(() => parseInput(schema, { items: [{ name: "" }] })).toThrow(
      expect.objectContaining({
        name: "AppError",
        reason: "INVALID_INPUT",
        code: "BAD_REQUEST",
        message: "items.0.name: Name is required, Check the items",
        cause: expect.any(z.ZodError),
      }),
    );
    expect(() => parseInput(schema, { items: [{ name: "" }] })).toThrow(
      AppError,
    );
  });
});

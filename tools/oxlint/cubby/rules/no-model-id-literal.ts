import { defineRule } from "vite-plus/lint/plugins";

/** Provider model ids by shape, so a new or retired version is caught too. */
const MODEL_ID =
  /gpt-\d[\d.]*-[a-z]+|claude-(?:opus|sonnet|haiku|fable)-\d|gemini-(?:decision-)?\d|@cf\/[a-z-]+\/[a-z]|typesafe\/jev|text-embedding-\d/u;

/**
 * Model ids live in `packages/schemas/src/values/ai/models.ts`. Code, tests and
 * comments name the job instead, so a model upgrade edits one file.
 */
export const noModelIdLiteralRule = defineRule({
  meta: {
    type: "problem",
    docs: { description: "Name AI models through the registry constants." },
    messages: {
      modelId:
        "Name the model by its job from @cubby/schemas/values/ai/models (FAST_MODEL, VISION_DECISION_MODEL, …), or use `synthetic-model` in a test that needs no real one.",
    },
  },
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments())
          if (MODEL_ID.test(comment.value))
            context.report({ loc: comment.loc, messageId: "modelId" });
      },
      Literal(node) {
        if (node.raw && MODEL_ID.test(node.raw))
          context.report({ node, messageId: "modelId" });
      },
      TemplateElement(node) {
        if (MODEL_ID.test(node.value.raw))
          context.report({ node, messageId: "modelId" });
      },
    };
  },
});

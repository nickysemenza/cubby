import { z } from "zod";
const SECRET_KEY = /(?:authorization|cookie|password|secret|token)$/iu;
const BINARY_VALUE = /^(?:data:|[A-Za-z0-9+/]{4096,}={0,2}$)/u;

export type AgentJsonValue = z.infer<ReturnType<typeof z.json>>;

export function redactAgentValue(value: AgentJsonValue): AgentJsonValue {
  const array = z.array(z.json()).safeParse(value);
  if (array.success) return array.data.map(redactAgentValue);
  const text = z.string().safeParse(value);
  if (text.success) {
    return BINARY_VALUE.test(text.data) ? "[binary omitted]" : text.data;
  }
  const object = z.record(z.string(), z.json()).safeParse(value);
  if (!object.success) return value;
  return Object.fromEntries(
    Object.entries(object.data).map(([key, child]) => [
      key,
      SECRET_KEY.test(key) ? "[redacted]" : redactAgentValue(child),
    ]),
  );
}

export const jsonText = z
  .string()
  .transform((text, ctx) => {
    try {
      return z.json().parse(JSON.parse(text));
    } catch {
      ctx.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
  })
  .pipe(z.json());

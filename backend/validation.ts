import { z } from "zod";
import { type AppContext, fail, readBoundedBody } from "./security";

export const emailSchema = z
  .string()
  .trim()
  .email()
  .max(254)
  .transform((v) => v.toLowerCase());
export const nameSchema = z.string().trim().min(1).max(100);
export const passwordSchema = z.string().min(12).max(1024);
export const idSchema = z.string().uuid();
export const roleSchema = z.enum(["admin", "member"]);
export const markdownSchema = z.string().max(50_000);
export async function json<T extends z.ZodType>(
  c: AppContext,
  schema: T,
): Promise<z.infer<T>> {
  if (!/^application\/json(?:;|$)/i.test(c.req.header("content-type") ?? ""))
    return fail(415, "Content-Type must be application/json");
  const bytes = await readBoundedBody(c.req.raw, 256 * 1024);
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return fail(400, "Invalid JSON request");
  }
  const result = schema.safeParse(value);
  if (!result.success) return fail(400, "Invalid request fields");
  return result.data;
}

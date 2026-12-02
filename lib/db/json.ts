import type { Prisma } from "@/app/generated/prisma/client";

/**
 * Reads a JSON column that holds a list of strings, such as
 * Automation.keywords. SQLite has no scalar lists, so D1 stores these as JSON.
 * Anything that is not a list of strings reads as an empty list.
 */
export function stringList(value: Prisma.JsonValue | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

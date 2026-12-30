/** A hand-edited file can hold any JSON type; only a non-blank string counts as set. */
export function configString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

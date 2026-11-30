export const LABEL_META_KEY: Record<string, "description" | "file_path" | "method"> = {
  bash: "description",
  read: "file_path",
  edit: "file_path",
  write: "file_path",
  counter: "method",
};

export const METADATA_KEYS: readonly string[] = Array.from(
  new Set([...Object.values(LABEL_META_KEY), "path"])
);

export function matchToolKey(name: string): string | null {
  const toolName = String(name ?? "").trim().toLowerCase();
  if (!toolName) return null;
  if (Object.prototype.hasOwnProperty.call(LABEL_META_KEY, toolName)) {
    return toolName;
  }
  for (const key of Object.keys(LABEL_META_KEY)) {
    if (-1 !== toolName.indexOf(key)) return key;
  }
  return null;
}

export function metadataKeysFor(name: string): readonly string[] {
  const keyName = matchToolKey(name);
  if (!keyName) return [];
  const key = LABEL_META_KEY[keyName];
  if (!key) return [];
  return key === "file_path" ? [key, "path"] : [key];
}

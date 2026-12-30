/** Pure core: default po name derived from a cwd when no custom override exists. */
export function defaultProjectPo(dirName: string, cwd: string): string {
  const base = cwd.split("/").filter(Boolean).pop() || dirName;
  return `po-${base}`;
}

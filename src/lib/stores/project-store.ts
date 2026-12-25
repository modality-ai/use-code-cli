import { asJsonObject, jsonFile } from "./json-file";

export interface ProjectPoEntry {
  dir?: string;
  cwd?: string;
  sessions?: number;
  active?: number;
  updatedAt?: string | number | null;
  path?: string;
  agentBin?: string;
  po?: string;
}

export type ProjectPoMap = Record<string, ProjectPoEntry>;

const store = jsonFile<ProjectPoMap>({
  name: "projects.json",
  lock: "projects.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

export function projectsPoPath(): string {
  return store.path();
}

export async function setProjectPoAsync(dirName: string, po: string): Promise<void> {
  await setProjectConfigAsync(dirName, { po });
}

/** Pure core: default po name derived from a cwd when no custom override exists. */
export function defaultProjectPo(dirName: string, cwd: string): string {
  const base = cwd.split("/").filter(Boolean).pop() || dirName;
  return `po-${base}`;
}

export function getProjectPo(dirName: string, cwd: string): string {
  const map = store.read();
  return configString(map[dirName]?.po) ?? defaultProjectPo(dirName, cwd);
}

/** A hand-edited file can hold any JSON type; only a non-blank string counts as set. */
export function configString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function getProjectConfig(dirName: string): ProjectPoEntry {
  const map = store.read();
  return map[dirName] || {};
}

export async function setProjectConfigAsync(dirName: string, config: ProjectPoEntry): Promise<void> {
  await store.update((map) => ({ ...map, [dirName]: { ...(map[dirName] || {}), ...config } }));
}

/** Remove keys from one project's entry; an emptied entry is dropped. */
export async function unsetProjectConfigKeysAsync(
  dirName: string,
  keys: readonly (keyof ProjectPoEntry)[],
): Promise<void> {
  await store.update((map) => {
    const entry = { ...(map[dirName] || {}) };
    for (const key of keys) delete entry[key];
    if (Object.keys(entry).length === 0) delete map[dirName];
    else map[dirName] = entry;
    return map;
  });
}

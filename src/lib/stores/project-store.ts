/** Per-project settings (po, agentBin), keyed by encoded project dir: ~/.use-code-cli/projects.json. */
import { configString } from "./helper/config-string";
import { asJsonObject, createJsonStore } from "./helper/json-store";
import { defaultProjectPo } from "./helper/project-po";
import type { Store } from "./helper/store-type";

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

type ProjectPoMap = Record<string, ProjectPoEntry>;

export const projectStore: Store<ProjectPoMap> = createJsonStore({
  name: "projects.json",
  lock: "projects.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

export function getProjectConfig(dirName: string): ProjectPoEntry {
  return projectStore.read()[dirName] || {};
}

export function getProjectPo(dirName: string, cwd: string): string {
  return configString(getProjectConfig(dirName).po) ?? defaultProjectPo(dirName, cwd);
}

export async function setProjectConfigAsync(dirName: string, config: ProjectPoEntry): Promise<void> {
  await projectStore.update((map) => ({ ...map, [dirName]: { ...(map[dirName] || {}), ...config } }));
}

export async function setProjectPoAsync(dirName: string, po: string): Promise<void> {
  await setProjectConfigAsync(dirName, { po });
}

/** Remove keys from one project's entry; an emptied entry is dropped. */
export async function unsetProjectConfigKeysAsync(
  dirName: string,
  keys: readonly (keyof ProjectPoEntry)[],
): Promise<void> {
  await projectStore.update((map) => {
    const entry = { ...(map[dirName] || {}) };
    for (const key of keys) delete entry[key];
    if (Object.keys(entry).length === 0) delete map[dirName];
    else map[dirName] = entry;
    return map;
  });
}

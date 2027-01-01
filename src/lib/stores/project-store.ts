/** INFO: Per-project settings (po, agentBin, sddDir), keyed by encoded project dir: ~/.use-code-cli/projects.json. */
import { resolvePath } from "../state-paths";
import { resolveConfigSetting, type ConfigSetting } from "./helper/config-setting";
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
  /** INFO: Spec-Driven Development directory as entered: absolute, or relative to the project cwd. */
  sddDir?: string;
}

const DEFAULT_SDD_DIR = ".sdd";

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

/** INFO: The settings that have a default. sddDir.effective is an absolute path; sddDir.raw is as stored. */
export function getProjectSettings(dirName: string, cwd: string): { po: ConfigSetting; sddDir: ConfigSetting } {
  const stored = getProjectConfig(dirName);
  const sddDir = resolveConfigSetting(stored.sddDir, DEFAULT_SDD_DIR);
  return {
    po: resolveConfigSetting(stored.po, defaultProjectPo(dirName, cwd)),
    sddDir: { ...sddDir, effective: resolvePath(cwd, sddDir.effective) },
  };
}

export function getProjectPo(dirName: string, cwd: string): string {
  return getProjectSettings(dirName, cwd).po.effective;
}

export function getProjectSddDir(dirName: string, cwd: string): string {
  return getProjectSettings(dirName, cwd).sddDir.effective;
}

export async function setProjectConfigAsync(dirName: string, config: ProjectPoEntry): Promise<void> {
  await projectStore.update((map) => ({ ...map, [dirName]: { ...(map[dirName] || {}), ...config } }));
}

export async function setProjectPoAsync(dirName: string, po: string): Promise<void> {
  await setProjectConfigAsync(dirName, { po });
}

/** INFO: An entry left with no keys is removed from the file. */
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

/** INFO: Per-project settings (po, agentBin, sddDir), keyed by encoded project dir: ~/.use-code-cli/projects.json. */
import { join } from "node:path";
import { resolvePath } from "../state-paths";
import { resolveConfigSetting, type ConfigSetting } from "./helper/config-setting";
import { asJsonObject, createJsonStore } from "./helper/json-store";
import { defaultProjectPo } from "./helper/project-po";
import type { SddDirSource } from "./helper/sdd-dir-source";
import { sddProjectName } from "./helper/sdd-project-name";
import type { Store } from "./helper/store-type";
import { userSddDir } from "./user-config-store";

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

interface SddDirSetting extends ConfigSetting {
  source: SddDirSource;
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

/** INFO: The result's effective path is absolute; raw is as stored. */
function sddDirSetting(stored: unknown, dirName: string, cwd: string): SddDirSetting {
  const parent = userSddDir();
  const fallback = parent ? join(parent, sddProjectName(dirName, cwd, parent)) : DEFAULT_SDD_DIR;
  const setting = resolveConfigSetting(stored, fallback);
  const fallbackSource = parent ? "user-config" : "default";
  return {
    ...setting,
    effective: resolvePath(cwd, setting.effective),
    source: setting.isDefault ? fallbackSource : "project",
  };
}

/** INFO: The settings that have a default. */
export function getProjectSettings(dirName: string, cwd: string): { po: ConfigSetting; sddDir: SddDirSetting } {
  const stored = getProjectConfig(dirName);
  return {
    po: resolveConfigSetting(stored.po, defaultProjectPo(dirName, cwd)),
    sddDir: sddDirSetting(stored.sddDir, dirName, cwd),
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

import { asJsonObject, jsonFile } from "./json-file";

/** Settings in ~/.use-code-cli/config.json, the machine-wide defaults. */
interface UserConfig {
  agentBin?: string;
}

export type UserConfigKey = keyof UserConfig;

/** Every key `use-code-cli config` accepts, in display order. */
export const USER_CONFIG_KEYS: readonly UserConfigKey[] = ["agentBin"];

/** The whole file, unknown keys included, so a write keeps them. */
const store = jsonFile<Record<string, unknown>>({
  name: "config.json",
  lock: "config.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

export function userConfigPath(): string {
  return store.path();
}

/** The known string settings; an unreadable file, or a value of another type, reads as unset. */
export function readUserConfig(): UserConfig {
  const raw = store.read();
  const config: UserConfig = {};
  for (const key of USER_CONFIG_KEYS) {
    const value = raw[key];
    if (typeof value === "string") config[key] = value;
  }
  return config;
}

export async function setUserConfigAsync(key: UserConfigKey, value: string): Promise<void> {
  await store.update((config) => ({ ...config, [key]: value }));
}

export async function unsetUserConfigAsync(key: UserConfigKey): Promise<void> {
  await store.update((config) => {
    delete config[key];
    return config;
  });
}

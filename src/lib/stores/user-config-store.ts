/** Machine-wide settings for `use-code-cli config`: ~/.use-code-cli/config.json. */
import { asJsonObject, createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

interface UserConfig {
  agentBin?: string;
}

type UserConfigKey = keyof UserConfig;

/** Every key `use-code-cli config` accepts, in display order. */
export const USER_CONFIG_KEYS: readonly UserConfigKey[] = ["agentBin"];

/** The whole file, unknown keys included, so a write keeps them. */
export const userConfigStore: Store<Record<string, unknown>> = createJsonStore({
  name: "config.json",
  lock: "config.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

/** The known string settings; an unreadable file, or a value of another type, reads as unset. */
export function readUserConfig(): UserConfig {
  const raw = userConfigStore.read();
  const config: UserConfig = {};
  for (const key of USER_CONFIG_KEYS) {
    const value = raw[key];
    if (typeof value === "string") config[key] = value;
  }
  return config;
}

export async function setUserConfigAsync(key: UserConfigKey, value: string): Promise<void> {
  await userConfigStore.update((config) => ({ ...config, [key]: value }));
}

export async function unsetUserConfigAsync(key: UserConfigKey): Promise<void> {
  await userConfigStore.update((config) => {
    delete config[key];
    return config;
  });
}

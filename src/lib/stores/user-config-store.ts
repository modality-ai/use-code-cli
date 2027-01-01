/** INFO: Machine-wide settings for `use-code-cli config`: ~/.use-code-cli/config.json. */
import { z } from "zod";
import { resolvePath } from "../state-paths";
import { configString } from "./helper/config-string";
import { asJsonObject, createJsonStore } from "./helper/json-store";
import type { Store } from "./helper/store-type";

interface UserConfig {
  agentBin?: string;
  /** INFO: Parent folder, as entered, that holds one Spec-Driven Development folder per project. */
  sddDir?: string;
  /** INFO: Contact email that push services receive with each web push, without "mailto:". */
  adminMail?: string;
}

type UserConfigKey = keyof UserConfig;

/** INFO: Every key `use-code-cli config` accepts, in display order. */
export const USER_CONFIG_KEYS: readonly UserConfigKey[] = ["agentBin", "sddDir", "adminMail"];

/** REASON: The store holds the whole file, unknown keys included, so a write keeps them. */
export const userConfigStore: Store<Record<string, unknown>> = createJsonStore({
  name: "config.json",
  lock: "config.lock",
  parse: asJsonObject,
  empty: () => ({}),
  expected: "a JSON object",
});

/** INFO: Returns the known string settings; an unreadable file, or a value of another type, reads as unset. */
export function readUserConfig(): UserConfig {
  const raw = userConfigStore.read();
  const config: UserConfig = {};
  for (const key of USER_CONFIG_KEYS) {
    const value = raw[key];
    if (typeof value === "string") config[key] = value;
  }
  return config;
}

/** REASON: A relative value resolves against the home folder, so the CLI and the web server agree wherever they were started. */
export function userSddDir(): string | undefined {
  const stored = configString(readUserConfig().sddDir);
  return stored && resolvePath("~", stored);
}

export function isEmail(value: string): boolean {
  return z.email().safeParse(value).success;
}

/** REASON: web-push throws on a malformed contact, so a bad hand-edited address reads as unset. */
export function userAdminMail(): string | undefined {
  const stored = configString(readUserConfig().adminMail);
  return stored && isEmail(stored) ? stored : undefined;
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

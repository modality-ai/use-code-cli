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
  /** INFO: Hostname of the named Cloudflare tunnel. */
  namedTunnelHost?: string;
  /** INFO: Port of the web server, as digits; --port and the PORT variable override it. */
  port?: string;
}

type UserConfigKey = keyof UserConfig;

/** INFO: Every key `use-code-cli config` accepts, in display order. */
export const USER_CONFIG_KEYS: readonly UserConfigKey[] = ["agentBin", "sddDir", "adminMail", "namedTunnelHost", "port"];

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
    // REASON: A person who edits the file by hand writes the port as a number.
    else if (key === "port" && typeof value === "number") config[key] = String(value);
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

/** INFO: The stored value, unchecked: resolveTunnelMode reports an invalid one and does not fall back to a random URL. */
export function userNamedTunnelHost(): string | undefined {
  return configString(readUserConfig().namedTunnelHost);
}

/** INFO: The port as a number, or undefined. Ports below 1024 need administrator rights, so they are not accepted. */
export function parsePort(value: string): number | undefined {
  const port = /^\d{4,5}$/.test(value) ? Number(value) : 0;
  return port >= 1024 && port <= 65535 ? port : undefined;
}

/** INFO: An invalid hand-edited port reads as unset. */
export function userPort(): number | undefined {
  return parsePort(configString(readUserConfig().port) ?? "");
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

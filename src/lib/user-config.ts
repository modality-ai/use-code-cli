import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./file-lock";
import { prettyJsonFile } from "./output/json";
import { useCodeCliDir } from "./state-paths";

/** Settings in ~/.use-code-cli/config.json, the machine-wide defaults. */
interface UserConfig {
  agentBin?: string;
}

export type UserConfigKey = keyof UserConfig;

/** Every key `use-code-cli config` accepts, in display order. */
export const USER_CONFIG_KEYS: readonly UserConfigKey[] = ["agentBin"];

export function userConfigPath(): string {
  return join(useCodeCliDir(), "config.json");
}

function lockFile(): string {
  return join(useCodeCliDir(), "config.lock");
}

/**
 * The whole file, unknown keys included, so a write keeps them. A missing or empty
 * file is {}; anything else that is not a JSON object throws, so a write never replaces it.
 */
function readRawConfig(): Record<string, unknown> {
  const file = userConfigPath();
  if (!existsSync(file)) return {};
  const raw = readFileSync(file, "utf8");
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${file} is not a JSON object; fix or delete it first`);
  }
  return parsed as Record<string, unknown>;
}

/** The known string settings; an unreadable file, or a value of another type, reads as unset. */
export function readUserConfig(): UserConfig {
  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig();
  } catch {
    return {};
  }
  const config: UserConfig = {};
  for (const key of USER_CONFIG_KEYS) {
    const value = raw[key];
    if (typeof value === "string") config[key] = value;
  }
  return config;
}

function writeUserConfig(config: Record<string, unknown>): void {
  mkdirSync(useCodeCliDir(), { recursive: true });
  const file = userConfigPath();
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, prettyJsonFile(config));
  renameSync(tmp, file);
}

export async function setUserConfigAsync(key: UserConfigKey, value: string): Promise<void> {
  await withLock(lockFile(), () => {
    writeUserConfig({ ...readRawConfig(), [key]: value });
  });
}

export async function unsetUserConfigAsync(key: UserConfigKey): Promise<void> {
  await withLock(lockFile(), () => {
    const config = readRawConfig();
    if (!(key in config)) return;
    delete config[key];
    writeUserConfig(config);
  });
}

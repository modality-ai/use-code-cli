import { configString } from "./config-string";

export interface ConfigSetting {
  /** INFO: The stored value, trimmed; "" when unset. */
  raw: string;
  /** INFO: The value in use: raw, or the fallback when raw is "". */
  effective: string;
  isDefault: boolean;
}

/** REASON: The store, CLI, web API and config page share this rule so they agree on what counts as unset. */
export function resolveConfigSetting(stored: unknown, fallback: string): ConfigSetting {
  const raw = configString(stored) ?? "";
  return { raw, effective: raw || fallback, isDefault: raw === "" };
}

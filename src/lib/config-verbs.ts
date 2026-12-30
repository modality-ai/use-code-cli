/** Verb parsing shared by `use-code-cli config` and `use-code-cli project config`. */

const CONFIG_ACTIONS = ["get", "set", "get-all", "unset"] as const;

export interface ConfigResult {
  success: boolean;
  message: string;
  data?: Record<string, unknown>;
}

type ConfigVerb<K extends string> =
  | { action: "get-all" }
  | { action: "get" | "unset"; key: K }
  | { action: "set"; key: K; value: string };

interface ConfigVerbArgs {
  action?: string;
  key?: string;
  value?: string;
}

export const ACTION_DESCRIPTION = "get <key> | set <key> <value> | get-all | unset <key> (default: get-all)";

export function configFail(message: string): ConfigResult {
  return { success: false, message };
}

/** A malformed state file makes a write throw; report it instead of crashing. */
export async function writeOrFail(write: () => Promise<void>): Promise<ConfigResult | undefined> {
  try {
    await write();
    return undefined;
  } catch (error) {
    return configFail(error instanceof Error ? error.message : String(error));
  }
}

function includes<T extends string>(list: readonly T[], value: string): value is T {
  return (list as readonly string[]).includes(value);
}

/**
 * Check action, key and value before anything is read or written.
 * `command` names the command in messages, e.g. "config" or "project config".
 */
export function parseConfigVerb<K extends string>(
  args: ConfigVerbArgs,
  keys: readonly K[],
  command: string,
  usage: string,
): { ok: true; verb: ConfigVerb<K> } | { ok: false; result: ConfigResult } {
  const fail = (message: string) => ({ ok: false as const, result: configFail(message) });
  const action = args.action ?? "get-all";
  if (!includes(CONFIG_ACTIONS, action)) return fail(`Unknown action "${action}".\n${usage}`);
  const { key } = args;
  if (action === "get-all") {
    if (key !== undefined) return fail(`get-all takes no key.\n${usage}`);
    return { ok: true, verb: { action } };
  }
  if (key === undefined) return fail(`${action} needs a key.\n${usage}`);
  if (!includes(keys, key)) return fail(`Unknown ${command} key "${key}". Known keys: ${keys.join(", ")}.`);
  if (action !== "set") {
    if (args.value !== undefined) return fail(`${action} takes no value.\n${usage}`);
    return { ok: true, verb: { action, key } };
  }
  const value = args.value?.trim();
  if (!value) return fail(`set needs a non-empty value; use \`${command} unset ${key}\` to remove it.`);
  return { ok: true, verb: { action, key, value } };
}

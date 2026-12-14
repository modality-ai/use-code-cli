import { existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { bindingLabel, keysPath, loadKeys, parseKeyCombo } from "../../lib/layout/keys";
import { uiCommandNames } from "../../lib/layout/ui-commands";
import { useCodeCliDir } from "../../lib/state-paths";

/**
 * keys.json is a shortcut -> command map, managed here:
 *
 *   keys show                    the active bindings (and any error)
 *   keys commands                the command names a key may run
 *   keys set <key> <command>     bind a key (e.g. `keys set ctrl-alt-k layout.reset`)
 *   keys unbind <key>            remove a binding
 *   keys reset                   delete keys.json (back to built-in keys)
 *
 * A key can only be bound to a command from `keys commands`: the loader
 * rejects anything that looks like code (see lib/layout/keys.ts).
 */

const KeysArgsSchema = z.object({
  subcommand: z.enum(["show", "commands", "set", "unbind", "reset"]).describe("show | commands | set <key> <command> | unbind <key> | reset"),
  key: z.string().optional().describe("Key combo for set/unbind, e.g. ctrl-alt-k"),
  command: z.string().optional().describe("Command name for set (see `keys commands`)"),
});

type KeysArgs = z.infer<typeof KeysArgsSchema>;

interface KeysResult {
  success: boolean;
  message?: string;
  bindings?: { key: string; command: string }[];
  commands?: string[];
  error?: string;
}

function readDoc(): { version: 1; bindings: Record<string, unknown>[] } {
  const loaded = loadKeys();
  return { version: 1, bindings: loaded.keys.bindings as unknown as Record<string, unknown>[] };
}

function writeDoc(bindings: Record<string, unknown>[]): void {
  mkdirSync(useCodeCliDir(), { recursive: true });
  writeFileSync(keysPath(), `${JSON.stringify({ version: 1, bindings }, null, 2)}\n`);
}

function keys(args: KeysArgs): KeysResult {
  switch (args.subcommand) {
    case "show": {
      const loaded = loadKeys();
      const bindings = loaded.keys.bindings.map((b) => ({ key: bindingLabel(b), command: b.command }));
      if (!isJsonMode()) {
        if (bindings.length === 0) console.log("keys: no custom bindings (escape hatch Ctrl+Alt+Shift+Esc is always on)");
        for (const b of bindings) console.log(`  ${b.key.padEnd(16)} ${b.command}`);
        if (loaded.error) console.error(`\n${loaded.error}`);
      }
      return { success: !loaded.error, bindings, ...(loaded.error ? { error: loaded.error } : {}) };
    }
    case "commands": {
      const commands = uiCommandNames();
      if (!isJsonMode()) for (const c of commands) console.log(c);
      return { success: true, commands };
    }
    case "set": {
      if (!args.key || !args.command) throw new Error("`keys set` needs <key> <command> (e.g. keys set ctrl-alt-k layout.reset)");
      const parsed = parseKeyCombo(args.key);
      if (!parsed) return { success: false, message: `Bad key combo "${args.key}" - use e.g. ctrl-alt-k` };
      if (!uiCommandNames().includes(args.command)) {
        return { success: false, message: `Unknown command "${args.command}". Available: ${uiCommandNames().join(", ")}` };
      }
      const doc = readDoc();
      const label = bindingLabel(parsed);
      const rest = doc.bindings.filter((b) => bindingLabel(b as never) !== label);
      rest.push({ ...parsed, command: args.command });
      writeDoc(rest);
      return { success: true, message: `${label} -> ${args.command} (${keysPath()})` };
    }
    case "unbind": {
      if (!args.key) throw new Error("`keys unbind` needs <key>");
      const parsed = parseKeyCombo(args.key);
      if (!parsed) return { success: false, message: `Bad key combo "${args.key}"` };
      const label = bindingLabel(parsed);
      const doc = readDoc();
      const rest = doc.bindings.filter((b) => bindingLabel(b as never) !== label);
      if (rest.length === doc.bindings.length) return { success: false, message: `No binding for ${label}` };
      writeDoc(rest);
      return { success: true, message: `Unbound ${label}` };
    }
    case "reset": {
      const path = keysPath();
      if (!existsSync(path)) return { success: true, message: "No keys.json - already the built-in keys" };
      unlinkSync(path);
      return { success: true, message: "Deleted keys.json (built-in keys only)" };
    }
  }
}

export const keysCommand: CLICommand<Record<string, never>, KeysArgs, KeysResult> = {
  name: "keys",
  description:
    "Inspect or edit keyboard bindings (~/.use-code-cli/keys.json). A key can only run a command from `keys commands`; " +
    "the escape hatch Ctrl+Alt+Shift+Esc is hardcoded and cannot be rebound.",
  inputSchema: KeysArgsSchema,
  positionalKeys: ["subcommand", "key", "command"],
  execute: async (args) => keys(args as KeysArgs),
  create: () => async (args) => keys(args as KeysArgs),
  examples: [
    "use-code-cli keys show",
    "use-code-cli keys commands",
    "use-code-cli keys set ctrl-alt-k layout.reset",
    "use-code-cli keys unbind ctrl-alt-k",
    "use-code-cli keys reset",
  ],
};

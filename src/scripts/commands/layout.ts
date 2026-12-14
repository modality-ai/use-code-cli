import { existsSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import {
  activeLayoutName,
  layoutPath,
  loadLayout,
  setActiveLayout,
  writeLayout,
} from "../../lib/layout/config";
import { blocksOf, setBlockMod } from "../../lib/layout/validate";
import { defaultLayout } from "../../lib/layout/default-layout";
import { modNames } from "../../lib/web/mods";
import type { LayoutDocument } from "../../lib/layout/types";

/**
 * One command, several subcommands (the registry is flat, so the subcommand is
 * the first positional):
 *
 *   layout show              the active layout's blocks, and any error
 *   layout switch <name>     make <name> the active layout (settings.json)
 *   layout set <id> --mod m  point one block at another mod
 *   layout clone <name> --as <new>   copy a layout (the built-in default included)
 *   layout delete <name>     remove a layout file (the default cannot be deleted)
 *   layout reset             back to the built-in default interface
 */

const LayoutArgsSchema = z.object({
  subcommand: z
    .enum(["show", "switch", "set", "clone", "delete", "reset"])
    .describe("show | switch <name> | set <id> --mod <mod> | clone <name> --as <new> | delete <name> | reset"),
  target: z.string().min(1).optional().describe("Layout name (switch/clone/delete), block id (set), ignored otherwise"),
  mod: z.string().min(1).optional().describe("Mod name for `set` (see `ui blocks`)"),
  as: z.string().min(1).optional().describe("New layout name for `clone`"),
});

type LayoutArgs = z.infer<typeof LayoutArgsSchema>;

interface LayoutResult {
  success: boolean;
  message?: string;
  layout?: string;
  blocks?: { id: string; mod: string }[];
  error?: string;
}

function requireName(args: LayoutArgs): string {
  if (!args.target) throw new Error(`\`layout ${args.subcommand}\` needs a layout name`);
  return args.target;
}

function layout(args: LayoutArgs): LayoutResult {
  switch (args.subcommand) {
    case "show": {
      const name = args.target ?? activeLayoutName();
      const loaded = loadLayout(name);
      const blocks = blocksOf(loaded.layout.root).map((b) => ({ id: b.id, mod: b.content.mod }));
      if (!isJsonMode()) {
        const note = loaded.source === "file" ? "" : ` (${loaded.source === "builtin" ? "built-in" : "last good"} version)`;
        console.log(`layout ${name}${note}`);
        for (const b of blocks) console.log(`  ${b.id.padEnd(20)} ${b.mod}`);
        if (loaded.error) console.error(`\n${loaded.error}`);
      }
      return {
        success: !loaded.error,
        layout: name,
        blocks,
        ...(loaded.error ? { error: loaded.error } : {}),
      };
    }
    case "switch": {
      const name = requireName(args);
      if (name !== "default" && !existsSync(layoutPath(name))) {
        return { success: false, message: `No layout "${name}" in ~/.use-code-cli/layouts. Try: use-code-cli layout show` };
      }
      setActiveLayout(name);
      return { success: true, layout: name, message: `Active layout: ${name}` };
    }
    case "set": {
      if (!args.target) throw new Error("`layout set` needs a block id");
      if (!args.mod) throw new Error("`layout set` needs --mod <mod>");
      if (!modNames().includes(args.mod)) {
        return { success: false, message: `Unknown mod "${args.mod}". Available: ${modNames().join(", ")}` };
      }
      const name = activeLayoutName();
      const loaded = loadLayout(name);
      const next = setBlockMod(loaded.layout, args.target, args.mod);
      if (!next) return { success: false, message: `No block "${args.target}" in layout "${name}"` };
      const path = writeLayout(next);
      return { success: true, layout: name, message: `Block ${args.target} now hosts ${args.mod} (${path})` };
    }
    case "clone": {
      const name = requireName(args);
      const as = args.as;
      if (!as) throw new Error("`layout clone` needs --as <new>");
      if (existsSync(layoutPath(as))) return { success: false, message: `Layout "${as}" already exists - pick another name` };
      let source: LayoutDocument;
      if (name === "default" && !existsSync(layoutPath("default"))) source = defaultLayout;
      else {
        const loaded = loadLayout(name);
        if (loaded.error) return { success: false, message: `Layout "${name}" is invalid: ${loaded.error}` };
        source = loaded.layout;
      }
      const path = writeLayout({ ...source, name: as });
      return { success: true, layout: as, message: `Cloned "${name}" to "${as}" (${path})` };
    }
    case "delete": {
      const name = requireName(args);
      if (name === "default") return { success: false, message: "The default layout is built in - it cannot be deleted" };
      const path = layoutPath(name);
      if (!existsSync(path)) return { success: false, message: `No layout "${name}"` };
      // A file that does not parse is still deletable: deletion is the way out.
      unlinkSync(path);
      const wasActive = activeLayoutName() === name;
      if (wasActive) setActiveLayout("default");
      return { success: true, layout: name, message: `Deleted "${name}"` + (wasActive ? "; active layout is now default" : "") };
    }
    case "reset": {
      setActiveLayout("default");
      return { success: true, layout: "default", message: "Back to the built-in default interface" };
    }
  }
}

export const layoutCommand: CLICommand<Record<string, never>, LayoutArgs, LayoutResult> = {
  name: "layout",
  description:
    "Inspect and edit the interface layout (~/.use-code-cli/layouts/*.json). The interface is a JSON tree; " +
    "a missing file means the built-in default, and a broken file is reported without taking the page down.",
  inputSchema: LayoutArgsSchema,
  positionalKeys: ["subcommand", "target"],
  execute: async (args) => layout(args as LayoutArgs),
  create: () => async (args) => layout(args as LayoutArgs),
  examples: [
    "use-code-cli layout show",
    "use-code-cli layout switch compact",
    "use-code-cli layout set main --mod session-transcript",
    "use-code-cli layout clone default --as mine",
    "use-code-cli layout reset",
  ],
};

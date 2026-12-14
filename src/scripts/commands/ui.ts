import { existsSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { layoutsDir, loadUiConfig, setActiveLayout } from "../../lib/layout/config";
import { blocksOf } from "../../lib/layout/validate";
import { defaultLayout, SCREEN_INDEX } from "../../lib/layout/default-layout";
import { renderLayoutText } from "../../lib/layout/preview";
import { modNames } from "../../lib/web/mods";

/**
 * `ui blocks`  - the registered mods, and the blocks of the active layout
 * `ui layouts` - the layout files on disk
 * `ui reset`   - back to the built-in default interface (settings.json)
 * `ui preview` - render the default layout's screens as text (a terminal
 *                capture of the layout data; --cols/--rows set the frame size)
 */

const UiArgsSchema = z.object({
  subcommand: z.enum(["blocks", "layouts", "reset", "preview"]).describe("blocks | layouts | reset | preview"),
  screen: z.string().optional().describe("preview: session | sessions (default: both)"),
  cols: z.coerce.number().int().min(20).max(500).optional().describe("preview: frame width (default 100)"),
  rows: z.coerce.number().int().min(5).max(200).optional().describe("preview: frame height (default 40)"),
});

type UiArgs = z.infer<typeof UiArgsSchema>;

interface UiResult {
  success: boolean;
  message?: string;
  mods?: string[];
  blocks?: { id: string; mod: string }[];
  layouts?: string[];
  data?: { cols: number; rows: number; screens: string[] };
}

function listLayouts(): string[] {
  try {
    return readdirSync(layoutsDir())
      .filter((f) => f.endsWith(".json"))
      .map((f) => f.replace(/\.json$/, ""))
      .sort();
  } catch {
    return [];
  }
}

function ui(args: UiArgs): UiResult {
  switch (args.subcommand) {
    case "blocks": {
      const { layout } = loadUiConfig();
      if (!isJsonMode()) {
        const blocks = blocksOf(layout.root).map((b) => ({ id: b.id, mod: b.content.mod }));
        console.log(`mods: ${modNames().join(", ")}`);
        console.log(`blocks in ${layout.name}:`);
        for (const b of blocks) console.log(`  ${b.id.padEnd(20)} ${b.mod}`);
      }
      return {
        success: true,
        mods: modNames(),
        blocks: blocksOf(layout.root).map((b) => ({ id: b.id, mod: b.content.mod })),
      };
    }
    case "layouts": {
      const layouts = listLayouts();
      if (!existsSync(join(layoutsDir(), "default.json"))) layouts.unshift("default (built-in)");
      if (!isJsonMode()) for (const l of layouts) console.log(l);
      return { success: true, layouts };
    }
    case "reset": {
      setActiveLayout("default");
      return { success: true, message: "Back to the built-in default interface" };
    }
    case "preview": {
      const cols = args.cols ?? 100;
      const rows = args.rows ?? 40;
      const screens = args.screen ? [args.screen] : Object.keys(SCREEN_INDEX);
      for (const screen of screens) {
        if (SCREEN_INDEX[screen] === undefined) {
          return { success: false, message: `Unknown screen "${screen}". Available: ${Object.keys(SCREEN_INDEX).join(", ")}` };
        }
        const lines = renderLayoutText(defaultLayout, { cols, rows, stackChild: { page: SCREEN_INDEX[screen]! } });
        if (isJsonMode()) continue;
        console.log(`--- ${screen} ---`);
        console.log(lines.join("\n"));
      }
      return { success: true, message: "ok", data: { cols, rows, screens } };
    }
  }
}

export const uiCommand: CLICommand<Record<string, never>, UiArgs, UiResult> = {
  name: "ui",
  description: "Inspect the interface: the registered mods, the layout files on disk, or reset to the built-in default.",
  inputSchema: UiArgsSchema,
  positionalKeys: ["subcommand"],
  execute: async (args) => ui(args as UiArgs),
  create: () => async (args) => ui(args as UiArgs),
  examples: ["use-code-cli ui blocks", "use-code-cli ui layouts", "use-code-cli ui reset"],
};

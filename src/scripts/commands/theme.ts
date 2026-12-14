import { readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { isJsonMode, type CLICommand } from "modality-cli-kit";
import { readSettings, settingsPath } from "../../lib/layout/config";
import { useCodeCliDir } from "../../lib/state-paths";
import { mkdirSync } from "node:fs";

/**
 * `theme` reads or sets settings.json's theme: light or dark.
 *
 * theme.json may override token VALUES from src/styles/index.css, but it can
 * never add arbitrary CSS (a layout file must not become a code entry point).
 */

const ThemeArgsSchema = z.object({
  theme: z.enum(["light", "dark"]).optional().describe("Set the theme; omit to print the current one"),
});

type ThemeArgs = z.infer<typeof ThemeArgsSchema>;

interface ThemeResult {
  success: boolean;
  theme: string;
  message?: string;
}

function theme(args: ThemeArgs): ThemeResult {
  const path = settingsPath();
  if (!args.theme) {
    const current = readSettings().theme ?? "(stylesheet default)";
    if (!isJsonMode()) console.log(current);
    return { success: true, theme: current };
  }
  const current = (() => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      return {};
    }
  })();
  mkdirSync(useCodeCliDir(), { recursive: true });
  writeFileSync(path, `${JSON.stringify({ ...current, theme: args.theme }, null, 2)}\n`);
  if (!isJsonMode()) console.log(`Theme: ${args.theme} (${path})`);
  return { success: true, theme: args.theme, message: `Theme: ${args.theme} (${path})` };
}

export const themeCommand: CLICommand<Record<string, never>, ThemeArgs, ThemeResult> = {
  name: "theme",
  description: "Read or set the interface theme (light or dark), stored in ~/.use-code-cli/settings.json.",
  inputSchema: ThemeArgsSchema,
  positionalKeys: ["theme"],
  execute: async (args) => theme(args as ThemeArgs),
  create: () => async (args) => theme(args as ThemeArgs),
  examples: ["use-code-cli theme", "use-code-cli theme dark", "use-code-cli theme light"],
};

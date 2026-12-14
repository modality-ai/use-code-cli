/**
 * The interface command table: the only names a key can run.
 *
 * keys.json stores a command NAME (see keys.ts); this table is what maps that
 * name to an action. A key therefore reaches code only through a name listed
 * here - there is no way for a JSON file to add, override or rename an entry.
 *
 * Each command is an interface action that already exists as a concept in the
 * product (the CLI commands of the same names, or the layout files they
 * change), so binding a key to it is the same as the user running it.
 */

export interface UiCommandContext {
  /**
   * Reload the interface from disk. A real page re-fetches the layout; the
   * escape hatch uses this after it has already reset the files.
   */
  reload?: () => void;
  /** The active layout name, if the caller knows it. */
  layout?: string;
}

export interface UiCommand {
  name: string;
  description: string;
  run: (ctx: UiCommandContext) => void;
}

/** The built-in commands. Kept small: only what exists today. */
export const UI_COMMANDS: readonly UiCommand[] = [
  {
    name: "layout.reset",
    description: "Back to the built-in default layout (same as `ui reset`).",
    run: (ctx) => ctx.reload?.(),
  },
  {
    name: "layout.show",
    description: "Re-read the active layout and redraw (same as `layout show`).",
    run: (ctx) => ctx.reload?.(),
  },
  {
    name: "ui.blocks",
    description: "Re-read the mods and blocks of the active layout.",
    run: (ctx) => ctx.reload?.(),
  },
  {
    name: "theme.toggle",
    description: "Switch between the light and dark theme.",
    run: () => {
      const root = document.documentElement;
      root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    },
  },
];

const BY_NAME = new Map(UI_COMMANDS.map((c) => [c.name, c]));

export function uiCommandNames(): string[] {
  return [...BY_NAME.keys()].sort();
}

export function getUiCommand(name: string): UiCommand | undefined {
  return BY_NAME.get(name);
}

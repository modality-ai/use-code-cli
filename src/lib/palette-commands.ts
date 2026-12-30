/**
 * The predefined commands the session switcher offers when its filter text
 * matches one. A plain leaf module, imported by the switcher and by
 * POST /my/api/session/command: no React, no `.client` imports.
 *
 * The browser only ever sends a command's `id` (plus the target session); the
 * route maps the id to its own execute args, so nothing here is run as-is.
 */

export interface PaletteCommandDef {
  /** Stable key sent to the server, e.g. "session-info". */
  id: string;
  /** Shown text, e.g. "use-code-cli session". */
  cli: string;
  /** Short label after the command, e.g. "Session info". */
  desc: string;
  /** Extra match words (lower-case), never shown. */
  words: string[];
}

/** A new command = one entry here + one RUN entry in the route. */
export const PALETTE_COMMANDS: readonly PaletteCommandDef[] = [
  {
    id: "session-info",
    cli: "use-code-cli session",
    desc: "Session info",
    words: ["session", "info", "pid", "sessionid", "transcript", "workspace"],
  },
];

/** Shortest query that can bring up a command row. */
const MIN_COMMAND_QUERY = 2;

/** The program name every `cli` starts with. */
const PROGRAM = "use-code-cli";

/** The part of `cli` after the program name, e.g. "session". */
export function subCommand(def: PaletteCommandDef): string {
  return def.cli.startsWith(`${PROGRAM} `) ? def.cli.slice(PROGRAM.length + 1) : def.cli;
}

export function findPaletteCommand(id: string): PaletteCommandDef | undefined {
  return PALETTE_COMMANDS.find((c) => c.id === id);
}

/**
 * Word-prefix match, case-insensitive, on the trimmed query of at least
 * MIN_COMMAND_QUERY characters. null = no match. `hit` = the range of the
 * sub-command ("session") the query typed, to underline; null when the match
 * came from another word.
 *
 * Text inside a word never matches ("ion", "1545"), so session search stays
 * quiet.
 */
export function matchCommand(
  query: string,
  def: PaletteCommandDef,
): { hit: [start: number, length: number] | null } | null {
  const q = query.trim().toLowerCase();
  if (q.length < MIN_COMMAND_QUERY) return null;
  const sub = subCommand(def).toLowerCase();

  // 1. The sub-command starts with the query.
  if (sub.startsWith(q)) return { hit: [0, q.length] };

  // 2. A match word or a word of `desc` starts with the query.
  const words = [...def.words, ...def.desc.toLowerCase().split(/\s+/)];
  if (words.some((w) => w && w.startsWith(q))) return { hit: null };

  // 3. The full command line starts with the query (typing it out in full).
  const full = def.cli.toLowerCase();
  if (full.startsWith(q)) {
    const typed = q.length - (full.length - sub.length);
    return { hit: typed > 0 ? [0, typed] : null };
  }
  return null;
}

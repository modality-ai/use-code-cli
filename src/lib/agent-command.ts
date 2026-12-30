/**
 * Agent bin vs. args: the bin field must name the executable only, because the
 * spawner treats it as a single command word (and quotes it as one). Extra
 * flags or a prompt belong in the separate args field.
 *
 * Pure and dependency-free on purpose: the server route, the CLI command, and
 * the browser form all import it (a module with node:fs here would break the
 * client bundle).
 *
 * A quoted path may legitimately contain spaces (`'/w/my tools/claude'`), so
 * only unquoted whitespace marks a second word.
 */
// No quote character inside: `'a' --flag 'b'` is three words, not one quoted path.
const QUOTED = /^'[^']*'$|^"[^"]*"$/;

export function looksLikeAgentBin(value: string): boolean {
  const v = String(value ?? "").trim();
  if (!v) return true;
  if (QUOTED.test(v)) return true;
  return !/\s/.test(v);
}

/** The executable path of an agent bin, with one pair of surrounding quotes removed. */
export function unquoteAgentBin(value: string): string {
  const v = String(value ?? "").trim();
  return QUOTED.test(v) ? v.slice(1, -1) : v;
}

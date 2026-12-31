/**
 * REASON: Inside POSIX single quotes nothing is expanded, so any text stays one literal shell word. A single quote
 * cannot be escaped there, so each one closes the quotes, adds \' and opens them again.
 */
export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

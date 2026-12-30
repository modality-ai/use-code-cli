/**
 * The one PATH lookup: `Bun.which`, normalized to `string | null`.
 * Every call site that resolves a binary should go through this (or one of
 * the which<Binary> helpers below) instead of repeating `Bun.which(bin) ?? null`.
 */
export function whichBinary(bin: string): string | null {
  // Pass PATH explicitly: Bun.which otherwise ignores changes made to
  // process.env.PATH after startup.
  return Bun.which(bin, { PATH: process.env.PATH ?? "" }) ?? null;
}

/** A PATH resolver, injectable so callers and tests can supply their own. */
export type Which = (bin: string) => string | null;

/**
 * Locate the `claude` binary on PATH. The lookup is injectable so callers and
 * tests can supply their own resolver instead of touching the real PATH.
 */
export function whichClaude(which: Which = whichBinary): string | null {
  return which("claude");
}

/**
 * Locate the `use-cdp-cli` binary on PATH. Its name is CDP_BIN in cdp-cli.ts,
 * which owns running it; this is only the lookup.
 */
export function whichCdpCli(which: Which = whichBinary): string | null {
  return which("use-cdp-cli");
}

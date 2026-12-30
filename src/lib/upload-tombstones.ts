/**
 * Context-image cancel-by-id (selector-picker spec v3.13.1 §1b.1, OQ-21).
 * The picker names its upload `ctx-<uuid>.jpg` and the capture editor names
 * its flattened export `ctx-<uuid>.png` (`ctx-<uuid>.jpg` for a JPEG export);
 * either way the client cancels exactly the id it dropped, and the upload and
 * cancel routes share these tombstones so the file ends up absent whichever
 * request lands first. In-memory on purpose: a lost tombstone (server restart)
 * leaves at most one unreferenced file in /tmp.
 */

import { unlinkSync } from "node:fs";

const CTX_FILE = /^ctx-([0-9a-f-]{36})\.(jpg|png)$/;
const CTX_ID = /^[0-9a-f-]{36}$/;
const TOMBSTONE_MS = 10 * 60_000;

const cancelled = new Map<string, number>();

function prune(now: number): void {
  for (const [id, expires] of cancelled) if (expires <= now) cancelled.delete(id);
}

/** The id of a picker context upload name, or null for every other upload (📎, see captures). */
export function ctxIdOf(fileName: string): string | null {
  return CTX_FILE.exec(fileName)?.[1] ?? null;
}

export function isCtxId(value: unknown): value is string {
  return typeof value === "string" && CTX_ID.test(value);
}

/** Every name a cancelled context id may have landed under (picker .jpg, editor .png). */
export const ctxFileNames = (id: string) => [`ctx-${id}.jpg`, `ctx-${id}.png`];

export function cancelCtx(id: string, now = Date.now()): void {
  prune(now);
  cancelled.set(id, now + TOMBSTONE_MS);
}

export function isCtxCancelled(id: string, now = Date.now()): boolean {
  prune(now);
  return cancelled.has(id);
}

/** Unlink a file that may already be gone (the other request got there first). */
export function unlinkIfPresent(path: string): void {
  try {
    unlinkSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
  }
}

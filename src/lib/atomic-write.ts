import {
  closeSync,
  fsyncSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

/**
 * Crash-safe file replace: write a unique temp file in the same directory,
 * fsync it, rename it over `path`, then fsync the directory. Readers see the
 * old file or the new one, never a partial write, and a power loss cannot
 * leave the renamed file empty. The temp file is removed if any step fails.
 */
export function writeFileAtomicSync(
  path: string,
  content: string,
  mode?: number
): void {
  const tmp = `${path}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeSync(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Never created, or already renamed.
    }
    throw err;
  }
  fsyncDirectory(dirname(path));
}

function fsyncDirectory(dir: string): void {
  // Persists the rename itself. Best effort: some filesystems reject
  // fsync on a directory handle.
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {}
}

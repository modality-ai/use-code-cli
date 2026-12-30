import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { isolateTestHome } from "./state-paths";

/**
 * Literal /tmp, not os.tmpdir() (on macOS that is /var/folders/…/T): uploads
 * are throwaway and the user chose this path. Callers compare against this
 * string form, never a realpath (/tmp is a symlink to /private/tmp).
 */
const DEFAULT_UPLOADS_DIR = "/tmp/.use-code-cli/uploads";

/** The image types the uploads page lists and `see --file` accepts. */
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function uploadsDir(): string {
  isolateTestHome();
  return process.env.USE_CODE_CLI_UPLOADS_DIR || DEFAULT_UPLOADS_DIR;
}

/**
 * Creates the uploads dir (0700) and returns it, refusing to use it when it or
 * its parent is a symlink or owned by another user. Why: /tmp is world-writable,
 * so another local user could pre-create the path and plant symlinks that the
 * upload-list route would then serve through the tunnel.
 */
export function ensureUploadsDir(dir: string = uploadsDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // The parent is only ours to vouch for on the default path; an override's
  // parent (e.g. a temp root or HOME) may legitimately belong to someone else.
  if (dir === DEFAULT_UPLOADS_DIR) assertPrivateDir(dirname(dir));
  assertPrivateDir(dir);
  // mkdir's mode is ignored for a dir that already existed (e.g. created 0755).
  chmodSync(dir, 0o700);
  return dir;
}

function assertPrivateDir(path: string): void {
  const st = lstatSync(path);
  if (!st.isDirectory()) throw new Error(`${path} is not a real directory (symlink?)`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`${path} is owned by another user (uid ${st.uid})`);
}

export function isUploaded(filePath: string): boolean {
  if (!filePath) return false;
  try {
    const uploads = resolve(uploadsDir());
    const target = resolve(filePath);
    return target === uploads || target.startsWith(uploads + sep);
  } catch {
    return false;
  }
}

import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { DEFAULT_UPLOADS_DIR, isolateTestHome, resolvePath } from "./state-paths";

/** INFO: The image types that the uploads page lists and `see --file` accepts. */
export const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);

export function uploadsDir(): string {
  isolateTestHome();
  return resolvePath(process.env.USE_CODE_CLI_UPLOADS_DIR || DEFAULT_UPLOADS_DIR);
}

/**
 * REASON: /tmp is world-writable, so another local user could create the path first and plant symlinks that the
 * upload-list route would serve through the tunnel. A symlink or a dir owned by another user is therefore refused.
 */
export function ensureUploadsDir(dir: string = uploadsDir()): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // REASON: Only the default path's parent is checked, because the parent of a custom dir, such as a temp root, may
  // rightly belong to another user.
  if (dir === DEFAULT_UPLOADS_DIR) assertPrivateDir(dirname(dir));
  assertPrivateDir(dir);
  // REASON: mkdirSync ignores `mode` for a dir that already exists, for example one created as 0755.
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
    const uploads = uploadsDir();
    const target = resolve(filePath);
    return target === uploads || target.startsWith(uploads + sep);
  } catch {
    return false;
  }
}
